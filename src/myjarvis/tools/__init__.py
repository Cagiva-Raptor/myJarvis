"""Tools primitive — tool system with ABC interface and built-in tools."""

from __future__ import annotations

from myjarvis.tools._stubs import BaseTool, ToolExecutor, ToolSpec

# Import built-in tools to trigger @ToolRegistry.register() decorators.
# Each is wrapped in try/except so the package loads even before the
# individual tool modules are created.
try:
    import myjarvis.tools.calculator  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.think  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.retrieval  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.llm_tool  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.file_read  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.web_search  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.weather  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.fx_macro  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.code_interpreter  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.code_interpreter_docker  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.repl  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.storage_tools  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.mcp_adapter  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.channel_tools  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.http_request  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.docker_shell_exec  # noqa: F401
    import myjarvis.tools.shell_exec  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.memory_manage  # noqa: F401
except ImportError:
    pass
try:
    import myjarvis.tools.show_3d  # noqa: F401
    import myjarvis.tools.desktop_safe  # noqa: F401
except ImportError:
    pass
try:
    import myjarvis.tools.user_profile_manage  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.skill_manage  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.file_write  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.apply_patch  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.git_tool  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.db_query  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.pdf_tool  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.image_tool  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.audio_tool  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.knowledge_tools  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.text_to_speech  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.digest_collect  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.gmail_mark_read  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.gmail_delete  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.gmail_archive  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.mail_list  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.mail_read  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.scan_chunks  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.knowledge_sql  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.apple_calendar  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.knowledge_search  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.browser  # noqa: F401
    import myjarvis.tools.browser_axtree  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.proactive_tools  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.proxmox_vm  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.desktop_control  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.screen_agent  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.status_report  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.connector_alert  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.tool_creation  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.email_read_attachment  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.model_manage  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.batch_tool  # noqa: F401
except ImportError:
    pass

__all__ = ["BaseTool", "ToolExecutor", "ToolSpec"]

try:
    import myjarvis.tools.secrets  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.notes  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.tools.reminders  # noqa: F401
except ImportError:
    pass
