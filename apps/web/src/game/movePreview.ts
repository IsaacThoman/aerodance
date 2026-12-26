import { leadOf } from '../../../../packages/pose/song.ts';
import type { Cast } from '../../../../packages/pose/song.ts';
import { FONT, TAU, drawShadowText, ellipsize } from '../ui/draw.ts';
import type { Rect } from '../ui/draw.ts';
import type { MoveCue } from './moveCues.ts';
import { createMoveSprites } from './moveIcon.ts';
import { PLAYERS, clamp01 } from './results.ts';

const KEY = 'aerodance.moveCues';
const MODES = ['silhouettes', 'guides', 'off'] as const;
export type MoveMode = typeof MODES[number];
export const MODE_NAMES = { silhouettes: 'Silhouettes', guides: 'Joint guides', off: 'Off' };
export function loadMoveMode(): MoveMode {
  try {
    const value = localStorage.getItem(KEY);
    return MODES.find(mode => mode === value) ?? MODES[0];
  } catch { return MODES[0]; }
}
export function stepMoveMode(mode: MoveMode, dir: number) {
  const next = MODES[(MODES.indexOf(mode) + dir + MODES.length) % MODES.length];
  try { localStorage.setItem(KEY, next); } catch { /* Storage unavailable. */ }
  return next;
}

const STEP_MS = 1750; // A long rest leaves room on the line.
const HOLD_MS = 240;
const TRAVEL = 2.12;

export interface MovePreview {
  cue: MoveCue;
  distance: number; // in groups, zero at the beat marker
  ageMs: number; // negative on approach
}

/** Slide the whole line together. Short intervals speed it up so consecutive poses
 * never overlap. The positions come from the song clock, including through a seek. */
export function movesAt(cues: readonly MoveCue[], timeMs: number, resumeMs: number, travel = TRAVEL): MovePreview[] {
  const earliest = Math.max(timeMs - HOLD_MS, resumeMs);
  let lo = 0, hi = cues.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cues[mid].timeMs < earliest) lo = mid + 1;
    else hi = mid;
  }
  const visible: MovePreview[] = [];
  const first = cues[lo];
  if (!first) return visible;
  const previous = cues[lo - 1];
  const start = previous && previous.timeMs >= resumeMs ? previous.timeMs : -Infinity;
  const interval = timeMs < first.timeMs
    ? first.timeMs - start
    : (cues[lo + 1]?.timeMs ?? Infinity) - first.timeMs;
  let distance = (first.timeMs - timeMs) / Math.min(STEP_MS, interval);
  for (let i = lo; i < cues.length; i++) {
    const cue = cues[i];
    if (i > lo) distance += Math.max(1, (cue.timeMs - cues[i - 1].timeMs) / STEP_MS);
    if (distance >= travel) break;
    visible.push({ cue, distance: Math.max(0, distance), ageMs: timeMs - cue.timeMs });
  }
  return visible;
}

/** Room for the landing group and the upcoming groups, including four roles in 4:3. */
export function moveLayout(width: number, cast: Cast) {
  // A shared dancer gets one slot. A missing dancer leaves a gap, so their
  // partner never changes sides when a track drops out.
  const order = [...new Set(cast)].sort((a, b) => a - b);
  const roles = order.length;
  const slot = roles === 1 ? 140 : roles === 4 && width === 1200 ? 104 : 112;
  const step = Math.max(212, slot * roles + 68);
  const target = Math.max(step / 2 + 28, width - step * 2.38 - 22);
  const travel = Math.min(TRAVEL, (width - step / 2 - 12 - target) / step + 0.24);
  const slots = order.map((dancer, i) => ({
    dancer, cx: (i - (roles - 1) / 2) * slot, look: PLAYERS[leadOf(cast, dancer)],
  }));
  return { width, slot, slots, step, target, travel, drawPoses: createMoveSprites(slots, slot) };
}

type Ctx = CanvasRenderingContext2D;

