/*
 * The one-euro filter (Casiez et al., 2012): smooths hard while a value holds still and less as
 * it moves fast, so a resting hand doesn't jitter and a swing doesn't lag. minCutoff (Hz) sets
 * the smoothing at rest; beta how quickly it opens up with speed (units a second).
 */

const alpha = (cutoff: number, dt: number) => 1 / (1 + 1 / (2 * Math.PI * cutoff * dt));

export class OneEuro {
  private x: number[] | null = null;
  private dx: number[] = [];
  private t = 0;
  private minCutoff: number;
  private beta: number;
  private dCutoff: number;
  constructor(minCutoff: number, beta: number, dCutoff = 1) { this.minCutoff = minCutoff; this.beta = beta; this.dCutoff = dCutoff; }

  /** The filtered value of a sample taken at t (seconds). Reuses internal state in place. */
  filter(value: readonly number[], t: number): number[] {
    const n = value.length;
    if (!this.x || t <= this.t || n !== this.x.length || t - this.t > 0.5) {
      if (!this.x || this.x.length !== n) {
        this.x = new Array<number>(n);
        this.dx = new Array<number>(n);
      }
      for (let i = 0; i < n; i++) {
        this.x[i] = value[i];
        this.dx[i] = 0;
      }
      this.t = t;
      return this.x;
    }
    const dt = t - this.t;
    this.t = t;
    const ad = alpha(this.dCutoff, dt);
    const x = this.x;
    const dx = this.dx;
    let speedSq = 0;
    for (let i = 0; i < n; i++) {
      const d = dx[i] + ad * ((value[i] - x[i]) / dt - dx[i]);
      dx[i] = d;
      speedSq += d * d;
    }
    const a = alpha(this.minCutoff + this.beta * Math.sqrt(speedSq), dt);
    for (let i = 0; i < n; i++) {
      x[i] += a * (value[i] - x[i]);
    }
    return x;
  }
  reset() { this.x = null; }
}
