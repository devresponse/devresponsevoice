// A PDF page's layout (7.7 "Text extraction": "one table row per line"; QUESTIONS.md Q24), the same rules
// as the current product's reader. Pieces of text are grouped into lines in the order the page draws
// them, which keeps the columns of a two-column page apart. Then, within a line:
//
// - cells split by a wide gap are written with " | ", so a table row keeps its values apart;
// - a small raised mark becomes a footnote, `$25,000 [^2]`, never fused into the number before it;
// - a row's values stay on its label's first line when the label wraps.

/** A piece of text: x from the left, y its baseline from the bottom, height the font size, in PDF units. */
export interface LayoutItem {
  str: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Line {
  items: LayoutItem[];
  bottom: number;
  top: number;
  height: number;
}

/** A gap wider than this, in PDF units, starts a new cell... */
const CELL_GAP = 7;
/** ...or than this share of the line's height, so the spaces between large words don't. */
const CELL_GAP_OF_HEIGHT = 0.7;
const CELL_SEPARATOR = ' | ';
/**
 * Text may join one of the last lines, so a value drawn after its label's second line still lands on the
 * label's first line, while a second column, drawn once the first is done, never joins it.
 */
const LINE_LOOKBACK = 3;
/** How much of the smaller of two boxes the other must cover vertically to share its line, from 0 to 1. */
const LINE_OVERLAP = 0.5;
/** Footnote marks: one or two digits, or the usual symbols. */
const FOOTNOTE_MARK = /^(?:\d{1,2}|[*†‡§¶])$/u;

const heightOf = (item: LayoutItem): number => Math.max(item.height, 0.5);

function groupLines(items: readonly LayoutItem[]): Line[] {
  const lines: Line[] = [];
  for (const item of items) {
    const height = heightOf(item);
    let best: Line | undefined;
    let bestOverlap = LINE_OVERLAP;
    for (const line of lines.slice(-LINE_LOOKBACK)) {
      const shared = Math.min(item.y + height, line.top) - Math.max(item.y, line.bottom);
      const overlap = shared / Math.min(height, line.top - line.bottom);
      if (overlap >= bestOverlap) {
        best = line;
        bestOverlap = overlap;
      }
    }
    if (best === undefined) {
      lines.push({ items: [item], bottom: item.y, top: item.y + height, height });
      continue;
    }
    best.items.push(item);
    best.bottom = Math.min(best.bottom, item.y);
    best.top = Math.max(best.top, item.y + height);
    best.height = Math.max(best.height, height);
  }
  return lines;
}

/** A short mark set smaller than the text beside it and raised above its baseline. */
function isFootnoteMark(item: LayoutItem, beside: LayoutItem | undefined): boolean {
  if (beside === undefined || !FOOTNOTE_MARK.test(item.str.trim())) return false;
  return heightOf(item) <= heightOf(beside) * 0.9 && item.y - beside.y >= heightOf(beside) * 0.25;
}

function renderLine(line: Line): string {
  const items = [...line.items].sort((a, b) => a.x - b.x);
  const cellGap = Math.max(CELL_GAP, line.height * CELL_GAP_OF_HEIGHT);
  const cells: string[] = [];
  let cell = '';
  let previous: LayoutItem | undefined;
  let previousWasMark = false;
  for (const [index, item] of items.entries()) {
    const beside = previous !== undefined && !previousWasMark ? previous : items[index + 1];
    if (isFootnoteMark(item, beside)) {
      const mark = `[^${item.str.trim()}]`;
      // A mark that opens its line starts the footnote's own text, as Markdown writes it.
      cell = cells.length === 0 && cell === '' ? `${mark}:` : `${cell.trimEnd()} ${mark}`;
      previous = item;
      previousWasMark = true;
      continue;
    }
    const text = item.str.replace(/\s+/gu, ' ');
    if (previous !== undefined) {
      const gap = item.x - (previous.x + previous.width);
      const apart = gap > Math.min(heightOf(item), heightOf(previous)) * 0.15 || previousWasMark;
      if (gap > cellGap) {
        cells.push(cell.trim());
        cell = '';
      } else if (apart && !cell.endsWith(' ') && !text.startsWith(' ')) {
        cell += ' ';
      }
    }
    cell += text;
    previous = item;
    previousWasMark = false;
  }
  cells.push(cell.trim());
  return cells.filter((value) => value !== '').join(CELL_SEPARATOR);
}

function renderLines(lines: readonly Line[]): string {
  const out: string[] = [];
  let previous: Line | undefined;
  for (const line of lines) {
    const text = renderLine(line);
    if (text === '') continue;
    // A blank line where the text jumps up (a new column) or leaves more than a line's gap (a new paragraph).
    if (
      previous !== undefined &&
      (line.top > previous.bottom + line.height || previous.bottom - line.top > line.height * 0.8)
    ) {
      out.push('');
    }
    out.push(text);
    previous = line;
  }
  return out.join('\n');
}

const visible = (item: LayoutItem): boolean => item.str.trim() !== '';

/** Lays out a page's text layer, its items in the order the page draws them. */
export function layoutPage(items: readonly LayoutItem[]): string {
  return renderLines(groupLines(items.filter(visible)));
}

/** Lays out lines already grouped, such as those OCR finds on a scanned page. */
export function layoutLines(lines: ReadonlyArray<readonly LayoutItem[]>): string {
  return renderLines(
    lines
      .map((words) => words.filter(visible))
      .filter((words) => words.length > 0)
      .map((words) => ({
        items: words,
        bottom: Math.min(...words.map((word) => word.y)),
        top: Math.max(...words.map((word) => word.y + heightOf(word))),
        height: Math.max(...words.map(heightOf)),
      })),
  );
}
