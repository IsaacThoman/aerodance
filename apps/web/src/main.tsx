import { StrictMode, Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import type { CameraInput } from './pose/CameraInput.ts';
import type { ReplayPoseSource } from './pose/ReplayPoseSource.ts';
import './styles.css';

const isTvos = typeof __TVOS__ !== 'undefined' && __TVOS__;
// /?walk[=<scene>]: walk round the game's scenes instead (walk/WalkApp.tsx), loaded only then.
const WalkApp = isTvos ? null : lazy(() => import('./walk/WalkApp.tsx'));

const root = document.getElementById('root');
if (!root) throw Error('index.html has no #root element');

const params = new URLSearchParams(location.search);

async function mount() {
  if (!isTvos && WalkApp && params.has('walk')) {
    createRoot(root!).render(
      <StrictMode>
        <Suspense fallback={null}><WalkApp /></Suspense>
      </StrictMode>,
    );
    return;
  }

  // Dev/testing URL flags (?input=puppet, ?input=ghost, ?input=recording) load lazily before
  // App mounts so normal users never download them and tests see them ready on frame 1.
  const input = params.get('input');
  let initialSource: CameraInput | undefined;
  let initialReplay: ReplayPoseSource | null = null;
  if (!isTvos && input === 'puppet') {
    const { createPuppetInput } = await import('./pose/puppet/puppetCamera.ts');
    initialSource = createPuppetInput(params);
  } else if (input === 'ghost') {
    const { ReplayPoseSource } = await import('./pose/ReplayPoseSource.ts');
    initialReplay = new ReplayPoseSource({ mode: 'ghost', lagMs: Number(params.get('ghostLagMs')) || 0 });
  } else if (input === 'recording') {
    const recording = params.get('recording');
    if (recording) {
      const { ReplayPoseSource, parseRecording } = await import('./pose/ReplayPoseSource.ts');
      const replay = new ReplayPoseSource({ mode: 'recording' });
      fetch(recording).then((r) => r.arrayBuffer()).then((bytes) => { replay.recording = parseRecording(new Uint8Array(bytes)); })
        .catch((err: unknown) => console.error('pose recording could not load:', err instanceof Error ? err.message : err));
      initialReplay = replay;
    }
  }

  createRoot(root!).render(
    <StrictMode>
      <App initialSource={initialSource} initialReplay={initialReplay} />
    </StrictMode>,
  );
}

void mount();
