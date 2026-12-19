import { useLayoutEffect, useRef } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { diagnostic } from '../diagnostics.ts';
import { displayDesign } from '../display.ts';
import { glassCorner } from './draw.ts';
import type { Rect } from './draw.ts';
import { glassTextureSize } from './glassTexture.ts';
import { glassBlurSamplingGLSL } from './glassBlurKernel.ts';

/**
 * Frosted glass for canvas UI buttons (drawGlassButton): just before the overlay draws, the
 * world already on screen under the panes is copied and drawn back blurred, clipped to each
 * pane's rounded rect. Everything outside the panes stays sharp; the overlay then draws the
 * glass's tint, rim, icon and label on top.
 *
 * useGlassBlur(() => ({ panes: [{ rect, corner }], alpha, offsetX }), { priority: 1.9 });
 *
 * Panes are in the overlay's design units (1600x900 or 1200x900). alpha fades the blur with the
 * overlay; offsetX follows a sliding screen. A pane's own alpha fades it alone (a row scrolling
 * out of a list). Up to MAX_PANES panes.
 */

export interface GlassPane { rect: Rect; corner: number; alpha?: number; }
export interface GlassBlurFrame { panes: readonly GlassPane[]; alpha: number; offsetX?: number; }

/** Shared empty frame to avoid per-frame object/array allocations when a glass overlay is hidden. */
export const EMPTY_GLASS_FRAME: GlassBlurFrame = { panes: [], alpha: 0, offsetX: 0 };

/** A drawGlassButton's pane: lifted as it is hovered and pressed, as the button is drawn. */
export function buttonPane(ui: { hover: Record<string, number>; press: number }, id: string, rect: Rect): GlassPane {
  const k = ui.hover[id] ?? 0;
  return { rect: { ...rect, y: rect.y - k * 3 + ui.press * k * 3 }, corner: glassCorner(rect.h) };
}
/** A drawDarkGlassPanel's pane. */
export const panelPane = (rect: Rect, corner = 34): GlassPane => ({ rect, corner });

// Song Select has the most: on its dancers screen a pill per player (up to four), Auto and Dance!,
// and on its list five songs with a sixth scrolling in.
const MAX_PANES = 6;
// Blur radius in design units, and the extra copied round the panes so the blur near their
// edges samples the world there instead of smearing the edge pixel.
const RADIUS = 24;

const vertexShader = /* glsl */ `
void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
`;
// A Vogel-disk blur (golden-angle spiral of taps, weighted towards the middle), masked by the
// panes' rounded rects with a one-pixel soft edge, each at its own alpha.
const fragmentShader = /* glsl */ `
uniform sampler2D map;
uniform vec2 origin;
uniform vec2 size;
uniform float radius;
uniform vec4 rects[${MAX_PANES}];
uniform float corners[${MAX_PANES}];
uniform float alphas[${MAX_PANES}];
uniform int count;
uniform float alpha;

float roundBox(vec2 p, vec4 r, float c) {
  vec2 hs = (r.zw - r.xy) * 0.5;
  vec2 q = abs(p - (r.xy + r.zw) * 0.5) - hs + c;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - c;
}

void main() {
  vec2 p = gl_FragCoord.xy;
  float mask = 0.0;
  for (int i = 0; i < ${MAX_PANES}; i++) {
    if (i >= count) break;
    mask = max(mask, clamp(0.5 - roundBox(p, rects[i], corners[i]), 0.0, 1.0) * alphas[i]);
  }
  if (mask <= 0.0) discard;
  vec2 uv = (p - origin) / size;
  vec2 lo = 0.5 / size;
  vec3 sum = vec3(0.0);
  ${glassBlurSamplingGLSL}
  gl_FragColor = vec4(sum, mask * alpha);
}
`;

interface SharedGlassPass {
  material: THREE.ShaderMaterial;
  quad: THREE.Mesh;
  scene: THREE.Scene;
  camera: THREE.OrthographicCamera;
  texture: THREE.FramebufferTexture | null;
  tw: number;
  th: number;
  at: THREE.Vector2;
  buf: THREE.Vector2;
  // Track max requested size across passes in the current and previous frame so
  // crossfading overlays don't thrash the shared framebuffer texture between two sizes.
  frameTime: number;
  recentW: number;
  recentH: number;
  frameMaxW: number;
  frameMaxH: number;
  refs: number;
}

const sharedPasses = new WeakMap<THREE.WebGLRenderer, SharedGlassPass>();

