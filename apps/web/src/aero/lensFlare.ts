import * as THREE from 'three';
import type { Occluder } from './cityBuilder.ts';
import type { AeroContext } from './context.ts';
import { TAU, canvas2d, col, sstep } from './util.ts';

type FlareTexture = 'disc' | 'ring' | 'hex';

function ringTex(ctx: AeroContext, kind: FlareTexture) {
  const { c, g } = canvas2d(128, 128);
  if (kind === 'hex') { g.translate(64, 64); g.beginPath(); for (let i = 0; i < 6; i++) { const a = (i / 6) * TAU; g.lineTo(Math.cos(a) * 58, Math.sin(a) * 58); } g.closePath(); const gr = g.createRadialGradient(0, 0, 0, 0, 0, 60); gr.addColorStop(0, 'rgba(255,255,255,.25)'); gr.addColorStop(1, 'rgba(255,255,255,.7)'); g.fillStyle = gr; g.fill(); }
  else if (kind === 'ring') { const gr = g.createRadialGradient(64, 64, 40, 64, 64, 62); gr.addColorStop(0, 'rgba(255,255,255,0)'); gr.addColorStop(0.6, 'rgba(255,255,255,.8)'); gr.addColorStop(1, 'rgba(255,255,255,0)'); g.fillStyle = gr; g.fillRect(0, 0, 128, 128); }
  else { const gr = g.createRadialGradient(64, 64, 0, 64, 64, 64); gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(1, 'rgba(255,255,255,0)'); g.fillStyle = gr; g.fillRect(0, 0, 128, 128); }
  return ctx.tex(c);
}

export interface LensFlare {
  /** Overlay scene, drawn on top of the world in screen space. */
  readonly scene: THREE.Scene;
  readonly camera: THREE.OrthographicCamera;
  /** True while the flare has visible opacity and needs an overlay pass. */
  readonly visible: boolean;
  /** Fades the flare in when the sun is on screen and not behind a tower or cloud. */
  update(dt: number, frame: number, camera: THREE.PerspectiveCamera, cloudAmount: number): void;
}

export function buildLensFlare(ctx: AeroContext, occluders: readonly Occluder[]): LensFlare {
  const SUN = ctx.sun;
  const ax = Math.abs(SUN.x) >= 1e-6, ay = Math.abs(SUN.y) >= 1e-6, az = Math.abs(SUN.z) >= 1e-6;
  const invX = ax ? 1 / SUN.x : 0, invY = ay ? 1 / SUN.y : 0, invZ = az ? 1 / SUN.z : 0;

  /** Ray from o along SUN vs the tower bounding boxes (unrolled 3-axis slab test). */
  function sunBlocked(o: THREE.Vector3) {
    const ox = o.x, oy = o.y, oz = o.z;
    for (let i = 0; i < occluders.length; i++) {
      const occ = occluders[i];
      let tmin = 0, tmax = 1200;

      if (ax) {
        let t0 = (occ[0] - ox) * invX, t1 = (occ[1] - ox) * invX;
        if (t0 > t1) { const tmp = t0; t0 = t1; t1 = tmp; }
        if (t0 > tmin) tmin = t0;
        if (t1 < tmax) tmax = t1;
        if (tmin > tmax) continue;
      } else if (ox < occ[0] || ox > occ[1]) {
        continue;
      }

      if (ay) {
        let t0 = (-1 - oy) * invY, t1 = (occ[2] - oy) * invY;
        if (t0 > t1) { const tmp = t0; t0 = t1; t1 = tmp; }
        if (t0 > tmin) tmin = t0;
        if (t1 < tmax) tmax = t1;
        if (tmin > tmax) continue;
      } else if (oy < -1 || oy > occ[2]) {
        continue;
      }

      if (az) {
        let t0 = (occ[3] - oz) * invZ, t1 = (occ[4] - oz) * invZ;
        if (t0 > t1) { const tmp = t0; t0 = t1; t1 = tmp; }
        if (t0 > tmin) tmin = t0;
        if (t1 < tmax) tmax = t1;
        if (tmin > tmax) continue;
      } else if (oz < occ[3] || oz > occ[4]) {
        continue;
      }

      return true;
    }
    return false;
  }

  const oScene = new THREE.Scene(), oCam = new THREE.OrthographicCamera(-1, 1, 1, -1, -1, 1);
  const FT: Record<FlareTexture, THREE.Texture> = { disc: ringTex(ctx, 'disc'), ring: ringTex(ctx, 'ring'), hex: ringTex(ctx, 'hex') };
  const specs: [k: number, s: number, t: FlareTexture, c: string, o: number][] = [[0.25, 0.08, 'disc', '#bff2ff', 0.35], [0.45, 0.14, 'hex', '#9dffcf', 0.2], [0.7, 0.05, 'disc', '#ffe3a8', 0.35], [1.05, 0.24, 'ring', '#a8d8ff', 0.22], [1.35, 0.11, 'hex', '#d7b3ff', 0.2], [1.7, 0.32, 'ring', '#9fe9ff', 0.13]];
  const FLARES = specs.map(([k, s, t, c, o]) => {
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: FT[t], color: col(c), blending: THREE.AdditiveBlending, depthTest: false, depthWrite: false, transparent: true, opacity: 0 }));
    sp.scale.set(s, s, 1); oScene.add(sp); return { sp, k, o };
  });

  let flareVis = 0, occluded = false;
  const sunNdc = new THREE.Vector3(), fwd = new THREE.Vector3();
  return {
    scene: oScene,
    camera: oCam,
    get visible() { return flareVis > 1e-4; },
    update(dt, frame, camera, cloudAmt) {
      camera.getWorldDirection(fwd);
      sunNdc.copy(camera.position).addScaledVector(SUN, 1000).project(camera);
      const facing = fwd.dot(SUN) > 0;
      if (frame % 3 === 0) occluded = facing && sunBlocked(camera.position);
      const onScreen = facing && Math.abs(sunNdc.x) < 1.3 && Math.abs(sunNdc.y) < 1.3;
      const edge = onScreen ? 1 - sstep(0.6, 1.3, Math.max(Math.abs(sunNdc.x), Math.abs(sunNdc.y))) : 0;
      flareVis += ((onScreen && !occluded ? edge * (1 - cloudAmt) : 0) - flareVis) * Math.min(1, dt * 6);
      if (flareVis > 1e-4) {
        for (const f of FLARES) { f.sp.position.set(sunNdc.x * camera.aspect * (1 - f.k), sunNdc.y * (1 - f.k), 0); f.sp.material.opacity = f.o * flareVis; }
      }
    },
  };
}
