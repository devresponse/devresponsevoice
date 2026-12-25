// The organization's one colour, made readable: the ink on it, and a version of it dark enough for text
// on white (WCAG 2.2, 4.5:1).

type Rgb = [number, number, number];

const parse = (hex: string): Rgb => [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)) as Rgb;
const print = (rgb: Rgb): string => `#${rgb.map((part) => Math.round(part).toString(16).padStart(2, '0')).join('')}`;

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((part) => {
    const share = part / 255;
    return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [low, high] = [luminance(parse(a)), luminance(parse(b))].sort((x, y) => x - y) as [number, number];
  return (high + 0.05) / (low + 0.05);
}

/** White or black, whichever reads better on the colour; white when it is good enough. */
export function inkOn(color: string): string {
  return contrast(color, '#ffffff') >= 4.5 || contrast(color, '#ffffff') > contrast(color, '#000000')
    ? '#ffffff'
    : '#000000';
}

/** The colour, darkened until it can be read as text on white. */
export function asText(color: string): string {
  let rgb = parse(color);
  while (contrast(print(rgb), '#ffffff') < 4.5) rgb = rgb.map((part) => part * 0.9) as Rgb;
  return print(rgb);
}
