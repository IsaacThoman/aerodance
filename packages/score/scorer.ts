import { defaultCast, isCast } from '../pose/song.ts';
import type { Cast, SongBundle, SongChoreography } from '../pose/song.ts';
import { JOINTS, NULL_CONFIDENCE } from '../pose/binary.ts';
import { isPlayerCount } from '../pose/choreography.ts';
import type { Landmark, PlayerCount } from '../pose/choreography.ts';
import { FLAT_LIMBS, LIMBS, TOTAL_WEIGHT, angleBetween, lerpDirections, limbDirections, liveUsable } from './features.ts';
import type { LimbDirections } from './features.ts';

/*
 * The dance scorer: each player against the choreography track of the dancer they follow
 * (their cast), on song time. docs/scoring.md explains the method and every constant below;
 * change SCORER_VERSION whenever a change would move scores, so saved bests stay comparable.
 *
 * const scorer = createScorer(bundle, playerCount, cast?);  // cast: defaultCast without one
 * scorer.addSample(playerId, songTimeMs, landmarks, aspect);  // live poses, any order
 * scorer.advance(songTimeMs);  // every live sample up to here has arrived
 * scorer.finish();             // the song is over: score what's left
 * scorer.result(playerId);     // { score, accuracy, grade, judgements, combo, ... }
 * const off = scorer.onJudgement(({ playerId, judgement, songTimeMs, combo }) => ...);
 */

export type Judgement = 'perfect' | 'good' | 'ok' | 'miss';
/** A one-second window's verdict: a judgement, or lost when the player was mostly untracked. */
export type WindowJudgement = Judgement | 'lost';
export type Grade = 'S' | 'A' | 'B' | 'C' | 'F';
export type JudgementCounts = Record<WindowJudgement, number>;
export interface JudgementEvent { playerId: number; judgement: WindowJudgement; score: number; songTimeMs: number; combo: number; }
export interface PlayerResult {
  playerId: number; scorerVersion: number;
  score: number; maxScore: number; accuracy: number;
  /** Accuracy so far, for a live readout: the share of points earned of those played. */
  runningAccuracy: number;
  grade: Grade; judgements: JudgementCounts; combo: number; maxCombo: number;
  /** Share of scored intervals in which the player was tracked. */
  coverage: number;
  meanOffsetMs: number; scoredIntervals: number; possibleIntervals: number;
}
/** One interval's comparison: score in [0, 1], and live, the share of reference limbs tracked. */
export interface IntervalComparison { score: number; live: number; }
export interface Scorer {
  readonly version: number;
  readonly playerCount: PlayerCount;
  addSample(playerId: number, songTimeMs: number, landmarks: readonly Landmark[], aspect: number): void;
  discardAfter(songTimeMs: number): void;
  advance(songTimeMs: number): void;
  finish(): void;
  readonly done: boolean;
  result(playerId: number): PlayerResult;
  results(): PlayerResult[];
  onJudgement(fn: (event: JudgementEvent) => void): () => boolean;
}

export const SCORER_VERSION = 2;
export const MAX_SCORE = 1_000_000;

export const INTERVAL_MS = 100;        // one score per 100 ms of song time
export const WINDOW_INTERVALS = 10;    // one judgement per second
const REF_STEP_MS = 50;                // reference grid, and the timing search step
const SHIFTS_MS = [0, -50, 50, -100, 100, -150, 150];
const MOTION_MS = 300;                 // movement is the change in direction over this span
const MAX_LIVE_GAP_MS = 350;           // interpolate live samples at most this far apart
const MAX_LIVE_REACH_MS = 120;         // otherwise use the nearest sample this close
const HOLD_MS = 300;                   // a limb the tracker loses keeps its direction this long
const SIGMA = 0.8;                     // radians: 15° → 0.90, 30° → 0.66, 60° → 0.18
const MOVING = 0.2;                    // a reference limb moving less than this is holding still
const MOTION_SHARE = 0.4;
const MIN_REFERENCE = 0.5;             // share of limb weight the reference must show to score
const MIN_LIVE = 0.3;                  // below this share of tracked limbs the interval is lost
const LATE_MS = MAX_LIVE_REACH_MS + 150 + 30; // how far past an interval its inputs can reach
// Interval score → share of its points: nothing below FLOOR, everything above CEIL.
const FLOOR = 0.3;
const CEIL = 0.85;
export const JUDGEMENTS: readonly (readonly [Judgement, number])[] = [
  ['perfect', 0.8],
  ['good', 0.65],
  ['ok', 0.45],
  ['miss', -Infinity],
];
const LOST_SHARE = 0.6;
export const GRADES: readonly (readonly [Grade, number])[] = [['S', 0.9], ['A', 0.8], ['B', 0.65], ['C', 0.5], ['F', -Infinity]];

