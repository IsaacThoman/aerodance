import { finite } from '../choreography.ts';
import type { FrameSize, Landmark, PlayerCount, Point3 } from '../choreography.ts';
import { isTrackedHand } from '../webcamRecord.ts';
import type { LivePose, TrackedHand } from '../webcamRecord.ts';
import { SLOT_FORGET_MS } from './hands.ts';
import type { PicturePoint } from './hands.ts';
import { detectedConfidence } from './slots.ts';
import type { DetectedLandmark } from './slots.ts';

/*
 * Who is who in the camera picture. MediaPipe reports the people it finds in no stable order,
 * and often misses one for a few frames, so each player is a person followed from frame to
 * frame, with a place in the line-up:
 *
 * - Each result's people are given to players all at once, in the cheapest way: a player just
 *   seen takes the person where they were heading (and nobody farther than that); a player
 *   missing for a moment takes a person seen twice near their place; and nobody's place in the
 *   left-to-right line-up changes unless they were followed through it. What a person looks
 *   like (their clothes' colours, appearance.ts) counts too, once it tells the players apart.
 * - A player's place is where they last stood clear of the others. Until everyone has been in
 *   view at once, numbers are provisional; then the players are numbered left to right (P1 on
 *   the left of the mirrored preview), and from then on each number follows its person.
 * - Players who come close enough to overlap can't be told apart by where they are, and the
 *   model may swap or merge them. Such players are tangled until they're apart again; then
 *   they're told apart by their looks when those differ clearly, and otherwise put back in the
 *   order they stood in before.
 * - A player whose person has looked like another player for a while becomes that player, and
 *   one whose person doesn't look like them while somebody else in view does takes them back.
 *
 * One or two players are looked for in the whole picture, asking for exactly that many people;
 * three or four in a strip each (tiles.ts). When extra detections are available, they are
 * ignored while every player is found, and
 * somebody who has been in view beside all the players is a bystander: they can take a missing
 * player's number only once that player has been gone a while.
 *
 * A detection's extras (its world landmarks and hands, for the 'hands' detail) stay with its
 * body, so they follow their person through all of this to the player's pose.
 */

// Shoulders, elbows, wrists, hips, knees, ankles: what tells two people apart up close.
const LIMBS = [11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28];
const RELIABLE = 0.5;
const PLACE_SEEN = 0.3;
/**
 * A body whose size (its torso) is less than SQUASHED of the height of its head, torso and legs
 * is a squashed copy of somebody, not a person; so is one less than TINY the size of somebody
 * whose body its torso is inside.
 */
const SQUASHED = 0.06, TINY = 0.35;
/** Velocity decays over this long, so a prediction never runs far. */
const VELOCITY_MS = 300;
/** A player seen this recently is followed by motion; after that, found again near their place. */
const FRESH_MS = 250;
/** How far (in body sizes) a followed player may be from their prediction, and how much bigger or smaller (log). */
const GATE = 0.7, GROWTH = 0.4;
/** How far from their place a missing player may be found again: grows the longer they're gone. */
const RETURN = 1.0, RETURN_GROWTH = 2.0;
/** A player missing this long can be found anywhere, and gives up their number to a new person. */
const RESERVE_MS = 1500;
/**
 * Until then, somebody less than SHRUNK of a missing player's size (seated, or farther back) isn't
 * them back at their place. In the first recorded two-player sessions a player the model lost for
 * 0.75 s, standing in plain view, was found again as a bystander seated behind and beside her, 0.42
 * her size and 2.3 of the bystander's own body sizes from her place: inside RETURN's reach, since
 * that is measured in the size of whoever is found. (Bigger is let through: a player may step
 * nearer the camera.)
 */
const SHRUNK = 0.6;
/** Before they're first numbered, everyone must have been in this many results (not a glitch of the model's). */
const LINE = 10;
/** A person seen again within this long (near where they were) is the same person (a bystander, BYSTANDER_GAP_MS). */
const SEEN_GAP_MS = 1000, BYSTANDER_GAP_MS = 5000;
/** Somebody seen in this many results beside all the players just seen (and NEAR body sizes from any missing player's place) is a bystander... */
const BYSTANDER = 10, NEAR = 2;
/** ...who can only take the number of a player gone this long. */
const LONG_MS = 5000;
/**
 * For this long after somebody new takes a missing player's number (or the player takes it back
 * somewhere else), the player can have it back: somebody their size who came into view since,
 * standing at the player's place for RESTORE results running.
 */
const RESTORE_MS = 30000, RESTORE = 8;
/**
 * Players closer than this (in body sizes) overlap; farther than APART they're clearly apart.
 * Side by side, shoulder to shoulder, two people are about 0.75 apart.
 */
const CLOSE = 0.6, APART = 0.9;
/** Tangled players untangle within this long of last overlapping, or not at all. */
const TANGLE_MS = 5000;
/**
 * Tangled players clearly different in size (one nearer the camera) when they met, and again when
 * they part, are told apart by it: one passed in front of the other, and the nearer stays the
 * bigger. (The left-to-right order is for people side by side, whom the model swaps.)
 */
