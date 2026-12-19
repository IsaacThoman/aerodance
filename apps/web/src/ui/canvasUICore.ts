import { loadFonts } from './draw.ts';
import { createFocusRing, drawFocusRing, focusRingOverlapsContent, updateFocusRing } from './focusRing.ts';
type FocusRingState = ReturnType<typeof createFocusRing>;
import { MIN_TOUCH_PX, widgetAt } from './hit.ts';
import { displayDesign } from '../display.ts';
import type { Circle, Point, Rect } from './draw.ts';

/** A hit area: a rect or a circle, in content units. Screens add their own fields. */
export type Widget = {
  id: string;
  /** Pressing drags (sliders): onDrag instead of onActivate. */
  drag?: boolean;
  /** A rect's corner radius, for the focus ring; wide rects default to a pill (h / 2). */
  corner?: number;
  /** false: keyboard navigation skips it. */
  nav?: boolean;
  /** false: the pointer passes through it (a row scrolled out of view); the keyboard can still visit it. */
  hit?: boolean;
  /** The screen's main action: the keyboard cursor starts here, and Enter/Space press it while there is no cursor. */
  primary?: boolean;
} & ({ rect: Rect; circle?: undefined } | { circle: Circle; rect?: undefined });

/** Design size in units for a displayed CSS size. */
export interface DesignSize { w: number; h: number; }

/** An overlay's live state: layout size, pointer, hover/press animation and scrolling. */
export interface CanvasUI<W extends Widget = Widget> {
  /** Design size. */
  w: number;
  h: number;
  /** In content units (scroll included); null when the pointer is away. */
  pointer: Point | null;
  /** 0..1 per widget id, eased. */
  hover: Record<string, number>;
  /** 1 on activation, easing back to 0. */
  press: number;
  /** The id of the widget held down. */
  pressed: string | null;
  /** The last input's pointerType, or 'key' for keyboard navigation. */
  pointerKind: string | null;
  /** The id of this overlay's widget the keyboard cursor is on. */
  readonly keyFocus: string | null;
  /** The keyboard cursor is out, on this overlay or another. */
  readonly keyboard: boolean;
  /** Puts the keyboard cursor on a widget (taking it from any other overlay), or takes it away (null), wherever it is. */
  focus(wdg: Widget | null): void;
  /** The slider being dragged. */
  drag: W | null;
  scroll: number;
  /** Set by draw: content taller than h scrolls. */
  contentHeight: number;
  dirty: boolean;
  dt: number;
  time: number;
  requestFrame: () => void;
  /** Marks the overlay dirty and asks for a frame. */
  invalidate(): void;
  readonly maxScroll: number;
  /** Eases v towards `to`, marking the overlay dirty while it moves. */
  ease(v: number, to: number, rate: number): number;
}

export interface CanvasUIOptions<W extends Widget = Widget> {
  /** useFrame priority (the world renders at 1). */
  priority?: number;
  design?: (cssW: number, cssH: number) => DesignSize;
  widgets?: (ui: CanvasUI<W>) => readonly W[];
  active?: (ui: CanvasUI<W>) => boolean;
  onActivate?: (wdg: W, ui: CanvasUI<W>) => void;
  onDrag?: (wdg: W, point: Point, ui: CanvasUI<W>) => void;
  onDragEnd?: (wdg: W, ui: CanvasUI<W>) => void;
  /** Left (-1) / Right (1) on the keyboard cursor's widget (repeat: the key is held): true when it used the key. */
  onStep?: (wdg: W, dir: -1 | 1, ui: CanvasUI<W>, repeat: boolean) => boolean;
  onKey?: (event: KeyboardEvent, ui: CanvasUI<W>) => void;
  keyNav?: boolean | ((ui: CanvasUI<W>) => boolean);
  update?: (dt: number, ui: CanvasUI<W>) => void;
  draw: (g: CanvasRenderingContext2D, ui: CanvasUI<W>) => void;
  opacity?: (ui: CanvasUI<W>) => number;
}

export const DEFAULT_DESIGN = displayDesign;
// Each redraw is uploaded as a full texture, so an overlay animating every frame (the song HUD)
// redraws at most every 1/40 s: every other frame at 60 fps.
export const MIN_REDRAW_S = 1 / 40;
// A press that travels this far (design units) turns into a scroll.
const SCROLL_SLOP = 14;