const shiftFactor = (shift: number) => {
  const off = Math.abs(shift);
  return off <= 50 ? 1 : 1 - 0.15 * (off - 50) / 100;
};
// The first row the value reaches; the last row's minimum is -Infinity, so only NaN falls through.
const lookup = <T>(rows: readonly (readonly [T, number])[], value: number) => (rows.find(([, min]) => value >= min) ?? rows[rows.length - 1])[0];
export const pointsShare = (s: number) => Math.min(1, Math.max(0, (s - FLOOR) / (CEIL - FLOOR)));
export const judge = (s: number) => lookup(JUDGEMENTS, s);
export const gradeFor = (accuracy: number) => lookup(GRADES, accuracy);

/**
 * Reference limb directions for each dancer the players follow, on a fixed grid, in one pass
 * over the song. Players who follow the same dancer share its grid, and grids are cached per
 * choreography so retries reuse them.
 */
type ReferenceGrid = (songTimeMs: number) => LimbDirections | null;
const ELIGIBLE_FLAG = 8;
const refGridCache = new WeakMap<SongChoreography, Map<number, ReferenceGrid>>();

const jointEligible = (confidence: Uint8Array, jointFlags: Uint8Array | null, threshold: number, at: number) => {
  if (jointFlags) return (jointFlags[at] & ELIGIBLE_FLAG) !== 0;
  const c = confidence[at];
  return c !== NULL_CONFIDENCE && c >= threshold;
};

function flatLimbDirections(positions: Float32Array, confidence: Uint8Array, jointFlags: Uint8Array | null, threshold: number, base: number, aspect: number): LimbDirections {
  const n = FLAT_LIMBS.length;
  const out: LimbDirections = new Array(n);
  for (let i = 0; i < n; i++) {
    const { a0, a1, b0, b1 } = FLAT_LIMBS[i];
    if (!jointEligible(confidence, jointFlags, threshold, base + a0) ||
        (a1 >= 0 && !jointEligible(confidence, jointFlags, threshold, base + a1)) ||
        !jointEligible(confidence, jointFlags, threshold, base + b0) ||
        (b1 >= 0 && !jointEligible(confidence, jointFlags, threshold, base + b1))) {
      out[i] = null;
      continue;
    }
    const pA0 = (base + a0) * 3, pB0 = (base + b0) * 3;
    let ax = positions[pA0], ay = positions[pA0 + 1];
    if (a1 >= 0) { const pA1 = (base + a1) * 3; ax = (ax + positions[pA1]) / 2; ay = (ay + positions[pA1 + 1]) / 2; }
    let bx = positions[pB0], by = positions[pB0 + 1];
    if (b1 >= 0) { const pB1 = (base + b1) * 3; bx = (bx + positions[pB1]) / 2; by = (by + positions[pB1 + 1]) / 2; }
    const dx = (bx - ax) * aspect;
    const dy = by - ay;
    const len = Math.hypot(dx, dy);
    out[i] = len > 1e-4 ? [dx / len, dy / len] : null;
  }
  return out;
}

