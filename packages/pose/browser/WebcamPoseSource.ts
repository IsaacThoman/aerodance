import { MEDIAPIPE_VERSION, ASSET_PATH, HAND_MODEL, isPoseModelId, poseModel } from './models.ts';
import type { PoseModelId } from './models.ts';
import { PlayerTracker } from './tracker.ts';
import { evenTiles } from './tiles.ts';
import { MAX_HAND_PEOPLE } from './hands.ts';
import { detailHands } from '../webcamRecord.ts';
import type { HandTracking, PoseDetail, WebcamRecord } from '../webcamRecord.ts';
import { isPlayerCount } from '../choreography.ts';
import type { CaptureInput, PlayerCount } from '../choreography.ts';
import type { PoseDelegate, PoseWorkerRequest, PoseWorkerResponse } from './pose.worker.ts';
import type { PreviewPicture } from './preview.ts';

declare const __TVOS__: boolean | undefined;

type InitializeRequest = Extract<PoseWorkerRequest, { type: 'initialize' }>;
/**
 * The worker settings WebcamPoseSource.connect asks for with this many players (see connect):
 * exactly that many people with one or two, zoom for one and search for two, strips for three or
 * four (with room for one more), looks with two or more. (trackbench sets its worker up with these.)
 */
export function workerSettings(playerCount: number): Pick<InitializeRequest, 'playerCount' | 'looks' | 'tiles' | 'search' | 'zoom'> {
  const tiles = evenTiles(playerCount);
  return { playerCount: playerCount <= 2 ? playerCount : playerCount + 1, looks: playerCount > 1,
    ...(tiles ? { tiles } : {}), ...(playerCount === 2 ? { search: true } : {}), ...(playerCount === 1 ? { zoom: true } : {}) };
}
/** Whether the hand model is to run: a detail asking for hands, one or two players (MAX_HAND_PEOPLE), not dropped. */
export const handsWanted = (detail: PoseDetail | null, playerCount: number, dropped = false) =>
  detailHands(detail).length > 0 && playerCount <= MAX_HAND_PEOPLE && !dropped;
/** The worker's detail message for a detail (sendDetail): world landmarks with any, the hand model while hands are wanted. */
export function detailRequest(detail: PoseDetail | null, playerCount: number, handsWanted: boolean, handModelUrl: string): Extract<PoseWorkerRequest, { type: 'detail' }> {
  return { type: 'detail', world: detail !== null,
    hands: handsWanted ? { modelUrl: handModelUrl, modelHash: HAND_MODEL.sha256, people: playerCount, sides: detailHands(detail) } : null };
}

export type WebcamStatus = 'disconnected' | 'connecting' | 'initializing' | 'connected' | 'error';
/** Which way the camera faces when no camera is chosen: towards the screen (user) or away. */
export type CameraFacing = 'user' | 'environment';
export interface CameraInfo { deviceId: string; label: string; }
/** The latest tracked frame, as the view shows it. */
export interface WebcamSnapshot extends WebcamRecord { sourceKind: 'webcam'; frameId: number; }
export interface WebcamModelConfig {
  modelId: PoseModelId; modelHash: string; packageVersion: string;
  thresholds: { detection: number; presence: number; tracking: number };
  timingMethod: 'browser-frame-observation';
  delegate?: PoseDelegate;
}
export interface WebcamStats { poseHz: number; inferenceMs: number; frameAgeMs: number; droppedFrames: number; }
/** Everything the camera UI shows; published on every change. */
export interface WebcamView {
  status: WebcamStatus; sourceKind: 'webcam';
  snapshot: WebcamSnapshot | null;
  configuring: boolean; message: string;
  /**
   * The browser has muted the camera: WebKit does while iOS has taken it away (a phone call),
   * and Chrome while it sends no pictures. Its pictures stop, so nobody is tracked, but it may
   * come back by itself (status 'initializing' meanwhile, until interruptedTimeoutMs).
   */
  interrupted?: boolean;
  model: PoseModelId; cameraId: string; cameras: CameraInfo[];
  /** Asked of the browser when no camera is chosen (phones: front or back camera). */
  facing?: CameraFacing;
  stats: WebcamStats | null;
  modelConfig?: WebcamModelConfig;
  delegate?: PoseDelegate;
  /** The hands, while the 'hands' detail is asked for (setDetail); absent otherwise. */
  hands?: HandTracking;
}
export interface RecordTiming { method: string; uncertaintyMs?: number | null; }
/** A tracked pose record as delivered to record listeners (captures, scoring). */
export interface PoseRecordEvent<R = WebcamRecord> {
  record: R; receivedBrowserTimeMs: number; captureBrowserTimeMs: number; timing: RecordTiming;
}
export interface SourceStoppedEvent { event: { type: 'source-stopped'; reason: string }; receivedBrowserTimeMs: number; }
export type WebcamRecordEvent = PoseRecordEvent | SourceStoppedEvent;
export type Listener<T> = (value: T) => void;
/** An optional tap of the existing camera-frame loop, before frames are queued for tracking. */
export interface CameraFrame { t: number; callbackTime: number; metadata: VideoFrameCallbackMetadata; }