const DEPTH_RATIO = 1.2;
/**
 * A player's home (where they dance) only moves to where they've been slower than PLACE_SPEED
 * (body sizes a second) for HOME_MS: dancers move about it, while somebody walking across in front
 * of a player (whom the model may follow instead of them) would take it with them.
 */
const PLACE_SPEED = 1.5, HOME_MS = 500;
/** Frames of clear looks before they count. */
const LOOKS_SAMPLES = 5;
/** Players whose looks differ this much (mean per channel) can be told apart by them. */
const DISTINCT = 0.06;
/** A player whose person has looked this much more like another player's, lately, is that player. */
const DOUBT = 0.015;
/** A player's person looking this unlike them may be somebody else... */
const STRANGER = 0.05;
/** ...and somebody else in view looking this much more like them, lately and in RECLAIM_RUN results running, is them. */
const RECLAIM = 0.03, RECLAIM_RUN = 10;
/** How fast a player's looks are learnt: from a person who looks like them, or (slowly) unlike them. */
const LEARN = 0.1, LEARN_STRANGER = 0.002;
// Costs, in body sizes of mismatch: a player goes unmatched rather than pay MISS.
const MISS = 4, MOTION = 1, PLACE = 0.3, BACK = 0.3, NEW = 1.5, SMALLER = 2, ORDER = 3, LOOKS = 15, LOOKS_CAP = 2.5;

interface Body {
  landmarks: Landmark[];
  /** All four torso joints are sure; otherwise only continuity may keep this body tracked. */
  sure: boolean;
  /** Torso centre, in picture heights (x scaled by the aspect ratio). */
  x: number; y: number;
  /** Torso length or shoulder width, whichever says more: the body's size in the picture. */
  scale: number;
  /** How high and low its head, torso and legs reach, in picture heights. */
  top: number; bottom: number;
  /** LIMBS in picture heights; null where unreliable. */
  limbs: ({ x: number; y: number } | null)[];
  /** What the person looks like (appearance.ts), when known. */
  looks: readonly number[] | null;
  /** The detection's world landmarks and hands, when it came with them. */
  world: Point3[] | null;
  hands: TrackedHand[] | null;
  /** When this result was taken. */
  seen: number;
  /** The same number for the same person from result to result (while they stay in view)... */
  chain: number;
  /** ...how many recent results they were in, this one included... */
  hits: number;
  /** ...in how many every player was found without them... */
  extra: number;
  /** ...and since when they've been in view. */
  since: number;
}
interface Track { body: Body; vx: number; vy: number; seen: number; }
interface Player {
  track: Track | null;
  /** Where they last stood clear of everyone else (their line-up place until then). */
  place: number;
  /** Where they last stood clear and weren't going anywhere fast, and since when they've been slow: where they dance. */
  home: number; slowSince: number | null;
  /** Their looks, averaged over frames where they stood clear, and how many. */
  looks: number[] | null; samples: number;
  /** Per other player: how much more like them this player's person has looked lately. */
  doubt: number[];
  /**
   * Per person nobody follows (by chain): how much more like this player they've looked than
   * this player's person, lately, and in how many results running.
   */
  claims: Map<number, { margin: number; run: number }>;
  /** Who had this number before somebody new took it, and when; and when the last somebody new did. */
  former: { place: number; scale: number; looks: number[] | null; samples: number; at: number;
    /** Who has been back at the place (by chain), where they were first, and in how many results running. */
    back?: { chain: number; x: number; run: number; seen: number } } | null;
  anew: number;
}

const reliable = (p: Landmark) => p.confidence !== null && p.confidence >= RELIABLE;
const distance = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);
const apart = (a: Body, b: Body) => distance(a, b) > APART * Math.max(a.scale, b.scale);
/** Mean absolute difference of two looks. */
export const looksDistance = (a: readonly number[], b: readonly number[]) => a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0) / a.length;

/** A detection's extras, in the detections' order (each may be missing). */
export interface DetectionExtras {
  world?: readonly (readonly Point3[] | undefined)[];
  hands?: readonly (readonly TrackedHand[] | undefined)[];
}
/** World landmarks as a pose keeps them: all 33, finite (otherwise none). */
const worldOf = (points: readonly Point3[] | undefined) =>
  points?.length === 33 && points.every(p => finite(p.x) && finite(p.y) && finite(p.z)) ? points.map(({ x, y, z }) => ({ x, y, z })) : null;
/** Hands as a pose keeps them: whole ones, one a side. */
const handsOf = (hands: readonly TrackedHand[] | undefined) =>
  hands ? hands.filter((hand, i) => isTrackedHand(hand) && hands.findIndex(other => other.side === hand.side) === i) : null;