function flatLerpLimbDirections(positions: Float32Array, confidence: Uint8Array, jointFlags: Uint8Array | null, threshold: number,
  baseA: number, baseB: number, alpha: number, aspect: number): LimbDirections {
  const n = FLAT_LIMBS.length;
  const out: LimbDirections = new Array(n);
  for (let i = 0; i < n; i++) {
    const { a0, a1, b0, b1 } = FLAT_LIMBS[i];
    if (!jointEligible(confidence, jointFlags, threshold, baseA + a0) || !jointEligible(confidence, jointFlags, threshold, baseB + a0) ||
        (a1 >= 0 && (!jointEligible(confidence, jointFlags, threshold, baseA + a1) || !jointEligible(confidence, jointFlags, threshold, baseB + a1))) ||
        !jointEligible(confidence, jointFlags, threshold, baseA + b0) || !jointEligible(confidence, jointFlags, threshold, baseB + b0) ||
        (b1 >= 0 && (!jointEligible(confidence, jointFlags, threshold, baseA + b1) || !jointEligible(confidence, jointFlags, threshold, baseB + b1)))) {
      out[i] = null;
      continue;
    }
    const iaA0 = (baseA + a0) * 3, ibA0 = (baseB + a0) * 3;
    let ax = positions[iaA0] + (positions[ibA0] - positions[iaA0]) * alpha;
    let ay = positions[iaA0 + 1] + (positions[ibA0 + 1] - positions[iaA0 + 1]) * alpha;
    if (a1 >= 0) {
      const iaA1 = (baseA + a1) * 3, ibA1 = (baseB + a1) * 3;
      ax = (ax + (positions[iaA1] + (positions[ibA1] - positions[iaA1]) * alpha)) / 2;
      ay = (ay + (positions[iaA1 + 1] + (positions[ibA1 + 1] - positions[iaA1 + 1]) * alpha)) / 2;
    }
    const iaB0 = (baseA + b0) * 3, ibB0 = (baseB + b0) * 3;
    let bx = positions[iaB0] + (positions[ibB0] - positions[iaB0]) * alpha;
    let by = positions[iaB0 + 1] + (positions[ibB0 + 1] - positions[iaB0 + 1]) * alpha;
    if (b1 >= 0) {
      const iaB1 = (baseA + b1) * 3, ibB1 = (baseB + b1) * 3;
      bx = (bx + (positions[iaB1] + (positions[ibB1] - positions[iaB1]) * alpha)) / 2;
      by = (by + (positions[iaB1 + 1] + (positions[ibB1 + 1] - positions[iaB1 + 1]) * alpha)) / 2;
    }
    const dx = (bx - ax) * aspect;
    const dy = by - ay;
    const len = Math.hypot(dx, dy);
    out[i] = len > 1e-4 ? [dx / len, dy / len] : null;
  }
  return out;
}

