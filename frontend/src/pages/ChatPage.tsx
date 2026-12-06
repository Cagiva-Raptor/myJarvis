import { ChatArea } from '../components/Chat/ChatArea';
import { HudHeader } from '../components/Chat/HudHeader';

export function ChatPage() {
  return (
    <div className="flex flex-col h-full overflow-hidden">
      <HudHeader />
      <div className="flex-1 min-h-0">
        <ChatArea />
      </div>
    </div>
  );
}
