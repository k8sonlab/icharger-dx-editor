// Graphs of a recorded run: one small chart for each measure, on a shared time axis. Drawn as SVG; all styling is in
// style.css, because the page's Content-Security-Policy refuses style attributes.

import { cellDifference, type Recording, type Sample } from '../src/core/record.ts';
import { timeText } from '../src/core/live.ts';

const W = 480, H = 110, LEFT = 46, RIGHT = 8, TOP = 8, BOTTOM = 18;
const GAP_S = 90; // a longer pause, such as a lost connection, breaks the line. Background tabs may be read only once a minute.
const MAX_POINTS = 600;

interface Measure {
  key: string; title: string; unit: string; digits: number; minSpan: number;
  value: (s: Sample) => number | null;
  marked?: (s: Sample) => boolean; // drawn as a bar along the time axis, and named in the caption
  range?: [low: number, high: number]; // instead of the lowest and highest value of this chart
}
const MEASURES: readonly Measure[] = [
  { key: 'voltage', title: 'Voltage', unit: 'V', digits: 2, value: (s) => s.voltageV, minSpan: 0.1 },
  { key: 'current', title: 'Current', unit: 'A', digits: 2, value: (s) => s.currentA, minSpan: 0.2 },
  { key: 'capacity', title: 'Capacity', unit: 'mAh', digits: 0, value: (s) => s.capacityMAh, minSpan: 10 },
  { key: 'difference', title: 'Cell difference', unit: 'mV', digits: 0, value: cellDifference, minSpan: 10 },
];

function svg(tag: string, attrs: Record<string, string | number> = {}, text?: string): SVGElement {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  if (text !== undefined) node.textContent = text;
  return node;
}

/** A round step for about three grid lines over this span. */
function step(span: number): number {
  const rough = span / 3;
  const power = 10 ** Math.floor(Math.log10(rough));
  return power * [1, 2, 5, 10].find((m) => m * power >= rough)!;
}

const STACK_H = 240;

/** All cells in one chart, each on top of the one before, so that the top is their sum. The scale starts at zero. */
function stack(rec: Recording, cells: number, hover: number | null, onHover: (timeS: number | null) => void): HTMLElement {
  const first = rec[0]!.timeS;
  const span = Math.max(rec.at(-1)!.timeS - first, 10);
  const x = (t: number) => LEFT + ((t - first) / span) * (W - LEFT - RIGHT);
  const shown = hover === null ? rec.at(-1)! : rec.reduce((a, b) => (Math.abs(b.timeS - hover) < Math.abs(a.timeS - hover) ? b : a));
  const every = Math.ceil(rec.length / MAX_POINTS);
  const drawn = every === 1 ? rec : rec.filter((_, i) => i % every === 0 || i === rec.length - 1);
  const sum = (s: Sample, n: number) => s.cellsMV.slice(0, n).reduce((a, mv) => a + mv / 1000, 0);
  const top = Math.max(1, ...drawn.map((s) => sum(s, cells)));
  const by = step(top);
  const high = Math.ceil(top / by) * by;
  const y = (v: number) => TOP + (1 - v / high) * (STACK_H - TOP - BOTTOM);

  const root = svg('svg', { viewBox: `0 0 ${W} ${STACK_H}`, role: 'img', 'aria-label': `Cells added up, over ${timeText(rec.at(-1)!.timeS)}`, class: 'plot' });
  for (let i = 0; i * by <= high + by / 2; i++) {
    root.append(svg('line', { x1: LEFT, x2: W - RIGHT, y1: y(i * by), y2: y(i * by), class: 'grid' }),
      svg('text', { x: LEFT - 6, y: y(i * by) + 4, class: 'tick end' }, (i * by).toFixed(Math.max(0, -Math.floor(Math.log10(by))))));
  }
  // Runs of samples without a long pause between them: a band is not drawn across a lost connection.
  const parts: Sample[][] = [];
  for (const s of drawn) {
    const part = parts.at(-1);
    if (part && s.timeS - part.at(-1)!.timeS <= GAP_S) part.push(s);
    else parts.push([s]);
  }
  const line = (part: Sample[], n: number) => part.map((s) => `${x(s.timeS).toFixed(1)} ${y(sum(s, n)).toFixed(1)}`);
  const band = (part: Sample[], n: number) => (part.length < 2 ? '' : `M${line(part, n + 1).join('L')}L${line(part, n).reverse().join('L')}Z`);
  for (let n = 0; n < cells; n++) {
    root.append(svg('path', { d: parts.map((part) => band(part, n)).join(''), class: n % 2 ? 'band odd' : 'band' }));
    // The times at which this cell was balanced, over all samples so that a short one is not left out.
    let marked = '';
    for (let i = 0; i + 1 < rec.length; i++) {
      const pair = [rec[i]!, rec[i + 1]!];
      if (pair[0]!.balancing[n] && pair[1]!.timeS - pair[0]!.timeS <= GAP_S) marked += band(pair, n);
    }
    if (marked) root.append(svg('path', { d: marked, class: 'band balancing' }));
  }
  for (let n = 0; n < cells; n++) {
    const mv = shown.cellsMV[n];
    if (mv !== undefined && y(sum(shown, n)) - y(sum(shown, n + 1)) >= 11) {
      root.append(svg('text', { x: LEFT + 4, y: (y(sum(drawn[0]!, n)) + y(sum(drawn[0]!, n + 1))) / 2 + 4, class: 'band-name' }, `Cell ${n + 1}`));
    }
  }
  root.append(svg('text', { x: LEFT, y: STACK_H - 4, class: 'tick' }, timeText(first)),
    svg('text', { x: W - RIGHT, y: STACK_H - 4, class: 'tick end' }, timeText(first + span)));
  if (hover !== null) root.append(svg('line', { x1: x(shown.timeS), x2: x(shown.timeS), y1: TOP, y2: STACK_H - BOTTOM, class: 'cross' }));
  pointAt(root, first, span, onHover);
  return figure('stack', 'Cells added up (V)', `${sum(shown, cells).toFixed(3)} V`, root);
}