function referenceGrids(bundle: SongBundle, dancers: readonly number[]): Map<number, ReferenceGrid> {
  const { song, choreography } = bundle;
  let cached = refGridCache.get(choreography);
  if (!cached) {
    cached = new Map();
    refGridCache.set(choreography, cached);
  }
  const from = song.playableStartMs - MOTION_MS - 200;
  const count = Math.ceil((song.playableEndMs + 200 - from) / REF_STEP_MS) + 1;
  const missing = dancers.filter((dancer) => !cached.has(dancer)).map((dancer) => {
    const track = choreography.tracks[dancer];
    const { inputWidth, inputHeight } = track.calibration;
    return { dancer, aspect: inputWidth / inputHeight, exclusions: track.exclusions, dirs: new Array<LimbDirections | null>(count) };
  });
  if (missing.length) {
    const { times, present, positions, confidence, jointFlags, playerSlots } = choreography;
    const n = times.length;
    const maxGap = choreography.song.maxInterpolationGapMs;
    const threshold = choreography.song.confidenceThreshold;
    const startMs = song.playableStartMs;
    const endMs = song.playableEndMs;
    let lo = 0;
    for (let i = 0; i < count; i++) {
      const t = from + i * REF_STEP_MS;
      if (!Number.isFinite(t) || t < startMs || t >= endMs || !n || !(t >= times[0] - 1e-5 && t <= times[n - 1] + 1e-5)) {
        for (let g = 0; g < missing.length; g++) missing[g].dirs[i] = null;
        continue;
      }
      while (lo + 1 < n && times[lo + 1] <= t) lo++;
      let exactFrame = -1;
      let alpha = 0;
      if (Math.abs(times[lo] - t) < 1e-5) exactFrame = lo;
      else if (lo + 1 < n && Math.abs(times[lo + 1] - t) < 1e-5) exactFrame = lo + 1;
      else if (lo + 1 >= n || times[lo + 1] - times[lo] > maxGap) {
        for (let g = 0; g < missing.length; g++) missing[g].dirs[i] = null;
        continue;
      } else {
        alpha = (t - times[lo]) / (times[lo + 1] - times[lo]);
      }
      for (let g = 0; g < missing.length; g++) {
        const { dancer, aspect, exclusions, dirs } = missing[g];
        let excluded = false;
        for (let e = 0; e < exclusions.length; e++) {
          if (t >= exclusions[e].startMs && t < exclusions[e].endMs) { excluded = true; break; }
        }
        if (excluded) { dirs[i] = null; continue; }
        const bit = 1 << dancer;
        if (exactFrame >= 0) {
          dirs[i] = present[exactFrame] & bit
            ? flatLimbDirections(positions, confidence, jointFlags, threshold, (exactFrame * playerSlots + dancer) * JOINTS, aspect)
            : null;
        } else {
          dirs[i] = (present[lo] & bit) && (present[lo + 1] & bit)
            ? flatLerpLimbDirections(positions, confidence, jointFlags, threshold, (lo * playerSlots + dancer) * JOINTS, ((lo + 1) * playerSlots + dancer) * JOINTS, alpha, aspect)
            : null;
        }
      }
    }
    // Grid points sit exactly on multiples of REF_STEP_MS from `from`, so lookups are exact.
    for (let g = 0; g < missing.length; g++) {
      const { dancer, dirs } = missing[g];
      cached.set(dancer, (t) => {
        const i = Math.round((t - from) / REF_STEP_MS);
        return i >= 0 && i < count ? dirs[i] : null;
      });
    }
  }
  const result = new Map<number, ReferenceGrid>();
  for (let i = 0; i < dancers.length; i++) result.set(dancers[i], cached.get(dancers[i])!);
  return result;
}

function refWeight(dirs: LimbDirections | null) {
  if (!dirs) return 0;
  let n = 0;
  for (let i = 0; i < LIMBS.length; i++) if (dirs[i]) n += LIMBS[i].weight;
  return n;
}

/**
 * One interval: how well live directions match the reference at a shifted time.
 * Returns { score, live } where live is the share of reference limbs being tracked.
 */
export function compare(live: LimbDirections | null, liveBefore: LimbDirections | null, ref: LimbDirections, refBefore: LimbDirections | null): IntervalComparison {
  let weight = 0, pose = 0, tracked = 0, moving = 0, motion = 0;
  for (let i = 0; i < LIMBS.length; i++) {
    const r = ref[i];
    if (!r) continue;
    const w = LIMBS[i].weight;
    weight += w;
    const l = live ? live[i] : null;
    if (l) {
      tracked += w;
      const theta = angleBetween(l, r);
      pose += w * Math.exp(-((theta / SIGMA) ** 2));
    }
    const rb = refBefore ? refBefore[i] : null;
    if (!rb) continue;
    const drx = r[0] - rb[0], dry = r[1] - rb[1];
    const dr = Math.hypot(drx, dry);
    if (dr < MOVING) continue;
    moving += w;
    const lb = liveBefore ? liveBefore[i] : null;
    if (!l || !lb) continue;
    const miss = Math.hypot(l[0] - lb[0] - drx, l[1] - lb[1] - dry);
    motion += w * Math.max(0, 1 - miss / dr);
  }
  if (!weight) return { score: 0, live: 0 };
  const poseScore = pose / weight;
  const score = moving >= 1 ? (1 - MOTION_SHARE) * poseScore + MOTION_SHARE * (motion / moving) : poseScore;
  return { score, live: tracked / weight };
}

