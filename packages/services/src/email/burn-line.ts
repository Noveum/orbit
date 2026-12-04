import { encode } from 'fast-png';

export const burnChartId = 'weekly-burn@orbit';

export interface BurnDay {
  label: string;
  issues: number;
  points: number;
  personalPoints: number;
}

export function burnScale(days: readonly BurnDay[]) {
  return Math.max(2, 2 * Math.ceil(Math.max(0, ...days.map((day) => day.points)) / 2));
}

function interpolate(positions: number[], day: number) {
  const left = Math.floor(day);
  const start = positions[left];
  const end = positions[left + 1];
  return start === undefined || end === undefined
    ? Number.POSITIVE_INFINITY
    : start + (end - start) * (day - left);
}

function coverage(distance: number, radius: number) {
  return Math.min(1, Math.max(0, radius + 0.5 - distance));
}

function blendPixel(pixels: Uint8Array, offset: number, primary: number, secondary: number) {
  const alpha = secondary + primary * (1 - secondary);
  if (alpha === 0) return;
  const mix = secondary / alpha;
  pixels[offset] = 112 * (1 - mix) + 36 * mix;
  pixels[offset + 1] = 120 * (1 - mix) + 150 * mix;
  pixels[offset + 2] = 224 * (1 - mix) + 124 * mix;
  pixels[offset + 3] = 255 * alpha;
}

export function burnLine(days: readonly BurnDay[]) {
  const width = 840;
  const height = 204;
  const inset = 10;
  const step = width / days.length;
  const ceiling = burnScale(days);
  const yFor = (points: number) => height - inset - (points / ceiling) * (height - 2 * inset);
  const team = days.map((day) => yFor(day.points));
  const personal = days.map((day) => yFor(day.personalPoints));
  const pixels = new Uint8Array(width * height * 4);
  for (let x = 0; x < width; x++) {
    const day = x / step - 0.5;
    const line = interpolate(team, day);
    const contribution = interpolate(personal, day);
    const nearest = Math.round(day);
    const dot = team[nearest] ?? Number.POSITIVE_INFINITY;
    const diamond = personal[nearest] ?? Number.POSITIVE_INFINITY;
    const dx = (day - nearest) * step;
    for (let y = 0; y < height; y++) {
      const offset = (y * width + x) * 4;
      const grid = y === inset || y === height / 2 || y === height - inset;
      const stroke = coverage(Math.abs(y - line), 2.5);
      const marker = coverage(Math.hypot(dx, y - dot), 6);
      const fill = y > line && y < height - inset ? 0.1 : 0;
      const primary = Math.max(grid ? 0.24 : 0, fill, stroke, marker);
      const dash = x % 17 < 10 ? coverage(Math.abs(y - contribution), 2) : 0;
      const secondary = Math.max(dash, coverage(Math.abs(dx) + Math.abs(y - diamond), 5));
      blendPixel(pixels, offset, primary, secondary);
    }
  }
  return {
    filename: 'weekly-burn.png',
    contentId: burnChartId,
    contentType: 'image/png' as const,
    content: Buffer.from(encode({ width, height, data: pixels, channels: 4 })).toString('base64'),
  };
}
