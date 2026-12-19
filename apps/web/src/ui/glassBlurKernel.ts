// The same 40-tap Vogel disk, evaluated once instead of per fragment. Keep float
// intermediates like GLSL highp so the sample positions and weights stay aligned,
// and pre-normalize weights so the fragment shader skips 40 weight additions + final divide.
export const GLASS_BLUR_TAPS = 40;
const f32 = Math.fround;
const glsl = (n: number) => n.toExponential(9);
const rawSamples = Array.from({ length: GLASS_BLUR_TAPS }, (_, i) => {
  const f = f32((i + 0.5) / GLASS_BLUR_TAPS);
  const angle = f32(i * f32(2.39996323));
  const r = f32(Math.sqrt(f));
  return [f32(f32(Math.cos(angle)) * r), f32(f32(Math.sin(angle)) * r), f32(Math.exp(f32(-2 * f)))] as const;
});
const totalWeight = rawSamples.reduce((acc, [, , w]) => f32(acc + w), 0);
export const GLASS_BLUR_SAMPLES = rawSamples.map(([x, y, w]) => [x, y, f32(w / totalWeight)] as const);

export const glassBlurSamplingGLSL = `
  vec2 tapStep = radius / size;
  vec2 hi = 1.0 - lo;
${GLASS_BLUR_SAMPLES.map(([x, y, weight]) =>
  `  sum += texture2D(map, clamp(uv + vec2(${glsl(x)}, ${glsl(y)}) * tapStep, lo, hi)).rgb * ${glsl(weight)};`).join('\n')}
`;
