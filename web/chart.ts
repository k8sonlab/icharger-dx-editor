// Graphs of a recorded run: one small chart for each measure, on a shared time axis. Drawn as SVG; all styling is in
// style.css, because the page's Content-Security-Policy refuses style attributes.

import { cellDifference, type Recording, type Sample } from '../src/core/record.ts';
import { timeText } from '../src/core/live.ts';

const W = 480, H = 110, LEFT = 46, RIGHT = 8, TOP = 8, BOTTOM = 18;
const GAP_S = 90; // a longer pause, such as a lost connection, breaks the line. Background tabs may be read only once a minute.
const MAX_POINTS = 600;

interface Measure { key: string; title: string; unit: string; digits: number; value: (s: Sample) => number | null; minSpan: number }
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

/**
 * Draws the record into the box, replacing what is there. `hover` is the time under the pointer, or null; `onHover` is
 * told when it moves, so that every chart shows the same moment.
 */
export function drawCharts(box: HTMLElement, rec: Recording, hover: number | null, onHover: (timeS: number | null) => void): void {
  const first = rec[0]!.timeS;
  const span = Math.max(rec.at(-1)!.timeS - first, 10);
  const x = (t: number) => LEFT + ((t - first) / span) * (W - LEFT - RIGHT);
  const shown = hover === null ? rec.at(-1)! : rec.reduce((a, b) => (Math.abs(b.timeS - hover) < Math.abs(a.timeS - hover) ? b : a));
  const every = Math.ceil(rec.length / MAX_POINTS);
  const drawn = every === 1 ? rec : rec.filter((_, i) => i % every === 0 || i === rec.length - 1);

  const figures = MEASURES.flatMap((m) => {
    const values = drawn.map(m.value);
    const real = values.filter((v): v is number => v !== null);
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
      d += `${before === null || s.timeS - before > GAP_S ? 'M' : 'L'}${x(s.timeS).toFixed(1)} ${y(v).toFixed(1)}`;
      // A point with nothing on either side would not show as a line.
      if (d.endsWith(`${y(v).toFixed(1)}`) && (before === null || s.timeS - before > GAP_S)) d += 'h0.1';
      before = s.timeS;
    });
    root.append(svg('path', { d, class: 'series' }));
    const at = m.value(shown);
    if (hover !== null) root.append(svg('line', { x1: x(shown.timeS), x2: x(shown.timeS), y1: TOP, y2: H - BOTTOM, class: 'cross' }));
    if (at !== null) root.append(svg('circle', { cx: x(shown.timeS), cy: y(at), r: 4, class: 'dot' }));
    const point = (e: PointerEvent) => {
      const r = root.getBoundingClientRect();
      const t = first + (((e.clientX - r.left) / r.width) * W - LEFT) / (W - LEFT - RIGHT) * span;
      onHover(Math.min(first + span, Math.max(first, t)));
    };
    root.addEventListener('pointermove', point as EventListener);
    root.addEventListener('pointerdown', point as EventListener);
    root.addEventListener('pointerleave', () => onHover(null));

    const figure = document.createElement('figure');
    const caption = document.createElement('figcaption');
    const value = document.createElement('span');
    value.textContent = at === null ? '' : `${at.toFixed(m.digits)} ${m.unit}`;
    caption.append(`${m.title} (${m.unit})`, value);
    figure.className = m.key;
    figure.append(caption, root);
    return [figure];
  });

  const when = document.createElement('p');
  when.className = 'hint';
  when.textContent = `${hover === null ? 'Latest, at' : 'At'} ${timeText(shown.timeS)}`;
  box.replaceChildren(when, ...figures);
}
