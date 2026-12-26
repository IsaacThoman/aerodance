// Song Select and game layouts in 1600x900 (16:9) or 1200x900 (4:3) design units.
import type { Rect } from '../ui/draw.ts';

// Both phases: back button + heading, top left (under the server HUD).
export const BACK = { x: 166, y: 150, r: 30 };

// List phase: songs down the left, `shown` at a time (the rest scroll into view), with a
// scrollbar beside them while there are more. rowRect(i) is the ith row in view.
export const ROWS = { x: 128, y: 258, w: 640, h: 88, gap: 16, shown: 5 };
export const rowRect = (i: number): Rect => ({ x: ROWS.x, y: ROWS.y + i * (ROWS.h + ROWS.gap), w: ROWS.w, h: ROWS.h });
export const SCROLLBAR = { x: ROWS.x + ROWS.w + 22, y: ROWS.y, w: 10, h: ROWS.shown * (ROWS.h + ROWS.gap) - ROWS.gap };
export const RETRY = { x: 128, y: 340, w: 300, h: 80 };

// Preview phase: title top left; anything worth saying (a stage or audio that couldn't
// load) sits bottom left.
export const PREVIEW_NOTE = { x: 128, y: 830 };

// Gameplay: each player's score in a top corner. Player 1 top left, player 2 top right; with
// three or four players, players 1 and 2 share the left corner and the rest the right, in the
// order they stand. Each score is centred at playerHudX: as far in from its side of the screen
// in a 4:3 display as in 16:9, with its top at PLAYER_HUD_TOP (judgements pop up above it).
export const PLAYER_HUD_TOP = 100;
// Centres as fractions of the 16:9 screen, by player count.
const PLAYER_HUD_X: Record<number, readonly number[]> = { 1: [0.1], 2: [0.1, 0.9], 3: [0.08, 0.22, 0.9], 4: [0.08, 0.22, 0.78, 0.92] };
export const playerHudX = (id: number, playerCount: number, width = 1600) => {
  const x = PLAYER_HUD_X[playerCount]?.[id] ?? 0.5;
  return x < 0.5 ? x * 1600 / width : 1 - (1 - x) * 1600 / width;
};

// Gameplay overlay (GameScreen.jsx).
// The mirror, top centre between the scores (narrow enough for four in 4:3): every player's
// character cutout on a dark glass, under a strip `top` tall along its top holding the pause icon.
export const GAME_MIRROR = { x: 656, y: 24, w: 288, h: 196, top: 34 };
export const GAME_PAUSE = { x: GAME_MIRROR.x + GAME_MIRROR.w / 2, y: GAME_MIRROR.y + 20, r: 30 };
export const GAME_READY_START = { x: 610, y: 690, w: 380, h: 96 };
export const GAME_READY_BACK = { x: 166, y: 150, r: 30 };
// Webcam calibration: one glass card with the setup preview (pressed to start the camera, or
// with No camera to continue without one) over the camera picker. The shared hold runs along
// the bottom of the preview.
export const GAME_CALIBRATION_PREVIEW = { x: 448, y: 284, w: 704, h: 396 };
export const GAME_CALIBRATION_CARD = { x: 404, y: 240, w: 792, h: 574 };
export const GAME_CALIBRATION_PROGRESS = { x: 488, y: 646, w: 624, h: 12 };
const CALIBRATION_PICKER = { x: 500, y: 720, w: 600, h: 58 };
export const GAME_CALIBRATION_CAMERA = {
  prev: { x: CALIBRATION_PICKER.x, y: CALIBRATION_PICKER.y, w: 80, h: CALIBRATION_PICKER.h },
  next: { x: CALIBRATION_PICKER.x + CALIBRATION_PICKER.w - 80, y: CALIBRATION_PICKER.y, w: 80, h: CALIBRATION_PICKER.h },
};
// Minigames share the pause controls, with no move setting.
function pauseLayout(song: boolean) {
  const panel = { x: 560, y: song ? 242 : 250, w: 480, h: song ? 508 : 420 };
  const row = (i: number) => ({ x: 610, y: panel.y + 90 + (song ? 100 : 104) * i, w: 380, h: 84 });
  return {
    GAME_PAUSE_PANEL: panel,
    GAME_RESUME: row(0),
    GAME_RESTART: row(1),
    GAME_MOVE_CUES: row(2),
    GAME_QUIT: row(song ? 3 : 2),
  };
}
const songPause = pauseLayout(true), minigamePause = pauseLayout(false);
export const { GAME_PAUSE_PANEL, GAME_RESUME, GAME_RESTART, GAME_MOVE_CUES, GAME_QUIT } = songPause;
// Results: the scoreboard down the left (the stage and its winner on the right). The winner
// large on top, `top` tall, then a `row` per other player and `pad` under them; a solo round
// has its judgements, `stats` tall, instead. Play again and Song select sit side by side under
// it, `gap` below and as wide together as the board. Its height, and so the buttons' place,
// follow the player count: resultsRetry(2) is the two-player Play again.
export const RESULTS_BOARD = { x: 64, y: 222, w: 600, top: 150, row: 72, pad: 18, stats: 104, gap: 20, buttonH: 80, buttonGap: 20 };
export const resultsBoard = (players: number): Rect => {
  const b = RESULTS_BOARD;
  return { x: b.x, y: b.y, w: b.w, h: b.top + (players <= 1 ? b.stats : (players - 1) * b.row + b.pad) };
};
const resultsButton = (players: number, i: number): Rect => {
  const b = RESULTS_BOARD;
  const board = resultsBoard(players);
  const w = (b.w - b.buttonGap) / 2;
  return { x: b.x + i * (w + b.buttonGap), y: board.y + board.h + b.gap, w, h: b.buttonH };
};
export const resultsRetry = (players: number) => resultsButton(players, 0);
export const resultsSongs = (players: number) => resultsButton(players, 1);
// Song Select preview: Dance! starts the song for real, bottom right, with Dancers beside it
// (a song with more than one dancer), which opens the dancers screen.
export const DANCE = { x: 1172, y: 730, w: 300, h: 96 };
export const DANCERS = { x: 812, y: 730, w: 340, h: 96 };
// The dancers screen, like the results: a glass row per player down the left (each tapping the
// dancer they follow), the stage's dancers facing the camera on the right, and Auto (players
// take the dancers in turn) stacked over Dance! bottom right.
/** On the dancers screen the stage's picture moves right by this share of its width, as on the results. */
export const CAST_SHIFT = 0.2;
/** On the dancers screen the stage's picture rises by this share of its height, its dancers clear of Auto. */
export const CAST_LIFT = 0.1;
export interface CastLayout { rows: Rect[]; auto: Rect; dance: Rect; }
/** Player i's row on the dancers screen, with this many players (four by default). */
export const castRow = (i: number, players = 4) => gameLayout().castRow(i, players);