interface LiveSample { t: number; dirs: LimbDirections; }
interface WindowEntry { score: number; lost: boolean; }
interface Track {
  playerId: number; ref: ReferenceGrid; times: number[]; scorable: boolean[]; possible: number; value: number;
  samples: LiveSample[]; next: number; earned: number;
  scored: number; trackedIntervals: number; offsetSum: number; offsetCount: number;
  window: WindowEntry[]; judgements: JudgementCounts; combo: number; maxCombo: number;
}
function createTrack(bundle: SongBundle, playerId: number, ref: ReferenceGrid): Track {
  const { song } = bundle;
  const total = Math.floor((song.playableEndMs - song.playableStartMs) / INTERVAL_MS);
  const times = Array.from({ length: total }, (_, k) => song.playableStartMs + (k + 0.5) * INTERVAL_MS);
  // The scorable set is fixed by the reference alone: missing live input never shrinks it.
  const scorable = times.map((t) => refWeight(ref(t)) >= MIN_REFERENCE * TOTAL_WEIGHT);
  const possible = scorable.filter(Boolean).length;
  return {
    playerId, ref, times, scorable, possible,
    value: possible ? MAX_SCORE / possible : 0,
    samples: [],     // { t, dirs } sorted by song time
    next: 0,         // next interval to score
    earned: 0,       // sum of points shares
    scored: 0, trackedIntervals: 0, offsetSum: 0, offsetCount: 0,
    window: [],      // { score, lost } for the window being filled
    judgements: { perfect: 0, good: 0, ok: 0, miss: 0, lost: 0 },
    combo: 0, maxCombo: 0,
  };
}

function liveAt(track: Track, t: number) {
  const s = track.samples;
  if (!s.length) return null;
  let lo = 0, hi = s.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (s[mid].t <= t) lo = mid + 1; else hi = mid; }
  const before: LiveSample | undefined = s[lo - 1], after: LiveSample | undefined = s[lo];
  let dirs: LimbDirections | null;
  if (before && after && after.t - before.t <= MAX_LIVE_GAP_MS) dirs = lerpDirections(before.dirs, after.dirs, (t - before.t) / (after.t - before.t));
  else {
    const db = before !== undefined ? t - before.t : Infinity;
    const da = after !== undefined ? after.t - t : Infinity;
    dirs = db <= MAX_LIVE_REACH_MS || da <= MAX_LIVE_REACH_MS ? (db <= da ? before!.dirs : after!.dirs) : null;
  }
  if (!dirs) return null;
  let missing = false;
  for (let i = 0; i < dirs.length; i++) if (!dirs[i]) { missing = true; break; }
  if (!missing) return dirs;
  // A limb the tracker lost for a moment keeps its last direction (from earlier samples only).
  const out: LimbDirections = new Array(dirs.length);
  for (let limb = 0; limb < dirs.length; limb++) {
    let d = dirs[limb];
    if (!d) {
      for (let i = lo - 1; i >= 0 && t - s[i].t <= HOLD_MS; i--) {
        if (s[i].dirs[limb]) { d = s[i].dirs[limb]; break; }
      }
    }
    out[limb] = d;
  }
  return out;
}

