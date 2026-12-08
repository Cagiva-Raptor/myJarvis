import { useEffect, useState } from 'react';
import { ChatArea } from '../components/Chat/ChatArea';
import { ContextField } from '../components/Chat/ContextField';
import { HudHeader } from '../components/Chat/HudHeader';

const WIDE_QUERY = '(min-width: 1280px)';

/**
 * The Context Field is a desktop surface: it needs a wide viewport to sit
 * beside the transcript, so it is only mounted at >=1280px. Phones, the iOS
 * app and narrow browser windows keep the plain chat layout.
 */
function useWideViewport(): boolean {
  const [wide, setWide] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(WIDE_QUERY).matches,
  );

  useEffect(() => {
    const query = window.matchMedia(WIDE_QUERY);
    const update = () => setWide(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  return wide;
}

export function ChatPage() {
  const wide = useWideViewport();

  return (
    <div className="flex flex-col h-full overflow-hidden">
      <HudHeader />
      <div className="flex-1 min-h-0 flex">
        <div className="flex-1 min-w-0 min-h-0">
          <ChatArea />
        </div>
        {wide && <ContextField />}
      </div>
    </div>
  );
}