function pointAt(root: SVGElement, first: number, span: number, onHover: (timeS: number | null) => void): void {
  const point = (e: PointerEvent) => {
    const r = root.getBoundingClientRect();
    const t = first + (((e.clientX - r.left) / r.width) * W - LEFT) / (W - LEFT - RIGHT) * span;
    onHover(Math.min(first + span, Math.max(first, t)));
  };
  root.addEventListener('pointermove', point as EventListener);
  root.addEventListener('pointerdown', point as EventListener);
  root.addEventListener('pointerleave', () => onHover(null));
}

function figure(key: string, title: string, value: string, root: SVGElement): HTMLElement {
  const box = document.createElement('figure');
  const caption = document.createElement('figcaption');
  const reading = document.createElement('span');
  reading.textContent = value;
  caption.append(title, reading);
  box.className = key;
  box.append(caption, root);
  return box;
}

/** One chart for each cell, on the same scale, so that they can be compared. */
export function drawCells(box: HTMLElement, rec: Recording, hover: number | null, onHover: (timeS: number | null) => void): void {
  let low = Infinity, high = -Infinity, cells = 0;
  for (const s of rec) {
    cells = Math.max(cells, s.cellsMV.length);
    for (const mv of s.cellsMV) { low = Math.min(low, mv / 1000); high = Math.max(high, mv / 1000); }
  }
  const summed = document.createElement('div');
  if (cells > 1) summed.append(stack(rec, cells, hover, onHover));
  draw(box, rec, hover, onHover, Array.from({ length: cells }, (_, i): Measure => ({
    key: 'cell', title: `Cell ${i + 1}`, unit: 'V', digits: 3, minSpan: 0.05, range: [low, high],
    value: (s) => (s.cellsMV[i] === undefined ? null : s.cellsMV[i] / 1000), marked: (s) => s.balancing[i] === true,
  })));
  box.querySelector('p')!.after(summed);
}

/**
 * Draws the record into the box, replacing what is there. `hover` is the time under the pointer, or null; `onHover` is
 * told when it moves, so that every chart shows the same moment.
 */
export function drawCharts(box: HTMLElement, rec: Recording, hover: number | null, onHover: (timeS: number | null) => void): void {
  draw(box, rec, hover, onHover, MEASURES);
}

