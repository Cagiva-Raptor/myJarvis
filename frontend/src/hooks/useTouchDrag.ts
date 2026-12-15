import { useEffect, type RefObject } from 'react';

export type DropTarget = 'archive' | 'blackhole';

export interface TouchDragState<TMail> {
  mail: TMail;
  x: number;
  y: number;
  size: number;
}

export interface UseTouchDragOptions<TMail> {
  listRef: RefObject<HTMLDivElement | null>;
  rowsRef: RefObject<Map<string, TMail>>;
  runActionRef: RefObject<(mail: TMail, target: DropTarget) => Promise<void>>;
  setTouchDrag: (value: TouchDragState<TMail> | null) => void;
  setDragItem: (value: TMail | null) => void;
  setHover: (value: DropTarget | null) => void;
  suppressClickRef: RefObject<boolean>;
}

export function useTouchDrag<TMail>(options: UseTouchDragOptions<TMail>): void {
  const {
    listRef,
    rowsRef,
    runActionRef,
    setTouchDrag,
    setDragItem,
    setHover,
    suppressClickRef,
  } = options;

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;

    type Pending = {
      mail: TMail;
      startX: number;
      startY: number;
      lastX: number;
      lastY: number;
      active: boolean;
      size: number;
      timer: number;
    };
    let pending: Pending | null = null;

    const targetAt = (x: number, y: number): DropTarget | null => {
      const node = document.elementFromPoint(x, y);
      const zone = node?.closest('[data-drop]');
      const value = zone?.getAttribute('data-drop');
      return value === 'archive' || value === 'blackhole' ? (value as DropTarget) : null;
    };

    const reset = () => {
      if (pending) window.clearTimeout(pending.timer);
      pending = null;
      setTouchDrag(null);
      setDragItem(null);
      setHover(null);
    };

    const onStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) return;
      const touch = event.touches[0];
      const rowEl = (touch.target as HTMLElement | null)?.closest('[data-mail-key]');
      const key = rowEl?.getAttribute('data-mail-key');
      if (!key) return;
      const mail = rowsRef.current.get(key);
      if (!mail) return;
      const state: Pending = {
        mail,
        startX: touch.clientX,
        startY: touch.clientY,
        lastX: touch.clientX,
        lastY: touch.clientY,
        active: false,
        timer: 0,
        size: Math.round(rowEl?.getBoundingClientRect().height ?? 64),
      };
      state.timer = window.setTimeout(() => {
        state.active = true;
        if (suppressClickRef.current !== undefined) suppressClickRef.current = true;
        setDragItem(state.mail);
        setTouchDrag({ mail: state.mail, x: state.lastX, y: state.lastY, size: state.size });
      }, 280);
      pending = state;
    };

    const onMove = (event: TouchEvent) => {
      if (!pending) return;
      const touch = event.touches[0];
      if (!touch) return;
      pending.lastX = touch.clientX;
      pending.lastY = touch.clientY;
      if (!pending.active) {
        const moved = Math.hypot(touch.clientX - pending.startX, touch.clientY - pending.startY);
        if (moved > 10) reset();
        return;
      }
      if (event.cancelable) event.preventDefault();
      setTouchDrag({ mail: pending.mail, x: touch.clientX, y: touch.clientY, size: pending.size });
      setHover(targetAt(touch.clientX, touch.clientY));
    };

    const onEnd = () => {
      if (pending?.active) {
        const target = targetAt(pending.lastX, pending.lastY);
        const mail = pending.mail;
        window.setTimeout(() => {
          if (suppressClickRef.current !== undefined) suppressClickRef.current = false;
        }, 400);
        reset();
        if (target) void runActionRef.current(mail, target);
        return;
      }
      reset();
    };

    el.addEventListener('touchstart', onStart, { passive: true });
    el.addEventListener('touchmove', onMove, { passive: false });
    el.addEventListener('touchend', onEnd);
    el.addEventListener('touchcancel', onEnd);
    return () => {
      el.removeEventListener('touchstart', onStart);
      el.removeEventListener('touchmove', onMove);
      el.removeEventListener('touchend', onEnd);
      el.removeEventListener('touchcancel', onEnd);
      if (pending) window.clearTimeout(pending.timer);
    };
  }, [listRef, rowsRef, runActionRef, setTouchDrag, setDragItem, setHover, suppressClickRef]);
}