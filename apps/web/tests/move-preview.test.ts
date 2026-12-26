import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gameLayout } from '../src/game/layout.ts';
import type { MoveCue, MovePose } from '../src/game/moveCues.ts';
import { poseFit } from '../src/game/moveIcon.ts';
import { loadMoveMode, moveLayout, movesAt, stepMoveMode } from '../src/game/movePreview.ts';
import { PLAYERS } from '../src/game/results.ts';

const sheet = (...times: number[]): MoveCue[] => times.map(timeMs => ({ timeMs, poses: [], label: '' }));

test('previews land at the target time, hold briefly, and leave rests empty', () => {
  const cues = sheet(1800, 3450, 10900);
  const lead = movesAt(cues, 1000, 0);
  assert.deepEqual(lead.map(p => p.ageMs), [-800, -2450]);
  assert.ok(lead[0].distance > 0 && lead[0].distance < 1);
  assert.deepEqual(movesAt(cues, 1800, 0).map(p => p.distance), [0, 1]);
  assert.equal(movesAt(cues, 2000, 0)[0].distance, 0);
  assert.equal(movesAt(cues, 2041, 0)[0].cue, cues[1]);
  assert.deepEqual(movesAt(cues, 5300, 0), []);
  assert.deepEqual(movesAt(cues, 11150, 0), []);
  assert.deepEqual(movesAt(cues, 1000, 0), lead, 'a seek or a retry must be repeatable');
});

test('count-in previews the first pose after a pause without replaying the previous cue', () => {
  const cues = sheet(500, 1500, 2530, 3950);
  assert.ok(movesAt(cues, -2000, 0)[0].distance > 1);
  const resume = movesAt(cues, 0, 1600);
  assert.deepEqual(resume.map(m => m.cue.timeMs), [2530]);
  assert.equal(resume[0].distance, movesAt(cues.slice(2), 0, 1600)[0].distance);
  assert.equal(movesAt(cues, 1601, 1600)[0].cue, cues[2]);
  assert.equal(movesAt(cues, 2530, 2530)[0].distance, 0);
  assert.deepEqual(movesAt([], 0, 0), []);
});

test('uneven intervals keep separate poses and advance continuously through a hand-off', () => {
  const cues = sheet(0, 1000, 2760, 5730, 6830);
  const last = new Map<MoveCue, number>();
  for (let time = -4000; time < 7350; time += 10) {
    const moves = movesAt(cues, time, 0);
    for (const [i, { cue, distance }] of moves.entries()) {
      assert.ok(distance >= 0);
      if (i) assert.ok(distance - moves[i - 1].distance >= 0.75);
      const before = last.get(cue);
      if (before !== undefined) assert.ok(before >= distance && before - distance < 0.011);
      last.set(cue, distance);
    }
  }
  assert.equal(last.size, cues.length);
});

test('lead colours, order and spacing follow the selected roles in both displays', () => {
  for (const width of [1200, 1600]) {
    const duet = moveLayout(width, [1, 1, 0, 1]);
    assert.deepEqual(duet.slots.map(s => [s.dancer, s.look]), [[0, PLAYERS[2]], [1, PLAYERS[0]]]);
    const solo = moveLayout(width, [1, 1]);
    assert.equal(solo.slots[0].cx, 0);
    assert.equal(solo.slots[0].look, PLAYERS[0]);
    assert.ok(solo.slot > duet.slot);
    for (let n = 1; n <= 4; n++) {
      const { slot, step, slots, target, travel } = moveLayout(width, [0, 1, 2, 3].slice(0, n));
      assert.ok(target + slots[0].cx >= slot / 2);
      assert.ok(target + step + slots[n - 1].cx + slot / 2 < width);
      assert.ok(travel > 1);
      assert.ok(step > slot * n);
      const moves = movesAt(sheet(1000, 2100, 3100), 1000, 0, travel);
      assert.ok(moves.every(m => m.distance < travel));
    }
  }
});

test('an extreme reach fits inside the slot and a partial leg does not corrupt the baseline', () => {
  const side = { shoulder: { x: 0, y: -1 }, hip: { x: 0, y: 0 }, elbow: null, hand: null, fromHand: null, knee: null, foot: null };
  const pose: MovePose = { dancer: 0, left: side, right: { ...side, elbow: { x: 1, y: -1 }, hand: { x: 3, y: -2 }, foot: { x: 0.4, y: 1.2 } }, head: { x: 0, y: -1.5 } };
  const { scale, bottom } = poseFit(pose, 112);
  assert.equal(bottom, 1.2);
  assert.ok(scale > 0 && scale * 3.36 < 56);
});

test('move preferences cycle both ways and still work without browser storage', t => {
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw Error('Storage disabled'); } });
  t.after(() => {
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  assert.equal(loadMoveMode(), 'silhouettes');
  assert.equal(stepMoveMode('silhouettes', -1), 'off');
  assert.equal(stepMoveMode('off', 1), 'silhouettes');
  assert.equal(stepMoveMode('silhouettes', 1), 'guides');
});

test('the extra pause control belongs only to a song', () => {
  for (const width of [1200, 1600]) {
    const song = gameLayout(width);
    const mini = gameLayout(width, 'minigame');
    for (const layout of [song, mini]) {
      const { GAME_RESUME, GAME_RESTART, GAME_QUIT, GAME_PAUSE_PANEL } = layout;
      const rows = [GAME_RESUME, GAME_RESTART, ...(layout === song ? [song.GAME_MOVE_CUES] : []), GAME_QUIT];
      for (const [i, row] of rows.entries()) {
        assert.equal(row.x + row.w / 2, width / 2);
        assert.ok(row.y + row.h < GAME_PAUSE_PANEL.y + GAME_PAUSE_PANEL.h);
        if (i) assert.equal(row.y - rows[i - 1].y, row.h + (layout === song ? 16 : 20));
      }
    }
    assert.equal(mini.GAME_QUIT.y, 548);
  }
});
