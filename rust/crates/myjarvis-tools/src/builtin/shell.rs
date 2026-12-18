//! Shell execution tool.

use crate::traits::BaseTool;
use myjarvis_core::error::ToolError;
use myjarvis_core::{MyJarvisError, ToolResult, ToolSpec};
use once_cell::sync::Lazy;
use serde_json::Value;
use std::collections::HashMap;
use std::io::Read;
use std::process::{Child, Command, Stdio};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

const DEFAULT_TIMEOUT_SECS: u64 = 30;
const MAX_TIMEOUT_SECS: u64 = 300;
// Keep memory bounded if a command floods stdout/stderr; the rest is drained
// and discarded so the child never blocks on a full pipe.
const MAX_OUTPUT_BYTES: usize = 1024 * 1024;

static SPEC: Lazy<ToolSpec> = Lazy::new(|| ToolSpec {
    name: "shell_exec".into(),
    description: "Execute a shell command and return its output. Commands are stopped after a timeout (default 30s, max 300s).".into(),
    parameters: serde_json::json!({
        "type": "object",
        "properties": {
            "command": { "type": "string", "description": "Shell command to execute" },
            "cwd": { "type": "string", "description": "Working directory (optional)" },
            "timeout": { "type": "integer", "description": "Timeout in seconds (default 30, max 300)" }
        },
        "required": ["command"]
    }),
    category: "system".into(),
    cost_estimate: 0.0,
    latency_estimate: 0.0,
    requires_confirmation: true,
    timeout_seconds: 30.0,
    required_capabilities: vec!["code:execute".into()],
    metadata: HashMap::new(),
});

pub struct ShellExecTool;

/// Commands that walk the whole filesystem root can run for hours and starve
/// the rest of the app. Refuse them and point the caller at a narrower path.
fn scans_filesystem_root(command: &str) -> bool {
    for segment in command.split(['|', ';', '&', '\n']) {
        let tokens: Vec<&str> = segment.split_whitespace().collect();
        let mut i = 0;
        while i < tokens.len()
            && (tokens[i].contains('=')
                || tokens[i] == "sudo"
                || tokens[i] == "env"
                || tokens[i] == "nohup"
                || tokens[i] == "time")
        {
            i += 1;
        }
        if i >= tokens.len() {
            continue;
        }
        let program = tokens[i].rsplit('/').next().unwrap_or(tokens[i]);
        if matches!(
            program,
            "find" | "grep" | "egrep" | "fgrep" | "rg" | "du" | "tree" | "mdfind"
        ) && tokens[i + 1..]
            .iter()
            .any(|t| *t == "/" || *t == "//" || *t == "/*")
        {
            return true;
        }
    }
    false
}

fn spawn_reader<R: Read + Send + 'static>(mut reader: R) -> JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut out = Vec::new();
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if out.len() < MAX_OUTPUT_BYTES {
                        let take = (MAX_OUTPUT_BYTES - out.len()).min(n);
                        out.extend_from_slice(&buf[..take]);
                    }
                }
                Err(_) => break,
            }
        }
        out
    })
}

fn kill_process_tree(child: &mut Child) {
    #[cfg(unix)]
    {
        // The child was spawned in its own process group (process_group(0)),
        // so a negative pid kills the shell and all of its children.
        let pid = child.id() as i32;
        unsafe {
            libc::kill(-pid, libc::SIGKILL);
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

impl BaseTool for ShellExecTool {
    fn tool_id(&self) -> &str {
        "shell_exec"
    }
    fn spec(&self) -> &ToolSpec {
        &SPEC
    }
    fn execute(&self, params: &Value) -> Result<ToolResult, MyJarvisError> {
        let command = params["command"].as_str().unwrap_or("");
        let cwd = params["cwd"].as_str();
        let timeout = params["timeout"]
            .as_u64()
            .unwrap_or(DEFAULT_TIMEOUT_SECS)
            .clamp(1, MAX_TIMEOUT_SECS);

        if scans_filesystem_root(command) {
            return Err(MyJarvisError::Tool(ToolError::Execution(
                "Refused: this command scans the whole filesystem root ('/'). \
                 Give a specific directory instead (for example your home folder \
                 or the project path)."
                    .into(),
            )));
        }

        let mut cmd = if cfg!(target_os = "windows") {
            let mut c = Command::new("cmd");
            c.args(["/C", command]);
            c
        } else {
            let mut c = Command::new("sh");
            c.args(["-c", command]);
            c
        };

        if let Some(dir) = cwd {
            cmd.current_dir(dir);
        }
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                return Ok(ToolResult::failure(
                    "shell_exec",
                    format!("Failed to execute: {e}"),
                ));
            }
        };

        let stdout_reader = child.stdout.take().map(spawn_reader);
        let stderr_reader = child.stderr.take().map(spawn_reader);

        let deadline = Instant::now() + Duration::from_secs(timeout);
        let mut timed_out = false;
        let mut status = None;
        loop {
            match child.try_wait() {
                Ok(Some(s)) => {
                    status = Some(s);
                    break;
                }
                Ok(None) => {
                    if Instant::now() >= deadline {
                        timed_out = true;
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(_) => break,
            }
        }

        if timed_out {
            kill_process_tree(&mut child);
        }

        let stdout_bytes = stdout_reader
            .map(|h| h.join().unwrap_or_default())
            .unwrap_or_default();
        let stderr_bytes = stderr_reader
            .map(|h| h.join().unwrap_or_default())
            .unwrap_or_default();
        let stdout = String::from_utf8_lossy(&stdout_bytes);
        let stderr = String::from_utf8_lossy(&stderr_bytes);

        if timed_out {
            return Err(MyJarvisError::Tool(ToolError::Timeout(
                timeout as f64,
                "shell_exec".into(),
            )));
        }

        let Some(status) = status else {
            return Ok(ToolResult::failure(
                "shell_exec",
                "Failed to execute: process ended unexpectedly".to_string(),
            ));
        };
        let exit_code = status.code().unwrap_or(-1);
        let content = format!(
            "Exit code: {exit_code}\n--- stdout ---\n{stdout}\n--- stderr ---\n{stderr}"
        );

        if status.success() {
            Ok(ToolResult::success("shell_exec", content))
        } else {
            Ok(ToolResult::failure("shell_exec", content))
        }
    }
}
