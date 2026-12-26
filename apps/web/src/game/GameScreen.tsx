import { useEffect, useMemo, useRef, useState } from 'react';
import { useThree } from '@react-three/fiber';
import {
  FONT, drawCaps, drawDancer, drawDarkGlassPanel, drawGlassButton, drawHeader, drawHeadline as headline, drawProgress, drawShadowText,
  ellipsize, glassCorner, ICONS, roundRect,
} from '../ui/draw.ts';
import type { Face, Rect } from '../ui/draw.ts';
import useCanvasUI from '../ui/useCanvasUI.ts';
import useGlassBlur, { EMPTY_GLASS_FRAME, buttonPane, panelPane } from '../ui/useGlassBlur.ts';
import { CameraSetup, cameraWidgets } from '../connect/cameraSetup.ts';
import type { CameraWidget } from '../connect/cameraSetup.ts';
import { COUNTDOWN_MS, READY_HOLD_MS } from './GameSession.ts';
import type { GamePhase, GameSession, Readiness } from './GameSession.ts';
import { drawCalibration, drawCameraInterrupted } from './calibrationCard.ts';
import type { JudgementEvent, PlayerResult, WindowJudgement } from '../../../../packages/score/scorer.ts';
import type { CameraInput } from '../pose/CameraInput.ts';
import { PLAYERS, backOut, clamp01 } from './results.ts';
import { watchInterruptions } from './interruptions.ts';
import { getMixer } from '../audio/mixer.ts';
import { leadOf } from '../../../../packages/pose/song.ts';
import { gameLayout, PLAYER_HUD_TOP, playerHudX } from './layout.ts';
import { displayDesign } from '../display.ts';
import { createMoveCues } from './moveCues.ts';
import { drawMovePreview, drawMoveSample, loadMoveMode, MODE_NAMES, moveLayout, movesAt, stepMoveMode } from './movePreview.ts';
import type { MovePreview } from './movePreview.ts';
import MirrorDancers from './MirrorDancers.tsx';
import type { MirrorView } from './MirrorDancers.tsx';

/**
 * The gameplay overlay, drawn in-engine over the song's stage (StageView draws the dancers):
 *
 *   calibrating camera setup: the preview, which starts the camera when pressed (the phone
 *              pairs by itself), over the camera picker; every player holds still together for
 *              2.5 seconds. With No camera picked, the preview is a No camera button that
 *              starts the song straight away
 *   ready      the countdown starts once everyone has been tracked for a second
 *              (or Start now)
 *   countdown  3, 2, 1 from the song's scheduled start
 *   playing    each player's score, combo and judgements in the top corners, the mirror
 *              (every player's live character as a cutout, top centre; MirrorDancers), a
 *              preview of the next move, and a pause button (Escape, a hidden tab, or an interruption:
 *              a phone call taking the audio, or iOS taking the camera; interruptions.ts)
 *   paused     Resume (with a fresh countdown), Restart, Move cues, Song select, and why the song can't
 *              go on yet: the audio didn't start again, or the camera is muted
 *   results    hands the overlay to ResultsScreen
 *
 * The canvas reports data-game-phase, -game-ready (taking input), -game-countdown, -game-time-ms and -game-scores for tests,
 * the camera's -game-camera-status / -model / -message / -interrupted, and while calibrating -game-calibration-* and -game-pairing.
 *
 * <GameScreen visible session={GameSession} camera={source} onQuit onRetry />
 */

export interface GameScreenProps {
  visible?: boolean;
  session: GameSession | null;
  /** The camera (webcam or phone), set up from the calibration screen. */
  camera: CameraInput;
  onQuit?: () => void;
  onRetry?: () => void;
}
/** A judgement on screen, since s.time = at. */
type Popup = JudgementEvent & { at: number };

