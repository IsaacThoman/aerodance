import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { createFocusRing } from './focusRing.ts';
import { attachCanvasUIEvents, createState, paintCanvasUI, stepCanvasUI } from './canvasUICore.ts';
import type { CanvasUI, CanvasUIOptions, Widget } from './canvasUICore.ts';

export type { CanvasUI, CanvasUIOptions, DesignSize, Widget } from './canvasUICore.ts';

export interface Canvas2DUIOptions<W extends Widget = Widget> extends CanvasUIOptions<W> {
  /** The visible 2D canvas element to draw into. */
  canvas: HTMLCanvasElement | null;
  /** Render buffer size in pixels. */
  bufferWidth: number;
  bufferHeight: number;
  /** Solid background colour painted behind the UI on every content redraw. */
  background: string;
  /** 'continuous' keeps rAF ticking (phone page camera cadence); 'demand' ticks only when invalidated. */
  frameloop?: 'continuous' | 'demand';
}

/**
 * Pure 2D-canvas runner for pages with no 3D scene (/pair/ and /remote/), sharing canvasUICore
 * without importing Three.js or @react-three/fiber.
 */
export default function use2DCanvasUI<W extends Widget = Widget>(options: Canvas2DUIOptions<W>): CanvasUI<W> {
  const opts = useRef(options);
  opts.current = options;

  const base = useMemo(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 0;
    canvas.height = 0;
    const g = canvas.getContext('2d');
    if (!g) throw Error('2D canvas unavailable');
    return { canvas, g };
  }, []);

  const ref = useRef<CanvasUI<W> | null>(null);
  ref.current ??= createState<W>();
  const ui = ref.current;
  const focusRing = useRef(createFocusRing()).current;
  const ringDirty = useRef(false);
  const baseValid = useRef(false);
  const drawnAt = useRef(-Infinity);
  const wasVisible = useRef(true);

  const { canvas, bufferWidth, bufferHeight, frameloop = 'continuous' } = options;

  useLayoutEffect(() => { ui.invalidate(); }, [ui, bufferWidth, bufferHeight]);

  useEffect(() => {
    if (!canvas) return undefined;
    const g = canvas.getContext('2d');
    if (!g) throw Error('2D canvas unavailable');

    let raf = 0;
    let last = 0;
    let stopped = false;

    const tick = (now: number) => {
      raf = 0;
      if (stopped) return;
      const delta = last ? (now - last) / 1000 : 1 / 60;
      last = now;
      const o = opts.current;
      const w = Math.max(1, o.bufferWidth);
      const h = Math.max(1, o.bufferHeight);
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
        if (base.canvas.width !== 0 || base.canvas.height !== 0) {
          base.canvas.width = w;
          base.canvas.height = h;
        }
        baseValid.current = false;
        ui.dirty = true;
      }
      const { visible } = stepCanvasUI(ui, o, canvas, delta, focusRing, ringDirty, wasVisible);
      if (visible) {
        paintCanvasUI(ui, o, canvas, g, base.canvas, base.g, focusRing, ringDirty, baseValid, drawnAt, o.background);
      }
      if (frameloop === 'continuous' && !stopped && !raf) {
        raf = requestAnimationFrame(tick);
      }
    };

    const schedule = () => {
      if (!stopped && !raf) raf = requestAnimationFrame(tick);
    };
    ui.requestFrame = schedule;

    const detach = attachCanvasUIEvents(canvas, ui, () => opts.current);
    // Run the initial frame immediately on mount (and keep running if continuous).
    schedule();

    return () => {
      stopped = true;
      if (raf) cancelAnimationFrame(raf);
      ui.requestFrame = () => {};
      detach();
    };
  }, [canvas, frameloop, ui, base, focusRing]);

  return ui;
}