function measure(points: readonly DetectedLandmark[], looks: readonly number[] | null, aspect: number, now: number,
  world: readonly Point3[] | undefined, hands: readonly TrackedHand[] | undefined): Body | null {
  if (points.length !== 33) return null;
  const landmarks = new Array<Landmark>(33);
  let top = Infinity, bottom = -Infinity;
  for (let i = 0; i < 33; i++) {
    const p = points[i];
    if (!p || !finite(p.x) || !finite(p.y) || !finite(p.z)) return null;
    const c = detectedConfidence(p);
    if (c !== null && (!finite(c) || c < 0 || c > 1)) return null;
    landmarks[i] = { x: p.x, y: p.y, z: p.z, confidence: c };
    if ((i < 13 || i > 22) && c !== null && c >= RELIABLE) {
      if (p.y < top) top = p.y;
      if (p.y > bottom) bottom = p.y;
    }
  }
  const ls = landmarks[11], rs = landmarks[12], lh = landmarks[23], rh = landmarks[24];
  const torsoJoints = (reliable(ls) ? 1 : 0) + (reliable(rs) ? 1 : 0) + (reliable(lh) ? 1 : 0) + (reliable(rh) ? 1 : 0);
  if (torsoJoints < 3) return null;
  const torso = Math.hypot((ls.x + rs.x - lh.x - rh.x) / 2 * aspect, (ls.y + rs.y - lh.y - rh.y) / 2);
  const shoulders = Math.hypot((ls.x - rs.x) * aspect, ls.y - rs.y);
  // (On real people it's about a third, and above a tenth even bending deep; the model can make
  // a collapsed torso of what's left of somebody hidden from it, with their legs spread below.)
  const size = Math.max(torso, shoulders / 0.75);
  if (size < SQUASHED * (bottom - top)) return null;
  const limbs = new Array<{ x: number; y: number } | null>(LIMBS.length);
  for (let i = 0; i < LIMBS.length; i++) {
    const l = landmarks[LIMBS[i]];
    limbs[i] = reliable(l) ? { x: l.x * aspect, y: l.y } : null;
  }
  return { landmarks, sure: torsoJoints === 4, x: (ls.x + rs.x + lh.x + rh.x) / 4 * aspect, y: (ls.y + rs.y + lh.y + rh.y) / 4, top, bottom,
    scale: Math.max(size, 0.01), looks, world: worldOf(world), hands: handsOf(hands), seen: now, chain: 0, hits: 1, extra: 0, since: now, limbs };
}

function isFound(found: Map<number, Body>, body: Body): boolean {
  for (const v of found.values()) if (v === body) return true;
  return false;
}

/** Whether two results are one person: their joints mostly in the same places. */
function same(a: Body, b: Body) {
  let sum = 0, n = 0;
  a.limbs.forEach((p, i) => { const q = b.limbs[i]; if (p && q) { sum += distance(p, q); n++; } });
  return n >= 4 ? sum / n < 0.35 * Math.min(a.scale, b.scale) : distance(a, b) < 0.3 * Math.min(a.scale, b.scale);
}

/** How unlike a followed player's prediction a body is (in body sizes), or Infinity outside the gate. */
function motion(track: Track, body: Body, now: number) {
  const dt = Math.max(0, now - track.seen);
  const k = VELOCITY_MS * (1 - Math.exp(-dt / VELOCITY_MS));
  const dx = track.vx * k, dy = track.vy * k, s = track.body.scale;
  const position = Math.hypot(body.x - track.body.x - dx, body.y - track.body.y - dy) / s;
  const size = Math.abs(Math.log(body.scale / s));
  if (position > GATE || size > GROWTH) return Infinity;
  let sum = 0, n = 0;
  body.limbs.forEach((p, i) => {
    const q = track.body.limbs[i];
    if (p && q) { sum += Math.hypot(p.x - q.x - dx, p.y - q.y - dy) / s; n++; }
  });
  return 0.5 * position + 0.5 * (n >= 4 ? sum / n : position) + 2 * size;
}

/**
 * The cheapest way to give each row at most one column (and each column at most one row):
 * a row left without one costs `miss`, and `extra` adds a cost for the whole choice. Rows and
 * columns are few (players, and the people in one result), so every choice is tried.
 */
function assign(costs: number[][], columns: number, miss: number, extra: (choice: readonly (number | null)[]) => number = () => 0): (number | null)[] {
  let best: (number | null)[] = costs.map(() => null), bestCost = Infinity;
  const choice: (number | null)[] = [];
  const used = new Set<number>();
  const visit = (row: number, total: number) => {
    if (total >= bestCost) return;
    if (row === costs.length) {
      const all = total + extra(choice);
      if (all < bestCost) { best = [...choice]; bestCost = all; }
      return;
    }
    choice[row] = null; visit(row + 1, total + miss);
    for (let c = 0; c < columns; c++) {
      if (used.has(c) || !Number.isFinite(costs[row][c])) continue;
      used.add(c); choice[row] = c; visit(row + 1, total + costs[row][c]); used.delete(c);
    }
  };
  visit(0, 0);
  return best;
}

export class PlayerTracker {
  playerCount: PlayerCount;
  players: Player[];
  /** Everyone in the last few results, to know who has been seen before. */
  recent: Body[] = [];
  chains = 0;
  /** Pairs of players ((a << 2) | b, a < b) that overlapped, and when they last did. */
  tangled = new Map<number, number>();
  /** Each tangled player's size when they became tangled. */
  tangleSizes = new Map<number, number>();
  /** Whether the players have been numbered in line-up order yet. */
  lined = false;
  constructor(playerCount: PlayerCount) {
    this.playerCount = playerCount;
    this.players = Array.from({ length: playerCount }, () => ({ track: null, place: NaN, home: NaN, slowSince: null, looks: null, samples: 0, doubt: [], claims: new Map(), former: null, anew: -Infinity }));
  }

