import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import PhoneScreen from './PhoneScreen.tsx';
import { PhoneLink, linkCode } from './PhoneLink.ts';
import { phoneBuffer, phoneDesign, phoneLayout } from './layout.ts';
import type { WebcamView } from '../../../../packages/pose/browser/WebcamPoseSource.ts';

function cameraControlsKey(v: WebcamView) {
  return `${v.status}|${v.cameraId ?? ''}|${v.facing}|${v.cameras.map((c) => `${c.deviceId}:${c.label}`).join(',')}`;
}

export default function PhoneApp() {
  const [link] = useState(() => new PhoneLink());
  const [view, setView] = useState(link.view);
  const [, setCameraKey] = useState(() => cameraControlsKey(link.camera.view));
  const [dim, setDim] = useState(false);
  const frame = useRef<HTMLDivElement>(null);
  const [canvas, setCanvas] = useState<HTMLCanvasElement | null>(null);
  const list = useRef<HTMLSelectElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });

  useLayoutEffect(() => {
    const el = frame.current;
    if (!el) return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const offView = link.subscribe(setView);
    // Only re-render PhoneApp when fields its <select> depends on change, not on every 30 Hz poseHz message.
    const offCamera = link.camera.subscribe((next) => {
      const k = cameraControlsKey(next);
      setCameraKey((prev) => (prev === k ? prev : k));
    });
    const join = () => { const code = linkCode(new URL(location.href)); if (code && code !== link.view.code) void link.join(code); };
    join();
    // Back on screen: the camera (stopped while hidden) starts again.
    const onVisible = () => { if (!document.hidden) link.resume(); };
    const onLeave = () => link.leave();
    // Back from the back/forward cache: the page left the game on the way out.
    const onShow = (event: PageTransitionEvent) => { if (event.persisted) join(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('hashchange', join);
    window.addEventListener('pagehide', onLeave);
    window.addEventListener('pageshow', onShow);
    // The link outlives this effect (development runs it twice); leaving the page ends it.
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('hashchange', join);
      window.removeEventListener('pagehide', onLeave);
      window.removeEventListener('pageshow', onShow);
      offView();
      offCamera();
    };
  }, [link]);

  // A song starting dims the screen; a tap wakes it.
  useEffect(() => { if (view.playing) setDim(true); }, [view.playing]);

  const linked = view.stage === 'linked';
  const dimmed = linked && dim;
  const openList = () => {
    const el = list.current;
    if (!el) return;
    try { el.showPicker(); } catch { el.focus(); }
  };
  // The camera button, from design units to the page's.
  const design = phoneDesign(size.w || 1, size.h || 1);
  const buf = phoneBuffer(size.w || 1, size.h || 1);
  const button = phoneLayout(design).camera;
  const scale = size.w / design.w;
  return (
    <div className="canvas-frame phone" ref={frame}>
      <canvas ref={setCanvas} />
      <PhoneScreen
        canvas={canvas}
        bufferWidth={buf.w}
        bufferHeight={buf.h}
        link={link}
        view={view}
        dim={dimmed}
        onDim={setDim}
        onCameraList={openList}
      />
      {linked && !dim && (
        <select
          ref={list}
          className="phone-camera-list"
          aria-label="Camera"
          value={link.chosenCamera()}
          onChange={(event) => { void link.chooseCamera(event.target.value).catch(() => {}); }}
          style={{ left: button.x * scale, top: button.y * scale, width: button.w * scale, height: button.h * scale }}
        >
          {link.cameras().map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
        </select>
      )}
    </div>
  );
}
