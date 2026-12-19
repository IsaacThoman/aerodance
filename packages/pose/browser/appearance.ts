/*
 * What a person looks like, for telling players apart when where they stand can't: the colours
 * of their clothes on the chest, the waist and the thighs, sampled from a small copy of the
 * camera picture. Each part is its chromaticity (r and g of r+g+b, so lighting matters less)
 * and its brightness, quarter-weighted: how much of a white shirt or a dark jacket shows
 * changes as somebody moves.
 */

/** The picture's pixels, as ImageData has them. */
export interface Pixels { data: ArrayLike<number>; width: number; height: number; }
interface Point { x: number; y: number; visibility?: number | null; presence?: number | null; }

/** The width of the picture copy looks are sampled from. */
export const LOOKS_WIDTH = 128;
const RELIABLE = 0.5;
/** Whether the model is sure of a landmark (visible, and in the picture). */
export const reliable = (p: Point) => (p.visibility ?? 0) >= RELIABLE && (p.presence ?? 1) >= RELIABLE;
const TORSO_US = [0.3, 0.5, 0.7] as const;
const acc: [number, number, number, number] = [0, 0, 0, 0];

/** Accumulates RGB in a 3×3 patch around (px, py) (picture fractions) into acc = [r, g, b, n]. */
function samplePatch(pixels: Pixels, px: number, py: number) {
  const { width, height, data } = pixels;
  const cx = Math.round(px * width), cy = Math.round(py * height);
  let r = acc[0], g = acc[1], b = acc[2], n = acc[3];
  for (let dy = -1; dy <= 1; dy++) {
    const y = cy + dy;
    if (y < 0 || y >= height) continue;
    const row = y * width;
    for (let dx = -1; dx <= 1; dx++) {
      const x = cx + dx;
      if (x < 0 || x >= width) continue;
      const o = (row + x) * 4;
      r += data[o]; g += data[o + 1]; b += data[o + 2]; n++;
    }
  }
  acc[0] = r; acc[1] = g; acc[2] = b; acc[3] = n;
}

function finishRegion(out: number[], offset: number): boolean {
  const n = acc[3];
  if (!n) return false;
  const r = acc[0] / n, g = acc[1] / n, b = acc[2] / n;
  const sum = r + g + b || 1;
  out[offset] = r / sum;
  out[offset + 1] = g / sum;
  out[offset + 2] = (r + g + b) / 765 / 4;
  return true;
}

/** A person's looks from their landmarks (picture fractions), or null when their torso isn't clear. */
export function describeLooks(pixels: Pixels, landmarks: readonly Point[]): number[] | null {
  const ls = landmarks[11], rs = landmarks[12], lh = landmarks[23], rh = landmarks[24];
  if (!reliable(ls) || !reliable(rs) || !reliable(lh) || !reliable(rh)) return null;
  const out = new Array<number>(9);
  // Points across the torso, some way down from the shoulders (v) and in from the sides (u).
  const sampleTorso = (v0: number, v1: number, offset: number) => {
    acc[0] = acc[1] = acc[2] = acc[3] = 0;
    for (let vi = 0; vi < 2; vi++) {
      const v = vi === 0 ? v0 : v1;
      for (let ui = 0; ui < 3; ui++) {
        const u = TORSO_US[ui];
        const sx = ls.x + (rs.x - ls.x) * u, sy = ls.y + (rs.y - ls.y) * u;
        const hx = lh.x + (rh.x - lh.x) * u, hy = lh.y + (rh.y - lh.y) * u;
        samplePatch(pixels, sx + (hx - sx) * v, sy + (hy - sy) * v);
      }
    }
    return finishRegion(out, offset);
  };
  if (!sampleTorso(0.25, 0.4, 0) || !sampleTorso(0.7, 0.85, 3)) return null;
  const lk = landmarks[25], rk = landmarks[26];
  const leftKnee = reliable(lk), rightKnee = reliable(rk);
  if (leftKnee || rightKnee) {
    acc[0] = acc[1] = acc[2] = acc[3] = 0;
    if (leftKnee) {
      samplePatch(pixels, lh.x + (lk.x - lh.x) * 0.3, lh.y + (lk.y - lh.y) * 0.3);
      samplePatch(pixels, lh.x + (lk.x - lh.x) * 0.6, lh.y + (lk.y - lh.y) * 0.6);
    }
    if (rightKnee) {
      samplePatch(pixels, rh.x + (rk.x - rh.x) * 0.3, rh.y + (rk.y - rh.y) * 0.3);
      samplePatch(pixels, rh.x + (rk.x - rh.x) * 0.6, rh.y + (rk.y - rh.y) * 0.6);
    }
    if (!finishRegion(out, 6)) return null;
  } else {
    out[6] = out[3]; out[7] = out[4]; out[8] = out[5];
  }
  return out;
}