export function createScorer(bundle: SongBundle, playerCount: PlayerCount, cast: Cast = defaultCast(playerCount, bundle.choreography.tracks.length)): Scorer {
  if (!isPlayerCount(playerCount)) throw Error('Invalid player count');
  if (!isCast(cast, playerCount, bundle.choreography.tracks.length)) throw Error('Invalid cast');
  const grids = referenceGrids(bundle, [...new Set(cast)]);
  const tracks = Array.from({ length: playerCount }, (_, id) => createTrack(bundle, id, grids.get(cast[id])!));
  const listeners = new Set<(event: JudgementEvent) => void>();
  const emit = (event: JudgementEvent) => { for (const fn of listeners) fn(event); };

  function closeWindow(track: Track, songTimeMs: number) {
    const w = track.window;
    track.window = [];
    if (!w.length) return;
    const mean = w.reduce((n, x) => n + x.score, 0) / w.length;
    const lost = w.filter((x) => x.lost).length / w.length >= LOST_SHARE;
    const judgement: WindowJudgement = lost ? 'lost' : judge(mean);
    track.judgements[judgement]++;
    track.combo = judgement === 'miss' || judgement === 'lost' ? 0 : track.combo + 1;
    track.maxCombo = Math.max(track.maxCombo, track.combo);
    emit({ playerId: track.playerId, judgement, score: mean, songTimeMs, combo: track.combo });
  }

  function scoreInterval(track: Track, k: number) {
    const t = track.times[k];
    if (track.scorable[k]) {
      const live = liveAt(track, t);
      const liveBefore = liveAt(track, t - MOTION_MS);
      let best = { score: 0, live: 0 }, bestShift = 0;
      for (const shift of SHIFTS_MS) {
        const ref = track.ref(t + shift);
        if (!ref) continue;
        const c = compare(live, liveBefore, ref, track.ref(t + shift - MOTION_MS));
        const score = c.score * shiftFactor(shift);
        if (shift === 0 || score > best.score) { best = { score, live: c.live }; bestShift = shift; }
      }
      const lost = best.live < MIN_LIVE;
      const score = lost ? 0 : best.score;
      track.earned += pointsShare(score);
      track.scored++;
      if (!lost) track.trackedIntervals++;
      if (score >= JUDGEMENTS[1][1]) { track.offsetSum += bestShift; track.offsetCount++; }
      track.window.push({ score, lost });
    }
    if ((k + 1) % WINDOW_INTERVALS === 0 || k === track.times.length - 1) closeWindow(track, t + INTERVAL_MS / 2);
  }

  const scorer: Scorer = {
    version: SCORER_VERSION,
    playerCount,
    /** A live pose at its song time (from capture time, not arrival). Duplicates replace. */
    addSample(playerId, songTimeMs, landmarks, aspect) {
      const track = tracks[playerId];
      if (!track || !Number.isFinite(songTimeMs)) return;
      const dirs = limbDirections(landmarks, aspect, liveUsable(landmarks));
      const s = track.samples;
      const n = s.length;
      if (n === 0 || s[n - 1].t < songTimeMs) {
        s.push({ t: songTimeMs, dirs });
      } else {
        let i = n;
        while (i > 0 && s[i - 1].t > songTimeMs) i--;
        if (i > 0 && s[i - 1].t === songTimeMs) s[i - 1] = { t: songTimeMs, dirs };
        else s.splice(i, 0, { t: songTimeMs, dirs });
      }
    },
    /** Live samples after this song time are dropped (a pause or a seek back). */
    discardAfter(songTimeMs) {
      for (const track of tracks) {
        while (track.samples.length && track.samples[track.samples.length - 1].t > songTimeMs) track.samples.pop();
      }
    },
    /** Score every interval whose inputs are complete by this song time. */
    advance(songTimeMs) {
      for (const track of tracks) {
        while (track.next < track.times.length && track.times[track.next] + LATE_MS <= songTimeMs) {
          scoreInterval(track, track.next++);
        }
        // Old samples are no longer needed once intervals well past them are scored.
        const keepFrom = (track.times[track.next] ?? Infinity) - MOTION_MS - 400;
        let drop = 0;
        while (drop < track.samples.length - 2 && track.samples[drop + 1].t < keepFrom) drop++;
        if (drop >= 16) track.samples.splice(0, drop);
      }
    },
    finish() {
      for (const track of tracks) while (track.next < track.times.length) scoreInterval(track, track.next++);
    },
    get done() { return tracks.every((t) => t.next >= t.times.length); },
    result(playerId) {
      const t = tracks[playerId];
      const score = Math.round(t.earned * t.value);
      const accuracy = t.possible ? t.earned / t.possible : 0;
      return {
        playerId,
        scorerVersion: SCORER_VERSION,
        score,
        maxScore: MAX_SCORE,
        accuracy,
        // Accuracy so far, for a live readout: the share of points earned of those played.
        runningAccuracy: t.scored ? t.earned / t.scored : 0,
        grade: gradeFor(accuracy),
        judgements: { ...t.judgements },
        combo: t.combo,
        maxCombo: t.maxCombo,
        coverage: t.scored ? t.trackedIntervals / t.scored : 0,
        meanOffsetMs: t.offsetCount ? t.offsetSum / t.offsetCount : 0,
        scoredIntervals: t.scored,
        possibleIntervals: t.possible,
      };
    },
    results() { return tracks.map((t) => scorer.result(t.playerId)); },
    onJudgement(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  return scorer;
}