const JUDGEMENT_LOOK: Record<WindowJudgement, [label: string, face: Face]> = {
  perfect: ['PERFECT!', ['#fff6cc', '#ffd34d', '#f0a500']],
  good: ['GOOD', ['#ffffff', '#b9fff0', '#2fc7d8']],
  ok: ['OK', ['#ffffff', '#e6f8ff', '#8fc8e8']],
  miss: ['MISS', ['#ffffff', '#ffd2c8', '#ff8a7a']],
  lost: ['LOST TRACKING', ['#ffffff', '#e2e9f2', '#9fb3c8']],
};
const POPUP_S = 0.9;
// The song plays with the live camera (not a replay, and not with No camera).
const usesCamera = (session: GameSession) => !!session.source && session.source.view.sourceKind !== 'replay' && !session.withoutCamera;
// The players' HUD and the mirror show during the song.
const SONG_PHASES: readonly GamePhase[] = ['countdown', 'playing', 'paused', 'finishing'];
// The pause screen's veil over the song.
const VEIL = 0.35;
const MIRROR_BY_WIDTH: Record<number, ReturnType<typeof gameLayout>['GAME_MIRROR']> = {
  1600: gameLayout(1600).GAME_MIRROR,
  1200: gameLayout(1200).GAME_MIRROR,
};
const GAME_DATA_KEYS = [
  'gamePhase', 'gameReady', 'gameCountdown', 'gameTimeMs', 'gameScores', 'gameMoveCues', 'gameCueMs', 'gameCueDancers',
  'gameCalibrationProgress', 'gameCalibrationPlayers', 'gameCalibrationPreview', 'gameCalibrationVideo',
  'gameCameraStatus', 'gameCameraModel', 'gameCameraMessage', 'gameCameraInterrupted', 'gamePairing',
] as const;

function syncDataset(dataset: DOMStringMap, cache: Record<string, string>, key: string, value: string) {
  if (cache[key] === value) return;
  cache[key] = value;
  dataset[key] = value;
}

// Without a camera (tracking false) there is nothing to say about tracking. A player sharing
// a dancer someone before them follows (lead) is shown that dancer's colour beside their name:
// the one on the stage to follow.
function drawPlayerHud(g: CanvasRenderingContext2D, id: number, count: number, lead: number, result: PlayerResult | undefined, readiness: Readiness | undefined, popups: readonly Popup[], now: number, tracking: boolean, width: number) {
  const cx = playerHudX(id, count, width) * width;
  const top = PLAYER_HUD_TOP;
  const p = PLAYERS[id];
  // Three or four panels share the corners, so their text is smaller.
  const crowd = count > 2;
  drawCaps(g, `PLAYER ${id + 1}`, cx, top + 19, { size: 18, align: 'center' });
  if (lead !== id) {
    g.save();
    g.font = `800 18px ${FONT}`;
    const half = (g.measureText(`PLAYER ${id + 1}`).width + 9 * 4) / 2;
    const followed = PLAYERS[lead], fill = g.createLinearGradient(0, top + 2, 0, top + 34);
    [followed.light, followed.color, followed.dark].forEach((color, i) => fill.addColorStop(i / 2, color));
    g.shadowColor = 'rgba(0, 34, 84, 0.7)';
    g.shadowBlur = 6;
    g.shadowOffsetY = 2;
    drawDancer(g, cx - half - 16, top + 34, 32, fill);
    g.restore();
  }
  headline(g, (result?.score ?? 0).toLocaleString('en-US'), cx, top + (crowd ? 66 : 76), crowd ? 36 : 46, ['#ffffff', p.light, p.color], crowd ? 200 : 300);
  if (result && result.combo > 1) drawShadowText(g, `${result.combo} combo`, cx, top + (crowd ? 94 : 108), { size: crowd ? 18 : 22, weight: 800, align: 'center', color: '#bff4ff' });
  if (tracking && readiness === 'missing') drawShadowText(g, crowd ? 'Step back in' : 'Step back into view', cx, top + (crowd ? 120 : 138), { size: crowd ? 17 : 20, weight: 700, align: 'center', color: '#ffe27a' });
  // The newest judgement pops in over the score and floats up.
  const pop = popups.filter((j) => j.playerId === id && (tracking || j.judgement !== 'lost')).at(-1);
  if (pop) {
    const age = now - pop.at;
    if (age < POPUP_S) {
      const [label, face] = JUDGEMENT_LOOK[pop.judgement];
      g.save();
      g.globalAlpha *= 1 - clamp01((age - POPUP_S * 0.6) / (POPUP_S * 0.4));
      const s = backOut(clamp01(age / 0.22));
      g.translate(cx, top - 24 - age * 30);
      g.scale(s, s);
      headline(g, label, 0, 0, pop.judgement === 'lost' ? 26 : 38, face, crowd ? 200 : 320);
      g.restore();
    }
  }
}