  /**
   * The players' poses in one result: the detections in MediaPipe's order (with what each
   * person looks like, and their extras, when known), the frame they came from and when it was
   * taken. A pose has world landmarks and hands only when its detection had them.
   */
  update(detections: readonly (readonly DetectedLandmark[])[], input: FrameSize, now: number, looks: readonly (readonly number[] | null | undefined)[] = [],
    extras: DetectionExtras = {}): LivePose[] {
    const aspect = input.width / input.height;
    this.players.forEach((p, id) => { if (!p.track) p.place = p.home = (this.playerCount - id - 0.5) / this.playerCount * aspect; });
    let bodies = detections.map((points, i) => measure(points, looks[i] ?? null, aspect, now, extras.world?.[i], extras.hands?.[i])).filter((b): b is Body => b !== null);
    // Prefer a fully visible copy to a partial one before removing duplicates.
    bodies.sort((a, b) => Number(b.sure) - Number(a.sure));
    // Two results for one person (the model can add a ghost beside someone): keep the first, its
    // surer one. And a tiny one inside somebody is a ghost of them.
    bodies = bodies.filter((b, i) => !bodies.slice(0, i).some(a => same(a, b)));
    bodies = bodies.filter(b => !bodies.some(a => b.scale < TINY * a.scale && Math.abs(b.x - a.x) < 0.5 * a.scale && b.y > a.top && b.y < a.bottom));
    // Who was here before: each person continues one seen lately, if near enough, the closest
    // pairs first: nearest and most alike in size (so somebody new beside a person, or passing
    // behind them, doesn't take over who they were).
    const recent = this.recent.filter(b => now - b.seen <= (b.extra >= BYSTANDER ? BYSTANDER_GAP_MS : SEEN_GAP_MS));
    const pairs = bodies.flatMap(body => recent.map(before => ({ body, before, d: distance(body, before) })))
      .filter(({ before, d }) => d <= (GATE + 0.8 * Math.min(1, (now - before.seen) / 1000)) * before.scale)
      .map(pair => ({ ...pair, cost: pair.d / pair.before.scale + Math.abs(Math.log(pair.body.scale / pair.before.scale)) }))
      .sort((a, b) => a.cost - b.cost);
    const continued = new Set<Body>(), continuing = new Set<Body>();
    for (const { body, before } of pairs) {
      if (continued.has(before) || continuing.has(body)) continue;
      continued.add(before); continuing.add(body);
      body.chain = before.chain; body.hits = before.hits + 1; body.extra = before.extra; body.since = before.since;
    }
    for (const body of bodies) if (!continuing.has(body)) body.chain = ++this.chains;
    this.recent = [...bodies, ...recent.filter(b => !continued.has(b))];

    const found = this.match(bodies, now);
    this.untangle(found);
    this.recognise(found, now);
    this.reclaim(found, bodies, now);
    this.restore(found, bodies, now);
    // (Numbers are provisional until the players are numbered, so nobody is kept from one.)
    if (this.lined) this.witness(bodies, found, now);
    for (const [id, body] of found) this.follow(id, body, now);
    this.tangle(found, now);
    return [...found].map(([playerId, body]): LivePose => ({ playerId, landmarks: body.landmarks, ...(body.world ? { world: body.world } : {}),
      ...(body.hands ? { hands: body.hands } : {}) })).sort((a, b) => a.playerId - b.playerId);
  }

  /**
   * Counts who was in view beside the players: somebody nobody follows, while every player just
   * seen is found, who overlaps none of them (a ghost or somebody half hidden could be one) and
   * stands nowhere near a missing player's place (or the place of one whose number somebody new
   * took) can't be a player. A player is nobody's bystander.
   */
  witness(bodies: Body[], found: Map<number, Body>, now: number) {
    for (const body of found.values()) body.extra = 0;
    if (!found.size || !this.players.every((p, id) => found.has(id) || !p.track || now - p.track.seen > 2 * FRESH_MS)) return;
    const places: number[] = [];
    for (let id = 0; id < this.players.length; id++) {
      const p = this.players[id];
      if (!found.has(id) && p.track) places.push(p.place, p.home);
      if (p.former) places.push(p.former.place);
    }
    for (const body of bodies) {
      if (isFound(found, body)) continue;
      let overlaps = false;
      for (const f of found.values()) if (distance(f, body) <= CLOSE * Math.max(f.scale, body.scale)) { overlaps = true; break; }
      if (overlaps) continue;
      let far = true;
      for (let i = 0; i < places.length; i++) if (Math.abs(body.x - places[i]) / body.scale <= NEAR) { far = false; break; }
      if (far) body.extra++;
    }
  }

