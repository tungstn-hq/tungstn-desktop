/** Sample the shorter hue arc so complementary colors do not blend through
 * gray. Readability is checked on these stops before srgb-linear rendering. */
function hsl(hex: string): [number, number, number] {
  const [r, g, b] = [1, 3, 5].map((start) => parseInt(hex.slice(start, start + 2), 16) / 255) as [number, number, number];
  const high = Math.max(r, g, b);
  const low = Math.min(r, g, b);
  const chroma = high - low;
  const lightness = (high + low) / 2;
  if (chroma === 0) return [0, 0, lightness];
  let hue = (r - g) / chroma + 4;
  if (high === r) hue = (g - b) / chroma;
  else if (high === g) hue = (b - r) / chroma + 2;
  return [(hue * 60 + 360) % 360, chroma / (1 - Math.abs(2 * lightness - 1)), lightness];
}

function hexFromHsl(hue: number, saturation: number, lightness: number): string {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const sector = ((hue % 360 + 360) % 360) / 60;
  const other = chroma * (1 - Math.abs(sector % 2 - 1));
  const rgb = [[chroma, other, 0], [other, chroma, 0], [0, chroma, other], [0, other, chroma], [other, 0, chroma], [chroma, 0, other]][Math.floor(sector)]!;
  const offset = lightness - chroma / 2;
  return `#${rgb.map((value) => Math.round((value + offset) * 255).toString(16).padStart(2, "0")).join("").toUpperCase()}`;
}

export function usernameGradientStops(colors: readonly string[]): readonly string[] {
  const values = colors.map(hsl);
  // Neutral gradients already have the intended linear-light blend.
  if (values.every((value) => value[1] === 0)) return colors;
  const stops = [colors[0]!];
  for (let index = 1; index < colors.length; index++) {
    const [h1, s1, l1] = values[index - 1]!;
    const [h2, s2, l2] = values[index]!;
    const start = s1 === 0 ? h2 : h1;
    let arc = (s2 === 0 ? start : h2) - start;
    if (arc > 180) arc -= 360;
    if (arc < -180) arc += 360;
    // At most 22.5 degrees between stops; the profile has at most four colors.
    for (let step = 1; step < 8; step++) {
      const amount = step / 8;
      stops.push(hexFromHsl(start + arc * amount, s1 + (s2 - s1) * amount, l1 + (l2 - l1) * amount));
    }
    stops.push(colors[index]!);
  }
  return stops;
}