// The mirror's dark glass; MirrorDancers draws the players' cutouts over it.
function drawMirror(g: CanvasRenderingContext2D, { x, y, w, h }: Rect) {
  g.save();
  roundRect(g, x, y, w, h, 18);
  g.fillStyle = 'rgba(0, 0, 0, 0.55)';
  g.fill();
  g.lineWidth = 2;
  g.strokeStyle = 'rgba(255, 255, 255, 0.25)';
  g.stroke();
  g.restore();
}

export default function GameScreen({ visible = false, session, camera: source, onQuit, onRetry }: GameScreenProps) {
  const gl = useThree((state) => state.gl);
  const size = useThree((state) => state.size);
  const designW = displayDesign(size.width, size.height).w;
  const { GAME_CALIBRATION_CAMERA, GAME_CALIBRATION_CARD, GAME_CALIBRATION_PREVIEW, GAME_MIRROR, GAME_MOVE_CUES, GAME_PAUSE, GAME_PAUSE_PANEL, GAME_QUIT, GAME_READY_BACK, GAME_READY_START, GAME_RESTART, GAME_RESUME } = useMemo(() => gameLayout(designW), [designW]);
  const [moveMode, setMoveMode] = useState(loadMoveMode);
  const showMoves = moveMode !== 'off';
  const cues = useMemo(() => session && showMoves ? createMoveCues(session.bundle, session.cast) : [], [session, showMoves]);
  const moveLane = useMemo(() => moveLayout(designW, session?.cast ?? []), [designW, session]);
  const changeMoves = (dir: number) => setMoveMode(stepMoveMode(moveMode, dir));
  const props = useRef({ visible, session, source, onQuit, onRetry });
  props.current = { visible, session, source, onQuit, onRetry };
  const st = useRef<{
    alpha: number;
    popups: Popup[];
    moves: MovePreview[];
    reported: Record<string, string>;
    drawn: string;
    lastSnapshot: unknown;
    mirrorView: MirrorView;
    session?: GameSession | null;
    screen?: string;
  }>({
    alpha: 0,
    popups: [],
    moves: [],
    reported: {},
    drawn: '',
    lastSnapshot: null,
    mirrorView: { rect: MIRROR_BY_WIDTH[1600], w: 1600, h: 900, dim: 0, alpha: 0 },
  }).current;
  // The calibration screen's camera controls (the source's view is always current).
  const [camera] = useState(() => new CameraSetup(() => ({ source: props.current.source, connection: props.current.source.view })));
  // The mirror this frame, for MirrorDancers (null hides it).
  const mirror = useRef<MirrorView | null>(null);
  // Nothing to say about tracking without a camera, or while iOS has it (the pause screen says why).
  const tracking = (session: GameSession) => (!session.withoutCamera || props.current.source.view.status === 'connected') && !(usesCamera(session) && camera.interrupted());

  const live = () => props.current.visible && phase() !== 'results' && st.alpha > 0.3;
  const phase = (): GamePhase => props.current.session?.phase ?? 'loading';
  // Webcam sessions calibrate before the ready check.
  const calibrating = () => !!props.current.session?.webcamCalibration && ['calibrating', 'ready'].includes(phase());

  const ui = useCanvasUI<CameraWidget>({
    priority: 2,
    active: live,
    keyNav: () => ['loading', 'calibrating', 'ready', 'error', 'paused', 'results'].includes(phase()),
    widgets: (): CameraWidget[] => {
      const ph = phase();
      if (calibrating()) {
        // Top to bottom: back, the preview (start camera, or continue without one), the camera picker.
        const list: CameraWidget[] = [{ id: 'quit', circle: GAME_READY_BACK }];
        if (camera.none()) list.push({ id: 'skip', rect: GAME_CALIBRATION_PREVIEW, primary: true });
        else if (!camera.active() && !camera.pairsItself()) list.push({ id: 'start-camera', rect: GAME_CALIBRATION_PREVIEW, primary: true });
        return [...list, ...cameraWidgets(GAME_CALIBRATION_CAMERA)];
      }
      if (['ready', 'calibrating', 'loading', 'error'].includes(ph)) {
        const list: CameraWidget[] = [{ id: 'quit', circle: GAME_READY_BACK }];
        if (ph === 'ready') list.push({ id: 'start', rect: GAME_READY_START, corner: glassCorner(GAME_READY_START.h), primary: true });
        return list;
      }
      if (ph === 'countdown' || ph === 'playing') return [{ id: 'pause', circle: GAME_PAUSE, nav: false }];
      if (ph === 'paused') {
        const corner = glassCorner(GAME_RESUME.h);
        return [
          { id: 'resume', rect: GAME_RESUME, corner, primary: true },
          { id: 'restart', rect: GAME_RESTART, corner },
          { id: 'moves', rect: GAME_MOVE_CUES, corner },
          { id: 'quit', rect: GAME_QUIT, corner },
        ];
      }
      return [];
    },
    onActivate: (wdg, s) => {
      const p = props.current;
      const session = p.session;
      if (wdg.id === 'start') session?.start();
      else if (wdg.id === 'pause') session?.pause();
      else if (wdg.id === 'resume') session?.resume();
      else if (wdg.id === 'restart' || wdg.id === 'retry') p.onRetry?.();
      else if (wdg.id === 'moves') changeMoves(1);
      else if (wdg.id === 'quit') p.onQuit?.();
      else if (wdg.id === 'skip') session?.continueWithoutCamera();
      else if (wdg.id === 'start-camera') camera.start();
      else if (calibrating()) camera.activate(wdg);
      s.invalidate();
    },
    onStep: (wdg, dir) => {
      if (wdg.id !== 'moves') return false;
      changeMoves(dir);
      return true;
    },
    onKey: (e, s) => {
      if (!live() || e.repeat) return;
      const session = props.current.session;
      const ph = phase();
      if (e.key === 'Escape') {
        if (ph === 'countdown' || ph === 'playing') session?.pause();
        else if (ph === 'paused') session?.resume();
        else if (['loading', 'calibrating', 'ready', 'error'].includes(ph)) props.current.onQuit?.();
        else return;
      } else return;
      e.preventDefault();
      s.invalidate();
    },
    update: (_dt, s) => {
      const p = props.current;
      st.alpha = s.ease(st.alpha, p.visible ? 1 : 0, p.visible ? 4 : 8);
      const session = p.session;
      // Every screen (and song) starts without a keyboard cursor: one left on the calibration
      // preview mustn't land on Restart when the song pauses. Calibrating and ready share the
      // calibration screen, and flip back and forth while players step in and out.
      const isCalibrating = calibrating();
      const screen = isCalibrating ? 'calibration' : session?.phase;
      if (session !== st.session || screen !== st.screen) {
        if (session !== st.session) {
          st.drawn = '';
          st.lastSnapshot = null;
        }
        st.session = session;
        st.screen = screen;
        if (s.keyFocus) s.focus(null);
      }
      mirror.current = null;
      if (!p.visible || !session) return;
      if (isCalibrating) camera.update();
      session.update(performance.now());
      const ph = session.phase;
      const tracked = tracking(session);
      if (SONG_PHASES.includes(ph) && tracked) {
        const mv = st.mirrorView;
        mv.rect = s.w === designW ? GAME_MIRROR : (MIRROR_BY_WIDTH[s.w] ?? gameLayout(s.w).GAME_MIRROR);
        mv.w = s.w;
        mv.h = s.h;
        mv.dim = ph === 'paused' ? VEIL : 0;
        mv.alpha = st.alpha;
        mirror.current = mv;
      }

      const now = s.time;
      const hadPopups = st.popups.length > 0;
      if (hadPopups) {
        let write = 0;
        for (let i = 0; i < st.popups.length; i++) {
          if (now - st.popups[i].at < POPUP_S) st.popups[write++] = st.popups[i];
        }
        st.popups.length = write;
        s.invalidate();
      }

      const results = session.scorer.results();
      let scoresStr = '';
      let scoreComboStr = '';
      for (let i = 0; i < results.length; i++) {
        const r = results[i];
        if (i > 0) { scoresStr += '|'; scoreComboStr += '|'; }
        scoresStr += r.score;
        scoreComboStr += `${r.score}:${r.combo}`;
      }
      const calibration = isCalibrating ? session.calibrationStatus() : null;
      const calProgress = calibration ? calibration.progress.toFixed(3) : '';
      const calPlayers = calibration ? calibration.players.join('|') : '';
      const view = p.source.view;
      const camMessage = camera.message();
      const camInterrupted = camera.interrupted();
      const pairingCode = calibration ? camera.pairing()?.code ?? '' : '';

      // The same display clock as the coaches. Extend it back through the count-in,
      // skipping cues already danced before a pause.
      const timeMs = session.player?.timeMs();
      const resumeMs = session.resumeFromMs();
      const moveTime = ph === 'countdown' ? resumeMs - session.countdownMs() : timeMs;
      st.moves = cues.length && moveTime !== undefined && (ph === 'playing' || ph === 'countdown')
        ? movesAt(cues, moveTime, resumeMs, moveLane.travel) : [];
      const cue = st.moves[0]?.cue;

      // Only invalidate the 2D HUD canvas when rendered state changes (or animating).
      let drawKey: string;
      if (calibration) {
        if (p.source.video || view.snapshot !== st.lastSnapshot) {
          st.lastSnapshot = view.snapshot;
          s.invalidate();
        }
        drawKey = `cal~${calProgress}~${calibration.complete}~${calPlayers}~${view.status}~${view.cameraId ?? ''}~${view.cameras?.length ?? 0}~${!!p.source.video}~${!!view.frame}~${camMessage}~${pairingCode}~${camera.awaitingCode()}~${camera.active()}~${camera.failed()}~${camera.none()}~${camera.phone()}`;
      } else if (ph === 'loading') {
        drawKey = `loading~${Math.floor(now * 3)}`;
      } else if (ph === 'error') {
        drawKey = `error~${session.error}`;
      } else if (ph === 'ready') {
        if (session.readySince !== null) s.invalidate();
        drawKey = `ready~${session.readiness().join('|')}~${session.readySince !== null}`;
      } else if (ph === 'countdown') {
        s.invalidate();
        drawKey = 'countdown';
      } else if (ph === 'results') {
        drawKey = 'results';
      } else {
        const readinessStr = session.readiness().join('|');
        const pauseExtra = ph === 'paused'
          ? `~${session.waitingForAudio && getMixer().ctx.state !== 'running'}~${usesCamera(session) && camInterrupted}~${view.status}~${camMessage}`
          : '';
        drawKey = `${ph}~${tracked}~${scoreComboStr}~${readinessStr}${pauseExtra}`;
      }
      if (cue) drawKey += `~${cue.timeMs}~${Math.floor(st.moves[0].ageMs / 33)}`;
      if (ph === 'paused') drawKey += `~${moveMode}`;
      if (drawKey !== st.drawn) {
        st.drawn = drawKey;
        s.invalidate();
      }

      const { dataset } = gl.domElement;
      const reported = st.reported;
      syncDataset(dataset, reported, 'gamePhase', ph);
      syncDataset(dataset, reported, 'gameReady', String(live()));
      syncDataset(dataset, reported, 'gameCountdown', ph === 'countdown' ? String(Math.ceil(session.countdownMs() / 1000)) : '');
      syncDataset(dataset, reported, 'gameTimeMs', timeMs !== undefined ? String(Math.round(timeMs)) : '');
      syncDataset(dataset, reported, 'gameMoveCues', moveMode);
      syncDataset(dataset, reported, 'gameCueMs', cue ? String(cue.timeMs) : '');
      syncDataset(dataset, reported, 'gameCueDancers', cue ? cue.poses.map(p => p.dancer).join('|') : '');
      syncDataset(dataset, reported, 'gameScores', scoresStr);
      syncDataset(dataset, reported, 'gameCalibrationProgress', calProgress);
      syncDataset(dataset, reported, 'gameCalibrationPlayers', calPlayers);
      syncDataset(dataset, reported, 'gameCalibrationPreview', calibration ? String(!!p.source.video || !!view.frame) : '');
      syncDataset(dataset, reported, 'gameCalibrationVideo', calibration ? String(!!p.source.video) : '');
      syncDataset(dataset, reported, 'gameCameraStatus', view.status);
      syncDataset(dataset, reported, 'gameCameraModel', view.model || '');
      syncDataset(dataset, reported, 'gameCameraMessage', camMessage);
      syncDataset(dataset, reported, 'gameCameraInterrupted', String(camInterrupted));
      syncDataset(dataset, reported, 'gamePairing', pairingCode);
    },
    opacity: () => st.alpha,
    draw: (g, s) => {
      const p = props.current;
      const session = p.session;
      const h = s.hover;
      const press = (id: string) => s.press * (h[id] ?? 0);
      if (!session) return;
      const { song } = session.bundle;
      const ph = session.phase;
      const now = s.time;

      // Webcam sessions calibrate before the ready check (null otherwise).
      const calibration = calibrating() ? session.calibrationStatus() : null;
      if (calibration) {
        drawCalibration(g, session, calibration, camera, s);
        return;
      }

      if (ph === 'loading' || ph === 'error' || ph === 'ready') {
        drawHeader(g, GAME_READY_BACK, 'GET READY', h.quit ?? 0);
        g.font = `800 64px ${FONT}`;
        drawShadowText(g, ellipsize(g, song.title, s.w - 200), GAME_READY_BACK.x - 38, 270, { size: 64, weight: 800 });
        g.font = `700 30px ${FONT}`;
        drawShadowText(g, ellipsize(g, song.artist, s.w - 200), GAME_READY_BACK.x - 36, 322, { size: 30, color: '#d8f6ff' });
        if (ph === 'loading') drawShadowText(g, `Loading song${'.'.repeat(1 + (Math.floor(now * 3) % 3))}`, s.w / 2, 520, { size: 34, align: 'center' });
        if (ph === 'error') drawShadowText(g, ellipsize(g, session.error, s.w - 160), s.w / 2, 520, { size: 30, align: 'center', color: '#ffb38a' });
        if (ph === 'ready') {
          const readiness = session.readiness();
          const hold = session.readySince === null ? 0 : clamp01((performance.now() - session.readySince) / READY_HOLD_MS);
          const allReady = readiness.every((r) => r === 'ready');
          drawGlassButton(g, GAME_READY_START, {
            label: allReady ? 'Starting…' : 'Start now', sub: allReady ? '' : 'no tracking :(',
            icon: 'play', hover: h.start ?? 0, press: press('start'),
          });
          if (hold > 0) drawProgress(g, { x: GAME_READY_START.x + 40, y: GAME_READY_START.y + GAME_READY_START.h + 18, w: GAME_READY_START.w - 80, h: 12 }, hold);
        }
        return;
      }

      if (ph === 'results') return; // ResultsScreen owns every completed round.

      // During the song: the players' scores, judgements and the upcoming move.
      const scores = session.scorer.results();
      const readiness = session.readiness();
      const tracked = tracking(session);
      for (let id = 0; id < session.playerCount; id++) {
        drawPlayerHud(g, id, session.playerCount, leadOf(session.cast, session.cast[id]), scores[id], readiness[id], st.popups, now, tracked, s.w);
      }
      if (tracked) drawMirror(g, GAME_MIRROR);
      if (st.moves.length) drawMovePreview(g, moveLane, st.moves, moveMode);
      if (ph !== 'paused') {
        // Just the icon, light grey at the top of the mirror (white when hovered).
        const hover = h.pause ?? 0;
        g.save();
        g.strokeStyle = `rgb(${200 + hover * 55}, ${205 + hover * 50}, ${212 + hover * 43})`;
        g.lineWidth = 4;
        g.lineCap = 'round';
        ICONS.pause(g, GAME_PAUSE.x, GAME_PAUSE.y, 36);
        g.restore();
      }

      if (ph === 'countdown') {
        const left = session.countdownMs();
        const n = Math.ceil(left / 1000);
        if (n > 0 && n <= COUNTDOWN_MS / 1000) {
          const into = 1 - (left / 1000 - (n - 1));
          g.save();
          g.translate(s.w / 2, 470);
          const k = backOut(clamp01(into / 0.3));
          g.scale(k, k);
          g.globalAlpha *= 1 - clamp01((into - 0.75) / 0.25);
          headline(g, String(n), 0, 70, 220, ['#ffffff', '#7fd0ff', '#0a7fd8'], 400);
          g.restore();
        }
        if (session.pausedAtMs !== null) {
          drawShadowText(g, 'Get ready to pick up where you left off', s.w / 2, 620, { size: 26, weight: 700, align: 'center' });
        }
      } else if (ph === 'finishing') {
        drawShadowText(g, 'Tallying the bubbles…', s.w / 2, 470, { size: 40, weight: 800, align: 'center' });
      } else if (ph === 'paused') {
        g.save();
        g.fillStyle = `rgba(0, 24, 60, ${VEIL})`;
        g.fillRect(0, 0, s.w, s.h);
        g.restore();
        drawDarkGlassPanel(g, GAME_PAUSE_PANEL, 34);
        drawCaps(g, 'PAUSED', s.w / 2, GAME_PAUSE_PANEL.y + 46, { size: 30, align: 'center' });
        drawGlassButton(g, GAME_RESUME, { label: 'Resume', icon: 'play', hover: h.resume ?? 0, press: press('resume') });
        drawGlassButton(g, GAME_RESTART, { label: 'Restart', icon: 'replay', hover: h.restart ?? 0, press: press('restart') });
        const sample = cues.find(cue => cue.timeMs >= session.resumeFromMs());
        drawGlassButton(g, GAME_MOVE_CUES, {
          label: 'Move cues', sub: MODE_NAMES[moveMode], icon: 'dancer', chevron: true, hover: h.moves ?? 0, press: press('moves'),
          reserve: sample ? 104 : 0,
          content: sample ? (ctx, rect) => drawMoveSample(ctx, rect, moveLane, sample, moveMode) : undefined,
        });
        drawGlassButton(g, GAME_QUIT, { label: 'Song select', icon: 'list', hover: h.quit ?? 0, press: press('quit') });
        // Under it, why the song can't go on yet: a call still has the audio, or iOS the camera.
        let y = GAME_PAUSE_PANEL.y + GAME_PAUSE_PANEL.h + 44;
        const waiting = session.waitingForAudio && getMixer().ctx.state !== 'running';
        if (waiting) {
          drawShadowText(g, 'Waiting for the audio…', s.w / 2, y, { size: 24, weight: 700, align: 'center' });
          y += 44;
        }
        if (usesCamera(session) && camera.interrupted()) drawCameraInterrupted(g, camera, p.source.view.status, y, s.w);
        else if (sample && !waiting) drawShadowText(g, 'Match the pose when its dot reaches the ring.', s.w / 2, y, { size: 24, align: 'center' });
      }
    },
  });

  // Frosted glass inside the calibration card, the Start button and the pause panel
  // (ui/useGlassBlur.ts), drawn as the screen above draws them.
  useGlassBlur(() => {
    const p = props.current;
    if (st.alpha < 0.005 || !p.visible || !p.session) return EMPTY_GLASS_FRAME;
    const ph = phase();
    const panes = calibrating() ? [panelPane(GAME_CALIBRATION_CARD, 30)]
      : ph === 'ready' ? [buttonPane(ui, 'start', GAME_READY_START)]
        : ph === 'paused' ? [panelPane(GAME_PAUSE_PANEL)] : null;
    return panes ? { panes, alpha: st.alpha } : EMPTY_GLASS_FRAME;
  });

  // Judgements pop up under the players' characters.
  useEffect(() => {
    if (!session) return undefined;
    st.popups = [];
    return session.onJudgement((e) => { st.popups.push({ ...e, at: ui.time }); ui.invalidate(); });
  }, [session, st, ui]);

  // A hidden tab pauses the song (audio and scoring stop together).
  useEffect(() => {
    const onVisibility = () => { if (document.hidden) props.current.session?.pause(); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  // So does an interruption: the audio stopping, or iOS taking the camera of a song that
  // uses it. Resume is a gesture, which starts the audio again (mixer.ts).
  useEffect(() => watchInterruptions((cause) => {
    const session = props.current.session;
    if (session && (cause === 'audio' || usesCamera(session))) session.pause();
    ui.invalidate();
  }, { audio: getMixer().ctx, camera: source }), [source, ui]);

  useEffect(() => {
    if (!visible) {
      const { dataset } = gl.domElement;
      for (const key of GAME_DATA_KEYS) delete dataset[key];
      st.reported = {};
      st.drawn = '';
    }
    ui.invalidate();
  }, [visible, gl, st, ui]);

  return session ? <MirrorDancers session={session} view={mirror} /> : null;
}
