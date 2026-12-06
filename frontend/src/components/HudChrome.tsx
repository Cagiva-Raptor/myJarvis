import type { CSSProperties, ReactNode } from 'react';

/**
 * Small HUD building blocks shared by the chat surface. They mirror the
 * SwiftUI HUDTheme (corner brackets, thin cyan bars, waveforms) so the browser
 * build keeps the same look as the iOS app after the first message.
 */

interface HudFrameProps {
  accent?: string;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}

/** A panel with the four L-shaped corner brackets from the app. */
export function HudFrame({
  accent = 'var(--color-accent)',
  className = '',
  style,
  children,
}: HudFrameProps) {
  return (
    <div
      className={`hud-frame ${className}`}
      style={{ ...style, '--hud-accent': accent } as CSSProperties}
    >
      {children}
    </div>
  );
}

interface HudWaveformProps {
  active?: boolean;
  bars?: number;
  height?: number;
  color?: string;
  className?: string;
}

/** Animated level bars — idle bars breathe slowly instead of going flat. */
export function HudWaveform({
  active = false,
  bars = 5,
  height = 16,
  color = 'var(--color-accent)',
  className = '',
}: HudWaveformProps) {
  return (
    <span
      aria-hidden="true"
      className={`hud-wave ${className}`}
      data-idle={active ? 'false' : 'true'}
      style={{ height, color }}
    >
      {Array.from({ length: bars }).map((_, i) => (
        <span
          key={i}
          style={{
            animationDelay: `${i * 120}ms`,
            animationDuration: active ? '1.05s' : '2.8s',
          }}
        />
      ))}
    </span>
  );
}

/** A labelled HUD chip (sensor/action pills in the app header). */
interface HudChipProps {
  label: string;
  icon?: ReactNode;
  active?: boolean;
  title?: string;
  onClick?: () => void;
  disabled?: boolean;
}

export function HudChip({
  label,
  icon,
  active = false,
  title,
  onClick,
  disabled = false,
}: HudChipProps) {
  const accent = active ? 'var(--color-accent)' : 'var(--color-text-tertiary)';
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title ?? label}
      aria-pressed={onClick ? active : undefined}
      className="inline-flex items-center gap-1.5 px-2 py-1 transition-colors cursor-pointer disabled:cursor-default disabled:opacity-40"
      style={{
        fontFamily: 'var(--font-hud)',
        fontSize: 9,
        letterSpacing: '0.14em',
        color: accent,
        background: active
          ? 'color-mix(in srgb, var(--color-accent) 12%, transparent)'
          : 'transparent',
        border: `1px solid ${active ? 'color-mix(in srgb, var(--color-accent) 55%, transparent)' : 'var(--color-border)'}`,
        borderRadius: 2,
      }}
    >
      {icon}
      {label}
    </button>
  );
}
