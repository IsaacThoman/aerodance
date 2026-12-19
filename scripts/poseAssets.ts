import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, copyFile, readdir, cp, rename, rm, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import express from 'express';
import type { Plugin } from 'vite';
import { ASSET_PATH, HAND_MODEL, MEDIAPIPE_VERSION, MODEL_ASSETS, MODELS } from '../packages/pose/browser/models.ts';
import { isObject } from '../packages/pose/choreography.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const directory = path.join(root, '.cache', ASSET_PATH);
// pose.worker.ts always checks SIMD and passes useModule=true to FilesetResolver.forVisionTasks,
// so only the SIMD ES-module runtime is ever loaded (leaving ~24.6 MB of unused variants out).
const NEEDED_WASM = new Set(['vision_wasm_module_internal.js', 'vision_wasm_module_internal.wasm']);
const STAMP_FILE = '.prepared.json';
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
let preparation: Promise<void> | undefined;
/** A cached pose model that isn't a current one (the hand model's file doesn't start like theirs). */
export const isRetiredModel = (file: string) => /^pose_landmarker_.*\.task$/.test(file) && !MODELS.some(model => model.file === file);

interface FileStamp { size: number; mtimeMs: number; }
interface PreparedStamp { version: string; files: Record<string, FileStamp>; }

async function readStamp(): Promise<PreparedStamp | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path.join(directory, STAMP_FILE), 'utf8'));
    if (isObject(parsed) && parsed.version === MEDIAPIPE_VERSION && isObject(parsed.files)) return parsed as unknown as PreparedStamp;
  } catch { /* cold cache */ }
  return null;
}

async function fileMatches(filepath: string, expected: FileStamp | undefined): Promise<boolean> {
  if (!expected) return false;
  try {
    const info = await stat(filepath);
    return info.isFile() && info.size === expected.size && info.mtimeMs === expected.mtimeMs;
  } catch { return false; }
}

/**
 * Prepares the MediaPipe files: the WASM, and the models, downloaded and checked once. A dev
 * server (`optionalHands`) carries on without the hand model if it can't be downloaded (offline,
 * say): only a minigame that asks for hand tracking uses it, and it goes without. Builds need it.
 * The first caller's choice holds for the process.
 */
export function preparePoseAssets({ optionalHands = false } = {}) {
  return preparation ??= (async () => {
    const packageRoot = path.join(root, 'node_modules/@mediapipe/tasks-vision');
    const pkg: unknown = JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8'));
    if (!isObject(pkg) || pkg.version !== MEDIAPIPE_VERSION) throw Error('MediaPipe JS/WASM version mismatch');
    const wasmDir = path.join(directory, 'wasm');
    await mkdir(wasmDir, { recursive: true });
    // An existing checkout may have cached retired models or unused WASM variants. Never serve or copy them into builds.
    const [dirEntries, wasmEntries] = await Promise.all([readdir(directory), readdir(wasmDir)]);
    await Promise.all([
      ...dirEntries.filter(isRetiredModel).map(file => rm(path.join(directory, file))),
      ...wasmEntries.filter(file => !NEEDED_WASM.has(file)).map(file => rm(path.join(wasmDir, file))),
    ]);

    const prevStamp = await readStamp();
    const nextFiles: Record<string, FileStamp> = {};
    const record = async (key: string, filepath: string) => {
      const info = await stat(filepath);
      nextFiles[key] = { size: info.size, mtimeMs: info.mtimeMs };
    };

    await Promise.all([...NEEDED_WASM].map(async file => {
      const src = path.join(packageRoot, 'wasm', file);
      const dst = path.join(wasmDir, file);
      const srcInfo = await stat(src);
      const key = `wasm/${file}`;
      const dstMatches = await fileMatches(dst, prevStamp?.files[key]);
      if (!dstMatches || prevStamp?.files[key]?.size !== srcInfo.size) {
        await copyFile(src, dst);
      }
      await record(key, dst);
    }));

    await Promise.all(MODEL_ASSETS.map(async model => {
      const filename = path.join(directory, model.file);
      if (await fileMatches(filename, prevStamp?.files[model.file]) && prevStamp?.files[model.file]?.size === model.bytes) {
        nextFiles[model.file] = prevStamp.files[model.file];
        return;
      }
      const download = async () => {
        const response = await fetch(model.url, { signal: AbortSignal.timeout(120000) });
        if (!response.ok) throw Error(`${model.label} model download HTTP ${response.status}`);
        return Buffer.from(await response.arrayBuffer());
      };
      let bytes = await readFile(filename).catch((error: unknown) => { if (!isObject(error) || error.code !== 'ENOENT') throw error; });
      if (bytes && (bytes.length !== model.bytes || hash(bytes) !== model.sha256)) throw Error(`Cached ${model.label} model checksum mismatch; remove ${filename} and retry`);
      if (!bytes) {
        console.log(`Preparing MediaPipe ${model.label} model…`);
        try {
          bytes = await download();
        } catch (error) {
          if (!optionalHands || model !== HAND_MODEL) throw error;
          console.warn(`${model.label} model not downloaded (${error instanceof Error ? error.message : String(error)}); hand tracking is unavailable until it can be.`);
          return;
        }
        if (bytes.length !== model.bytes || hash(bytes) !== model.sha256) throw Error(`${model.label} model checksum mismatch`);
        const temporary = `${filename}.${process.pid}.tmp`;
        await writeFile(temporary, bytes);
        await rename(temporary, filename);
      }
      await record(model.file, filename);
    }));

    await Promise.all([
      ['NOTICE.md', path.join(root, 'packages/pose/browser/NOTICE.md')],
      ['LICENSE.Apache-2.0.txt', path.join(root, 'packages/pose/browser/LICENSE.Apache-2.0.txt')],
    ].map(async ([name, src]) => {
      const dst = path.join(directory, name);
      if (!(await fileMatches(dst, prevStamp?.files[name]))) await copyFile(src, dst);
      await record(name, dst);
    }));
    await writeFile(path.join(directory, STAMP_FILE), JSON.stringify({ version: MEDIAPIPE_VERSION, files: nextFiles }));
  })();
}
export function poseAssetsPlugin(): Plugin {
  let base = '/';
  return {
    name: 'browser-pose-assets',
    configResolved(config) { base = config.base; },
    async configureServer(server) {
      await preparePoseAssets({ optionalHands: true });
      // express.static is typed for Express's Response, but serve-static only uses Node's http
      // API, so it works as the Connect middleware Vite's dev server expects.
      // @ts-expect-error Express's static handler typing does not admit Connect's ServerResponse.
      server.middlewares.use(`${base}${ASSET_PATH}`, express.static(directory));
    },
    async buildStart() { await preparePoseAssets(); },
    async writeBundle(options) {
      if (!options.dir) throw Error('Pose assets need a build output directory');
      await cp(directory, path.join(options.dir, ASSET_PATH), {
        recursive: true,
        filter: (src) => path.basename(src) !== STAMP_FILE,
      });
    },
  };
}
