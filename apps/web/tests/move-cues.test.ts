import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PoseMarker } from '../../../packages/pose/binary.ts';
import { qualityFor } from '../../../packages/pose/choreography.ts';
import { neutralCharacterPose, validatePerformance } from '../../../packages/pose/performance.ts';
import { songChoreographyFromTimeline } from '../../../packages/pose/song.ts';
import type { SongBundle } from '../../../packages/pose/song.ts';
import { createMoveCues } from '../src/game/moveCues.ts';
import { standingPose } from '../src/pose/ReplayPoseSource.ts';
import { bundleFixture } from './fixtures/songBundle.ts';

const cue = (timeMs: number, title = 'Reach'): PoseMarker => ({ timeMs, kind: 'note', label: 'cue: ' + title });
// Stored landmark positions are quantized before projection.
const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 0.001, `${actual} != ${expected}`);
const peaks = [1200, 2800, 4400];

/** A still dancer and one who reaches up three times, with a quiet opening and ending. */
function routine() {
  const { song, choreography } = bundleFixture();
  song.durationMs = choreography.durationMs = 6000;
  song.playableEndMs = choreography.playableEndMs = 5900;
  for (const track of choreography.tracks) {
    track.unscorableIntervals = [];
    track.calibration.torsoLength = 0.24;
  }
  choreography.samples = Array.from({ length: 61 }, (_, n) => {
    const songTimeMs = n * 100;
    const poses = [0, 1].map(playerId => ({ playerId, landmarks: standingPose(0.3 + playerId * 0.4) }));
    const lift = Math.max(0, ...peaks.map(t => 1 - Math.abs(songTimeMs - t) / 400));
    poses[1].landmarks[13].y -= lift * 0.2;
    poses[1].landmarks[15].y -= lift * 0.42;
    return { songTimeMs, poses, quality: qualityFor(poses) };
  });
  const bundle = (...markers: PoseMarker[]): SongBundle => ({ song, choreography: songChoreographyFromTimeline(choreography, { markers }) });
  return { choreography, bundle };
}

test('cue notes alone author the sheet, preserving exact target times and one second of reading room', () => {
  const { bundle } = routine();
  const b = bundle(cue(2087.5, 'Step'), cue(10), cue(1087.5, '  Hands   up '), cue(2087), cue(5900),
    { timeMs: 4000, kind: 'phrase', label: 'cue: A section' },
    { timeMs: 4400, kind: 'note', label: 'Check the edit' });
  const cues = createMoveCues(b, [1, 0, 1, 1]);
  assert.deepEqual(cues.map(c => [c.timeMs, c.label]), [[1087.5, 'Hands up'], [2087.5, 'Step']]);
  assert.deepEqual(cues[0].poses.map(p => p.dancer), [0, 1]);
  assert.deepEqual(createMoveCues(b, [1])[0].poses.map(p => p.dancer), [1]);
  const hand = cues[0].poses[1].left.hand!;
  near(hand.y, (0.55 - 0.42 * (1087.5 - 800) / 400 - 0.56) / 0.24);
});

test('the human target is mirrored once in square torso units even with a direct character performance', () => {
  const b = routine().bundle(cue(1200));
  const pose = neutralCharacterPose();
  pose.leftHand = [-4, 3, 0];
  b.song.performance = { path: 'performance.json', schemaVersion: 1 };
  b.performance = validatePerformance({
    schema: 'aerodance.performance', schemaVersion: 1,
    tracks: [0, 1].map(() => ({ clips: [{ id: 'pose', startMs: 0, endMs: 6000, keys: [{ t: 0, pose }, { t: 6000, pose }] }] })),
  }, 2);
  const [still, raised] = createMoveCues(b, [0, 1])[0].poses;
  near(still.head.y, -1.5);
  near(still.left.shoulder.y, -1);
  near(still.left.hip.x, -0.25);
  near(still.right.hip.x, 0.25);
  near(still.right.foot!.y, 4 / 3);
  near(raised.left.hand!.x, -0.5);
  near(raised.left.hand!.y, (0.13 - 0.56) / 0.24);
  assert.ok(raised.left.fromHand!.y > raised.left.hand!.y + 1);
});

