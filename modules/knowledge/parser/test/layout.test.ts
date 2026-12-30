// The page layout's rules (src/child/layout.ts; QUESTIONS.md Q24), on items the way pdf.js gives them for a
// fictional budget: x and the baseline y in PDF units, height the font size.

import { describe, expect, it } from '@devresponse/voice-testing';
import { type LayoutItem, layoutLines, layoutPage } from '../src/child/layout.ts';

const item = (str: string, x: number, y: number, width: number, height = 10): LayoutItem => ({
  str,
  x,
  y,
  width,
  height,
});

describe('page layout', () => {
  it('writes cells split by a wide gap with |', () => {
    const page = [
      item('Strata fees', 40.5, 657.8, 48.3),
      item(' ', 88.8, 657.8, 380.2, 0),
      item('$412,800', 374, 657.8, 41.7),
      item('7.0%', 557.7, 657.8, 22.8),
    ];
    expect(layoutPage(page)).toBe('Strata fees | $412,800 | 7.0%');
  });

  it('keeps the words of large text together', () => {
    const page = [item('Open', 40, 600, 60, 28), item('Saturday', 109, 600, 120, 28), item('9 to 5', 300, 600, 70, 28)];
    expect(layoutPage(page)).toBe('Open Saturday | 9 to 5');
  });

  it('writes a small raised mark as a footnote, never fused into the number before it', () => {
    const page = [
      item('Building deductible', 36, 730.5, 83.9),
      item('$25,000', 166, 729.4, 36.1),
      item('2', 202.2, 733.5, 4.6, 8.3),
      item('2', 27, 654, 4.6, 8.3),
      item('Per claim.', 34.4, 649.9, 44.4),
    ];
    expect(layoutPage(page)).toBe('Building deductible | $25,000 [^2]\n\n[^2]: Per claim.');
  });

  it("keeps a row's values on its label's first line when the label wraps", () => {
    // The page draws the label's two lines first, then goes back up for the values.
    const page = [
      item("Insurance premium (building, and officers'", 40.5, 573, 282.4),
      item('coverage)', 40.5, 559.2, 44.5),
      item('96,000', 385.1, 573, 30.6),
      item('104,212', 430.3, 573, 36.1),
    ];
    expect(layoutPage(page)).toBe("Insurance premium (building, and officers' | 96,000 | 104,212\ncoverage)");
  });

  it('keeps a second column apart from the first', () => {
    const column = (name: string, x: number) =>
      Array.from({ length: 6 }, (_, line) => item(`${name} ${line}`, x, 700 - line * 12, 40));
    const [left, right] = [column('left', 27), column('right', 316)];
    const text = (items: LayoutItem[]) => items.map((entry) => entry.str).join('\n');
    expect(layoutPage([...left, ...right])).toBe(`${text(left)}\n\n${text(right)}`);
  });

  it('lays out OCR lines by the same rules', () => {
    const line = [
      item('Water', 40, 500, 25),
      item('and', 67, 500, 16),
      item('sewer', 85, 500, 26),
      item('31,000', 380, 500, 30),
    ];
    expect(layoutLines([line])).toBe('Water and sewer | 31,000');
  });
});