// Touches reach at least MIN_TOUCH_PX across (hit.ts): that many CSS pixels, in design units at
// the canvas's displayed size.
const reach = (s: CanvasUI<Widget>, el: HTMLElement) => (s.pointerKind === 'touch' ? (MIN_TOUCH_PX * s.w) / (el.clientWidth || s.w) : 0);

// Overlays share the canvas element, so the cursor is a pointer while any of them wants one.
const cursorWants = new WeakMap<HTMLElement, Set<object>>();
function wantCursor(el: HTMLElement, key: object, want: boolean) {
  const wants = cursorWants.get(el) ?? new Set();
  cursorWants.set(el, wants);
  if (want) wants.add(key);
  else wants.delete(key);
  el.style.cursor = wants.size ? 'pointer' : '';
}

// The widgets the pointer can land on (avoids allocating a filtered copy when all are hittable).
function hittable<W extends Widget>(widgets: readonly W[]): readonly W[] {
  for (let i = 0; i < widgets.length; i++) {
    if (widgets[i].hit === false) return widgets.filter((wdg) => wdg.hit !== false);
  }
  return widgets;
}
const center = (wdg: Widget): Point => (wdg.rect ? { x: wdg.rect.x + wdg.rect.w / 2, y: wdg.rect.y + wdg.rect.h / 2 } : { x: wdg.circle.x, y: wdg.circle.y });

/** An overlay taking part in keyboard navigation. */
interface NavOverlay {
  readonly priority: number;
  ui: CanvasUI<Widget>;
  /** The widgets the cursor can visit now: none while inactive or without keyNav. */
  widgets(): readonly Widget[];
  /** Left/Right on a widget; true when the overlay used it (stepped a slider). */
  step(wdg: Widget, dir: -1 | 1, repeat: boolean): boolean;
  activate(wdg: Widget): void;
  /** The widget under the mouse or finger. */
  hovered(): Widget | undefined;
}
const navOverlays = new Set<NavOverlay>();
// The keyboard cursor: one for every overlay, on a widget (by id) of one of them.
let keyCursor: { ui: CanvasUI<Widget>; id: string } | null = null;

// The navigation keys, for every keyNav overlay at once: the arrows (and Tab) move the
// keyboard cursor, Left/Right step its widget first, and Enter/Space press it, or the primary
// widget while there is no cursor and the mouse isn't over another.
function onNavKey(e: KeyboardEvent) {
  if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.target instanceof HTMLElement && e.target.closest('input, textarea, select, [contenteditable]')) return;
  const press = e.key === 'Enter' || e.key === ' ';
  const vertical = e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Tab';
  const horizontal = e.key === 'ArrowLeft' || e.key === 'ArrowRight';
  if (!press && !vertical && !horizontal) return;
  const overlays = [...navOverlays].sort((a, b) => a.priority - b.priority);
  const stops = overlays.flatMap((o) => o.widgets().map((wdg) => ({ o, wdg })));
  if (!stops.length) return;
  const at = stops.findIndex(({ o, wdg }) => o.ui === keyCursor?.ui && wdg.id === keyCursor.id);
  const primary = stops.findIndex(({ wdg }) => wdg.primary);
  const hovered = stops.findIndex(({ o, wdg }) => o.ui.pointerKind !== 'key' && o.hovered()?.id === wdg.id);
  if (press) {
    // (A cursor on an overlay that is fading or on hold counts as none.)
    const target = at >= 0 ? stops[at] : hovered < 0 || hovered === primary ? stops[primary] : undefined;
    if (!target) return;
    e.preventDefault();
    if (e.repeat || target.wdg.drag) return;
    target.o.ui.focus(target.wdg);
    target.o.activate(target.wdg);
    return;
  }
  e.preventDefault();
  const dir = e.key === 'ArrowUp' || e.key === 'ArrowLeft' || (e.key === 'Tab' && e.shiftKey) ? -1 : 1;
  if (horizontal && at >= 0 && stops[at].o.step(stops[at].wdg, dir, e.repeat)) return;
  // Without a cursor, start from the widget under the mouse, else the primary one.
  const from = at >= 0 ? at : hovered;
  const n = stops.length;
  const next = from >= 0 ? (from + dir + n) % n : primary >= 0 ? primary : dir > 0 ? 0 : n - 1;
  // The mouse's hover gives way to the cursor.
  for (const o of overlays) o.ui.pointer = null;
  stops[next].o.ui.focus(stops[next].wdg);
}