  /** Gives this result's people to the players, all at once. */
  match(bodies: Body[], now: number): Map<number, Body> {
    const needed = this.playerCount === 1 ? 1 : 2;
    // Where each player is: just seen, or their place.
    const where = this.players.map(p => p.track && now - p.track.seen <= FRESH_MS ? p.track.body.x : p.place);
    // A player whose number is given up, on whose place another player has stood since, isn't there any more.
    const givenUp = (p: Player) => !!p.track && now - p.track.seen > LONG_MS;
    const superseded = (p: Player, q: Player) => givenUp(p) && !givenUp(q) && Math.abs(p.place - q.place) < CLOSE * q.track!.body.scale;
    const fromPlace = (p: Player, body: Body) => Math.min(Math.abs(body.x - p.place), Number.isFinite(p.home) ? Math.abs(body.x - p.home) : Infinity);
    // (A missing player's home counts against a followed player only where that player couldn't
    // have moved to: a followed player walking over it stays themselves.)
    const nearest = (p: Player, body: Body) => this.players.every((q, i) => q === p || !q.track
      || (!superseded(p, q) && (superseded(q, p) || Math.abs(body.x - where[i])
        > (now - q.track.seen <= FRESH_MS && Number.isFinite(motion(q.track, body, now)) ? Math.abs(body.x - p.place) : fromPlace(p, body)))));
    // Looks count for a player whose looks tell them from every other player (so not for one player alone).
    const recognisable = this.players.map((p, i) => this.playerCount > 1 && p.samples >= LOOKS_SAMPLES && this.players.every((q, j) => i === j || !q.track || this.distinct(i, j)));
    const biggest = Math.max(...bodies.map(b => b.scale));
    // Which players would take which people as somebody new (rather than as themselves).
    const anew = this.players.map(() => new Set<number>());
    const costs = this.players.map((p, i) => bodies.map((body, b) => {
      const track = p.track;
      const away = Math.abs(body.x - p.place) / body.scale;
      // (Somebody who followed a passer-by off has their place moved with them, not their home.)
      const awayHome = Number.isFinite(p.home) ? Math.min(away, Math.abs(body.x - p.home) / body.scale) : away;
      let cost: number;
      // An unsure shoulder or hip shouldn't drop an already followed dancer. Their position
      // and size still have to pass the motion gate; partial bodies cannot acquire a number.
      if (!body.sure && (!track || now - track.seen > FRESH_MS)) return Infinity;
      // A bystander isn't a player (unless the player has been gone a while)...
      if (track && body.extra >= BYSTANDER && now - track.seen <= LONG_MS) return Infinity;
      if (track && now - track.seen <= FRESH_MS) cost = MOTION * motion(track, body, now);
      else if (body.hits < needed) return Infinity;
      // ...but somebody back near a missing player's place (and nearer it than anyone else's), not
      // much smaller than they were, is them...
      else if (track && awayHome <= RETURN + RETURN_GROWTH * (now - track.seen) / 1000 && body.scale >= SHRUNK * track.body.scale && nearest(p, body)) {
        cost = BACK;
        if (body.extra >= BYSTANDER) anew[i].add(b);
      }
      // ...and anybody can take a number nobody has had, or one given up: where they are matters
      // less, and the people in front (bigger in the picture) come first.
      else if (!track || now - track.seen > RESERVE_MS) {
        cost = NEW - PLACE * Math.max(0, away - 2) + SMALLER * Math.log(biggest / body.scale);
        anew[i].add(b);
      }
      else return Infinity;
      cost += PLACE * away;
      // Looks say which player somebody is, but never stop a free player taking them.
      if (recognisable[i] && body.looks) cost += Math.min(LOOKS_CAP, LOOKS * looksDistance(p.looks!, body.looks));
      // Motion, persistence and bystander gates above decide who is eligible. Place and looks
      // rank eligible people; they must never make a lone eligible person more expensive than
      // leaving this player missing forever (old places and clothing samples can be wrong).
      // Keep Infinity for a failed motion gate. Line-up changes still pay ORDER separately.
      return Number.isFinite(cost) ? Math.min(MISS - 0.5, cost) : cost;
    }));
    // Changing places in the line-up costs ORDER, unless the players were followed through it:
    // passing another found player, or the place of one seen lately. Players their looks tell
    // apart are told apart by those instead. (There's no line-up until they're numbered.)
    const order = (choice: readonly (number | null)[]) => {
      let total = 0;
      if (!this.lined) return total;
      for (let a = 0; a < choice.length; a++) for (let b = 0; b < choice.length; b++) {
        const ca = choice[a], cb = choice[b], pa = this.players[a], pb = this.players[b];
        if (a === b || ca === null || (cb !== null && b < a) || !pa.track || !pb.track) continue;
        if (recognisable[a] && recognisable[b] && bodies[ca].looks) continue;
        if (now - pa.track.seen > TANGLE_MS || now - pb.track.seen > TANGLE_MS) continue;
        const margin = 0.5 * bodies[ca].scale;
        if (Math.abs(pa.place - pb.place) < margin) continue;
        const after = bodies[ca].x - (cb === null ? pb.place : bodies[cb].x);
        if (after * Math.sign(pa.place - pb.place) < -margin) total += ORDER;
      }
      return total;
    };
    const choice = assign(costs, bodies.length, MISS, order);
    const found = new Map<number, Body>();
    choice.forEach((c, id) => {
      if (c === null) return;
      found.set(id, bodies[c]);
      // A player found again after a while starts a new track; somebody new taking a missing
      // player's number leaves a note of who had it.
      const p = this.players[id];
      // (Only one who had it a while: not somebody who took it lately, while its note stands.)
      // (Not when their looks, which tell this player from the others, say it's the player themselves.)
      const themselves = recognisable[id] && bodies[c].looks && looksDistance(bodies[c].looks!, p.looks!) < STRANGER;
      if (p.track && anew[id].has(c) && !themselves) {
        if (now - p.anew > RESTORE_MS && (!p.former || now - p.former.at > RESTORE_MS)) p.former = { place: p.place, scale: p.track.body.scale, looks: p.looks, samples: p.samples, at: now };
        p.anew = now;
      }
      if (!p.track || now - p.track.seen > FRESH_MS) p.track = { body: bodies[c], vx: 0, vy: 0, seen: now };
    });
    // Until everyone has been in view at once, numbers are provisional: the first time they all
    // are, in a clear order (none overlapping another) and each for a moment, they're numbered
    // left to right (P1 on the left of the mirrored preview).
    if (!this.lined && found.size === this.playerCount) {
      const all = [...found.values()];
      if (all.every(b => b.sure && b.hits >= LINE) && all.every((a, i) => all.every((b, j) => i === j || Math.abs(a.x - b.x) > CLOSE * Math.max(a.scale, b.scale)))) {
        this.lined = true;
        const players = [...found.keys()].sort((a, b) => found.get(b)!.x - found.get(a)!.x).map(id => ({ ...this.players[id], body: found.get(id)! }));
        // Each stands where they are now. Looks learnt while the numbers were provisional may be
        // anybody's: they're learnt afresh.
        players.forEach(({ body, ...p }, id) => { this.players[id] = { ...p, place: body.x, home: body.x, slowSince: null, looks: null, samples: 0, doubt: [], claims: new Map(), former: null, anew: -Infinity }; found.set(id, body); });
        this.tangled.clear();
      }
    }
    return found;
  }

