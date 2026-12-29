import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router';
import { BarChart3, Cpu, Download, Plus, Search, Settings } from 'lucide-react';
import { useAppStore } from '../../lib/store';
import { downloadSessionExport } from '../../lib/session-export';
import { BUILD_VERSION } from '../../lib/buildVersion';
import { HudChip, HudWaveform } from '../HudChrome';
import { agentColor, agentLabel, classifyAgent } from '../../lib/chat-telemetry';

/**
 * Always-visible top bar, mirroring the iOS app's header: wordmark, live
 * waveform + link status on the right, and a row of HUD chips underneath.
 * Keeping it mounted (instead of only showing the reactor on an empty chat)
 * is what makes the HUD stay in view while you talk to Jarvis.
 */
export function HudHeader() {
  const navigate = useNavigate();
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  // When the menu floats over the page it does not take room from the header.
  const sidebarOverlay = useAppStore((s) => s.settings.sidebarOverlay ?? false);
  const selectedModel = useAppStore((s) => s.selectedModel);
  const serverInfo = useAppStore((s) => s.serverInfo);
  const streamState = useAppStore((s) => s.streamState);
  const deepResearch = useAppStore((s) => s.deepResearch);
  const setDeepResearch = useAppStore((s) => s.setDeepResearch);
  const setCommandPaletteOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const createConversation = useAppStore((s) => s.createConversation);
  const lastReplyLanguage = useAppStore((s) => s.lastReplyLanguage);
  const lastInputWasVoice = useAppStore((s) => s.lastInputWasVoice);
  const messages = useAppStore((s) => s.messages);
  const activeId = useAppStore((s) => s.activeId);
  const conversations = useAppStore((s) => s.conversations);
  // The expanded Context Field starts under this bar. Publish the real height
  // so the panel can never cover the camera and approval buttons, also when
  // the chips wrap on a narrow window.
  const headerRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    const publish = () => {
      // Use the viewport position, not the height: the page has a small top
      // inset, so the bar's bottom edge is the line the panel must start at.
      const bottom = Math.max(0, Math.ceil(el.getBoundingClientRect().bottom));
      document.documentElement.style.setProperty('--hud-header-height', `${bottom}px`);
    };
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const busy = streamState.isStreaming;
  const online = Boolean(serverInfo);
  const busyKind =
    streamState.agent ??
    classifyAgent({ engine: serverInfo?.engine, model: streamState.activeModel || selectedModel });
  const busyColor = busy && busyKind ? agentColor(busyKind) : null;
  const statusColor = busyColor ?? (online ? 'var(--color-accent)' : 'var(--color-error)');
  const statusText = busy
    ? busyKind === 'guardian'
      ? 'GUARDIAN ACTIVE'
      : busyKind === 'cloud'
        ? 'CLOUD ACTIVE'
        : 'PROCESSING'
    : online
      ? 'ONLINE'
      : 'OFFLINE';
  const modelLabel = (
    (busy ? streamState.activeModel : null) ||
    selectedModel ||
    serverInfo?.model ||
    'NO MODEL'
  ).toUpperCase();

  const handleNewChat = () => {
    if (messages.length > 0) createConversation(selectedModel);
    navigate('/');
  };

  // Download the whole session as JSON so a bad answer can be inspected
  // offline: messages, tool calls, usage, telemetry and client details.
  const handleExport = () => {
    const active = activeId
      ? conversations.find((c) => c.id === activeId) ?? null
      : null;
    downloadSessionExport({
      conversationId: activeId,
      title: active?.title || 'Untitled session',
      model: active?.model || selectedModel || serverInfo?.model || '',
      messages,
      conversation: active,
      serverInfo,
      selectedModel,
      deepResearch,
      lastReplyLanguage,
      lastInputWasVoice,
      streamState,
    });
  };

  return (
    <div
      ref={headerRef}
      className="shrink-0 pt-3"
      style={{
        paddingLeft: sidebarOpen && !sidebarOverlay ? 16 : 80,
        // The camera and approval buttons sit at the top right (about 82px
        // wide). This padding keeps the status text clear of them.
        paddingRight: 100,
      }}
    >
      <div className="flex items-center gap-4">
        <div className="min-w-0">
          <div className="flex items-baseline gap-2 min-w-0">
            <span
              className="leading-none"
              style={{
                fontFamily: 'var(--font-display)',
                fontWeight: 600,
                fontSize: 21,
                letterSpacing: '0.16em',
                color: 'var(--color-accent)',
                textShadow: '0 0 12px var(--color-accent-glow)',
              }}
            >
              J.A.R.V.I.S.
            </span>
            <span
              className="truncate"
              title={`Build ${BUILD_VERSION}`}
              style={{
                fontFamily: 'var(--font-hud)',
                fontSize: 9,
                letterSpacing: '0.12em',
                color: 'color-mix(in srgb, var(--color-accent) 55%, transparent)',
              }}
            >
              {BUILD_VERSION}
            </span>
          </div>
          <div
            className="mt-1 truncate"
            style={{
              fontFamily: 'var(--font-hud)',
              fontSize: 8,
              letterSpacing: '0.22em',
              color: 'color-mix(in srgb, var(--color-accent) 45%, transparent)',
            }}
          >
            JUST A RATHER VERY INTELLIGENT SYSTEM
          </div>
        </div>

        <div className="ml-auto flex items-center gap-3 shrink-0">
          {busy && busyKind && (
            <span
              className="font-mono text-[9px] px-2 py-0.5 rounded border whitespace-nowrap"
              style={{ color: agentColor(busyKind), borderColor: agentColor(busyKind) }}
              title={streamState.agentReason || agentLabel(busyKind)}
            >
              {agentLabel(busyKind)}
              {streamState.activeModel ? ` · ${streamState.activeModel}` : ''}
            </span>
          )}
          <HudWaveform active={busy} bars={5} height={16} color={statusColor} />
          <div className="text-right">
            <div
              className="flex items-center gap-1.5 justify-end"
              style={{
                fontFamily: 'var(--font-hud)',
                fontSize: 9,
                letterSpacing: '0.2em',
                color: statusColor,
              }}
            >
              <span
                className={online ? 'hud-heartbeat' : undefined}
                style={{
                  width: 5,
                  height: 5,
                  borderRadius: '50%',
                  background: statusColor,
                  display: 'inline-block',
                }}
              />
              {statusText}
            </div>
            <div
              className="truncate"
              style={{
                maxWidth: 140,
                fontFamily: 'var(--font-hud)',
                fontSize: 8,
                letterSpacing: '0.08em',
                color: 'color-mix(in srgb, var(--color-accent) 40%, transparent)',
              }}
              title={modelLabel}
            >
              {(lastReplyLanguage ?? 'nl').toUpperCase()} · {modelLabel}
            </div>
          </div>
        </div>
      </div>

      <div className="mt-2.5 flex items-center gap-1.5 flex-wrap">
        <HudChip
          label="DEEP RESEARCH"
          icon={<Search size={9} />}
          active={deepResearch}
          disabled={busy}
          onClick={() => setDeepResearch(!deepResearch)}
        />
        <HudChip
          label={selectedModel ? 'MODEL' : 'KIES MODEL'}
          icon={<Cpu size={9} />}
          onClick={() => setCommandPaletteOpen(true)}
          title="Change model (⌘K)"
        />
        <span className="flex-1" />
        <HudChip
          label="EXPORT"
          icon={<Download size={9} />}
          onClick={handleExport}
          disabled={messages.length === 0}
          title="Export this session as JSON for debugging"
        />
        <HudChip label="NIEUW" icon={<Plus size={9} />} onClick={handleNewChat} title="New chat" />
        <HudChip
          label="DASHBOARD"
          icon={<BarChart3 size={9} />}
          onClick={() => navigate('/dashboard')}
          title="Dashboard"
        />
        <HudChip
          label="CONFIG"
          icon={<Settings size={9} />}
          onClick={() => navigate('/settings')}
          title="Settings"
        />
      </div>

      <div className="hud-divider mt-3" />
    </div>
  );
}