export function createState<W extends Widget>(): CanvasUI<W> {
  return {
    w: 1600,
    h: 900,
    pointer: null,
    hover: {},
    press: 0,
    pressed: null,
    pointerKind: null,
    get keyFocus() { return keyCursor?.ui === this ? keyCursor.id : null; },
    get keyboard() { return !!keyCursor; },
    focus(wdg) {
      if (wdg) {
        if (keyCursor && keyCursor.ui !== this) {
          keyCursor.ui.pointer = null;
          keyCursor.ui.invalidate();
        }
        keyCursor = { ui: this, id: wdg.id };
        this.pointer = center(wdg);
        this.pointerKind = 'key';
      } else if (keyCursor) {
        keyCursor.ui.pointer = null;
        keyCursor.ui.invalidate();
        keyCursor = null;
      }
      this.invalidate();
    },
    drag: null,
    scroll: 0,
    contentHeight: 0,
    dirty: true,
    dt: 0,
    time: 0,
    requestFrame: () => {},
    invalidate() { this.dirty = true; this.requestFrame(); },
    get maxScroll() { return Math.max(0, this.contentHeight - this.h); },
    // Eases v towards `to`, marking the overlay dirty while it moves.
    ease(v, to, rate) {
      const n = v + (to - v) * Math.min(1, this.dt * rate);
      if (Math.abs(n - to) > 1e-3) { this.dirty = true; return n; }
      if (n !== v) this.dirty = true;
      return to;
    },
  };
}

/** Binds pointer, wheel, keyboard and font-load listeners on `el` for a canvas UI overlay. */
export function attachCanvasUIEvents<W extends Widget>(
  el: HTMLElement,
  s: CanvasUI<W>,
  getOpts: () => CanvasUIOptions<W>,
): () => void {
  const key = {};
  const toDesign = (e: MouseEvent): Point => {
    const rect = el.getBoundingClientRect();
    return { x: ((e.clientX - rect.left) / rect.width) * s.w, y: ((e.clientY - rect.top) / rect.height) * s.h + s.scroll };
  };
  const active = () => getOpts().active?.(s) ?? true;
  const widgetUnder = (p: Point | null) => (active() ? widgetAt(hittable(getOpts().widgets?.(s) ?? []), p, reach(s, el)) : undefined);
  let down: { y: number; scroll: number } | null = null; // for drag-to-scroll

  const onMove = (e: PointerEvent) => {
    // The mouse takes over from the keyboard cursor.
    if (s.keyFocus) s.focus(null);
    s.pointer = toDesign(e);
    s.pointerKind = e.pointerType;
    if (s.drag) getOpts().onDrag?.(s.drag, s.pointer, s);
    if (down && s.maxScroll > 0) {
      const dy = s.pointer.y - s.scroll - down.y;
      if (s.pressed && Math.abs(dy) > SCROLL_SLOP) s.pressed = null;
      if (!s.pressed) {
        s.scroll = Math.min(s.maxScroll, Math.max(0, down.scroll - dy));
        s.dirty = true;
      }
    }
    wantCursor(el, key, !!(s.drag || widgetUnder(s.pointer)));
  };
  const onLeave = () => { s.pointer = null; wantCursor(el, key, false); };
  const pressAt = (p: Point) => {
    s.pointer = p;
    const wdg = widgetUnder(p);
    if (!wdg) return undefined;
    if (wdg.drag) {
      s.drag = wdg;
      getOpts().onDrag?.(wdg, p, s);
    } else {
      s.pressed = wdg.id;
    }
    return wdg;
  };
  const activate = (wdg: W) => {
    s.press = 1;
    getOpts().onActivate?.(wdg, s);
  };
  const releaseAt = (p: Point) => {
    if (s.drag) {
      const prev = s.drag;
      s.drag = null;
      getOpts().onDragEnd?.(prev, s);
      return;
    }
    const id = s.pressed;
    s.pressed = null;
    if (!id) return;
    const wdg = widgetUnder(p);
    if (wdg?.id === id) activate(wdg);
  };
  const onDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    // A tap takes over from the keyboard cursor too (it may come without a move).
    if (s.keyFocus) s.focus(null);
    const p = toDesign(e);
    s.pointerKind = e.pointerType;
    if (!widgetUnder(p) && !(s.maxScroll > 0 && active())) return;
    el.setPointerCapture(e.pointerId);
    const wdg = pressAt(p);
    down = wdg?.drag ? null : { y: p.y - s.scroll, scroll: s.scroll };
  };
  const onUp = (e: PointerEvent) => {
    if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
    down = null;
    // A lifted finger isn't hovering anything.
    if (e.pointerType === 'touch') setTimeout(() => { s.pointer = null; }, 0);
    releaseAt(toDesign(e));
  };
  const onCancel = (e: PointerEvent) => {
    if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
    down = null;
    const prev = s.drag;
    s.drag = null;
    s.pressed = null;
    if (prev) getOpts().onDragEnd?.(prev, s);
  };
  const onWheel = (e: WheelEvent) => {
    if (!(s.maxScroll > 0) || !active()) return;
    const rect = el.getBoundingClientRect();
    s.scroll = Math.min(s.maxScroll, Math.max(0, s.scroll + (e.deltaY / rect.height) * s.h));
    s.dirty = true;
  };
  const keyNav = () => {
    const { keyNav: on } = getOpts();
    return (typeof on === 'function' ? on(s) : !!on) && active();
  };
  const nav: NavOverlay = {
    get priority() { return getOpts().priority ?? 2; },
    ui: s,
    widgets: () => (keyNav() ? (getOpts().widgets?.(s) ?? []).filter((wdg) => wdg.nav !== false) : []),
    step: (wdg, dir, repeat) => {
      if (!getOpts().onStep?.(wdg as W, dir, s, repeat)) return false;
      s.invalidate();
      return true;
    },
    activate: (wdg) => {
      activate(wdg as W);
      s.invalidate();
    },
    hovered: () => widgetUnder(s.pointer),
  };
  navOverlays.add(nav);
  if (navOverlays.size === 1) window.addEventListener('keydown', onNavKey);
  const onKey = (e: KeyboardEvent) => getOpts().onKey?.(e, s);

  const offs: (() => void)[] = [];
  const listen = <K extends keyof HTMLElementEventMap>(type: K, fn: (e: HTMLElementEventMap[K]) => void, o?: AddEventListenerOptions) => {
    const framed = (e: HTMLElementEventMap[K]) => { fn(e); s.requestFrame(); };
    el.addEventListener(type, framed, o);
    offs.push(() => el.removeEventListener(type, framed));
  };
  listen('pointermove', onMove);
  listen('pointerleave', onLeave);
  listen('pointerdown', onDown);
  listen('pointerup', onUp);
  listen('pointercancel', onCancel);
  listen('wheel', onWheel, { passive: true });
  const keyFramed = (e: KeyboardEvent) => { onKey(e); s.requestFrame(); };
  window.addEventListener('keydown', keyFramed);
  offs.push(() => window.removeEventListener('keydown', keyFramed));

  let cancelled = false;
  loadFonts().then(() => { if (!cancelled) s.invalidate(); });

  return () => {
    cancelled = true;
    navOverlays.delete(nav);
    if (!navOverlays.size) window.removeEventListener('keydown', onNavKey);
    if (keyCursor?.ui === s) keyCursor = null;
    for (const off of offs) off();
    wantCursor(el, key, false);
  };
}