// A track leads to the landing light. Each group brings its own dot to the light.
function drawRail(g: Ctx, width: number, target: number, step: number, pulse: number) {
  // Feather the glass into the stage, including at the left edge.
  g.save();
  g.translate((target + width) / 2 - step * 0.17, 10);
  g.scale(((width - target) / 2 + step * 1.08) / 258, 1);
  const shade = g.createRadialGradient(0, 0, 0, 0, 0, 258);
  shade.addColorStop(0, 'rgba(3,15,53,0.94)');
  shade.addColorStop(0.62, 'rgba(4,18,55,0.84)');
  shade.addColorStop(1, 'rgba(4,18,55,0)');
  g.fillStyle = shade;
  g.fillRect(-258, -258, 516, 516);
  g.restore();

  const line = g.createLinearGradient(target - 65, 0, width, 0);
  line.addColorStop(0, 'rgba(100,251,255,0)');
  line.addColorStop(0.12, '#aafff9');
  line.addColorStop(1, 'rgba(156,235,255,0.28)');
  g.fillStyle = line;
  g.fillRect(target - 65, -2, width - target + 65, 4);
  g.lineWidth = 4;
  g.strokeStyle = '#9efff0';
  g.beginPath();
  g.arc(target, 0, 13 + 7 * pulse, 0, TAU);
  g.stroke();
  g.fillStyle = pulse ? '#87ffdf' : '#0b4777';
  g.fill();
  g.beginPath();
  g.moveTo(target - 9, -28);
  g.lineTo(target, -20);
  g.lineTo(target + 9, -28);
  g.lineJoin = g.lineCap = 'round';
  g.stroke();
}

/** Show the same upcoming pose as the player changes styles from Pause. */
export function drawMoveSample(g: Ctx, rect: Rect, layout: ReturnType<typeof moveLayout>, cue: MoveCue, mode: MoveMode) {
  const scale = Math.min(0.44, 100 / (layout.slot * layout.slots.length));
  g.save();
  g.translate(rect.x + rect.w - 105, rect.y + rect.h / 2 + scale * 60);
  g.scale(scale, scale);
  layout.drawPoses(g, cue, mode === 'guides');
  g.restore();
}

export function drawMovePreview(g: Ctx, layout: ReturnType<typeof moveLayout>, moves: readonly MovePreview[], mode: MoveMode) {
  const { width, slot, slots, step, target, travel } = layout;
  const first = moves[0];
  if (!first || mode === 'off') return;
  const pulse = first.ageMs < 0 ? 0 : 1 - first.ageMs / HOLD_MS;
  g.save();
  g.translate(0, 838);
  g.globalAlpha *= clamp01((travel - first.distance) / 0.3) * (moves.length > 1 ? 1 : clamp01((HOLD_MS - first.ageMs) / 120));
  drawRail(g, width, target, step, pulse);
  for (const { cue, distance, ageMs } of moves) {
    const x = target + distance * step;
    const hit = ageMs >= 0;
    g.save();
    g.globalAlpha *= clamp01((travel - distance) / 0.38) * clamp01((HOLD_MS - ageMs) / 110);
    g.translate(x, 0);
    g.fillStyle = '#ffffff';
    g.beginPath();
    g.arc(0, 0, hit ? 9 : 7, 0, TAU);
    g.fill();
    const size = Math.min(24, Math.max(20, (step - 24) / 10));
    if (cue.label) {
      g.font = `800 ${size}px ${FONT}`;
      drawShadowText(g, ellipsize(g, cue.label, step - 18), 0, 34, { size, weight: 800, align: 'center', color: hit ? '#85ffeb' : '#ffffff' });
    }
    const zoom = (1 - 0.13 * clamp01(distance)) * (hit ? 1 + 0.07 * pulse : 1);
    g.globalAlpha *= 1 - 0.16 * clamp01(distance - 0.65);
    g.translate(0, -40);
    g.scale(zoom, zoom);
    // One pool of light groups partners on the same count.
    const radius = slots.length * slot / 2;
    g.save();
    g.scale(radius, 11);
    const pool = g.createRadialGradient(0, 0, 0, 0, 0, 1);
    pool.addColorStop(0, hit ? '#98ffef' : 'rgba(173,232,255,0.86)');
    pool.addColorStop(1, 'rgba(79,191,255,0)');
    g.fillStyle = pool;
    g.fillRect(-1, -1, 2, 2);
    g.restore();
    layout.drawPoses(g, cue, mode === 'guides');
    g.restore();
  }
  g.restore();
}