/** The part of a Worker the source uses; replaceable in tests. */
export interface PoseWorker {
  onmessage: ((event: MessageEvent<PoseWorkerResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(message: PoseWorkerRequest, transfer?: Transferable[]): void;
  terminate(): void;
}
export interface WebcamPoseSourceOptions {
  mediaDevices?: Pick<MediaDevices, 'getUserMedia' | 'enumerateDevices'>;
  createWorker?: () => PoseWorker;
  createVideo?: () => HTMLVideoElement;
  createCanvas?: () => HTMLCanvasElement;
  bitmap?: (picture: HTMLVideoElement | HTMLCanvasElement) => Promise<ImageBitmap>;
  now?: () => number;
  assetUrl?: () => string;
  /** Prefix of the saved model and camera settings (a phone camera keeps its own). */
  settingsKey?: string;
  /** A camera that changes size (a phone turned sideways) carries on at the new size instead of failing. */
  adaptToResize?: boolean;
  /**
   * How long the camera may stay muted before it fails like a stalled one (default 10 s, the
   * watchdog's). Infinity waits for it: in the iPhone/iPad app, iOS gives it back after a call.
   */
  interruptedTimeoutMs?: number;
  /**
   * How far to turn the camera's picture so it's upright, clockwise in degrees (0, 90, 180 or
   * 270), asked on every frame with the picture's size, which way its camera faces and which
   * start of the camera it's from. Tracking and the preview (picture) get the turned picture. The
   * iPhone/iPad app's WebKit turns it upright for the screen, not the way the device is held
   * (cameraTurner in apps/web/src/host.ts).
   */
  turn?: (frame: { width: number; height: number; facing?: string; capture: number }) => number;
}
export interface WebcamConfigureOptions { modelId?: string; cameraId?: string; facing?: CameraFacing; }
interface PendingFrame { seq: number; mediaTimeMs: number; frameBrowserTimeMs: number; }
/** A picture of the camera, turned upright, and its size then. */
interface Picture { bitmap: Promise<ImageBitmap>; size: { width: number; height: number }; }

const ACTIVE: readonly WebcamStatus[] = ['connecting', 'initializing', 'connected'];
/** A result whose frame is this old when it arrives is dropped (tools/trackbench replays this). */
export const MAX_FRAME_AGE_MS = 500;

const saved = (key: string, fallback: string) => { try { return localStorage.getItem(key) || fallback; } catch { return fallback; } };
const save = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* Private browsing. */ } };
function aborted<T>(promise: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(Error('Camera start cancelled'));
    signal.addEventListener('abort', cancel, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
    if (signal.aborted) cancel();
  });
}
const INTERRUPTED = 'The camera was interrupted. Tracking carries on when it comes back.';
const STALLED = 'The camera stopped sending pictures. Start camera to retry.';
const STALL_MS = 10000;
/**
 * A worker that fails after it was ready (a lost WebGL context, an exception mid-frame) is
 * started again with the same settings, the players followed through it; but not more than this
 * many times in WORKER_RESTART_WINDOW_MS, so one that fails on every frame still ends in the error.
 */
export const WORKER_RESTARTS = 3, WORKER_RESTART_WINDOW_MS = 60000;
const CAMERA_ERRORS: Partial<Record<string, string>> = { NotAllowedError: 'Camera permission was denied. Allow camera access for this site, then start again.',
  NotFoundError: 'No camera was found. Connect a camera, then start again.',
  NotReadableError: 'The camera is busy or unavailable. Close other camera applications, then start again.',
  OverconstrainedError: 'The selected camera is unavailable. Choose another camera.' };
function cameraMessage(error: unknown) {
  const known = typeof error === 'object' && error !== null;
  const name = known && 'name' in error && typeof error.name === 'string' ? error.name : '';
  const message = known && 'message' in error && typeof error.message === 'string' ? error.message : '';
  return CAMERA_ERRORS[name] || message || 'Could not start webcam tracking';
}

// iOS also lists its multi-lens cameras ("Back Dual Wide Camera", "Back Triple Camera"), which switch lenses as the
// subject moves; only the real lenses are offered. Other languages' names aren't matched, so those phones list them all.
const VIRTUAL_CAMERA = /^back (dual|dual wide|triple) camera$/i;