export interface StepResult {
  alpha: number;
  visible: boolean;
}

/**
 * Advances one frame of UI state (design size, hover/press easing, focus ring and `update`).
 * Skips DOM size reads, widget building and hover allocations while the overlay is hidden.
 */
export function stepCanvasUI<W extends Widget>(
  s: CanvasUI<W>,
  o: CanvasUIOptions<W>,
  el: HTMLElement,
  delta: number,
  focusRing: FocusRingState,
  ringDirty: { current: boolean },
  wasVisible: { current: boolean },
): StepResult {
  s.dt = Math.min(delta, 0.1);
  s.time += s.dt;

  const live = o.active?.(s) ?? true;
  let updated = false;
  if (!live && !wasVisible.current) {
    // Hidden overlay fast path: let update() drive fade-in, skip widgets/hover/DOM layout until visible.
    o.update?.(s.dt, s);
    updated = true;
    const alpha = o.opacity?.(s) ?? 1;
    if (alpha < 0.005) {
      if (s.keyFocus) s.focus(null);
      return { alpha, visible: false };
    }
    wasVisible.current = true;
  }

  const d = (o.design ?? DEFAULT_DESIGN)(el.clientWidth || 1, el.clientHeight || 1);
  if (d.w !== s.w || d.h !== s.h) {
    s.w = d.w;
    s.h = d.h;
    s.pointer = null;
    s.drag = null;
    s.pressed = null;
    s.dirty = true;
  }

  const widgets = live ? (o.widgets?.(s) ?? []) : [];
  const focused = live && s.keyFocus ? widgets.find((wdg) => wdg.id === s.keyFocus) : undefined;
  if (live && s.keyFocus && (!focused || focused.nav === false)) s.focus(null);
  else if (focused) {
    const c = center(focused);
    if (c.x !== s.pointer?.x || c.y !== s.pointer.y) { s.pointer = c; s.dirty = true; }
  }
  const hovered = live ? (s.drag?.id ?? widgetAt(hittable(widgets), s.pointer, reach(s, el))?.id) : undefined;
  // Allocation-free hover easing: update existing hover keys, then any hovered widget not yet tracked.
  const hover = s.hover;
  for (const id in hover) {
    const cur = hover[id];
    const target = id === hovered ? 1 : 0;
    if (cur !== target) hover[id] = s.ease(cur, target, 12);
  }
  if (hovered !== undefined && !(hovered in hover)) {
    hover[hovered] = s.ease(0, 1, 12);
  }
  if (s.press !== 0) s.press = s.ease(s.press, 0, 10);
  ringDirty.current = updateFocusRing(focusRing, s.keyFocus ? focused : undefined, s) || ringDirty.current;
  if (!updated) o.update?.(s.dt, s);
  if (s.scroll > s.maxScroll) { s.scroll = s.maxScroll; s.dirty = true; }

  const alpha = o.opacity?.(s) ?? 1;
  if (alpha < 0.005) {
    if (s.keyFocus) s.focus(null);
    wasVisible.current = false;
    return { alpha, visible: false };
  }
  wasVisible.current = true;
  return { alpha, visible: true };
}

