import { useRef } from 'react';
import { getBase, isTauri } from '../lib/api';

export default function GlobePage() {
  const iframeRef = useRef<HTMLIFrameElement>(null);

  // In the browser the Globe is served from the same origin as this page.
  // The Tauri desktop app is served from the tauri:// protocol, where relative
  // /globe and /api requests do not reach the backend. Load the Globe from the
  // backend there so its assets and API calls work.
  const src = isTauri()
    ? `${getBase().replace(/\/+$/, '')}/globe/index.html`
    : '/globe/index.html';

  return (
    <div style={{ width: '100%', height: '100%', margin: 0, padding: 0, overflow: 'hidden' }}>
      <iframe
        ref={iframeRef}
        src={src}
        style={{ width: '100%', height: '100%', border: 'none' }}
        title="God's Eye View Globe"
        allow="geolocation; microphone; camera"
      />
    </div>
  );
}