export function gameLayout(width = 1600, round: 'song' | 'minigame' = 'song') {
  const pause = round === 'song' ? songPause : minigamePause;
  const dx = (width - 1600) / 2;
  const compact = width === 1200;
  const centered = <T extends { x: number }>(shape: T): T => ({ ...shape, x: shape.x + dx });
  const rows = { ...ROWS, x: compact ? 72 : ROWS.x, w: compact ? 540 : ROWS.w };
  const dance = { ...DANCE, x: width - (compact ? 72 : 128) - DANCE.w };
  // The rows start under the song's title, shorter with three or four players.
  const cast = (players: number): CastLayout => {
    const h = players > 2 ? 76 : 88, w = compact ? 480 : 560;
    return {
      rows: Array.from({ length: players }, (_, i) => ({ x: rows.x, y: 326 + i * (h + 14), w, h })),
      auto: { x: dance.x, y: dance.y - 16 - 80, w: dance.w, h: 80 },
      dance,
    };
  };
  return {
    BACK: { ...BACK, x: compact ? 110 : BACK.x },
    ROWS: rows,
    rowRect: (i: number): Rect => ({ x: rows.x, y: rows.y + i * (rows.h + rows.gap), w: rows.w, h: rows.h }),
    SCROLLBAR: { ...SCROLLBAR, x: rows.x + rows.w + 22 },
    RETRY: { ...RETRY, x: rows.x },
    PREVIEW_NOTE: { ...PREVIEW_NOTE, x: rows.x },
    DANCE: dance,
    DANCERS: { ...DANCERS, x: width - (compact ? 72 : 128) - DANCE.w - 20 - DANCERS.w },
    cast,
    castRow: (i: number, players = 4): Rect => cast(players).rows[i],
    CAST_AUTO: cast(2).auto,
    GAME_MIRROR: centered(GAME_MIRROR),
    GAME_PAUSE: centered(GAME_PAUSE),
    GAME_READY_START: centered(GAME_READY_START),
    GAME_READY_BACK: { ...GAME_READY_BACK, x: compact ? 110 : GAME_READY_BACK.x },
    GAME_CALIBRATION_PREVIEW: centered(GAME_CALIBRATION_PREVIEW),
    GAME_CALIBRATION_CARD: centered(GAME_CALIBRATION_CARD),
    GAME_CALIBRATION_PROGRESS: centered(GAME_CALIBRATION_PROGRESS),
    GAME_CALIBRATION_CAMERA: { prev: centered(GAME_CALIBRATION_CAMERA.prev), next: centered(GAME_CALIBRATION_CAMERA.next) },
    GAME_PAUSE_PANEL: centered(pause.GAME_PAUSE_PANEL),
    GAME_RESUME: centered(pause.GAME_RESUME),
    GAME_RESTART: centered(pause.GAME_RESTART),
    GAME_MOVE_CUES: centered(pause.GAME_MOVE_CUES),
    GAME_QUIT: centered(pause.GAME_QUIT),
  };
}
