import { type KeyboardEvent, type PointerEvent, useEffect, useRef, useState, type WheelEvent } from 'react';

interface Drag {
  pointerId: number;
  startY: number;
  start: number;
  keys: string[];
  key?: string;
  moved: boolean;
}

interface WheelInput {
  keys: string[];
  selected: number;
  stepHeight: number;
  disabled?: boolean;
  searching: boolean;
  clearSearch: () => void;
  commit: (key: string) => void;
}

export const wrapIndex = (index: number, length: number) => length ? ((index % length) + length) % length : -1;

export function useWheelInput({ keys, selected, stepHeight, disabled, searching, clearSearch, commit }: WheelInput) {
  const [preview, setPreview] = useState<{ key: string; fraction?: number; scrolling?: boolean }>();
  const drag = useRef<Drag | undefined>(undefined);
  const wheelDelta = useRef(0);
  const cursor = preview ? keys.indexOf(preview.key) : -1;
  const active = cursor >= 0 ? cursor : searching && keys.length ? 0 : selected;

  function cancel() {
    drag.current = undefined;
    wheelDelta.current = 0;
    setPreview(undefined);
  }

  function choose(key?: string) {
    cancel();
    if (key !== undefined && !disabled) commit(key);
  }

  // Trackpads send a burst of events. Persist only the final stop, against the latest directory.
  const settle = useRef(choose);
  settle.current = choose;
  useEffect(() => {
    if (disabled) cancel();
    if (disabled || !preview?.scrolling) return;
    const timer = window.setTimeout(() => {
      settle.current(preview.key);
    }, 160);
    return () => {
      window.clearTimeout(timer);
    };
  }, [disabled, preview]);

  function step(delta: number, scrolling: boolean) {
    if (!keys.length || disabled) return;
    const start = active < 0 && delta < 0 ? 0 : active;
    setPreview({ key: keys[wrapIndex(start + delta, keys.length)], scrolling });
  }

  function onKeyDown(event: KeyboardEvent) {
    if (disabled || event.nativeEvent.isComposing) return;
    switch (event.key) {
      case 'ArrowUp':
      case 'ArrowDown':
        step(event.key === 'ArrowUp' ? -1 : 1, false);
        break;
      case 'Home':
      case 'End':
        if (event.target instanceof HTMLInputElement) return;
        if (keys.length) setPreview({ key: keys[event.key === 'Home' ? 0 : keys.length - 1] });
        break;
      case 'Enter':
        choose(keys[active]);
        break;
      case 'Escape':
        if (!preview && !searching) return;
        cancel();
        clearSearch();
        event.stopPropagation();
        break;
      default:
        return;
    }
    event.preventDefault();
  }

  function onWheel(event: WheelEvent) {
    if (!event.deltaY || disabled || drag.current || event.ctrlKey) return;
    event.stopPropagation();
    wheelDelta.current += event.deltaY;
    if (event.deltaMode === 0 && Math.abs(wheelDelta.current) < 32) return;
    step(Math.sign(wheelDelta.current), true);
    wheelDelta.current = 0;
  }

  function onPointerDown(event: PointerEvent<HTMLElement>) {
    if (disabled || event.button !== 0 || drag.current) return;
    const stop = (event.target as Element).closest('[data-stop]')?.getAttribute('data-stop');
    if (preview?.scrolling) setPreview({ key: preview.key });
    // Freeze keys, not indices, so discovery can't redirect an in-flight drag to a different device.
    drag.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      start: active,
      keys,
      key: stop == null ? undefined : keys[Number(stop)],
      moved: false,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function onPointerMove(event: PointerEvent) {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId || !current.keys.length) return;
    const delta = current.startY - event.clientY;
    if (!current.moved && Math.abs(delta) < 5) return;
    current.moved = true;
    const steps = delta / stepHeight;
    const offset = Math.round(steps);
    const start = current.start < 0 && offset < 0 ? 0 : current.start;
    current.key = current.start < 0 && !offset ? undefined : current.keys[wrapIndex(start + offset, current.keys.length)];
    setPreview(current.key === undefined ? undefined : { key: current.key, fraction: steps - offset });
  }

  function onPointerUp(event: PointerEvent) {
    const current = drag.current;
    if (current && current.pointerId === event.pointerId) choose(current.key);
  }

  return {
    active,
    fraction: preview?.fraction,
    onKeyDown,
    choose,
    cancel,
    handlers: {
      onKeyDown,
      onWheel,
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel: cancel,
      onLostPointerCapture: () => {
        if (drag.current) cancel();
      },
    },
  };
}