function acquireGlassPass(gl: THREE.WebGLRenderer): SharedGlassPass {
  let pass = sharedPasses.get(gl);
  if (!pass) {
    const material = new THREE.ShaderMaterial({
      vertexShader,
      fragmentShader,
      uniforms: {
        map: { value: null },
        origin: { value: new THREE.Vector2() },
        size: { value: new THREE.Vector2(1, 1) },
        radius: { value: 1 },
        rects: { value: Array.from({ length: MAX_PANES }, () => new THREE.Vector4()) },
        corners: { value: new Array<number>(MAX_PANES).fill(0) },
        alphas: { value: new Array<number>(MAX_PANES).fill(1) },
        count: { value: 0 },
        alpha: { value: 1 },
      },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
    quad.frustumCulled = false;
    const scene = new THREE.Scene();
    scene.add(quad);
    pass = {
      material, quad, scene, camera: new THREE.OrthographicCamera(-1, 1, 1, -1, -1, 1),
      texture: null, tw: 0, th: 0, at: new THREE.Vector2(), buf: new THREE.Vector2(),
      frameTime: -1, recentW: 0, recentH: 0, frameMaxW: 0, frameMaxH: 0, refs: 0,
    };
    sharedPasses.set(gl, pass);
  }
  pass.refs++;
  return pass;
}

function releaseGlassPass(gl: THREE.WebGLRenderer, pass: SharedGlassPass) {
  pass.refs--;
  if (pass.refs > 0) return;
  if (sharedPasses.get(gl) === pass) sharedPasses.delete(gl);
  pass.texture?.dispose();
  pass.texture = null;
  pass.material.dispose();
  pass.quad.geometry.dispose();
}

export default function useGlassBlur(frame: () => GlassBlurFrame, { priority = 1.9 }: { priority?: number } = {}) {
  const gl = useThree((state) => state.gl);
  const get = useRef(frame);
  get.current = frame;
  const passRef = useRef<SharedGlassPass | null>(null);

  useLayoutEffect(() => {
    const pass = acquireGlassPass(gl);
    passRef.current = pass;
    return () => {
      passRef.current = null;
      releaseGlassPass(gl, pass);
    };
  }, [gl]);

  useFrame((state) => {
    // ?diag=noui leaves the UI out of the picture, its frosted glass with it.
    if (diagnostic('noui')) return;
    const pass = passRef.current;
    if (!pass) return;
    const { panes, alpha, offsetX = 0 } = get.current();
    const count = Math.min(panes.length, MAX_PANES);
    if (!count || alpha < 0.005) return;
    const buf = gl.getDrawingBufferSize(pass.buf);
    const design = displayDesign(state.size.width || 1, state.size.height || 1);
    const sx = buf.x / design.w;
    const sy = buf.y / design.h;
    const minScale = Math.min(sx, sy);
    const radius = RADIUS * minScale;
    const pad = Math.ceil(radius) + 2;
    const u = pass.material.uniforms;

    // Pane rects in buffer pixels, bottom-up like gl_FragCoord, and their bounds.
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < count; i++) {
      const { rect: { x, y, w, h }, corner, alpha: paneAlpha = 1 } = panes[i];
      const r = u.rects.value[i] as THREE.Vector4;
      r.set((x + offsetX) * sx, buf.y - (y + h) * sy, (x + offsetX + w) * sx, buf.y - y * sy);
      u.corners.value[i] = corner * minScale;
      u.alphas.value[i] = paneAlpha;
      x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y); x1 = Math.max(x1, r.z); y1 = Math.max(y1, r.w);
    }
    // The region copied: the bounds plus the blur's reach, inside the buffer.
    let cx0 = Math.max(0, Math.floor(x0) - pad);
    let cy0 = Math.max(0, Math.floor(y0) - pad);
    const cx1 = Math.min(buf.x, Math.ceil(x1) + pad);
    const cy1 = Math.min(buf.y, Math.ceil(y1) + pad);
    const neededW = cx1 - cx0;
    const neededH = cy1 - cy0;
    if (neededW <= 0 || neededH <= 0) return;

    const frameTime = state.clock.elapsedTime;
    if (frameTime !== pass.frameTime) {
      const consecutive = pass.frameTime >= 0 && frameTime - pass.frameTime < 0.1;
      pass.recentW = consecutive ? pass.frameMaxW : 0;
      pass.recentH = consecutive ? pass.frameMaxH : 0;
      pass.frameMaxW = 0;
      pass.frameMaxH = 0;
      pass.frameTime = frameTime;
    }
    if (neededW > pass.frameMaxW) pass.frameMaxW = neededW;
    if (neededH > pass.frameMaxH) pass.frameMaxH = neededH;
    const reqW = Math.max(neededW, pass.recentW);
    const reqH = Math.max(neededH, pass.recentH);

    const { w: cw, h: ch } = glassTextureSize(reqW, reqH, buf.x, buf.y, pass.tw, pass.th);
    // Spare capacity can extend past a viewport edge: shift the copy back inside it.
    cx0 = Math.min(cx0, buf.x - cw);
    cy0 = Math.min(cy0, buf.y - ch);
    if (!pass.texture || pass.tw !== cw || pass.th !== ch) {
      pass.texture?.dispose();
      pass.texture = new THREE.FramebufferTexture(cw, ch);
      pass.tw = cw;
      pass.th = ch;
      pass.texture.minFilter = THREE.LinearFilter;
      pass.texture.magFilter = THREE.LinearFilter;
      u.map.value = pass.texture;
    }
    gl.copyFramebufferToTexture(pass.texture, pass.at.set(cx0, cy0));

    u.origin.value.set(cx0, cy0);
    u.size.value.set(cw, ch);
    u.radius.value = radius;
    u.count.value = count;
    u.alpha.value = alpha;
    // Draw only over the copied region.
    pass.quad.scale.set(cw / buf.x, ch / buf.y, 1);
    pass.quad.position.set(((cx0 + cw / 2) / buf.x) * 2 - 1, ((cy0 + ch / 2) / buf.y) * 2 - 1, 0);
    pass.quad.updateMatrixWorld();
    const ac = gl.autoClear;
    gl.autoClear = false;
    gl.render(pass.scene, pass.camera);
    gl.autoClear = ac;
  }, priority);
}
