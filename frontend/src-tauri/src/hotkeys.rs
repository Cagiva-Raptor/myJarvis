//! Global keyboard hooks for macOS.
//!
//! A listen-only event tap sees keys pressed in any app without swallowing them,
//! so Esc keeps working everywhere. It needs the Input Monitoring permission.
//!
//! - Esc pressed twice within one second stops desktop control (backend route).
//! - The push-to-talk shortcut (default Ctrl+Space) emits `voice-hotkey` with
//!   `down` on press and `up` on release, so the frontend can record while held.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter};

const JARVIS_API: &str = "http://127.0.0.1:8000/v1/desktop/stop";
const ESC_DOUBLE_TAP: Duration = Duration::from_secs(1);
const KEY_ESCAPE: i64 = 53;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Hotkey {
    pub ctrl: bool,
    pub shift: bool,
    pub alt: bool,
    pub cmd: bool,
    pub keycode: i64,
}

static HOTKEY: Mutex<Option<Hotkey>> = Mutex::new(None);
static PTT_HELD: AtomicBool = AtomicBool::new(false);
static APP: OnceLock<AppHandle> = OnceLock::new();
static LAST_ESC: Mutex<Option<Instant>> = Mutex::new(None);

fn letter_keycode(c: char) -> Option<i64> {
    // ANSI virtual keycodes for a-z, as used by the macOS event system.
    let codes = [
        (0, 'a'), (11, 'b'), (8, 'c'), (2, 'd'), (14, 'e'), (3, 'f'), (5, 'g'),
        (4, 'h'), (34, 'i'), (38, 'j'), (40, 'k'), (37, 'l'), (46, 'm'), (45, 'n'),
        (31, 'o'), (35, 'p'), (12, 'q'), (15, 'r'), (1, 's'), (17, 't'), (32, 'u'),
        (9, 'v'), (13, 'w'), (7, 'x'), (16, 'y'), (6, 'z'),
    ];
    codes.iter().find(|(_, l)| *l == c).map(|(code, _)| *code)
}

/// Parses specs such as `ctrl+space`, `cmd+shift+k`.
pub fn parse(spec: &str) -> Result<Hotkey, String> {
    let mut hk = Hotkey { ctrl: false, shift: false, alt: false, cmd: false, keycode: -1 };
    for part in spec.split('+').map(|p| p.trim().to_ascii_lowercase()) {
        match part.as_str() {
            "ctrl" | "control" => hk.ctrl = true,
            "shift" => hk.shift = true,
            "alt" | "option" | "opt" => hk.alt = true,
            "cmd" | "command" | "meta" => hk.cmd = true,
            "space" => hk.keycode = 49,
            p if p.len() == 1 => {
                let c = p.chars().next().unwrap_or(' ');
                hk.keycode = letter_keycode(c).ok_or_else(|| format!("unsupported key: {p}"))?;
            }
            "" => {}
            other => return Err(format!("unknown part: {other}")),
        }
    }
    if hk.keycode < 0 {
        return Err("no key given, e.g. ctrl+space".into());
    }
    if !(hk.ctrl || hk.shift || hk.alt || hk.cmd) {
        return Err("use at least one modifier, e.g. ctrl+space".into());
    }
    Ok(hk)
}

pub fn set_hotkey(spec: &str) -> Result<(), String> {
    let hk = parse(spec)?;
    *HOTKEY.lock().map_err(|e| e.to_string())? = Some(hk);
    Ok(())
}

fn current_hotkey() -> Hotkey {
    HOTKEY
        .lock()
        .ok()
        .and_then(|g| *g)
        .unwrap_or(Hotkey { ctrl: true, shift: false, alt: false, cmd: false, keycode: 49 })
}

fn modifiers_match(hk: &Hotkey, flags: core_graphics::event::CGEventFlags) -> bool {
    use core_graphics::event::CGEventFlags as F;
    let has = |f: F| flags.contains(f);
    (!hk.ctrl || has(F::CGEventFlagControl))
        && (!hk.shift || has(F::CGEventFlagShift))
        && (!hk.alt || has(F::CGEventFlagAlternate))
        && (!hk.cmd || has(F::CGEventFlagCommand))
}

fn emit_ptt(state: &str) {
    if let Some(app) = APP.get() {
        let _ = app.emit("voice-hotkey", state.to_string());
    }
}

fn stop_desktop() {
    tauri::async_runtime::spawn(async {
        let _ = reqwest::Client::new()
            .post(JARVIS_API)
            .json(&serde_json::json!({ "active": true }))
            .send()
            .await;
    });
}

/// Starts the listener on its own thread. Logs a warning and returns when the
/// Input Monitoring permission is missing.
pub fn start(app: AppHandle) {
    let _ = APP.set(app);
    std::thread::spawn(|| {
        use core_graphics::event::{
            CGEventTapLocation, CGEventTapOptions, CGEventTapPlacement, CGEventType, EventField,
        };
        use core_foundation::runloop::CFRunLoop;

        let events = vec![CGEventType::KeyDown, CGEventType::KeyUp, CGEventType::FlagsChanged];
        let result = core_graphics::event::CGEventTap::with_enabled(
            CGEventTapLocation::Session,
            CGEventTapPlacement::HeadInsertEventTap,
            CGEventTapOptions::ListenOnly,
            events,
            move |_proxy, kind, event| {
                let code = event.get_integer_value_field(EventField::KEYBOARD_EVENT_KEYCODE);
                let hk = current_hotkey();
                let flags = event.get_flags();
                match kind {
                    CGEventType::KeyDown => {
                        let repeat = event.get_integer_value_field(EventField::KEYBOARD_EVENT_AUTOREPEAT) != 0;
                        if code == KEY_ESCAPE && !repeat {
                            let now = Instant::now();
                            if let Ok(mut last) = LAST_ESC.lock() {
                                match *last {
                                    Some(prev) if now.duration_since(prev) <= ESC_DOUBLE_TAP => {
                                        *last = None;
                                        stop_desktop();
                                    }
                                    _ => *last = Some(now),
                                }
                            }
                        }
                        if code == hk.keycode && !repeat && modifiers_match(&hk, flags)
                            && !PTT_HELD.swap(true, Ordering::SeqCst)
                        {
                            emit_ptt("down");
                        }
                    }
                    CGEventType::KeyUp => {
                        if code == hk.keycode && PTT_HELD.swap(false, Ordering::SeqCst) {
                            emit_ptt("up");
                        }
                    }
                    CGEventType::FlagsChanged => {
                        // Releasing a required modifier ends a held push-to-talk.
                        if PTT_HELD.load(Ordering::SeqCst) && !modifiers_match(&hk, flags)
                            && PTT_HELD.swap(false, Ordering::SeqCst)
                        {
                            emit_ptt("up");
                        }
                    }
                    _ => {}
                }
                core_graphics::event::CallbackResult::Keep
            },
            || CFRunLoop::run_current(),
        );
        if result.is_err() {
            eprintln!(
                "Warning: global keys unavailable. Allow Input Monitoring for Jarvis \
                 in System Settings > Privacy & Security."
            );
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_default() {
        let hk = parse("ctrl+space").unwrap();
        assert!(hk.ctrl && !hk.shift && hk.keycode == 49);
    }

    #[test]
    fn rejects_missing_modifier_or_key() {
        assert!(parse("space").is_err());
        assert!(parse("ctrl").is_err());
        assert!(parse("ctrl+zz").is_err());
    }
}
