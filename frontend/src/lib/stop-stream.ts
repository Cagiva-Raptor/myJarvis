export const STOP_STREAM_EVENT = 'myjarvis-stop-stream';

/** Ask the active InputArea to stop the running prompt (same as Stop/Esc). */
export function requestStopStream(): void {
  window.dispatchEvent(new Event(STOP_STREAM_EVENT));
}
