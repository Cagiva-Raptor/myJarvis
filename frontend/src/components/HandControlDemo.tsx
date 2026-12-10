import { useEffect, useState } from 'react';
import {
  Hand,
  MousePointerClick,
  Move,
  Eye,
  Monitor,
  Camera,
  Sparkles,
  Lightbulb,
  AlertTriangle,
  X,
  Play,
} from 'lucide-react';

function PinchAnimation() {
  return (
    <div
      className="relative h-20 w-full overflow-hidden rounded-lg"
      style={{ background: 'var(--color-bg-tertiary)' }}
    >
      <style>{`
        @keyframes hc-left { 0%,100% { transform: translateX(0); } 50% { transform: translateX(30px); } }
        @keyframes hc-right { 0%,100% { transform: translateX(0); } 50% { transform: translateX(-30px); } }
        @keyframes hc-line { 0%,100% { width: 72px; background: #ef4444; } 35% { background: #f59e0b; } 50% { width: 16px; background: #22c55e; } 65% { background: #f59e0b; } }
        @keyframes hc-ripple { 0%,45% { opacity: 0; transform: scale(0.4); } 50% { opacity: 1; transform: scale(1); } 60%,100% { opacity: 0; transform: scale(1.6); } }
        .hc-left { animation: hc-left 2.4s ease-in-out infinite; }
        .hc-right { animation: hc-right 2.4s ease-in-out infinite; }
        .hc-line { animation: hc-line 2.4s ease-in-out infinite; }
        .hc-ripple { animation: hc-ripple 2.4s ease-in-out infinite; }
      `}</style>
      <div className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2">
        <div className="relative" style={{ width: 120, height: 40 }}>
          <div
            className="hc-left absolute top-1/2 -translate-y-1/2"
            style={{ left: 0, width: 12, height: 12, borderRadius: '50%', background: '#f59e0b', boxShadow: '0 0 8px #f59e0b' }}
          />
          <div
            className="hc-line absolute top-1/2 -translate-y-1/2"
            style={{ left: 16, height: 2, borderRadius: 1 }}
          />
          <div
            className="hc-right absolute top-1/2 -translate-y-1/2"
            style={{ right: 0, width: 12, height: 12, borderRadius: '50%', background: '#f59e0b', boxShadow: '0 0 8px #f59e0b' }}
          />
          <div
            className="hc-ripple absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2"
            style={{ width: 18, height: 18, borderRadius: '50%', border: '2px solid #22c55e' }}
          />
        </div>
      </div>
      <div
        className="absolute bottom-1.5 left-0 right-0 text-center"
        style={{ fontSize: 10, color: 'var(--color-text-tertiary)' }}
      >
        Thumb and index finger pinch: red = far, amber = close, green = click
      </div>
    </div>
  );
}

function Section({ title, icon: Icon, children }: { title: string; icon: any; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <Icon size={15} style={{ color: 'var(--color-accent)' }} />
        <h3 className="text-sm font-semibold" style={{ color: 'var(--color-text)' }}>{title}</h3>
      </div>
      <div className="text-xs leading-relaxed" style={{ color: 'var(--color-text-secondary)' }}>
        {children}
      </div>
    </div>
  );
}

function Bullet({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex gap-2">
      <span style={{ color: 'var(--color-accent)', marginTop: 2 }}>•</span>
      <span>{children}</span>
    </div>
  );
}