/**
 * Paints the overlay into `canvas` (with optional `baseCanvas` focus-ring snapshot caching) when
 * dirty and beyond the redraw ceiling. Returns true when pixels were repainted.
 */
export function paintCanvasUI<W extends Widget>(
  s: CanvasUI<W>,
  o: CanvasUIOptions<W>,
  canvas: HTMLCanvasElement,
  g: CanvasRenderingContext2D,
  baseCanvas: HTMLCanvasElement,
  baseG: CanvasRenderingContext2D,
  focusRing: FocusRingState,
  ringDirty: { current: boolean },
  baseValid: { current: boolean },
  drawnAt: { current: number },
  background?: string,
): boolean {
  if (!s.dirty && !ringDirty.current) return false;
  if (s.time - drawnAt.current < MIN_REDRAW_S - 1e-3) {
    s.requestFrame();
    return false;
  }
  const contentDirty = s.dirty;
  s.dirty = false;
  ringDirty.current = false;
  drawnAt.current = s.time;
  const cacheContent = !contentDirty && !focusRingOverlapsContent(focusRing);
  if (contentDirty || !baseValid.current || !cacheContent) {
    baseValid.current = false;
    const sx = canvas.width / s.w;
    const sy = canvas.height / s.h;
    g.setTransform(1, 0, 0, 1, 0, 0);
    if (background) {
      g.globalAlpha = 1;
      g.globalCompositeOperation = 'source-over';
      g.fillStyle = background;
      g.fillRect(0, 0, canvas.width, canvas.height);
    } else {
      g.clearRect(0, 0, canvas.width, canvas.height);
    }
    // The context outlives each draw: start every redraw from the same state.
    Object.assign(g, {
      globalAlpha: 1, textAlign: 'start', textBaseline: 'alphabetic', shadowColor: 'transparent',
      shadowBlur: 0, shadowOffsetY: 0, lineWidth: 1, lineCap: 'butt', lineJoin: 'miter',
    });
    if ('letterSpacing' in g) g.letterSpacing = '0px';
    g.setTransform(sx, 0, 0, sy, 0, -s.scroll * sy);
    o.draw(g, s);
    if (cacheContent) {
      if (baseCanvas.width !== canvas.width || baseCanvas.height !== canvas.height) {
        baseCanvas.width = canvas.width;
        baseCanvas.height = canvas.height;
      }
      baseG.globalCompositeOperation = 'copy';
      baseG.drawImage(canvas, 0, 0);
      baseValid.current = true;
    }
  } else {
    g.save();
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalAlpha = 1;
    g.globalCompositeOperation = 'copy';
    g.shadowColor = 'transparent';
    g.filter = 'none';
    g.drawImage(baseCanvas, 0, 0);
    g.restore();
  }
  drawFocusRing(g, focusRing);
  // Still animating (easing, particles): keep frames coming until it settles.
  s.requestFrame();
  return true;
}
