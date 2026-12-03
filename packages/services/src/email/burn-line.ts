import { encode } from 'fast-png';

export const burnChartId = 'weekly-burn@orbit';

function interpolate(positions: number[], day: number) {
  const left = Math.floor(day);
  const start = positions[left];
  const end = positions[left + 1];
  return start === undefined || end === undefined ? null : start + (end - start) * (day - left);
}

export function burnLine(values: readonly number[]) {
  const width = 840;
  const height = 170;
  const inset = 12;
  const step = width / values.length;
  const peak = Math.max(1, ...values);
  const positions = values.map((value) => height - inset - (value / peak) * (height - 2 * inset));
  const pixels = new Uint8Array(width * height * 4);
  for (let x = 0; x < width; x++) {
    const day = x / step - 0.5;
    const line = interpolate(positions, day);
    const nearest = Math.round(day);
    const dot = positions[nearest];
    for (let y = 0; y < height; y++) {
      const offset = (y * width + x) * 4;
      const grid = [inset, height / 2, height - inset].includes(y) ? 56 : 0;
      const stroke = line === null ? 0 : Math.min(1, Math.max(0, 3 - Math.abs(y - line)));
      const marker =
        dot === undefined
          ? 0
          : Math.min(1, Math.max(0, 6 - Math.hypot((day - nearest) * step, y - dot)));
      const fill = line !== null && y > line && y < height - inset ? 22 : 0;
      pixels[offset] = 114;
      pixels[offset + 1] = 122;
      pixels[offset + 2] = 219;
      pixels[offset + 3] = Math.max(grid, fill, 255 * stroke, 255 * marker);
    }
  }
  return {
    filename: 'weekly-burn.png',
    contentId: burnChartId,
    contentType: 'image/png' as const,
    content: Buffer.from(encode({ width, height, data: pixels, channels: 4 })).toString('base64'),
  };
}
