import { useNavigate } from 'react-router';
import { BarChart3, Cpu, Plus, Search, Settings } from 'lucide-react';
import { useAppStore } from '../../lib/store';
import { HudChip, HudWaveform } from '../HudChrome';

/**
 * Always-visible top bar, mirroring the iOS app's header: wordmark, live
 * waveform + link status on the right, and a row of HUD chips underneath.
 * Keeping it mounted (instead of only showing the reactor on an empty chat)
 * is what makes the HUD stay in view while you talk to Jarvis.
 */
export function HudHeader() {
  const navigate = useNavigate();
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const selectedModel = useAppStore((s) => s.selectedModel);
  const serverInfo = useAppStore((s) => s.serverInfo);
  const streamState = useAppStore((s) => s.streamState);
  const deepResearch = useAppStore((s) => s.deepResearch);
  const setDeepResearch = useAppStore((s) => s.setDeepResearch);
  const setCommandPaletteOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const createConversation = useAppStore((s) => s.createConversation);
  const lastReplyLanguage = useAppStore((s) => s.lastReplyLanguage);
  const messages = useAppStore((s) => s.messages);

  const busy = streamState.isStreaming;
  const online = Boolean(serverInfo);
  const statusColor = online ? 'var(--color-accent)' : 'var(--color-error)';
  const statusText = busy ? 'PROCESSING' : online ? 'ONLINE' : 'OFFLINE';
  const modelLabel = (selectedModel || serverInfo?.model || 'NO MODEL').toUpperCase();

  const handleNewChat = () => {
    if (messages.length > 0) createConversation(selectedModel);
    navigate('/');
  };

  return (
    <div className="shrink-0 pt-3" style={{ paddingLeft: sidebarOpen ? 16 : 80, paddingRight: 72 }}>
      <div className="flex items-center gap-4">
        <div className="min-w-0">
          <div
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
          <HudWaveform active={busy} bars={5} height={16} color={statusColor} />
          <div className="text-right">
            <div
              className="flex items-center justify-end gap-1.5"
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
              className="truncate max-w-[140px]"
              style={{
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
