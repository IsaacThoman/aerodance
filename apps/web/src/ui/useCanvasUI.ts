import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { createFocusRing } from './focusRing.ts';
import { attachCanvasUIEvents, createState, paintCanvasUI, stepCanvasUI } from './canvasUICore.ts';
import { diagnostic } from '../diagnostics.ts';
import type { CanvasUI, CanvasUIOptions, Widget } from './canvasUICore.ts';

export type { CanvasUI, CanvasUIOptions, DesignSize, Widget } from './canvasUICore.ts';

/**
 * An in-engine 2D overlay: a canvas the size of the render buffer, laid out in design
 * units, uploaded as a texture and drawn on a full-screen quad after the world. It shares
 * the world's pixels and stretch, so UI and world always match in resolution and aspect.
 */
export default function useCanvasUI<W extends Widget = Widget>(options: CanvasUIOptions<W>): CanvasUI<W> {
  const gl = useThree((state) => state.gl);
  const size = useThree((state) => state.size);
  const requestFrame = useThree((state) => state.invalidate);
  const opts = useRef(options);
  opts.current = options;

  const overlay = useMemo(() => {
    const canvas = document.createElement('canvas');
    // Start 0x0 so hidden / non-keyNav overlays allocate zero backing store until first painted.
    canvas.width = 0;
    canvas.height = 0;
    // A native, unscaled snapshot of the content before its animated ring is drawn.
    // Keep premultiplied canvas pixels intact: no ImageData readback or resampling.
    const baseCanvas = document.createElement('canvas');
    baseCanvas.width = 0;
    baseCanvas.height = 0;
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.minFilter = THREE.NearestFilter;
    texture.magFilter = THREE.NearestFilter;
    texture.generateMipmaps = false;
    const material = new THREE.MeshBasicMaterial({
      map: texture, transparent: true, depthTest: false, depthWrite: false, toneMapped: false,
    });
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
    quad.frustumCulled = false;
    const scene = new THREE.Scene();
    scene.add(quad);
    // The same context every time the canvas is asked for it, across resizes.
    const g = canvas.getContext('2d');
    const baseG = baseCanvas.getContext('2d');
    if (!g || !baseG) throw Error('2D canvas unavailable');
    return {
      canvas, g, baseCanvas, baseG, texture, material, quad, scene,
      camera: new THREE.OrthographicCamera(-1, 1, 1, -1, -1, 1),
      buf: new THREE.Vector2(),
    };
  }, []);

  const ref = useRef<CanvasUI<W> | null>(null);
  ref.current ??= createState<W>();
  const ui = ref.current;
  ui.requestFrame = requestFrame;
  const focusRing = useRef(createFocusRing()).current;
  // Retain ring changes until a redraw actually consumes them (including throttled frames).
  const ringDirty = useRef(false);
  const baseValid = useRef(false);
  const drawnAt = useRef(-Infinity);
  const wasVisible = useRef(false);

  // A CSS resize can reach the frame loop before React has supplied the screen's new
  // layout callbacks. Redraw again after those callbacks commit, including static screens.
  useLayoutEffect(() => { ui.invalidate(); }, [ui, size.width, size.height]);

  useEffect(() => attachCanvasUIEvents(gl.domElement, ui, () => opts.current), [gl, ui]);

  useEffect(() => () => {
    overlay.texture.dispose();
    overlay.material.dispose();
    overlay.quad.geometry.dispose();
  }, [overlay]);

  useFrame((_, delta) => {
    const s = ui;
    const o = opts.current;
    const { alpha, visible } = stepCanvasUI(s, o, gl.domElement, delta, focusRing, ringDirty, wasVisible);
    if (!visible) return;

    // Match the render buffer exactly so overlay pixels line up with world pixels.
    const buf = gl.getDrawingBufferSize(overlay.buf);
    if (overlay.canvas.width !== buf.x || overlay.canvas.height !== buf.y) {
      overlay.canvas.width = buf.x;
      overlay.canvas.height = buf.y;
      if (overlay.baseCanvas.width !== 0 || overlay.baseCanvas.height !== 0) {
        overlay.baseCanvas.width = buf.x;
        overlay.baseCanvas.height = buf.y;
      }
      baseValid.current = false;
      overlay.texture.dispose();
      s.dirty = true;
    }

    if (paintCanvasUI(s, o, overlay.canvas, overlay.g, overlay.baseCanvas, overlay.baseG, focusRing, ringDirty, baseValid, drawnAt)) {
      overlay.texture.needsUpdate = true;
    }

    if (diagnostic('noui')) return;
    overlay.material.opacity = alpha;
    const ac = gl.autoClear;
    gl.autoClear = false;
    gl.render(overlay.scene, overlay.camera);
    gl.autoClear = ac;
  }, options.priority ?? 2);

  return ui;
}