export function HandControlDemo() {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = prev;
    };
  }, [open]);

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer"
        style={{
          background: 'var(--color-accent-subtle)',
          color: 'var(--color-accent)',
          border: '1px solid var(--color-border)',
        }}
      >
        <Play size={13} />
        Show demo
      </button>

      {open && (
        <div
          className="fixed inset-0 z-[200] flex items-center justify-center p-4"
          style={{ background: 'rgba(0,0,0,0.55)' }}
          onClick={() => setOpen(false)}
        >
          <div
            className="relative w-full max-w-2xl max-h-[85vh] overflow-y-auto rounded-xl p-6 flex flex-col gap-5"
            style={{
              background: 'var(--color-surface)',
              border: '1px solid var(--color-border)',
              boxShadow: '0 20px 60px rgba(0,0,0,0.4)',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              onClick={() => setOpen(false)}
              aria-label="Close demo"
              className="absolute top-3 right-3 cursor-pointer rounded p-1"
              style={{ color: 'var(--color-text-tertiary)' }}
            >
              <X size={16} />
            </button>

            <div className="flex items-center gap-3 pr-8">
              <div
                className="flex items-center justify-center rounded-lg"
                style={{ width: 36, height: 36, background: 'var(--color-accent-subtle)' }}
              >
                <Hand size={18} style={{ color: 'var(--color-accent)' }} />
              </div>
              <div>
                <h2 className="text-base font-semibold" style={{ color: 'var(--color-text)' }}>
                  Hand control demo
                </h2>
                <p className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>
                  What it does and how to use it
                </p>
              </div>
            </div>

            <Section title="What it is" icon={Sparkles}>
              Jarvis watches your webcam and follows your index finger. You move the pointer by moving
              your hand. All camera frames stay on this Mac. Nothing is sent to a server or to the
              internet. Turn it on with the toggle above.
            </Section>

            <Section title="Gestures" icon={MousePointerClick}>
              <div className="flex flex-col gap-2">
                <Bullet>
                  <strong>Point:</strong> move your index finger. The ring follows your finger.
                </Bullet>
                <Bullet>
                  <strong>Click:</strong> pinch thumb and index finger together, then release. A short
                  pinch counts as a click.
                </Bullet>
                <Bullet>
                  <strong>Drag:</strong> pinch, keep the pinch, and move your hand. Release to drop.
                </Bullet>
                <Bullet>
                  <strong>Scroll:</strong> make a fist (all fingers curled) and move your hand up,
                  down, left or right. The page or the box under your hand scrolls with it.
                </Bullet>
                <Bullet>
                  <strong>Hover:</strong> when you are not pinching, Jarvis still sends pointer moves,
                  so buttons highlight under your finger.
                </Bullet>
              </div>
              <div className="mt-3">
                <PinchAnimation />
              </div>
            </Section>

            <Section title="Two hands" icon={Hand}>
              Jarvis can track up to two hands at once. Each hand gets its own pointer. The larger
              ring is the first hand, the smaller ring is the second. Both hands can click and drag on
              their own. For example: hold an item with one hand and click with the other.
            </Section>

            <Section title="On the screen" icon={Monitor}>
              <div className="flex flex-col gap-2">
                <Bullet>
                  <strong>Hand pipes:</strong> the skeleton (bones and joints) can be drawn on the
                  whole Jarvis screen. Turn it off to show only the pointer dot and save CPU.
                </Bullet>
                <Bullet>
                  <strong>Realistic hand:</strong> in Settings, "Show a realistic hand around the
                  pipes" draws a hand shape around the skeleton, in the same cyan color as the
                  pipes. Turn it on to see a hand instead of only the bones.
                </Bullet>
                <Bullet>
                  <strong>Pointer:</strong> the ring sits above the interface but never blocks a click.
                  Amber means close to a pinch, green means pinching.
                </Bullet>
                <Bullet>
                  <strong>Context Field:</strong> you can click and drag the bubbles in the Context
                  Field with a pinch, just like with a mouse.
                </Bullet>
              </div>
            </Section>

            <Section title="Camera preview" icon={Camera}>
              <div className="flex flex-col gap-2">
                <Bullet>
                  A small box in the bottom-right corner shows the mirrored camera frame and the
                  skeleton.
                </Bullet>
                <Bullet>
                  Use the arrow button to hide or show the preview. Hand control keeps running while
                  it is hidden.
                </Bullet>
                <Bullet>
                  <strong>Own window:</strong> open the preview in a separate window and drag it to a
                  second screen. Jarvis remembers the spot and whether the preview was open.
                </Bullet>
                <Bullet>
                  <strong>Skeleton toggle:</strong> in Settings, "Show the hand skeleton" draws all
                  points and bones in the preview. Off shows only the single pointer point.
                </Bullet>
              </div>
            </Section>

            <Section title="Tips for best results" icon={Lightbulb}>
              <div className="flex flex-col gap-2">
                <Bullet>Good light on your hand and a plain background.</Bullet>
                <Bullet>Keep your hand about 40 to 70 cm from the camera.</Bullet>
                <Bullet>Pinch firmly. A light touch may not register.</Bullet>
                <Bullet>If the pointer jumps, slow down and pinch again.</Bullet>
                <Bullet>Close other apps that use the camera.</Bullet>
              </div>
            </Section>

            <Section title="Troubleshooting" icon={AlertTriangle}>
              <div className="flex flex-col gap-2">
                <Bullet>
                  <strong>Camera blocked:</strong> allow the camera in the browser address bar, then
                  reload the page.
                </Bullet>
                <Bullet>
                  <strong>No camera found:</strong> check that a webcam is connected.
                </Bullet>
                <Bullet>
                  <strong>Pop-up blocked:</strong> allow pop-ups for this site, then open the preview
                  window again.
                </Bullet>
                <Bullet>
                  <strong>Old screen:</strong> press Cmd+Shift+R, or close all Jarvis tabs, to load
                  the latest version.
                </Bullet>
              </div>
            </Section>

            <div
              className="rounded-lg px-3 py-2 text-xs"
              style={{ background: 'var(--color-bg-tertiary)', color: 'var(--color-text-tertiary)' }}
            >
              Tip: you can close this demo with Esc or by clicking outside the box.
            </div>
          </div>
        </div>
      )}
    </>
  );
}