function draw(box: HTMLElement, rec: Recording, hover: number | null, onHover: (timeS: number | null) => void, measures: readonly Measure[]): void {
  const first = rec[0]!.timeS;
  const span = Math.max(rec.at(-1)!.timeS - first, 10);
  const x = (t: number) => LEFT + ((t - first) / span) * (W - LEFT - RIGHT);
  const shown = hover === null ? rec.at(-1)! : rec.reduce((a, b) => (Math.abs(b.timeS - hover) < Math.abs(a.timeS - hover) ? b : a));
  const every = Math.ceil(rec.length / MAX_POINTS);
  const drawn = every === 1 ? rec : rec.filter((_, i) => i % every === 0 || i === rec.length - 1);

  const figures = measures.flatMap((m) => {
    const values = drawn.map(m.value);
    const real = values.filter((v): v is number => v !== null);
    if (!real.length) return [];
    let [low, high] = m.range ?? [Math.min(...real), Math.max(...real)];
    if (high - low < m.minSpan) { const mid = (high + low) / 2; low = mid - m.minSpan / 2; high = mid + m.minSpan / 2; if (low < 0 && Math.min(...real) >= 0) { low = 0; high = m.minSpan; } }
    const by = step(high - low);
    low = Math.floor(low / by) * by;
    high = Math.ceil(high / by) * by;
    const y = (v: number) => TOP + (1 - (v - low) / (high - low)) * (H - TOP - BOTTOM);
    const decimals = Math.max(0, -Math.floor(Math.log10(by)));

    const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `${m.title} over ${timeText(rec.at(-1)!.timeS)}`, class: 'plot' });
    for (let i = 0; low + i * by <= high + by / 2; i++) {
      const v = low + i * by;
      root.append(svg('line', { x1: LEFT, x2: W - RIGHT, y1: y(v), y2: y(v), class: 'grid' }),
        svg('text', { x: LEFT - 6, y: y(v) + 4, class: 'tick end' }, v.toFixed(decimals)));
    }
    root.append(svg('text', { x: LEFT, y: H - 4, class: 'tick' }, timeText(first)),
      svg('text', { x: W - RIGHT, y: H - 4, class: 'tick end' }, timeText(first + span)));
    let d = '';
    let before: number | null = null;
    drawn.forEach((s, i) => {
      const v = values[i]!;
      if (v === null) { before = null; return; }
      d += `${before === null || s.timeS - before > GAP_S ? 'M' : 'L'}${x(s.timeS).toFixed(1)} ${y(v).toFixed(1)}`;
      // A point with nothing on either side would not show as a line.
      if (d.endsWith(`${y(v).toFixed(1)}`) && (before === null || s.timeS - before > GAP_S)) d += 'h0.1';
      before = s.timeS;
    });
    root.append(svg('path', { d, class: 'series' }));
    if (m.marked) {
      // Over all samples, not only the drawn ones, so that a short moment of balancing is not left out.
      let bar = '';
      rec.forEach((s, i) => {
        if (!m.marked!(s)) return;
        const next = rec[i + 1];
        const end = next && next.timeS - s.timeS <= GAP_S ? next.timeS : s.timeS;
        bar += `M${x(s.timeS).toFixed(1)} ${H - BOTTOM}H${Math.max(x(end), x(s.timeS) + 1).toFixed(1)}`;
      });
      if (bar) root.append(svg('path', { d: bar, class: 'marked' }));
    }
    const at = m.value(shown);
    if (hover !== null) root.append(svg('line', { x1: x(shown.timeS), x2: x(shown.timeS), y1: TOP, y2: H - BOTTOM, class: 'cross' }));
    if (at !== null) root.append(svg('circle', { cx: x(shown.timeS), cy: y(at), r: 4, class: 'dot' }));
    pointAt(root, first, span, onHover);
    return [figure(m.key, `${m.title} (${m.unit})`, at === null ? '' : `${m.marked?.(shown) ? 'Balancing \u00B7 ' : ''}${at.toFixed(m.digits)} ${m.unit}`, root)];
  });

  const when = document.createElement('p');
  when.className = 'hint';
  when.textContent = `${hover === null ? 'Latest, at' : 'At'} ${timeText(shown.timeS)}`;
  box.replaceChildren(when, ...figures);
}
