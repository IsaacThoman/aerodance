import { TAU } from '../ui/draw.ts';
import type { MoveCue, MovePoint, MovePose } from './moveCues.ts';
import type { PlayerLook } from './results.ts';

type Ctx = CanvasRenderingContext2D;
const RIM = '#06234c';
const mid = (a: MovePoint, b: MovePoint) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/** Scale in torso lengths. Keep a common baseline and leave room around each limb. */
export function poseFit(pose: MovePose, slot: number) {
  let span = 0, top = 0, bottom = 0;
  const include = (p: MovePoint | null) => {
    if (!p) return;
    span = Math.max(span, Math.abs(p.x));
    top = Math.min(top, p.y);
    bottom = Math.max(bottom, p.y);
  };
  include(pose.head);
  for (const side of [pose.left, pose.right]) {
    include(side.shoulder); include(side.elbow); include(side.hand);
    include(side.hip); include(side.knee); include(side.foot);
  }
  const zoom = slot > 120 ? 1.15 : 1;
  return { scale: Math.min(38 * zoom, (slot / 2 - 3) / (span + 0.36), 134 * zoom / (bottom - top + 0.62)), bottom };
}

function dot(g: Ctx, p: MovePoint, radius: number) {
  g.beginPath();
  g.arc(p.x, p.y, radius, 0, TAU);
  g.fill();
}

/** Draw a two-part limb, tapering it towards the wrist or the ankle. */
function limb(g: Ctx, a: MovePoint, b: MovePoint | null, c: MovePoint | null, w: number) {
  if (!b) return;
  g.lineWidth = w;
  g.beginPath();
  g.moveTo(a.x, a.y);
  g.lineTo(b.x, b.y);
  g.stroke();
  if (!c) return;
  g.lineWidth = w * 0.8;
  g.beginPath();
  g.moveTo(b.x, b.y);
  g.lineTo(c.x, c.y);
  g.stroke();
}

// A tapered sweep behind the hand shows direction. A held hand leaves no sweep.
function sweep(g: Ctx, p: MovePoint, from: MovePoint, color: string) {
  const dx = from.x - p.x, dy = from.y - p.y;
  const length = Math.hypot(dx, dy);
  if (length < 0.62) return;
  const fraction = Math.min(1, 1.1 / length);
  const x = p.x + dx * fraction, y = p.y + dy * fraction;
  const band = g.createLinearGradient(x, y, p.x, p.y);
  band.addColorStop(0, 'rgba(190,235,255,0)');
  band.addColorStop(1, color);
  g.fillStyle = band;
  g.beginPath();
  g.moveTo(x, y);
  g.lineTo(p.x + dy * 0.19 / length, p.y - dx * 0.19 / length);
  g.lineTo(p.x - dy * 0.19 / length, p.y + dx * 0.19 / length);
  g.fill();
}

function drawMoveIcon(g: Ctx, pose: MovePose, cx: number, slot: number, look: PlayerLook, guides: boolean) {
  const { left, right, head } = pose;
  const { scale, bottom } = poseFit(pose, slot);
  const neck = mid(left.shoulder, right.shoulder), hips = mid(left.hip, right.hip);
  const sides = [left, right];
  g.save();
  g.translate(cx, -scale * (bottom + 0.17));
  g.scale(scale, scale);
  g.lineJoin = g.lineCap = 'round';
  for (const { hand, fromHand } of sides) if (hand && fromHand) sweep(g, hand, fromHand, look.light);

  const body = g.createLinearGradient(0, -1.5, 0, bottom);
  body.addColorStop(0, '#ffffff');
  body.addColorStop(0.4, look.light);
  body.addColorStop(1, look.color);
  // Outline as one silhouette, followed by its fill. Round ends keep foreshortened
  // or overlapping limbs well-defined even in the small 4:3 render buffer.
  for (const outline of [true, false]) {
    const pad = outline ? 0.14 : 0;
    g.fillStyle = g.strokeStyle = outline ? RIM : body;
    for (const { hip, knee, foot } of sides) {
      limb(g, hip, knee, foot, (guides ? 0.19 : 0.33) + pad);
      if (foot) {
        const toe = { x: foot.x + (foot === left.foot ? -0.14 : 0.14), y: foot.y + 0.045 };
        limb(g, foot, toe, null, 0.21 + pad);
      }
    }
    limb(g, head, neck, null, 0.22 + pad);
    limb(g, neck, hips, null, (guides ? 0.4 : 0.63) + pad);
    limb(g, left.shoulder, neck, right.shoulder, 0.27 + pad);
    limb(g, left.hip, hips, right.hip, 0.31 + pad);
    dot(g, head, 0.32 + pad / 2);
    for (const { shoulder, elbow, hand } of sides) {
      limb(g, shoulder, elbow, hand, (guides ? 0.18 : 0.27) + pad);
      if (hand) dot(g, hand, (guides ? 0.21 : 0.155) + pad / 2);
    }
  }
  for (const { shoulder, elbow, hand, knee } of sides) {
    if (guides) {
      g.strokeStyle = look.dark;
      limb(g, shoulder, elbow, hand, 0.27);
      g.strokeStyle = look.light;
      limb(g, shoulder, elbow, hand, 0.16);
      g.fillStyle = '#ffffff';
      if (elbow) dot(g, elbow, 0.09);
      if (knee) dot(g, knee, 0.09);
    }
    // Give the forearm an edge of its own over the chest, particularly on claps.
    if (!guides && elbow && hand) {
      g.strokeStyle = look.dark;
      limb(g, elbow, hand, null, 0.3);
      g.strokeStyle = body;
      limb(g, elbow, hand, null, 0.21);
    }
    if (hand) {
      g.fillStyle = look.dark;
      dot(g, hand, guides ? 0.255 : 0.225);
      g.fillStyle = '#ffffff';
      dot(g, hand, guides ? 0.18 : 0.15);
    }
  }
  g.restore();
}


interface Slot { dancer: number; cx: number; look: PlayerLook; }

/**
 * A travelling pose doesn't need to be redrawn on every HUD update. Paint it
 * once at design resolution, including the hands' sweeps. Keep at most the
 * three visible groups and reuse their backing stores for the rest of the song.
 */
export function createMoveSprites(slots: Slot[], slot: number) {
  const width = slots.length * slot + 96, height = 212;
  const cache: { cue: MoveCue; guides: boolean; canvas: HTMLCanvasElement }[] = [];
  return (g: Ctx, cue: MoveCue, guides: boolean) => {
    let image = cache.find(item => item.cue === cue && item.guides === guides);
    if (!image) {
      const canvas = cache.length === 3 ? cache.shift()!.canvas
        : Object.assign(document.createElement('canvas'), { width, height });
      const brush = canvas.getContext('2d')!;
      brush.setTransform(1, 0, 0, 1, width / 2, height - 4);
      brush.clearRect(-width / 2, 4 - height, width, height);
      for (const { dancer, cx, look } of slots) {
        const pose = cue.poses.find(p => p.dancer === dancer);
        if (pose) drawMoveIcon(brush, pose, cx, slot, look, guides);
      }
      image = { cue, guides, canvas };
      cache.push(image);
    }
    g.drawImage(image.canvas, -width / 2, 4 - height);
  };
}
