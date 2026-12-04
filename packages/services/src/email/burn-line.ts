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

interface Sample {
  at: number;
  actual: number | null;
  comparison: number;
}

export function chartScale(samples: readonly Sample[]) {
  return Math.max(
    2,
    2 *
      Math.ceil(
        Math.max(0, ...samples.map((row) => Math.max(row.actual ?? 0, row.comparison))) / 2,
      ),
  );
}

function interpolate(start: number | undefined, end: number | undefined, fraction: number) {
  if (
    start === undefined ||
    end === undefined ||
    !Number.isFinite(start + end) ||
    fraction < 0 ||
    fraction > 1
  )
    return Number.POSITIVE_INFINITY;
  return start + (end - start) * fraction;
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
  return lineAttachment(
    days.map((day, index) => ({ at: index, actual: day.points, comparison: day.personalPoints })),
    burnChartId,
    'weekly-burn.png',
    0.5 / days.length,
  );
}

const width = 840;
const height = 204;
const inset = 10;

function drawColumn(
  pixels: Uint8Array,
  x: number,
  line: number,
  contribution: number,
  dx: number,
  dot: number,
  diamond: number,
) {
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

export function lineAttachment(
  samples: readonly Sample[],
  contentId: string,
  filename: string,
  margin = 0.012,
) {
  const ceiling = chartScale(samples);
  const start = samples[0]?.at ?? 0;
  const span = Math.max(1, (samples.at(-1)?.at ?? start) - start);
  const yFor = (value: number) => height - inset - (value / ceiling) * (height - 2 * inset);
  const points = samples.map((row) => ({
    x: width * (margin + ((1 - 2 * margin) * (row.at - start)) / span),
    actual: row.actual === null ? Number.POSITIVE_INFINITY : yFor(row.actual),
    comparison: yFor(row.comparison),
  }));
  const pixels = new Uint8Array(width * height * 4);
  let left = 0;
  for (let x = 0; x < width; x++) {
    while (x > (points[left + 1]?.x ?? width)) left++;
    const a = points[left];
    const b = points[left + 1];
    const fraction = a && b ? (x - a.x) / (b.x - a.x) : 0;
    const line = interpolate(a?.actual, b?.actual, fraction);
    const contribution = interpolate(a?.comparison, b?.comparison, fraction);
    const nearest = fraction > 0.5 ? b : a;
    const dot = nearest?.actual ?? Number.POSITIVE_INFINITY;
    const diamond = nearest?.comparison ?? Number.POSITIVE_INFINITY;
    const dx = x - (nearest?.x ?? 0);
    drawColumn(pixels, x, line, contribution, dx, dot, diamond);
  }
  return {
    filename,
    contentId,
    contentType: 'image/png' as const,
    content: Buffer.from(encode({ width, height, data: pixels, channels: 4 })).toString('base64'),
  };
}
