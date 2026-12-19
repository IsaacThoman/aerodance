// Pose features the scorer compares: 2D limb directions in aspect-corrected image space.
// A direction is independent of body size, distance from the camera and where the player
// stands, so neither a calibration step nor a torso scale is needed to compare two people.
import { quantizeConfidence } from '../pose/binary.ts';
import type { Landmark } from '../pose/choreography.ts';

/** A limb end: one joint, or the midpoint of several. */
export type LimbEnd = number | readonly number[];
export interface Limb { id: string; a: LimbEnd; b: LimbEnd; weight: number; }
/** A unit 2D direction, [dx, dy]. */
export type Direction = readonly [number, number];
/** One direction per limb (in LIMBS order), null where the limb is not usable. */
export type LimbDirections = (Direction | null)[];

// MediaPipe pose-33 indices. Torso uses the shoulder and hip midpoints.
export const LIMBS: readonly Limb[] = [
  { id: 'left-upper-arm', a: 11, b: 13, weight: 1 },
  { id: 'left-forearm', a: 13, b: 15, weight: 1 },
  { id: 'right-upper-arm', a: 12, b: 14, weight: 1 },
  { id: 'right-forearm', a: 14, b: 16, weight: 1 },
  { id: 'left-thigh', a: 23, b: 25, weight: 0.7 },
  { id: 'left-shin', a: 25, b: 27, weight: 0.7 },
  { id: 'right-thigh', a: 24, b: 26, weight: 0.7 },
  { id: 'right-shin', a: 26, b: 28, weight: 0.7 },
  { id: 'torso', a: [11, 12], b: [23, 24], weight: 0.6 },
  { id: 'shoulders', a: 11, b: 12, weight: 0.4 },
];
export const TOTAL_WEIGHT = LIMBS.reduce((n, l) => n + l.weight, 0);

/** Pre-normalized limb endpoints: joint indices into MediaPipe pose-33, with -1 for a single joint. */
export interface FlatLimb { readonly a0: number; readonly a1: number; readonly b0: number; readonly b1: number; readonly weight: number; }
export const FLAT_LIMBS: readonly FlatLimb[] = LIMBS.map((limb) => ({
  a0: typeof limb.a === 'number' ? limb.a : limb.a[0],
  a1: typeof limb.a === 'number' ? -1 : limb.a[1],
  b0: typeof limb.b === 'number' ? limb.b : limb.b[0],
  b1: typeof limb.b === 'number' ? -1 : limb.b[1],
  weight: limb.weight,
}));

/**
 * A live joint below this confidence counts as untracked. It's well below the bundles' sampling
 * threshold (0.5) because an untracked limb scores 0, which costs more than one the tracker is
 * merely unsure of: on trackbench's first 117 scenes, the 0.1 gate alone took MediaPipe Lite's
 * score lost to tracking from 14.2% to 9.4%, no scene scoring worse; with everything in this
 * branch, dancing the wrong moves or standing still scores about what it would with perfect
 * tracking (tools/trackbench/REPORT.md).
 */
export const MIN_CONFIDENCE = 0.1;

// Compared in the steps recordings store confidence in (254ths), so a replay counts the same joints.
const MIN_CONFIDENCE_STEP = quantizeConfidence(MIN_CONFIDENCE);
/** Live joints are usable unless the tracker is nearly sure they're wrong; unknown (null) confidence is trusted. */
export const liveUsable = (landmarks: readonly Landmark[]) => {
  const n = landmarks.length;
  const out = new Array<boolean>(n);
  for (let i = 0; i < n; i++) {
    const c = landmarks[i].confidence;
    out[i] = c === null || quantizeConfidence(c) >= MIN_CONFIDENCE_STEP;
  }
  return out;
};

/**
 * Unit direction per limb, or null where either end is unusable or degenerate.
 * aspect: image width / height, so x and y share units.
 */
export function limbDirections(landmarks: readonly Landmark[], aspect: number, usable: readonly boolean[]): LimbDirections {
  const n = FLAT_LIMBS.length;
  const out: LimbDirections = new Array(n);
  for (let i = 0; i < n; i++) {
    const { a0, a1, b0, b1 } = FLAT_LIMBS[i];
    if (!usable[a0] || (a1 >= 0 && !usable[a1]) || !usable[b0] || (b1 >= 0 && !usable[b1])) {
      out[i] = null;
      continue;
    }
    const ax = a1 >= 0 ? (landmarks[a0].x + landmarks[a1].x) / 2 : landmarks[a0].x;
    const ay = a1 >= 0 ? (landmarks[a0].y + landmarks[a1].y) / 2 : landmarks[a0].y;
    const bx = b1 >= 0 ? (landmarks[b0].x + landmarks[b1].x) / 2 : landmarks[b0].x;
    const by = b1 >= 0 ? (landmarks[b0].y + landmarks[b1].y) / 2 : landmarks[b0].y;
    const dx = (bx - ax) * aspect;
    const dy = by - ay;
    const len = Math.hypot(dx, dy);
    out[i] = len > 1e-4 ? [dx / len, dy / len] : null;
  }
  return out;
}

/** Blend two direction sets (alpha from a to b); a limb missing on either side stays missing. */
export function lerpDirections(a: LimbDirections, b: LimbDirections, alpha: number): LimbDirections {
  const n = a.length;
  const out: LimbDirections = new Array(n);
  for (let i = 0; i < n; i++) {
    const da = a[i], db = b[i];
    if (!da || !db) { out[i] = null; continue; }
    const x = da[0] + (db[0] - da[0]) * alpha;
    const y = da[1] + (db[1] - da[1]) * alpha;
    const len = Math.hypot(x, y);
    out[i] = len > 1e-6 ? [x / len, y / len] : null;
  }
  return out;
}

export const angleBetween = (a: Direction, b: Direction) => Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1])));
