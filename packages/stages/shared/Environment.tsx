import { useEffect } from 'react';
import { useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import type { Vec2, Vec3 } from '../catalog.ts';

/** An emissive panel in the environment. */
export interface EnvironmentLight {
  position: Vec3;
  color?: THREE.ColorRepresentation;
  intensity?: number;
  /** [width, height]. */
  size?: Vec2;
}

export interface StageEnvironmentProps {
  /** 'room': three's neutral studio; otherwise a gradient sphere plus light panels. */
  preset?: 'room';
  top?: THREE.ColorRepresentation;
  horizon?: THREE.ColorRepresentation;
  bottom?: THREE.ColorRepresentation;
  lights?: readonly EnvironmentLight[];
  /** scene.environmentIntensity. */
  intensity?: number;
}

const MAX_CACHED_ENVS = 12;
const pmremCache = new WeakMap<THREE.WebGLRenderer, THREE.PMREMGenerator>();
const envCache = new WeakMap<THREE.WebGLRenderer, Map<string, THREE.WebGLRenderTarget>>();

function getPmrem(gl: THREE.WebGLRenderer): THREE.PMREMGenerator {
  let pmrem = pmremCache.get(gl);
  if (!pmrem) {
    pmrem = new THREE.PMREMGenerator(gl);
    pmremCache.set(gl, pmrem);
  }
  return pmrem;
}

function getCachedEnvironment(
  gl: THREE.WebGLRenderer,
  key: string,
  bake: (pmrem: THREE.PMREMGenerator) => THREE.WebGLRenderTarget,
): THREE.WebGLRenderTarget {
  let cache = envCache.get(gl);
  if (!cache) {
    cache = new Map();
    envCache.set(gl, cache);
  }
  const hit = cache.get(key);
  if (hit) {
    // Refresh LRU recency.
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const target = bake(getPmrem(gl));
  cache.set(key, target);
  if (cache.size > MAX_CACHED_ENVS) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined && oldestKey !== key) {
      cache.get(oldestKey)?.dispose();
      cache.delete(oldestKey);
    }
  }
  return target;
}

/**
 * Reflection/IBL environment for a stage, prefiltered with PMREM.
 * The glass dancers get most of their gloss from this, so match it to the stage.
 *
 *   preset="room": three's neutral studio (the original look)
 *   otherwise a gradient sphere (top/horizon/bottom) plus emissive light panels:
 *   lights: [{ position: [x, y, z], color, intensity, size: [w, h] }]
 *   intensity: scene.environmentIntensity
 */
export function StageEnvironment({
  preset,
  top = '#5fb8ff',
  horizon = '#e8fbff',
  bottom = '#3e7f73',
  lights = [],
  intensity = 1,
}: StageEnvironmentProps): null {
  const gl = useThree((s) => s.gl);
  const scene = useThree((s) => s.scene);
  const key = JSON.stringify({ preset, top, horizon, bottom, lights });

  useEffect(() => {
    const target = getCachedEnvironment(gl, key, (pmrem) => {
      let source: THREE.Scene;
      const owned: { dispose(): void }[] = [];
      if (preset === 'room') {
        source = new RoomEnvironment();
      } else {
        source = new THREE.Scene();
        const sky = new THREE.ShaderMaterial({
          side: THREE.BackSide,
          uniforms: {
            uTop: { value: new THREE.Color(top) },
            uHorizon: { value: new THREE.Color(horizon) },
            uBottom: { value: new THREE.Color(bottom) },
          },
          vertexShader: /* glsl */ `
            varying vec3 vDir;
            void main() { vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
          `,
          fragmentShader: /* glsl */ `
            uniform vec3 uTop, uHorizon, uBottom;
            varying vec3 vDir;
            void main() {
              float h = normalize(vDir).y;
              vec3 c = h > 0.0 ? mix(uHorizon, uTop, pow(h, 0.6)) : mix(uHorizon, uBottom, pow(-h, 0.4));
              gl_FragColor = vec4(c, 1.0);
            }
          `,
        });
        const sphere = new THREE.SphereGeometry(50, 32, 16);
        source.add(new THREE.Mesh(sphere, sky));
        owned.push(sky, sphere);
        const panel = new THREE.PlaneGeometry(1, 1);
        owned.push(panel);
        for (const l of lights) {
          const m = new THREE.MeshBasicMaterial({ color: new THREE.Color(l.color ?? '#ffffff').multiplyScalar(l.intensity ?? 4), side: THREE.DoubleSide });
          owned.push(m);
          const mesh = new THREE.Mesh(panel, m);
          mesh.position.set(...l.position);
          mesh.scale.set(...(l.size ?? [8, 8]), 1);
          mesh.lookAt(0, 0, 0);
          source.add(mesh);
        }
      }
      const baked = pmrem.fromScene(source, 0.04);
      if (source instanceof RoomEnvironment) source.dispose();
      owned.forEach((o) => o.dispose());
      return baked;
    });
    scene.environment = target.texture;
    return () => {
      if (scene.environment === target.texture) scene.environment = null;
    };
  }, [gl, scene, key]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    scene.environmentIntensity = intensity;
    return () => {
      scene.environmentIntensity = 1;
    };
  }, [scene, intensity]);

  return null;
}