export class WebcamPoseSource {
  mediaDevices: Pick<MediaDevices, 'getUserMedia' | 'enumerateDevices'> | undefined;
  createWorker: () => PoseWorker;
  createVideo: () => HTMLVideoElement;
  createCanvas: () => HTMLCanvasElement;
  bitmap: (picture: HTMLVideoElement | HTMLCanvasElement) => Promise<ImageBitmap>;
  now: () => number;
  assetUrl: () => string;
  settingsKey: string;
  adaptToResize: boolean;
  interruptedTimeoutMs: number;
  turn: (frame: { width: number; height: number; facing?: string; capture: number }) => number;
  listeners = new Set<Listener<WebcamView>>();
  recordListeners = new Set<Listener<WebcamRecordEvent>>();
  // Session recording observes every delivered frame without starting another rVFC loop.
  frameListeners = new Set<Listener<CameraFrame>>();
  subscribeFrames(listener: Listener<CameraFrame>) {
    this.frameListeners.add(listener);
    return () => { this.frameListeners.delete(listener); };
  }
  generation = 0;
  playerCount: PlayerCount = 1;
  view: WebcamView;
  controller: AbortController | null = null;
  startupTimeout: ReturnType<typeof setTimeout> | undefined;
  watchdog: ReturnType<typeof setInterval> | undefined;
  video: HTMLVideoElement | null = null;
  /** The camera's picture turned upright, while it's turned (turned isn't 0). */
  canvas: HTMLCanvasElement | null = null;
  canvasCtx: CanvasRenderingContext2D | null = null;
  turned = 0;
  /** Which way the running camera faces ('user', 'environment'; unknown for some). */
  facing: string | undefined;
  stream: MediaStream | null = null;
  worker: PoseWorker | null = null;
  frameCallback: number | null = null;
  animationFrame: number | null = null;
  hidden: (() => void) | null = null;
  pagehide: (() => void) | null = null;
  pending: PendingFrame | null = null;
  busy = false;
  /** The newest frame that came while one was in flight (and its picture, taken then): sent as soon as its result is in. */
  waiting: { mediaTimeMs: number; frameBrowserTimeMs: number; picture: Picture } | null = null;
  // Per-session state, reset by connect().
  input: CaptureInput | null = null;
  sessionId = '';
  seq = 0;
  lastMediaTime = -Infinity;
  /** When the camera last delivered a new frame (tracked or not). */
  lastFrame = 0;
  tracker = new PlayerTracker(1);
  /** How many players the last result found, for the worker's strips. */
  players = 0;
  resultTimes: number[] = [];
  startedAt = 0;
  completed = 0;
  dropped = 0;
  lastResult = 0;
  /** When the camera was last muted. */
  interruptedAt = 0;
  /**
   * The detail asked for (setDetail); whether the hand model was dropped (dropHands) until it's
   * asked for afresh; whether this worker is ready for it and has been told; and how its hand
   * model is doing.
   */
  detail: PoseDetail | null = null;
  handsDropped = false;
  workerReady = false;
  detailSent = false;
  /** The settings this session's workers start with, and when they were last started again. */
  workerInit: PoseWorkerRequest | null = null;
  restarts: number[] = [];
  /** A worker started again is getting ready: frames wait for it (the frame loop runs on). */
  restarting = false;
  handModel: 'loading' | 'on' | 'unavailable' = 'loading';
  constructor({ mediaDevices = globalThis.navigator?.mediaDevices,
    createWorker = () => {
      if (typeof __TVOS__ !== 'undefined' && __TVOS__) throw Error('Webcam pose worker is unavailable on Apple TV');
      return new Worker(new URL('./pose.worker.ts', import.meta.url), { type: 'module' });
    },
    createVideo = () => document.createElement('video'), createCanvas = () => document.createElement('canvas'),
    bitmap = picture => createImageBitmap(picture), now = () => performance.now(),
    assetUrl = () => new URL(`${import.meta.env?.BASE_URL || '/'}${ASSET_PATH}/`, location.origin).href,
    settingsKey = 'aerodance-webcam', adaptToResize = false, interruptedTimeoutMs = STALL_MS, turn = () => 0,
  }: WebcamPoseSourceOptions = {}) {
    this.mediaDevices = mediaDevices; this.createWorker = createWorker; this.createVideo = createVideo; this.createCanvas = createCanvas;
    this.bitmap = bitmap; this.now = now; this.assetUrl = assetUrl; this.settingsKey = settingsKey; this.adaptToResize = adaptToResize;
    this.interruptedTimeoutMs = interruptedTimeoutMs; this.turn = turn;
    const savedModel = saved(`${settingsKey}-model`, 'lite');
    const modelId: PoseModelId = isPoseModelId(savedModel) ? savedModel : 'lite';
    const facing = saved(`${settingsKey}-facing`, '');
    this.view = { status: 'disconnected', sourceKind: 'webcam', snapshot: null, configuring: false,
      message: 'Choose a camera, then Start camera.', interrupted: false, model: modelId,
      cameraId: saved(`${settingsKey}-camera`, ''), cameras: [], stats: null,
      ...(facing === 'user' || facing === 'environment' ? { facing } : {}) };
  }
  /** What a preview shows: the camera's video, or its picture turned upright while it's turned. */
  get picture(): PreviewPicture | null {
    if (!this.video) return null;
    return this.turned && this.canvas ? { image: this.canvas, width: this.canvas.width, height: this.canvas.height } : this.video;
  }
  /** Turns the video's current picture upright into canvas (turned must not be 0). */
  drawTurned(video: HTMLVideoElement) {
    if (!this.canvas) {
      this.canvas = this.createCanvas();
      this.canvasCtx = this.canvas.getContext('2d');
    }
    const canvas = this.canvas;
    const w = video.videoWidth, h = video.videoHeight, sideways = this.turned % 180 !== 0;
    const cw = sideways ? h : w, ch = sideways ? w : h;
    if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
    const g = this.canvasCtx ??= canvas.getContext('2d');
    if (!g) return;
    g.setTransform(1, 0, 0, 1, cw / 2, ch / 2);
    g.rotate(this.turned * Math.PI / 180);
    g.drawImage(video, -w / 2, -h / 2, w, h);
  }
  /** The picture's size once turned upright. */
  uprightSize(video: HTMLVideoElement) {
    return this.turned % 180 ? { width: video.videoHeight, height: video.videoWidth } : { width: video.videoWidth, height: video.videoHeight };
  }
  /** Asks how far to turn the video's picture, and turns its current one. */
  updateTurn(video: HTMLVideoElement) {
    this.turned = this.turn({ width: video.videoWidth, height: video.videoHeight, facing: this.facing, capture: this.generation });
    if (this.turned) this.drawTurned(video);
  }
  subscribe(listener: Listener<WebcamView>) { this.listeners.add(listener); listener(this.view); return () => this.listeners.delete(listener); }
  subscribeRecords(listener: Listener<WebcamRecordEvent>) { this.recordListeners.add(listener); return () => this.recordListeners.delete(listener); }
  publish(patch: Partial<WebcamView>) { this.view = { ...this.view, ...patch }; for (const listener of this.listeners) listener(this.view); }
  emit(event: WebcamRecordEvent) { for (const listener of this.recordListeners) listener(event); }
  async refreshCameras() {
    if (!this.mediaDevices?.enumerateDevices) return;
    // Until camera permission is granted, browsers list a camera without an id, which can't be picked.
    const cameras = (await this.mediaDevices.enumerateDevices()).filter(device => device.kind === 'videoinput' && device.deviceId && !VIRTUAL_CAMERA.test(device.label))
      .map((device, i) => ({ deviceId: device.deviceId, label: device.label || `Camera ${i + 1}` }));
    this.publish({ cameras });
  }
  async configure({ modelId = this.view.model, cameraId = this.view.cameraId, facing = this.view.facing }: WebcamConfigureOptions = {}) {
    const model = poseModel(modelId).id;
    if (model === this.view.model && cameraId === this.view.cameraId && facing === this.view.facing) return;
    const active = ACTIVE.includes(this.view.status);
    this.disconnect();
    this.publish({ model, cameraId, facing });
    save(`${this.settingsKey}-model`, model); save(`${this.settingsKey}-camera`, cameraId);
    if (facing) save(`${this.settingsKey}-facing`, facing);
    if (active) await this.connect();
  }
  async setPlayerCount(count: PlayerCount) {
    if (!isPlayerCount(count)) throw Error('Choose one to four players');
    if (count === this.playerCount) return;
    const active = ACTIVE.includes(this.view.status);
    this.disconnect(); this.playerCount = count;
    // The next worker loads the hand model for this many people afresh.
    this.handModel = 'loading';
    this.publishHands();
    if (active) await this.connect();
  }
  /**
   * Extra tracking for a game that asks for it, or none (null, as the songs play): with either
   * detail every pose keeps MediaPipe's world landmarks, and with 'hands' and one or two players
   * the Hand Landmarker runs on their wrists too (hands.ts), its model loaded the first time
   * it's asked for (view.hands says how it's doing; with 'world' it's absent). It lasts through camera restarts
   * until it's set again; without it, the worker does what it always did.
   */
  setDetail(detail: PoseDetail | null) {
    if (detail === this.detail) return;
    this.detail = detail;
    // Asked for afresh, dropped hands are tried again.
    this.handsDropped = false;
    this.handModel = 'loading';
    this.sendDetail();
    this.publishHands();
  }
  /**
   * Stops the hand model, keeping the world landmarks (a paired phone does when it's too slow
   * to run both: PhoneLink), until the detail is asked for afresh. A webcam never does this by
   * itself: hands asked for stay on however slowly they track, since the game draws them, and
   * its Hand tracking setting is the way to turn them off.
   */
  dropHands() {
    if (!detailHands(this.detail).length || this.handsDropped) return;
    this.handsDropped = true;
    this.sendDetail();
    this.publishHands();
  }
  /** Whether the hand model is to run: a detail asking for hands, one or two players (MAX_HAND_PEOPLE), not dropped. */
  get handsWanted() { return handsWanted(this.detail, this.playerCount, this.handsDropped); }
  handsView(): HandTracking | undefined {
    if (!detailHands(this.detail).length) return undefined;
    return this.playerCount > MAX_HAND_PEOPLE ? 'unavailable' : this.handsDropped ? 'dropped' : this.handModel;
  }
  publishHands() { if (this.detail || this.view.hands) this.publish({ hands: this.handsView() }); }
  /** Tells a ready worker the detail (only once it has been asked for: until then it's told nothing). */
  sendDetail() {
    if (!this.worker || !this.workerReady || (!this.detail && !this.detailSent)) return;
    this.detailSent = !!this.detail;
    this.worker.postMessage(detailRequest(this.detail, this.playerCount, this.handsWanted, new URL(HAND_MODEL.file, this.assetUrl()).href));
  }
  /** A new song starts with a fresh line-up, without restarting the camera or model. */
  resetTracking() {
    this.tracker = new PlayerTracker(this.playerCount);
    this.players = 0;
    this.publish({ snapshot: null });
  }
  disconnect(message = 'Camera stopped. Start camera to resume.') {
    this.generation++;
    this.controller?.abort();
    clearTimeout(this.startupTimeout); clearInterval(this.watchdog);
    if (this.video) {
      if (this.frameCallback != null) this.video.cancelVideoFrameCallback?.(this.frameCallback);
      if (this.animationFrame != null) cancelAnimationFrame(this.animationFrame);
      this.video.pause(); this.video.srcObject = null; this.video.remove?.();
    }
    for (const track of this.stream?.getTracks() || []) track.stop();
    this.stream = null; this.video = null; this.turned = 0; this.facing = undefined;
    // Ask the worker to close; termination releases it even during a hung inference.
    if (this.worker) {
      const worker = this.worker;
      worker.postMessage({ type: 'close' });
      worker.terminate(); this.worker = null;
    }
    if (this.hidden) globalThis.document?.removeEventListener('visibilitychange', this.hidden);
    if (this.pagehide) globalThis.window?.removeEventListener('pagehide', this.pagehide);
    this.pending = null; this.busy = false; this.dropWaiting();
    this.workerInit = null; this.restarts = []; this.restarting = false;
    // The next worker loads the hand model afresh.
    this.workerReady = false; this.detailSent = false;
    if (this.handModel !== 'loading') { this.handModel = 'loading'; this.publishHands(); }
    this.emit({ event: { type: 'source-stopped', reason: message }, receivedBrowserTimeMs: this.now() });
    this.publish({ status: 'disconnected', snapshot: null, configuring: false, stats: null, interrupted: false, message });
  }
  fail(error: unknown) {
    const message = cameraMessage(error);
    this.disconnect(message);
    this.publish({ status: 'error', message });
  }
  async connect() {
    this.disconnect();
    const generation = this.generation;
    const controller = this.controller = new AbortController();
    const current = () => generation === this.generation && !controller.signal.aborted;
    this.completed = 0;
    this.publish({ status: 'connecting', snapshot: null, message: 'Waiting for camera permission…' });
    try {
      if (!this.mediaDevices?.getUserMedia) throw Error('Camera access requires HTTPS or localhost and a browser with webcam support.');
      const stream = await this.mediaDevices.getUserMedia({ audio: false, video: {
        width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 },
        ...(this.view.cameraId ? { deviceId: { exact: this.view.cameraId } } : this.view.facing ? { facingMode: { ideal: this.view.facing } } : {}),
      } });
      if (!current()) { for (const track of stream.getTracks()) track.stop(); return; }
      this.stream = stream;
      for (const track of stream.getVideoTracks()) {
        track.addEventListener('ended', () => { if (current()) this.fail(Error('Camera disconnected. Choose a camera and start again.')); });
        track.addEventListener('mute', () => { if (current()) this.interrupt(); });
        track.addEventListener('unmute', () => { if (current()) this.uninterrupt(); });
      }
      this.hidden = () => { if (document.hidden) this.disconnect('Tab was hidden. Start camera to resume.'); };
      this.pagehide = () => this.disconnect();
      globalThis.document?.addEventListener('visibilitychange', this.hidden);
      globalThis.window?.addEventListener('pagehide', this.pagehide);
      if (globalThis.document?.hidden) { this.disconnect('Tab was hidden. Start camera to resume.'); return; }
      this.watchdog = setInterval(() => {
        if (!current()) return;
        const now = this.now();
        if (this.view.snapshot && now - this.view.snapshot.frameBrowserTimeMs >= 500) this.publish({ snapshot: null });
        // A browser mutes a camera that stops sending pictures (Chrome), so a long mute is a stall.
        if (this.view.interrupted) {
          if (now - this.interruptedAt > this.interruptedTimeoutMs) this.fail(Error(STALLED));
          return;
        }
        // Say which half stopped: the camera's pictures, or the model on them. A camera that has
        // tracked before is only 'initializing' again after a mute, and it should be back by now.
        const resumed = this.view.status === 'initializing' && this.completed > 0;
        // (A worker started again is loading its models: the startup timeout is its deadline.)
        if (!this.restarting && (this.view.status === 'connected' || resumed) && now - this.lastResult > STALL_MS) {
          this.fail(Error(now - this.lastFrame > 5000 ? STALLED : 'Camera tracking stopped responding. Start camera to retry.'));
        }
      }, 100);
      // Started while the camera is muted (iOS has it for a call): wait for it to come back.
      const muted = stream.getVideoTracks().find(track => track.muted);
      if (muted) {
        this.interrupt();
        await aborted(new Promise(resolve => muted.addEventListener('unmute', resolve, { once: true })), controller.signal);
        if (!current()) return;
      }
      await this.refreshCameras();
      if (!current()) return;
      const settings = stream.getVideoTracks()[0]?.getSettings(), deviceId = settings?.deviceId;
      this.facing = settings?.facingMode;
      const actualCamera = deviceId !== undefined && this.view.cameras.some(camera => camera.deviceId === deviceId) ? deviceId : this.view.cameraId;
      // A camera picked by facing stays unchosen, so turning the phone round picks again.
      if (!this.view.facing || this.view.cameraId) { this.publish({ cameraId: actualCamera }); save(`${this.settingsKey}-camera`, actualCamera); }
      const video = this.video = this.createVideo();
      video.muted = true; video.playsInline = true; video.srcObject = stream;
      if (video.style) {
        Object.assign(video.style, { position: 'fixed', width: '1px', height: '1px', opacity: '0', pointerEvents: 'none' });
        video.setAttribute('aria-hidden', 'true'); document.body.append(video);
      }
      // Browsers may pause a muted video they think nobody sees (Safari does); keep it playing.
      video.addEventListener?.('pause', () => { if (current()) void video.play().catch(() => {}); });
      this.armStartup();
      await aborted(video.play(), controller.signal);
      if (!current()) return;
      if (!video.videoWidth || !video.videoHeight) throw Error('Camera produced no video frames. Start again.');
      this.updateTurn(video);
      this.input = { ...this.uprightSize(video), mirrored: false };
      const model = poseModel(this.view.model);
      this.sessionId = crypto.randomUUID(); this.seq = 0; this.lastMediaTime = -Infinity;
      this.tracker = new PlayerTracker(this.playerCount); this.players = 0; this.resultTimes = [];
      this.startedAt = this.now(); this.completed = 0; this.dropped = 0; this.lastResult = this.lastFrame = this.startedAt;
      const base = this.assetUrl();
      this.publish({ status: 'initializing', message: `Loading ${model.label} model…`,
        modelConfig: { modelId: model.id, modelHash: model.sha256, packageVersion: MEDIAPIPE_VERSION,
          thresholds: { detection: 0.5, presence: 0.5, tracking: 0.5 }, timingMethod: 'browser-frame-observation' } });
      // One or two players: ask for exactly that many people. Asking for an extra person keeps
      // the detector searching every frame while only the players are present; those searches
      // can repeatedly lose somebody it was already following. One player may be looked for in
      // the middle of the picture, enlarged, while nobody is found (zoom), and two players get a
      // search for whoever the model misses beside the one it found (pose.worker.ts). Three or four
      // players use strips (tiles.ts), with room for one extra person in their whole-picture
      // fallback. Every source, the iPhone/iPad app's and a paired phone's too, gets all of them:
      // each costs a landmarker (about 85-160 MB), which trackbench found well worth it
      // (tools/trackbench/REPORT.md). Looks tell players apart, so one player doesn't need them.
      this.workerInit = { type: 'initialize', sessionId: this.sessionId, ...workerSettings(this.playerCount),
        modelUrl: new URL(model.file, base).href, modelHash: model.sha256, wasmUrl: new URL('wasm', base).href };
      this.startWorker();
    } catch (error) { if (current()) this.fail(error); }
  }
  /** Starts this session's worker with its settings; its messages count only while it's the session's worker. */
  startWorker() {
    const generation = this.generation;
    const worker = this.worker = this.createWorker();
    const current = () => generation === this.generation && this.worker === worker;
    worker.onmessage = ({ data }) => { if (current() && data.sessionId === this.sessionId) this.handleWorker(data); };
    worker.onerror = event => { if (current()) this.workerFailed(Error(event.message || 'Pose worker failed. Try another model or browser.')); };
    worker.postMessage(this.workerInit!);
  }
  /**
   * The worker failed. One that never got ready (a model that won't load) fails the camera; one
   * that had been tracking is started again, unless it has been too often lately. The tracker,
   * the player count and the session carry on, so the players keep their numbers; the frame in
   * flight is lost, and the detail is told to the new worker once it's ready, as to the first.
   */
  workerFailed(error: unknown) {
    const now = this.now();
    this.restarts = this.restarts.filter(time => now - time < WORKER_RESTART_WINDOW_MS);
    if (!this.workerReady || !this.workerInit || this.restarts.length >= WORKER_RESTARTS) { this.fail(error); return; }
    this.restarts.push(now);
    console.warn('pose worker failed; starting it again:', cameraMessage(error));
    const old = this.worker;
    if (old) { old.onmessage = null; old.onerror = null; old.terminate(); }
    this.worker = null;
    // Frames that come meanwhile wait (the newest one), as while a frame is in flight.
    this.pending = null; this.busy = true; this.restarting = true;
    this.workerReady = false; this.detailSent = false;
    if (this.handModel !== 'loading') { this.handModel = 'loading'; this.publishHands(); }
    // The watchdog and the startup timeout give the new worker as long as the first had.
    this.lastResult = now;
    this.armStartup();
    this.publish({ ...(this.view.status === 'connected' ? { status: 'initializing' as const } : {}), snapshot: null, message: 'Pose tracking stopped; starting it again…' });
    this.startWorker();
  }
  /** Fails a start that hasn't tracked a frame within a minute (the camera's silence doesn't count). */
  armStartup() {
    const generation = this.generation;
    clearTimeout(this.startupTimeout);
    this.startupTimeout = setTimeout(() => {
      if (generation === this.generation && !this.view.interrupted) this.fail(Error('Camera/model startup timed out. Try again or choose Lite.'));
    }, 60000);
  }
  /** The camera was muted: say so, rather than look like nobody is in view. */
  interrupt() {
    if (this.view.interrupted) return;
    this.interruptedAt = this.now();
    // Only a camera that is waited for comes back for sure.
    const message = Number.isFinite(this.interruptedTimeoutMs) ? 'The camera stopped sending pictures.' : INTERRUPTED;
    this.publish({ interrupted: true, status: this.view.status === 'connected' ? 'initializing' : this.view.status, snapshot: null, stats: null, message });
  }
  /**
   * The camera is back: tracking carries on (connected again with the next result). If nothing
   * comes, the watchdog fails a camera that had tracked, and the startup timeout one that hadn't.
   */
  uninterrupt() {
    if (!this.view.interrupted) return;
    // The watchdog counts the silence from now.
    this.lastResult = this.lastFrame = this.now();
    if (this.video && !this.completed) this.armStartup();
    this.publish({ interrupted: false, message: this.worker ? 'Camera is back. Waiting for the first pose result…' : 'Starting camera…' });
  }
  handleWorker(data: PoseWorkerResponse) {
    try { this.handleResult(data); } finally { this.sendWaiting(); }
  }
  handleResult(data: PoseWorkerResponse) {
    if (data.type === 'error') { this.workerFailed(Error(data.message)); return; }
    if (data.type === 'ready') {
      this.publish({ delegate: data.delegate, modelConfig: this.view.modelConfig && { ...this.view.modelConfig, delegate: data.delegate },
        ...(this.view.interrupted ? {} : { message: data.fallback ? 'GPU unavailable; using CPU. Waiting for the first pose result…' : 'Waiting for the first pose result…' }) });
      this.workerReady = true;
      this.sendDetail();
      // A worker started again: the frame loop is running; the frame that waited goes now.
      if (this.restarting) { this.restarting = false; this.busy = false; this.lastResult = this.now(); return; }
      this.schedule(); return;
    }
    if (data.type === 'hands') {
      // (An answer to a request since taken back.)
      if (!this.handsWanted) return;
      if (data.state === 'unavailable') console.warn('hand tracking:', data.message || 'unavailable');
      this.handModel = data.state;
      this.publishHands();
      return;
    }
    if (data.type !== 'result' || !this.pending || data.seq !== this.pending.seq) return;
    const pending = this.pending;
    this.pending = null; this.busy = false;
    // A frame from before the camera was muted mustn't mark it connected again.
    if (this.view.interrupted) return;
    const receivedBrowserTimeMs = this.now();
    this.lastResult = receivedBrowserTimeMs;
    const frameAgeMs = receivedBrowserTimeMs - pending.frameBrowserTimeMs;
    // How fast results come, the ones too old to use too.
    this.resultTimes.push(receivedBrowserTimeMs);
    let drop = 0;
    while (drop < this.resultTimes.length && receivedBrowserTimeMs - this.resultTimes[drop] > 2000) drop++;
    if (drop > 0) this.resultTimes.splice(0, drop);
    const poseHz = this.resultTimes.length > 1 ? (this.resultTimes.length - 1) * 1000 / Math.max(1, receivedBrowserTimeMs - this.resultTimes[0]) : 0;
    // Never let a slow result revive expired player readiness or contaminate a take.
    if (frameAgeMs >= MAX_FRAME_AGE_MS) { this.dropped++; this.publish({ snapshot: null, message: 'Tracking is too slow. Try Lite or another camera.' }); return; }
    try {
      const input = this.input;
      if (!input || !Number.isSafeInteger(input.width) || input.width < 1 || !Number.isSafeInteger(input.height) || input.height < 1 ||
        !(pending.frameBrowserTimeMs >= 0 && Number.isFinite(pending.frameBrowserTimeMs) &&
          receivedBrowserTimeMs >= pending.frameBrowserTimeMs && Number.isFinite(receivedBrowserTimeMs) &&
          pending.mediaTimeMs >= 0 && Number.isFinite(pending.mediaTimeMs))) {
        throw Error('Invalid webcam capture record');
      }
      // PlayerTracker.update already validates every landmark, world point and hand it emits.
      const record: WebcamRecord = { schema: 'aerodance.webcam-record', schemaVersion: 1, type: 'pose',
        sessionId: this.sessionId, seq: pending.seq, playerCount: this.playerCount, input,
        modelId: this.view.model, mediaTimeMs: pending.mediaTimeMs, frameBrowserTimeMs: pending.frameBrowserTimeMs, resultBrowserTimeMs: receivedBrowserTimeMs,
        timingMethod: 'browser-frame-observation', poses: this.tracker.update(data.landmarks, input, pending.frameBrowserTimeMs, data.looks, this.extras(data)) };
      this.players = record.poses.length;
      clearTimeout(this.startupTimeout);
      this.completed++;
      this.emit({ record, receivedBrowserTimeMs, captureBrowserTimeMs: record.frameBrowserTimeMs,
        timing: { method: record.timingMethod } });
      this.publish({ status: 'connected', snapshot: { ...record, sourceKind: 'webcam', frameId: record.seq },
        stats: { poseHz, inferenceMs: data.inferenceMs, frameAgeMs, droppedFrames: this.dropped },
        message: `${poseModel(this.view.model).label} · ${this.view.delegate} · ${this.resultTimes.length > 1 ? `${poseHz.toFixed(1)} poses/s` : 'Measuring tracking speed…'}${poseHz < 15 && this.completed > 30 ? ' · Slow tracking; close other apps.' : ' · Step into view.'}` });
    } catch (error) { this.fail(error); }
  }
  /** A result's extras for the tracker, while the detail asks for them (a result from before it changed may have had others). */
  extras(data: Extract<PoseWorkerResponse, { type: 'result' }>) {
    if (!this.detail) return undefined;
    return { world: data.world, ...(this.handsWanted ? { hands: data.hands } : {}) };
  }
  /** Sends the frame that waited for the last result, if any. */
  sendWaiting() {
    const waiting = this.waiting;
    if (!waiting || this.busy || !this.video) return;
    this.waiting = null;
    this.sendFrame(waiting.mediaTimeMs, waiting.frameBrowserTimeMs, waiting.picture);
  }
  /** Forgets the waiting frame (closing its picture). */
  dropWaiting() {
    void this.waiting?.picture.bitmap.then(bitmap => bitmap.close(), () => {});
    this.waiting = null;
  }
  /** The camera's current picture, turned upright (createImageBitmap copies a turned one now, before the next is drawn over it). */
  take(video: HTMLVideoElement): Picture {
    const bitmap = this.bitmap(this.turned && this.canvas ? this.canvas : video);
    bitmap.catch(() => {});
    return { bitmap, size: this.uprightSize(video) };
  }
  /** Sends a frame: the picture that waited for the last result, or the camera's current one. */
  sendFrame(mediaTimeMs: number, frameBrowserTimeMs: number, picture?: Picture) {
    const video = this.video;
    const generation = this.generation;
    if (!video) return;
    const { bitmap, size } = picture ?? this.take(video);
    if (size.width !== this.input?.width || size.height !== this.input.height) {
      if (!this.adaptToResize || !size.width || !size.height) {
        void bitmap.then(b => b.close(), () => {});
        this.fail(Error('Camera dimensions changed. Start again to recalibrate.')); return;
      }
      // No frame is in flight (one is only sent once the last result is in), so no result mixes
      // the two sizes. Calibration and the live characters start afresh when a record's input size changes.
      this.input = { ...size, mirrored: false };
      this.tracker = new PlayerTracker(this.playerCount); this.players = 0;
    }
    this.busy = true;
    const pending = this.pending = { seq: ++this.seq, mediaTimeMs, frameBrowserTimeMs };
    void bitmap.then(bitmap => {
      const worker = this.worker;
      // (Not to a worker started again since: that frame's result would never come.)
      if (generation !== this.generation || !worker || this.pending !== pending) { bitmap.close(); return; }
      worker.postMessage({ type: 'frame', bitmap, seq: pending.seq, timestampMs: mediaTimeMs, players: this.players, lined: this.tracker.lined,
        places: this.tracker.places(frameBrowserTimeMs) }, [bitmap]);
    }).catch(error => { if (generation === this.generation) this.fail(error); });
  }
  schedule() {
    const video = this.video;
    const generation = this.generation;
    if (!video) return;
    const callback = (_time: number, metadata?: VideoFrameCallbackMetadata) => {
      if (generation !== this.generation) return;
      this.schedule();
      if (metadata && this.frameListeners.size) {
        const frame = { t: this.now(), callbackTime: _time, metadata };
        for (const listener of this.frameListeners) listener(frame);
      }
      // Safari reports mediaTime 0 for every frame of a live camera (its currentTime advances),
      // which would make each frame after the first look like a repeat.
      const reported = (metadata?.mediaTime ?? 0) * 1000;
      const mediaTimeMs = reported > this.lastMediaTime ? reported : video.currentTime * 1000;
      if (!Number.isFinite(mediaTimeMs) || mediaTimeMs <= this.lastMediaTime) return;
      this.lastMediaTime = mediaTimeMs;
      this.lastFrame = this.now();
      // Every new picture is turned, for the preview, even when it isn't tracked.
      if (video.videoWidth && video.videoHeight) this.updateTurn(video);
      // One frame in flight; the newest one that comes meanwhile waits for it (and replaces an older one).
      if (this.busy) {
        if (this.waiting) { this.dropped++; this.dropWaiting(); }
        this.waiting = { mediaTimeMs, frameBrowserTimeMs: this.now(), picture: this.take(video) };
        return;
      }
      this.sendFrame(mediaTimeMs, this.now());
    };
    if (video.requestVideoFrameCallback) this.frameCallback = video.requestVideoFrameCallback(callback);
    else this.animationFrame = requestAnimationFrame(callback);
  }
}
