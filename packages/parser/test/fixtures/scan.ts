// A "scanned" page at test time: text drawn on a canvas, kept only as an image (8-bit grey), so the
// PDF that holds it has no text layer (W1-PARSE brief, "The corpora").

import { createCanvas } from '@napi-rs/canvas';
import type { PdfImage } from './pdf.ts';

export function scanOf(lines: string[], width = 1700, height = 600): PdfImage {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);
  context.fillStyle = '#000000';
  context.font = '72px sans-serif';
  for (const [i, line] of lines.entries()) context.fillText(line, 60, 140 + i * 120);
  const rgba = context.getImageData(0, 0, width, height).data;
  const gray = new Uint8Array(width * height);
  for (let i = 0; i < gray.length; i += 1) gray[i] = rgba[i * 4] as number;
  return { width, height, gray };
}