  /**
   * Where each player stood when last seen (fractions of the picture: their shoulders' middle, else
   * their hips', as hands.ts personAt places people), or null for one not seen within
   * SLOT_FORGET_MS of now (or never). The pose worker gives each player's hand landmarkers to the
   * person nearest where they stood, so the hands follow who the tracker says each player is.
   */
  places(now: number): (PicturePoint | null)[] {
    const out: (PicturePoint | null)[] = new Array(this.players.length);
    for (let i = 0; i < this.players.length; i++) {
      const track = this.players[i].track;
      if (!track || now - track.seen > SLOT_FORGET_MS) { out[i] = null; continue; }
      const lm = track.body.landmarks;
      const ls = lm[11], rs = lm[12];
      if ((ls.confidence ?? 1) >= PLACE_SEEN && (rs.confidence ?? 1) >= PLACE_SEEN) {
        out[i] = { x: (ls.x + rs.x) / 2, y: (ls.y + rs.y) / 2 };
        continue;
      }
      const lh = lm[23], rh = lm[24];
      if ((lh.confidence ?? 1) >= PLACE_SEEN && (rh.confidence ?? 1) >= PLACE_SEEN) {
        out[i] = { x: (lh.x + rh.x) / 2, y: (lh.y + rh.y) / 2 };
        continue;
      }
      out[i] = null;
    }
    return out;
  }

  /** Whether two players' looks are known and differ enough to tell them apart. */
  distinct(a: number, b: number) {
    const pa = this.players[a], pb = this.players[b];
    return !!pa.looks && !!pb.looks && pa.samples >= LOOKS_SAMPLES && pb.samples >= LOOKS_SAMPLES && looksDistance(pa.looks, pb.looks) > DISTINCT;
  }

  /**
   * Puts right a player following another player's person: one whose person has looked more
   * like another player than like them for a while becomes that player (swapping with them if
   * that player's person has looked like the first).
   */
  recognise(found: Map<number, Body>, now: number) {
    for (const [id, body] of found) {
      const p = this.players[id];
      if (!body.looks || !p.looks) continue;
      const own = looksDistance(body.looks, p.looks);
      for (let other = 0; other < this.playerCount; other++) {
        if (other === id) continue;
        // Only somebody who looks like the other player (not merely less unlike them) is them.
        const theirs = this.distinct(id, other) ? looksDistance(body.looks, this.players[other].looks!) : Infinity;
        const margin = theirs < STRANGER ? own - theirs : 0;
        p.doubt[other] = 0.7 * (p.doubt[other] ?? 0) + 0.3 * margin;
      }
    }
    for (const [id, body] of [...found]) {
      const p = this.players[id];
      const other = p.doubt.findIndex((d, i) => i !== id && d > DOUBT);
      if (other < 0 || found.get(id) !== body) continue;
      const q = this.players[other];
      if (found.has(other)) {
        // Each following the other's person: swap.
        if (!(q.doubt[id] > DOUBT / 3)) continue;
        const theirs = found.get(other)!;
        [p.track, q.track] = [q.track, p.track];
        found.set(id, theirs); found.set(other, body);
      } else {
        // The other player, missing for more than a moment, takes this person; this player is
        // missing from now (as if they had just gone out of sight).
        if (q.track && now - q.track.seen <= FRESH_MS) continue;
        q.track = p.track; p.track = p.track && { ...p.track, seen: now - FRESH_MS - 1 };
        found.delete(id); found.set(other, body);
      }
      p.doubt = []; q.doubt = [];
    }
  }

