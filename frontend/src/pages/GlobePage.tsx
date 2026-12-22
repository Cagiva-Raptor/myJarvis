import { useEffect, useRef } from 'react';

export default function GlobePage() {
  const iframeRef = useRef<HTMLIFrameElement>(null);

  return (
    <div style={{ width: '100%', height: '100%', margin: 0, padding: 0, overflow: 'hidden' }}>
      <iframe
        ref={iframeRef}
        src="/globe/index.html"
        style={{ width: '100%', height: '100%', border: 'none' }}
        title="God's Eye View Globe"
        allow="geolocation; microphone; camera"
      />
    </div>
  );
}
