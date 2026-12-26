import { frameQuality } from '../../../../packages/pose/binary.ts';
import type { Landmark, TrackCalibration } from '../../../../packages/pose/choreography.ts';
import { sampleDancers } from '../../../../packages/pose/song.ts';
import type { Cast, SongBundle, SongChoreography } from '../../../../packages/pose/song.ts';
import { LIMBS, TOTAL_WEIGHT, limbDirections } from '../../../../packages/score/features.ts';

/** Torso lengths from the hip midpoint, mirrored as on stage. Right and down are positive. */
export interface MovePoint { x: number; y: number; }
export interface MoveSide {
  shoulder: MovePoint; elbow: MovePoint | null; hand: MovePoint | null;
  /** Where this hand came from, relative to the hips at that instant. */
  fromHand: MovePoint | null;
  hip: MovePoint; knee: MovePoint | null; foot: MovePoint | null;
}
/** Left and right are anatomical, so a front-facing dancer's left appears on screen left. */
export interface MovePose { dancer: number; head: MovePoint; left: MoveSide; right: MoveSide; }
export interface MoveCue { timeMs: number; label: string; poses: MovePose[]; }

const SWEEP_MS = 260;
const MIN_GAP_MS = 1300;
const PICK_MS = 550;
const MAX_SAMPLES = 12000;
const sides = ['left', 'right'] as const;
const mid = (a: MovePoint, b: MovePoint) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

function project(dancer: number, joints: Landmark[], eligible: boolean[], calibration: TrackCalibration): MovePose | null {
  if (!eligible[11] || !eligible[12] || !eligible[23] || !eligible[24]) return null;
  const aspect = calibration.inputWidth / calibration.inputHeight;
  const hips = mid(joints[23], joints[24]), shoulders = mid(joints[11], joints[12]);
  const torso = Math.hypot((hips.x - shoulders.x) * aspect, hips.y - shoulders.y);
  if (!(torso > 1e-4 && Number.isFinite(torso))) return null;

  // As in the scorer, the reference must show at least half the weighted limbs.
  const dirs = limbDirections(joints, aspect, eligible);
  const weight = dirs.reduce((sum, d, i) => sum + (d ? LIMBS[i].weight : 0), 0);
  if (weight < TOTAL_WEIGHT / 2) return null;
  const point = (i: number) => ({ x: (hips.x - joints[i].x) * aspect / torso, y: (joints[i].y - hips.y) / torso });
  const side = (i: number): MoveSide => {
    const elbow = eligible[13 + i] ? point(13 + i) : null;
    const knee = eligible[25 + i] ? point(25 + i) : null;
    return {
      shoulder: point(11 + i), elbow, hand: elbow && eligible[15 + i] ? point(15 + i) : null, fromHand: null,
      hip: point(23 + i), knee, foot: knee && eligible[27 + i] ? point(27 + i) : null,
    };
  };
  const left = side(0), right = side(1), neck = mid(left.shoulder, right.shoulder);
  const head = eligible[7] && eligible[8] ? mid(point(7), point(8))
    : eligible[0] ? point(0) : { x: neck.x * 1.35, y: neck.y * 1.35 };
  return { dancer, head, left, right };
}

/** An arrival or reversal scores higher than a hand passing through at constant speed. */
function accent(a: MovePoint | null, b: MovePoint | null, c: MovePoint | null): number {
  if (!a || !b || !c) return 0;
  const travel = Math.hypot(b.x - a.x, b.y - a.y);
  const bend = Math.hypot(b.x - (a.x + c.x) / 2, b.y - (a.y + c.y) / 2);
  return Math.min(travel, bend);
}

function strength(before: MovePose[], now: MovePose[], after: MovePose[]): number {
  let peak = 0, missing = 0;
  for (const pose of now) {
    for (const side of sides) {
      if (!pose[side].hand) missing++;
      if (!pose[side].foot) missing++;
    }
    const from = before.find(p => p.dancer === pose.dancer), to = after.find(p => p.dancer === pose.dancer);
    if (!from || !to) continue;
    for (const side of sides) {
      const a = from[side], b = pose[side], c = to[side];
      peak = Math.max(peak, accent(a.hand, b.hand, c.hand), accent(a.foot, b.foot, c.foot),
        accent(a.elbow, b.elbow, c.elbow), accent(a.knee, b.knee, c.knee), accent(a.shoulder, b.shoulder, c.shoulder));
    }
  }
  // Ignore small corrections and tracking jitter. Favour a complete silhouette across the cast.
  return peak < 0.2 ? 0 : peak * 0.5 ** missing;
}

type Sample = (timeMs: number, targetMs?: number) => MovePose[];

