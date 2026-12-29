import { useRef, useEffect, useMemo, useState, useCallback } from 'react';
import { useNavigate } from 'react-router';
import { MessageBubble } from './MessageBubble';
import { deriveScene3D, Scene3DCanvas } from './Scene3DViewer';
import { JarvisProcessingPanel } from './JarvisProcessingPanel';
import { useAppStore } from '../../lib/store';
import { shouldAutoplayFinishedReply, useTtsStore } from '../../lib/tts';
import { startReplySpeech, type ReplySpeech } from '../../lib/tts-stream';
import { splitReasoning, stripThinkTags } from '../../lib/message-text';
import { Sparkles, Database, MessageSquare, X } from 'lucide-react';
import { listConnectors } from '../../lib/connectors-api';
import { conversationLanguage, type LanguageCode } from '../../lib/language';

/** Language of the current reply: the last request's, else the chat's own. */
function activeLanguage(app: ReturnType<typeof useAppStore.getState>): LanguageCode | null {
  if (app.lastReplyLanguage) return app.lastReplyLanguage;
  const conv = app.conversations.find((c) => c.id === app.activeId);
  return conv ? conversationLanguage(conv.language, conv.messages) : null;
}

function getGreeting(): string {
  const hour = new Date().getHours();
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}

export function ChatArea() {
  const activeId = useAppStore((s) => s.activeId);
  const messages = useAppStore((s) => s.messages);
  const conversations = useAppStore((s) => s.conversations);
  const selectConversation = useAppStore((s) => s.selectConversation);
  const createConversation = useAppStore((s) => s.createConversation);
  const selectedModel = useAppStore((s) => s.selectedModel);
  const scene3d = useAppStore((s) => s.scene3d);
  const scene3dOpen = useAppStore((s) => s.scene3dOpen);
  // A finished tool call must still open the viewer: not only while the reply
  // streams. The derived model also applies edit_3d patches in order.
  const derivedScene = useMemo(() => deriveScene3D(messages), [messages]);
  const appliedSceneKey = useRef<string | null>(null);
  // A 3D model belongs to its conversation. Do not leave the previous model
  // on screen after a switch.
  useEffect(() => {
    appliedSceneKey.current = null;
    useAppStore.getState().setScene3d(null);
  }, [activeId]);
  useEffect(() => {
    if (!derivedScene || derivedScene.key === appliedSceneKey.current) return;
    appliedSceneKey.current = derivedScene.key;
    if (derivedScene.open && derivedScene.scene) {
      useAppStore.getState().setScene3d(derivedScene.scene);
    } else if (!derivedScene.open) {
      useAppStore.getState().setScene3dOpen(false);
    }
  }, [derivedScene]);
  const [summary, setSummary] = useState<string | null>(null);
  const [summarizing, setSummarizing] = useState(false);

  const summarizeChat = useCallback(async () => {
    if (!messages.length || summarizing) return;
    setSummarizing(true);
    setSummary(null);
    try {
      const { apiFetch } = await import('../../lib/api');
      const res = await apiFetch('/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: selectedModel,
          stream: false,
          messages: [
            { role: 'system', content: 'Summarize the conversation above in 3-5 concise bullet points. Focus on decisions, open questions and next steps. Reply in the same language as the conversation.' },
            ...messages.map((m) => ({ role: m.role, content: m.content })),
            { role: 'user', content: 'Please summarize.' },
          ],
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const text = data?.choices?.[0]?.message?.content || '';
      setSummary(text || 'No summary available.');
    } catch (e) {
      setSummary(`Summary failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSummarizing(false);
    }
  }, [messages, selectedModel, summarizing]);
  const [findingReminders, setFindingReminders] = useState(false);

  // Ask the model which follow-up actions this conversation contains, and save
  // them as reminders. Nothing is sent until the user asks for it.
  const findReminders = useCallback(async () => {
    if (!messages.length || findingReminders) return;
    setFindingReminders(true);
    try {
      const [{ apiFetch }, { toast }] = await Promise.all([
        import('../../lib/api'),
        import('sonner'),
      ]);
      const res = await apiFetch('/v1/reminders/extract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversation_id: activeId ?? '',
          messages: messages.map((m) => ({ role: m.role, content: m.content })),
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const count = Number(data?.created ?? 0);
      toast.success(
        count > 0
          ? `${count} reminder${count === 1 ? '' : 's'} saved — see Dashboard.`
          : 'No reminders found in this conversation.',
      );
    } catch (e) {
      const { toast } = await import('sonner');
      toast.error(`Reminder scan failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setFindingReminders(false);
    }
  }, [messages, activeId, findingReminders]);

  const streamState = useAppStore((s) => s.streamState);
  const navigate = useNavigate();
  const listRef = useRef<HTMLDivElement>(null);
  const shouldAutoScroll = useRef(true);
  const wasStreaming = useRef(false);
  const lastScrollTop = useRef(0);
  const isCurrentChatStreaming = streamState.isStreaming && streamState.conversationId === activeId;

  // Autoplay: speak a reply once it is finished, never while it streams -- a
  // partial sentence would be synthesized and then cut off by the next chunk.
  // autoSpokenId fences the message so re-renders cannot repeat it.
  const voiceOutputEnabled = useAppStore((s) => s.settings.voiceOutputEnabled);
  const voiceAutoplay = useAppStore((s) => s.settings.voiceAutoplay);
  const lastInputWasVoice = useAppStore((s) => s.lastInputWasVoice);
  // Probe the backend as soon as voice output is switched on. Without this the
  // first reply could never autoplay: `available` is only set by ensureHealth,
  // which until now ran solely from the per-message read-aloud button -- and
  // that button does not exist until a reply is already on screen.
  useEffect(() => {
    if (!voiceOutputEnabled) return;
    useTtsStore.getState().ensureHealth();
  }, [voiceOutputEnabled]);

  // Speak on the falling edge of a stream -- the moment a reply finishes -- and
  // never merely because a finished reply happens to be on screen. Opening the
  // app or switching conversations would otherwise read stale history aloud,
  // and browsers block that anyway: playback with no preceding user gesture is
  // rejected outright, so the failure would be silent in both senses.
  const streamingConversationRef = useRef<string | null>(null);
  useEffect(() => {
    const last = messages[messages.length - 1];
    const tts = useTtsStore.getState();
    const justFinished = shouldAutoplayFinishedReply(
      streamingConversationRef.current,
      activeId,
      streamState.isStreaming,
      last,
      tts.autoSpokenId,
    );
    streamingConversationRef.current = isCurrentChatStreaming ? activeId : null;

    if (!justFinished) return;
    // Speak only an answer to a spoken question. A typed question stays silent,
    // the same as in the iOS app.
    if (!voiceOutputEnabled || !voiceAutoplay || !lastInputWasVoice) return;

    if (!last || last.role !== 'assistant' || activeId === null) return;

    // Model loading may still be in flight when a fast reply completes. Wait
    // for the probe, then confirm that this is still the active finished reply.
    const completedConversationId = activeId;
    const completedMessageId = last.id;
    void tts.ensureHealth().then(() => {
      const app = useAppStore.getState();
      const currentTts = useTtsStore.getState();
      const currentLast = app.messages[app.messages.length - 1];
      if (app.activeId !== completedConversationId || app.streamState.isStreaming) return;
      // A spoken question is answered aloud, matching the iOS app.
      if (!app.settings.voiceOutputEnabled) return;
      if (!app.settings.voiceAutoplay || !app.lastInputWasVoice) return;
      if (currentLast?.id !== completedMessageId || currentTts.available !== true) return;
      if (currentTts.autoSpokenId === completedMessageId) return;

      const text = stripThinkTags(currentLast.content);
      if (!text) return;
      const language = activeLanguage(app);
      const voiceId = language ? app.settings.voiceIds?.[language] : undefined;
      currentTts.markAutoSpoken(completedMessageId);
      void currentTts.speak(completedMessageId, text, {
        voiceId,
        language: language ?? undefined,
      });
    });
  }, [activeId, messages, streamState.isStreaming, isCurrentChatStreaming, voiceOutputEnabled, voiceAutoplay, lastInputWasVoice]);

  // Incremental speech: while a reply streams, speak it sentence by sentence so
  // the answer is heard before it is complete. The speaker is created lazily
  // (only once audio is really available) and ended on the falling edge of the
  // stream. `end()` fences the message as auto-spoken, so the finished-reply
  // autoplay above cannot start a second voice on top of this one.
  const replySpeech = useRef<ReplySpeech | null>(null);
  useEffect(() => {
    if (!isCurrentChatStreaming) {
      if (replySpeech.current) {
        replySpeech.current.end();
        replySpeech.current = null;
      }
      return;
    }

    const app = useAppStore.getState();
    if (!app.settings.voiceOutputEnabled) return;
    if (!app.settings.voiceAutoplay || !app.lastInputWasVoice) return;

    const text = stripThinkTags(streamState.content);
    if (text.length < 40) return;

    if (!replySpeech.current) {
      const tts = useTtsStore.getState();
      if (tts.available === false) return;
      if (tts.available !== true) {
        void tts.ensureHealth();
        return;
      }
      const last = app.messages[app.messages.length - 1];
      if (!last || last.role !== 'assistant') return;
      const language = activeLanguage(app);
      replySpeech.current = startReplySpeech({
        messageId: last.id,
        voiceId: language ? app.settings.voiceIds?.[language] : undefined,
        language: language ?? undefined,
      });
    }
    replySpeech.current.push(text);
  }, [streamState.content, isCurrentChatStreaming, voiceOutputEnabled, voiceAutoplay, lastInputWasVoice, activeId]);
  const currentStreamContent = isCurrentChatStreaming ? streamState.content : '';

  // Check if any data sources are connected
  const [hasConnectedSources, setHasConnectedSources] = useState<boolean | null>(null);
  const [bannerDismissed, setBannerDismissed] = useState(false);

  useEffect(() => {
    listConnectors()
      .then((list) => setHasConnectedSources(list.some((c) => c.connected)))
      .catch(() => setHasConnectedSources(null));
  }, []);

  useEffect(() => {
    // Sending a message always pins the view to the bottom, even if the
    // user had scrolled up to read earlier messages.
    if (isCurrentChatStreaming && !wasStreaming.current) {
      shouldAutoScroll.current = true;
    }
    wasStreaming.current = isCurrentChatStreaming;
    if (shouldAutoScroll.current && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [messages, currentStreamContent, isCurrentChatStreaming]);

  const handleScroll = () => {
    if (!listRef.current) return;
    const { scrollTop, scrollHeight, clientHeight } = listRef.current;
    const distance = scrollHeight - scrollTop - clientHeight;
    const scrolledUp = scrollTop < lastScrollTop.current;
    lastScrollTop.current = scrollTop;
    if (scrolledUp && distance >= 1) {
      // Any upward scroll away from the bottom stops autoscroll immediately,
      // so streaming content never fights the user (no jitter). Sub-1px
      // upward movement (elastic bounce settling at the bottom) is ignored.
      shouldAutoScroll.current = false;
    } else if (!scrolledUp) {
      // Re-engage when scrolled back to the bottom. < 2 rather than < 1:
      // at fractional zoom levels the at-bottom residual can reach 1px,
      // which would otherwise leave autoscroll permanently disengaged.
      shouldAutoScroll.current = distance < 2;
    }
  };

  // The Context Field can jump to the message behind an entity node.
  useEffect(() => {
    const focusMessage = (event: Event) => {
      const messageId = (event as CustomEvent<string>).detail;
      if (!messageId || !listRef.current) return;
      const target = listRef.current.querySelector<HTMLElement>(
        `[data-message-id="${messageId.replace(/"/g, '\\"')}"]`,
      );
      if (!target) return;
      shouldAutoScroll.current = false;
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      target.classList.remove('context-focus');
      // Force a reflow so re-selecting the same message replays the pulse.
      void target.offsetWidth;
      target.classList.add('context-focus');
      window.setTimeout(() => target.classList.remove('context-focus'), 2400);
    };
    window.addEventListener('myjarvis-focus-message', focusMessage);
    return () => window.removeEventListener('myjarvis-focus-message', focusMessage);
  }, []);

  const isEmpty = messages.length === 0 && !isCurrentChatStreaming;

  return (
    <div className="flex flex-col h-full">
      {/* Data sources banner */}
      {hasConnectedSources === false && !bannerDismissed && (
        <div
          className="mx-4 mb-2 flex items-center gap-3 px-4 py-3 rounded-lg text-sm shrink-0"
          style={{
            background: 'var(--color-accent-subtle)',
            border: '1px solid var(--color-border)',
          }}
        >
          <Database size={16} style={{ color: 'var(--color-accent)', flexShrink: 0 }} />
          <span style={{ color: 'var(--color-text-secondary)', flex: 1 }}>
            Connect your data sources (Gmail, iMessage, Slack, etc.) to get personalized answers.
          </span>
          <button
            onClick={() => navigate('/data-sources')}
            className="px-3 py-1 rounded text-xs font-medium cursor-pointer"
            style={{ background: 'var(--color-accent)', color: 'var(--color-on-accent)', border: 'none' }}
          >
            Connect
          </button>
          <button
            onClick={() => setBannerDismissed(true)}
            className="p-1 rounded cursor-pointer"
            style={{ color: 'var(--color-text-tertiary)', background: 'transparent', border: 'none' }}
          >
            <X size={14} />
          </button>
        </div>
      )}
      {messages.length > 0 && (
        <div className="flex items-center justify-end gap-2 px-4 py-1 shrink-0">
          <button
            onClick={summarizeChat}
            disabled={summarizing}
            className="text-xs px-2 py-1 rounded cursor-pointer"
            style={{
              color: 'var(--color-text-tertiary)',
              background: 'transparent',
              border: '1px solid var(--color-border)',
              fontFamily: 'var(--font-hud)',
              fontSize: 10,
              opacity: summarizing ? 0.5 : 1,
            }}
          >
            {summarizing ? 'Summarizing…' : 'Summarize chat'}
          </button>
          <button
            onClick={() => void findReminders()}
            disabled={findingReminders}
            className="text-xs px-2 py-1 rounded cursor-pointer ml-2"
            style={{
              color: 'var(--color-text-tertiary)',
              background: 'transparent',
              border: '1px solid var(--color-border)',
              fontFamily: 'var(--font-hud)',
              fontSize: 10,
              opacity: findingReminders ? 0.5 : 1,
            }}
          >
            {findingReminders ? 'Scanning…' : 'Find reminders'}
          </button>
        </div>
      )}
      {summary && (
        <div
          className="mx-4 mb-2 p-3 rounded text-sm shrink-0"
          style={{
            background: 'color-mix(in srgb, var(--color-accent) 6%, transparent)',
            border: '1px solid var(--color-border)',
            color: 'var(--color-text-secondary)',
            whiteSpace: 'pre-wrap',
            fontSize: 12,
          }}
        >
          <div className="flex items-center justify-between mb-1">
            <span style={{ fontFamily: 'var(--font-hud)', fontSize: 10, color: 'var(--color-accent)' }}>SUMMARY</span>
            <button onClick={() => setSummary(null)} className="text-xs cursor-pointer" style={{ color: 'var(--color-text-tertiary)', background: 'transparent', border: 'none' }}>×</button>
          </div>
          {summary}
        </div>
      )}
      <div
        ref={listRef}
        onScroll={handleScroll}
        className="relative flex-1 overflow-y-auto"
      >
        {isEmpty ? (
          <div className="flex flex-col items-center justify-center h-full px-4">
            <div
              data-hud-anchor="empty-chat"
              className="mt-5"
              style={{
                fontFamily: 'var(--font-hud)',
                fontSize: 11,
                letterSpacing: '0.26em',
                color: 'color-mix(in srgb, var(--color-accent) 85%, transparent)',
                textShadow: '0 0 12px var(--color-accent-glow)',
              }}
            >
              {isCurrentChatStreaming ? 'LISTENING' : 'AWAITING INSTRUCTION'}
            </div>
            <p
              className="text-center max-w-sm mt-2 mb-6"
              style={{
                color: 'var(--color-text-secondary)',
                fontSize: 12,
                fontFamily: 'var(--font-hud)',
              }}
            >
              {getGreeting()}. Ask anything — your AI runs locally.
            </p>

            {/* Resume last conversation (handoff across devices) */}
            {conversations.length > 0 && (
              <div className="flex flex-col items-center gap-2 mb-6 w-full max-w-sm">
                <button
                  onClick={() => {
                    const latest = [...conversations].sort((a, b) => b.updatedAt - a.updatedAt)[0];
                    if (latest) selectConversation(latest.id);
                  }}
                  className="flex items-center gap-3 w-full px-4 py-3 rounded-lg text-sm cursor-pointer transition-colors"
                  style={{
                    background: 'color-mix(in srgb, var(--color-accent) 10%, transparent)',
                    border: '1px solid color-mix(in srgb, var(--color-accent) 45%, transparent)',
                    borderRadius: 2,
                    color: 'var(--color-text)',
                    fontFamily: 'var(--font-hud)',
                    fontSize: 11,
                  }}
                  onMouseEnter={(e) => (e.currentTarget.style.borderColor = 'var(--color-accent)')}
                  onMouseLeave={(e) => (e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--color-accent) 45%, transparent)')}
                >
                  <MessageSquare size={14} style={{ color: 'var(--color-accent)', flexShrink: 0 }} />
                  <span className="flex-1 text-left truncate">
                    Continue: {[...conversations].sort((a, b) => b.updatedAt - a.updatedAt)[0]?.title || 'last chat'}
                  </span>
                  <span style={{ color: 'var(--color-text-tertiary)', fontSize: 10 }}>→</span>
                </button>
                <button
                  onClick={() => createConversation()}
                  className="text-xs cursor-pointer"
                  style={{ color: 'var(--color-text-tertiary)', background: 'transparent', border: 'none', fontFamily: 'var(--font-hud)' }}
                >
                  or start a new chat
                </button>
              </div>
            )}

            {/* Quick actions (morning briefing, etc.) */}
            <div className="flex flex-wrap gap-2 justify-center max-w-md mb-4">
              {[
                { label: 'Morning briefing', prompt: 'Give me my morning briefing: unread mail summary, Proxmox health, and today\'s agenda.' },
                { label: 'Check mail', prompt: 'Check my mail and summarize what needs a reply.' },
                { label: 'Check Proxmox', prompt: 'Check Proxmox status and report any offline nodes.' },
              ].map((a) => (
                <button
                  key={a.label}
                  onClick={() => {
                    window.dispatchEvent(new CustomEvent('myjarvis-quick-send', { detail: a.prompt }));
                  }}
                  className="px-3 py-1.5 rounded text-xs cursor-pointer"
                  style={{
                    background: 'color-mix(in srgb, var(--color-accent) 6%, transparent)',
                    border: '1px solid color-mix(in srgb, var(--color-accent) 25%, transparent)',
                    borderRadius: 2,
                    color: 'var(--color-text-secondary)',
                    fontFamily: 'var(--font-hud)',
                    fontSize: 10,
                  }}
                >
                  {a.label}
                </button>
              ))}
            </div>

            {/* Quick action hints */}
            <div className="flex gap-3">
              <button
                onClick={() => navigate('/data-sources')}
                className="flex items-center gap-2 px-4 py-2.5 rounded-lg text-xs cursor-pointer transition-colors"
                style={{
                  background: 'color-mix(in srgb, var(--color-accent) 6%, transparent)',
                  border: '1px solid color-mix(in srgb, var(--color-accent) 35%, transparent)',
                  borderRadius: 2,
                  color: 'var(--color-text-secondary)',
                  fontFamily: 'var(--font-hud)',
                  fontSize: 11,
                }}
                onMouseEnter={(e) => (e.currentTarget.style.borderColor = 'var(--color-accent)')}
                onMouseLeave={(e) => (e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--color-accent) 35%, transparent)')}
              >
                <Database size={14} style={{ color: 'var(--color-accent)' }} />
                Connect Data Sources
              </button>
              <button
                onClick={() => { navigate('/data-sources'); setTimeout(() => window.dispatchEvent(new CustomEvent('switch-tab', { detail: 'messaging' })), 100); }}
                className="flex items-center gap-2 px-4 py-2.5 rounded-lg text-xs cursor-pointer transition-colors"
                style={{
                  background: 'color-mix(in srgb, var(--color-accent) 6%, transparent)',
                  border: '1px solid color-mix(in srgb, var(--color-accent) 35%, transparent)',
                  borderRadius: 2,
                  color: 'var(--color-text-secondary)',
                  fontFamily: 'var(--font-hud)',
                  fontSize: 11,
                }}
                onMouseEnter={(e) => (e.currentTarget.style.borderColor = 'var(--color-accent)')}
                onMouseLeave={(e) => (e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--color-accent) 35%, transparent)')}
              >
                <MessageSquare size={14} style={{ color: 'var(--color-accent)' }} />
                Set Up Messaging Channels
              </button>
            </div>
          </div>
        ) : (
          <div className="max-w-[var(--chat-max-width)] mx-auto px-4 py-6">
            {messages.map((msg, i) => {
              const isLastAssistant =
                i === messages.length - 1 && msg.role === 'assistant';
              return (
                <MessageBubble
                  key={msg.id}
                  message={msg}
                  isLive={isLastAssistant && isCurrentChatStreaming}
                />
              );
            })}
            {(() => {
              if (!isCurrentChatStreaming || splitReasoning(streamState.content).answer !== '') return null;
              // For research messages the ResearchTimeline handles its own
              // pre-content loading state — suppress the generic dots.
              const last = messages[messages.length - 1];
              if (last?.role === 'assistant' && last.isResearch) return null;
              return (
                <div className="flex justify-start mb-4">
                  <JarvisProcessingPanel
                    phase={streamState.phase}
                    agent={streamState.agent}
                    model={streamState.activeModel}
                    reason={streamState.agentReason}
                    reasoning={splitReasoning(streamState.content).reasoning}
                    onStop={() => window.dispatchEvent(new Event('myjarvis-stop-stream'))}
                  />
                </div>
              );
            })()}
          </div>
        )}
      </div>
      {scene3dOpen && scene3d && (
        <div className="fixed inset-0 z-0">
          <Scene3DCanvas source={scene3d.source} />
        </div>
      )}
    </div>
  );
}
