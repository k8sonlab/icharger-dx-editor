// Graphs of a recorded run: one small chart for each measure, on a shared time axis. Drawn as SVG; all styling is in
// style.css, because the page's Content-Security-Policy refuses style attributes.

import { balancingByMinute, cellDifference, stretches, type Recording, type Sample } from '../src/core/record.ts';
import { timeText } from '../src/core/live.ts';

const W = 480, H = 110, LEFT = 46, RIGHT = 8, TOP = 8, BOTTOM = 18;
const GAP_S = 90; // a longer pause, such as a lost connection, breaks the line. Background tabs may be read only once a minute.
const MAX_POINTS = 600;

interface Measure {
  key: string; title: string; unit: string; digits: number; minSpan: number;
  value: (s: Sample) => number | null;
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
  const shown = at(rec, hover);
  const every = Math.ceil(rec.length / MAX_POINTS);
  const drawn = every === 1 ? rec : rec.filter((_, i) => i % every === 0 || i === rec.length - 1);
  const sum = (s: Sample, n: number) => s.cellsMV.slice(0, n).reduce((a, mv) => a + mv / 1000, 0);
  const top = rec.reduce((a, s) => Math.max(a, sum(s, cells)), 1);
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
  const stretch = stretchOf(rec);
  for (const s of drawn) {
    // No band where a reading has no cells: that is missing, not zero.
    if (s.cellsMV.length < cells) { parts.push([]); continue; }
    const part = parts.at(-1);
    if (part?.length && stretch.get(part[0]!) === stretch.get(s)) part.push(s);
    else parts.push([s]);
  }
  const line = (part: Sample[], n: number) => part.map((s) => `${x(s.timeS).toFixed(1)} ${y(sum(s, n)).toFixed(1)}`);
  const band = (part: Sample[], n: number) => (part.length < 2 ? '' : `M${line(part, n + 1).join('L')}L${line(part, n).reverse().join('L')}Z`);
  for (let n = 0; n < cells; n++) {
    root.append(svg('path', { d: parts.map((part) => band(part, n)).join(''), class: n % 2 ? 'band odd' : 'band' }));
  }
  for (let n = 0; n < cells; n++) {
    if (shown.cellsMV.length === cells && y(sum(shown, n)) - y(sum(shown, n + 1)) >= 11) {
      root.append(svg('text', { x: LEFT + 4, y: (y(sum(drawn[0]!, n)) + y(sum(drawn[0]!, n + 1))) / 2 + 4, class: 'band-name' }, `Cell ${n + 1}`));
    }
  }
  root.append(svg('text', { x: LEFT, y: STACK_H - 4, class: 'tick' }, timeText(first)),
    svg('text', { x: W - RIGHT, y: STACK_H - 4, class: 'tick end' }, timeText(first + span)));
  if (hover !== null) root.append(svg('line', { x1: x(shown.timeS), x2: x(shown.timeS), y1: TOP, y2: STACK_H - BOTTOM, class: 'cross' }));
  pointAt(root, first, span, onHover);
  return figure('stack', 'Cells added up (V)', shown.cellsMV.length < cells ? 'no reading' : `${sum(shown, cells).toFixed(3)} V`, root);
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

/** The cells added up, with the time it shows. */
export function drawCells(box: HTMLElement, rec: Recording, hover: number | null, onHover: (timeS: number | null) => void): void {
  const cells = rec.reduce((n, s) => Math.max(n, s.cellsMV.length), 0);
  const shown = at(rec, hover);
  const when = document.createElement('p');
  when.className = 'hint';
  when.textContent = `${hover === null ? 'Latest, at' : 'At'} ${timeText(shown.timeS)}`;
  // It scrolls sideways on a long run. It stays at the newest minute unless the person has scrolled back.
  const old = box.querySelector('.dots');
  const back = old && old.scrollLeft + old.clientWidth < old.scrollWidth - 4 ? old.scrollLeft : null;
  const dots = matrix(rec, cells);
  const focused = document.activeElement === old;
  box.replaceChildren(when, stack(rec, cells, hover, onHover), dots);
  const scroll = dots.querySelector('.dots')!;
  scroll.scrollLeft = back ?? scroll.scrollWidth;
  if (old && focused) (scroll as HTMLElement).focus({ preventScroll: true });
}

const DOT = 14, NAMES = 46;

/** A row of dots for each cell, one dot a minute, lit when the cell was balanced in that minute. No dot without a reading. */
function matrix(rec: Recording, cells: number): HTMLElement {
  const minutes = balancingByMinute(rec);
  const first = minutes[0]!.minute;
  const width = (minutes.at(-1)!.minute - first + 1) * DOT;
  const height = cells * DOT + 16;
  const names = svg('svg', { width: NAMES, height, class: 'plot', 'aria-hidden': 'true' });
  for (let n = 0; n < cells; n++) names.append(svg('text', { x: 0, y: n * DOT + 11, class: 'tick' }, `Cell ${n + 1}`));
  const lit = Array.from({ length: cells }, (_, n) => `cell ${n + 1}: ${minutes.filter((m) => m.balancing[n]).length}`);
  const root = svg('svg', { width, height, class: 'plot', role: 'img', 'aria-label': `Minutes of balancing, ${lit.join(', ')}` });
  for (const m of minutes) {
    const x = (m.minute - first) * DOT + DOT / 2;
    m.balancing.forEach((on, n) => {
      const dot = svg('circle', { cx: x, cy: n * DOT + DOT / 2, r: on ? 5 : 2.5, class: on ? 'lit' : 'unlit' });
      dot.append(svg('title', {}, `Cell ${n + 1}, minute ${m.minute + 1}: ${on ? 'balancing' : 'not balancing'}`));
      root.append(dot);
    });
    if (m.minute === first || (m.minute + 1) % 5 === 0) root.append(svg('text', { x, y: height - 3, class: 'tick middle' }, String(m.minute + 1)));
  }
  const scroll = document.createElement('div');
  scroll.className = 'dots';
  scroll.tabIndex = 0;
  scroll.append(root);
  const row = document.createElement('div');
  row.className = 'matrix';
  row.append(names, scroll);
  const box = document.createElement('figure');
  const caption = document.createElement('figcaption');
  caption.textContent = 'Balancing, one dot a minute';
  box.append(caption, row);
  return box;
}

const stretchOf = (rec: Recording) => {
  const n = stretches(rec, GAP_S);
  return new Map(rec.map((s, i) => [s, n[i]!]));
};

/** The sample under the pointer, or the latest one. */
const at = (rec: Recording, hover: number | null) => (hover === null ? rec.at(-1)! : rec.reduce((a, b) => (Math.abs(b.timeS - hover) < Math.abs(a.timeS - hover) ? b : a)));

/**
 * Draws the record into the box, replacing what is there. `hover` is the time under the pointer, or null; `onHover` is
 * told when it moves, so that every chart shows the same moment.
 */
export function drawCharts(box: HTMLElement, rec: Recording, hover: number | null, onHover: (timeS: number | null) => void): void {
  const first = rec[0]!.timeS;
  const span = Math.max(rec.at(-1)!.timeS - first, 10);
  const x = (t: number) => LEFT + ((t - first) / span) * (W - LEFT - RIGHT);
  const shown = at(rec, hover);
  const every = Math.ceil(rec.length / MAX_POINTS);
  const drawn = every === 1 ? rec : rec.filter((_, i) => i % every === 0 || i === rec.length - 1);

  const stretch = stretchOf(rec);
  const figures = MEASURES.flatMap((m) => {
    const values = drawn.map(m.value);
    // The scale covers every sample, also those left out of the line: the pointer can pick any of them.
    const real = rec.map(m.value).filter((v): v is number => v !== null);
    if (!real.length) return [];
    let low = Math.min(...real), high = Math.max(...real);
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
      const starts = before !== stretch.get(s);
      d += `${starts ? 'M' : 'L'}${x(s.timeS).toFixed(1)} ${y(v).toFixed(1)}`;
      // A point with nothing on either side would not show as a line.
      if (starts) d += 'h0.1';
      before = stretch.get(s)!;
    });
    root.append(svg('path', { d, class: 'series' }));
    const now = m.value(shown);
    if (hover !== null) root.append(svg('line', { x1: x(shown.timeS), x2: x(shown.timeS), y1: TOP, y2: H - BOTTOM, class: 'cross' }));
    if (now !== null) root.append(svg('circle', { cx: x(shown.timeS), cy: y(now), r: 4, class: 'dot' }));
    pointAt(root, first, span, onHover);
    return [figure(m.key, `${m.title} (${m.unit})`, now === null ? '' : `${now.toFixed(m.digits)} ${m.unit}`, root)];
  });

  const when = document.createElement('p');
  when.className = 'hint';
  when.textContent = `${hover === null ? 'Latest, at' : 'At'} ${timeText(shown.timeS)}`;
  box.replaceChildren(when, ...figures);
}