  /**
   * Gives a player back their person: one whose person doesn't look like them, while somebody
   * nobody follows does (for a while), takes that somebody instead.
   */
  reclaim(found: Map<number, Body>, bodies: Body[], now: number) {
    const loose = bodies.filter(b => b.sure && b.looks && !isFound(found, b));
    for (const [id, body] of [...found]) {
      const p = this.players[id];
      if (!body.looks || !p.looks || p.samples < LOOKS_SAMPLES) { p.claims.clear(); continue; }
      const own = looksDistance(body.looks, p.looks);
      const claims = new Map<number, { margin: number; run: number }>();
      for (const other of loose) {
        // Never a bystander (somebody dressed alike could be beside them), unless they came into
        // view since somebody new took this number: the player coming back.
        const theirs = looksDistance(other.looks!, p.looks);
        const margin = own > STRANGER && (other.extra < BYSTANDER || (now - p.anew <= RESTORE_MS && other.since > p.anew)) ? own - theirs : 0;
        const before = p.claims.get(other.chain);
        claims.set(other.chain, { margin: 0.7 * (before?.margin ?? 0) + 0.3 * margin, run: margin > 0 ? (before?.run ?? 0) + 1 : 0 });
      }
      p.claims = claims;
      const [chain] = [...claims].filter(([, c]) => c.margin > RECLAIM && c.run >= RECLAIM_RUN).sort((a, b) => b[1].margin - a[1].margin)[0] ?? [];
      if (chain === undefined) continue;
      const other = loose.find(b => b.chain === chain)!;
      p.track = { body: other, vx: 0, vy: 0, seen: now };
      found.set(id, other);
      loose.splice(loose.indexOf(other), 1, body);
      p.claims.clear();
    }
  }

  /**
   * Gives a number back to the player somebody new took it from, when somebody their size who has
   * come into view since is back at their place for a few results running (a bystander who stood
   * there all along isn't them), while whoever took it is elsewhere, and doesn't look more like them.
   */
  restore(found: Map<number, Body>, bodies: Body[], now: number) {
    for (const [id, p] of this.players.entries()) {
      const former = p.former;
      if (!former) continue;
      if (now - former.at > RESTORE_MS) { p.former = null; continue; }
      const holder = found.get(id);
      const back = bodies.filter(b => b.sure && !isFound(found, b) && b.since > former.at - SEEN_GAP_MS
        && Math.abs(b.x - former.place) / b.scale <= RETURN && Math.abs(Math.log(b.scale / former.scale)) <= GROWTH)
        .sort((a, b) => Math.abs(a.x - former.place) - Math.abs(b.x - former.place))[0];
      // Standing there, not walking past (a result the model misses them in doesn't count either way).
      const still = back && former.back?.chain === back.chain && Math.abs(back.x - former.back.x) <= 0.3 * back.scale;
      if (back) former.back = still ? { ...former.back!, run: former.back!.run + 1, seen: now } : { chain: back.chain, x: back.x, run: 1, seen: now };
      else if (former.back && now - former.back.seen > SEEN_GAP_MS) former.back = undefined;
      if (!back || former.back!.run < RESTORE || (holder && Math.abs(holder.x - former.place) <= APART * holder.scale)) continue;
      if (former.looks && former.samples >= LOOKS_SAMPLES && back.looks && holder?.looks
        && looksDistance(back.looks, former.looks) > looksDistance(holder.looks, former.looks)) continue;
      this.players[id] = { ...p, track: { body: back, vx: 0, vy: 0, seen: now }, place: former.place, home: former.place, slowSince: null, looks: former.looks, samples: former.samples,
        doubt: [], claims: new Map(), former: null, anew: -Infinity };
      found.set(id, back);
    }
  }

  /** Where a player is now: found this time, or last seen. */
  at(id: number, found: Map<number, Body>) { return found.get(id) ?? this.players[id].track?.body; }