test('exclusions, tracking gaps and eligibility masks apply independently to each dancer and limb', () => {
  const { bundle, choreography } = routine();
  choreography.tracks[0].unscorableIntervals = [{ startMs: 400, endMs: 800, reason: 'Off stage' }];
  const { quality } = choreography.samples[16];
  quality[0].scoreEligible.fill(false);
  for (const j of [11, 12, 23, 24]) quality[0].scoreEligible[j] = true; // Too little to score.
  for (const j of [0, 7, 8, 15, 26]) quality[1].scoreEligible[j] = false;
  choreography.samples = choreography.samples.filter(s => s.songTimeMs < 2600 || s.songTimeMs > 2800);
  const b = bundle(cue(500), cue(1600), cue(2700));
  const cues = createMoveCues(b, [0, 1]);
  assert.deepEqual(cues.map(c => [c.timeMs, c.poses.map(p => p.dancer)]), [[500, [1]], [1600, [1]]]);
  const p = cues[1].poses[0];
  assert.equal(p.left.hand, null);
  assert.equal(p.left.fromHand, null);
  assert.equal(p.right.knee, null);
  assert.equal(p.right.foot, null);
  near(p.head.y, -1.35);
  assert.deepEqual(createMoveCues(b, [0]), [], 'no replacement hints for excluded authored poses');
});

test('sweeps never connect through a tracking gap or a brief score exclusion', () => {
  const { bundle, choreography } = routine();
  choreography.tracks[0].unscorableIntervals = [{ startMs: 950, endMs: 980, reason: 'Cut' }];
  choreography.samples[11].poses.pop();
  choreography.samples[11].quality.pop();
  const poses = createMoveCues(bundle(cue(1200)), [0, 1])[0].poses;
  assert.equal(poses.length, 2);
  for (const p of poses) assert.equal(p.left.fromHand, null);
});

test('a brief wrist dropout suppresses only its own sweep', () => {
  const { bundle, choreography } = routine();
  const lost = structuredClone(choreography.samples[11]);
  lost.songTimeMs = 1150;
  lost.quality[1].scoreEligible[15] = false;
  choreography.samples.splice(12, 0, lost);
  const [pose] = createMoveCues(bundle(cue(1200)), [1])[0].poses;
  assert.ok(pose.left.hand);
  assert.equal(pose.left.fromHand, null);
  assert.ok(pose.right.fromHand);
});

test('motion-based hints land on distinct motion accents, ignoring notes, unreliable BPM and unfollowed dancers', () => {
  const b = routine().bundle({ timeMs: 350, kind: 'note', label: 'Edit later' }, cue(500, '   '));
  assert.deepEqual(createMoveCues(b, [0]), []);
  const cues = createMoveCues(b, [1, 1]);
  assert.equal(cues.length, peaks.length);
  for (const [i, c] of cues.entries()) {
    assert.equal(c.label, '');
    assert.ok(Math.abs(c.timeMs - peaks[i]) < 70);
    if (i) assert.ok(c.timeMs - cues[i - 1].timeMs >= 1300);
  }
  b.song.bpm = Number.MAX_VALUE;
  assert.deepEqual(createMoveCues(b, [1]), cues);
});

test('motion-based hints ignore cuts between static poses', () => {
  const { bundle, choreography } = routine();
  choreography.tracks[0].unscorableIntervals = [{ startMs: 1000, endMs: 1150, reason: 'Cut' }];
  for (const s of choreography.samples) {
    if (s.songTimeMs >= 1100) s.poses[0].landmarks[15].y = 0.15;
  }
  assert.deepEqual(createMoveCues(bundle(), [0]), []);
});

test('a cached pose following a cut remains visible as a target, with no sweep across the cut', () => {
  const { bundle, choreography } = routine();
  choreography.tracks[0].unscorableIntervals = [{ startMs: 1000, endMs: 1050, reason: 'Cut' }];
  const [first] = createMoveCues(bundle(), [0, 1]);
  assert.deepEqual(first.poses.map(p => p.dancer), [0, 1]);
  assert.equal(first.poses[0].left.fromHand, null);
  assert.ok(first.poses[1].left.fromHand);
});

test('extreme metadata and sparse time ranges cannot make sampling unbounded', () => {
  const b = routine().bundle();
  b.song.playableEndMs = Number.MAX_VALUE;
  b.choreography.times[b.choreography.times.length - 1] = Number.MAX_VALUE;
  assert.deepEqual(createMoveCues(b, [0]), []);
  b.song.playableStartMs = NaN;
  assert.deepEqual(createMoveCues(b, [1]), []);
});

test('a retry or a different seat order reuses the same sheet, but a new song range gets its own', () => {
  const b = routine().bundle(cue(1200), cue(2800));
  const cues = createMoveCues(b, [0, 1]);
  assert.equal(createMoveCues(b, [1, 1, 0]), cues);
  assert.notEqual(createMoveCues(b, [1]), cues);
  const clip = { ...b, song: { ...b.song, playableStartMs: 2000 } };
  assert.deepEqual(createMoveCues(clip, [0, 1]).map(c => c.timeMs), [2800]);
});