function cueSampler(bundle: SongBundle, cast: Cast, scan: boolean): Sample {
  const { tracks } = bundle.choreography;
  // The 65 ms scan revisits poses as future, current and past. Keep a small
  // window for the overlap, including the first few steps after a rest.
  const recent = scan ? new Map<number, MovePose[]>() : null;
  const at = (timeMs: number) => {
    const cached = recent?.get(timeMs);
    if (cached) return cached;
    const { poses, quality } = sampleDancers(bundle, timeMs);
    const result: MovePose[] = [];
    for (const { playerId, landmarks } of poses) {
      if (!cast.includes(playerId)) continue;
      const q = quality.find(q => q.playerId === playerId);
      if (!q) continue;
      const pose = project(playerId, landmarks, q.scoreEligible, tracks[playerId].calibration);
      if (pose) result.push(pose);
    }
    if (recent) {
      if (recent.size >= 16) recent.delete(recent.keys().next().value!);
      recent.set(timeMs, result);
    }
    return result;
  };
  if (!tracks.some(t => t.exclusions.length)) return at;
  // A cut depends on both ends of the movement. Cache only the individual poses.
  return (timeMs, targetMs = timeMs) => {
    const poses = at(timeMs);
    if (targetMs === timeMs) return poses;
    const lo = Math.min(timeMs, targetMs), hi = Math.max(timeMs, targetMs);
    return poses.filter(p => !tracks[p.dancer].exclusions.some(i => i.startMs < hi && i.endMs > lo));
  };
}

/** Pick a clear silhouette in each window of motion. BPM alone gives no reliable beat offset. */
function detectMoves(sample: Sample, start: number, end: number): MoveCue[] {
  const cues: MoveCue[] = [];
  const step = Math.max(65, Math.ceil((end - start) / MAX_SAMPLES));
  let earliest = start + SWEEP_MS, until = 0, best: MoveCue | undefined;
  let high = 0;
  for (let i = 0; i < MAX_SAMPLES; i++) {
    const timeMs = start + i * step;
    if (timeMs + SWEEP_MS > end) break;
    if (best && timeMs > until) {
      cues.push(best);
      earliest = best.timeMs + MIN_GAP_MS;
      best = undefined;
      high = 0;
    }
    if (timeMs < earliest) continue;
    const poses = sample(timeMs);
    if (!poses.length) continue;
    const score = strength(sample(timeMs - SWEEP_MS, timeMs), poses, sample(timeMs + SWEEP_MS, timeMs));
    if (score > high) {
      if (!best) until = timeMs + PICK_MS;
      best = { timeMs, label: '', poses };
      high = score;
    }
  }
  if (best) cues.push(best);
  return cues;
}

/** Check every intervening frame, even a hand that disappeared between two good poses. */
function addSweeps(cues: MoveCue[], sample: Sample, frames: SongChoreography) {
  const { times, present, song } = frames;
  let first = 0;
  for (const { timeMs, poses } of cues) {
    const start = timeMs - SWEEP_MS, before = sample(start, timeMs);
    while (first < times.length && times[first] <= start) first++;
    for (const { dancer, left, right } of poses) {
      const from = before.find(p => p.dancer === dancer);
      if (!from) continue;
      left.fromHand = left.hand && from.left.hand;
      right.fromHand = right.hand && from.right.hand;
      for (let i = first; i < times.length && times[i] <= timeMs; i++) {
        if (!(present[i] & (1 << dancer)) || times[i] - times[i - 1] > song.maxInterpolationGapMs) {
          left.fromHand = right.fromHand = null;
          break;
        }
        const ok = frameQuality(frames, i, dancer).scoreEligible;
        if (!ok[13] || !ok[15]) left.fromHand = null;
        if (!ok[14] || !ok[16]) right.fromHand = null;
      }
    }
  }
}

// A retry can use the same loaded song. The selection depends only on which
// tracks are followed. Colours and player order are applied at draw time.
const sheets = new WeakMap<SongBundle, Map<number, MoveCue[]>>();

export function createMoveCues(bundle: SongBundle, cast: Cast): readonly MoveCue[] {
  const key = cast.reduce((mask, dancer) => mask | (1 << dancer), 0);
  let byCast = sheets.get(bundle);
  if (!byCast) sheets.set(bundle, byCast = new Map());
  let cues = byCast.get(key);
  if (!cues) {
    cues = buildSheet(bundle, cast);
    byCast.set(key, cues);
  }
  return cues;
}

/** Use human targets even when a song animates the characters directly. */
function buildSheet(bundle: SongBundle, cast: Cast): MoveCue[] {
  const { song, choreography } = bundle;
  const { times, markers } = choreography;
  const start = Math.max(song.playableStartMs, times[0]), end = Math.min(song.playableEndMs, times[times.length - 1]);
  if (!cast.length || !Number.isFinite(end - start) || start > end) return [];

  // Only an explicit cue sheet supplies titles. Keep authors' times, including offbeat accents.
  const sheet = (markers ?? []).filter(m => m.kind === 'note' && /^cue:\s*\S/i.test(m.label)
    && m.timeMs >= song.playableStartMs && m.timeMs < song.playableEndMs).sort((a, b) => a.timeMs - b.timeMs);
  const sample = cueSampler(bundle, cast, !sheet.length);
  const cues = sheet.length ? [] : detectMoves(sample, start, end);
  for (const { timeMs, label } of sheet) {
    if (timeMs - (cues.at(-1)?.timeMs ?? -Infinity) < 1000) continue;
    const poses = sample(timeMs);
    const title = Array.from(label.slice(4).trim().replace(/\s+/g, ' ')).slice(0, 32).join('');
    if (poses.length) cues.push({ timeMs, label: title, poses });
  }

  addSweeps(cues, sample, choreography);
  return cues;
}