  /** Notes which players overlap now (or vanished just now beside someone), and who stands clear. */
  tangle(found: Map<number, Body>, now: number) {
    let tangledMask = 0;
    for (const [key, at] of this.tangled) {
      if (now - at > TANGLE_MS) this.tangled.delete(key);
      else tangledMask |= (1 << (key >> 2)) | (1 << (key & 3));
    }
    for (const id of this.tangleSizes.keys()) if (!(tangledMask & (1 << id))) this.tangleSizes.delete(id);
    for (let a = 0; a < this.playerCount; a++) for (let b = a + 1; b < this.playerCount; b++) {
      const pa = this.at(a, found), pb = this.at(b, found);
      if (!pa || !pb || (!found.has(a) && !found.has(b))) continue;
      if (!found.has(a) || !found.has(b)) { const gone = this.players[found.has(a) ? b : a].track!; if (now - gone.seen > 2 * FRESH_MS) continue; }
      if (distance(pa, pb) < CLOSE * Math.max(pa.scale, pb.scale)) {
        this.tangled.set((a << 2) | b, now);
        tangledMask |= (1 << a) | (1 << b);
        if (!this.tangleSizes.has(a)) this.tangleSizes.set(a, pa.scale);
        if (!this.tangleSizes.has(b)) this.tangleSizes.set(b, pb.scale);
      }
    }
    // (Time slow counts towards a home only while a player is seen clear of others, without a gap.)
    this.players.forEach((p, id) => { if (!found.has(id)) p.slowSince = null; });
    for (const [id, body] of found) {
      const p = this.players[id];
      const clear = this.players.every((q, other) => {
        const there = other === id ? undefined : found.get(other) ?? (q.track && now - q.track.seen <= 2 * FRESH_MS ? q.track.body : undefined);
        return !there || apart(body, there);
      });
      if (!clear || (tangledMask & (1 << id))) { p.slowSince = null; continue; }
      p.place = body.x;
      const track = p.track;
      if (track && Math.hypot(track.vx, track.vy) * 1000 / body.scale > PLACE_SPEED) p.slowSince = null;
      else if (now - (p.slowSince ??= now) >= HOME_MS || !Number.isFinite(p.home)) p.home = body.x;
      // Looks are learnt from a person who doesn't look like them (who may be somebody else) only
      // slowly, and not at all while somebody new has their number (the player may be back).
      if (body.looks && !p.doubt.some(d => d > DOUBT / 3) && now - p.anew > RESTORE_MS) {
        const rate = !p.looks || p.samples < LOOKS_SAMPLES || looksDistance(body.looks, p.looks) <= STRANGER ? LEARN : LEARN_STRANGER;
        p.looks = p.looks ? p.looks.map((v, i) => (1 - rate) * v + rate * body.looks![i]) : [...body.looks];
        p.samples++;
      }
    }
  }

  /**
   * Tangled players who are all found and apart again get their identities back: by their
   * looks when those differ clearly, otherwise in the left-to-right order they stood in before.
   */
  untangle(found: Map<number, Body>) {
    if (!this.tangled.size) return;
    const groups: number[][] = [];
    for (const key of this.tangled.keys()) {
      const a = key >> 2, b = key & 3;
      const joined = groups.filter(g => g.includes(a) || g.includes(b));
      for (const g of joined) groups.splice(groups.indexOf(g), 1);
      groups.push([...new Set([a, b, ...joined.flat()])]);
    }
    for (const group of groups) {
      if (!group.every(id => found.has(id))) continue;
      const bodies = group.map(id => found.get(id)!);
      if (!bodies.every((a, i) => bodies.every((b, j) => i === j || apart(a, b)))) continue;
      let groupMask = 0;
      for (const id of group) groupMask |= 1 << id;
      for (const key of this.tangled.keys()) if (groupMask & ((1 << (key >> 2)) | (1 << (key & 3)))) this.tangled.delete(key);
      const before = group.map(id => this.tangleSizes.get(id));
      for (const id of group) this.tangleSizes.delete(id);
      const unalike = (sizes: readonly (number | undefined)[]) => sizes.every((a, i) => a !== undefined && sizes.every((b, j) => i === j || Math.abs(Math.log(a / b!)) > Math.log(DEPTH_RATIO)));
      let order: Body[];
      if (bodies.every(b => b.looks) && group.every(a => group.every(b => a === b || this.distinct(a, b)))) {
        order = assign(group.map(id => bodies.map(b => looksDistance(this.players[id].looks!, b.looks!))), bodies.length, Infinity).map(i => bodies[i!]);
      } else if (unalike(before) && unalike(bodies.map(b => b.scale))) {
        const bySize = [...group].sort((a, b) => before[group.indexOf(a)]! - before[group.indexOf(b)]!);
        const bodiesBySize = [...bodies].sort((a, b) => a.scale - b.scale);
        order = group.map(id => bodiesBySize[bySize.indexOf(id)]);
      } else {
        const byPlace = [...group].sort((a, b) => this.players[a].place - this.players[b].place);
        const byX = [...bodies].sort((a, b) => a.x - b.x);
        order = group.map(id => byX[byPlace.indexOf(id)]);
      }
      if (order.every((body, i) => body === bodies[i])) continue;
      // Each player takes over the track of the person they turned out to be.
      const tracks = group.map(id => this.players[id].track);
      group.forEach((id, i) => { this.players[id].track = tracks[bodies.indexOf(order[i])]; found.set(id, order[i]); });
    }
  }

  follow(id: number, body: Body, now: number) {
    const track = this.players[id].track!;
    const dt = now - track.seen;
    if (dt > 0 && dt <= VELOCITY_MS) {
      track.vx = 0.5 * track.vx + 0.5 * (body.x - track.body.x) / dt;
      track.vy = 0.5 * track.vy + 0.5 * (body.y - track.body.y) / dt;
    } else if (dt > VELOCITY_MS) { track.vx = 0; track.vy = 0; }
    track.body = { ...body, scale: dt > 0 ? 0.7 * track.body.scale + 0.3 * body.scale : body.scale };
    track.seen = now;
  }
}
