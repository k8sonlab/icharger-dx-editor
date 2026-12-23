// Drag a memory to another place in the list, with a mouse, pen or finger.
// The mouse can drag a row from anywhere on it. Touch and pen use the grip only, so that swiping still scrolls.

const START = 5; // pixels before a press counts as a drag, so that a click still selects
const EDGE = 40; // this close to the top or bottom of the list, it scrolls

export let reordering = false;

export function startReorder(down: PointerEvent, row: HTMLElement, onDrop: (pos: number) => void): void {
  if (reordering || !down.isPrimary || down.button !== 0) return;
  if (down.pointerType !== 'mouse' && !(down.target as Element).closest('.grip')) return;
  const list = row.parentElement!;
  const rows = [...list.children] as HTMLElement[];
  const from = rows.indexOf(row);
  let x = down.clientX;
  let y = down.clientY;
  let to = from;
  let started = false;
  let frame = 0;

  const unmark = () => rows.forEach((r) => r.classList.remove('over-above', 'over-below'));

  const mark = () => {
    const box = list.getBoundingClientRect();
    unmark();
    to = from;
    if (x < box.left || x > box.right) return; // dragged off the list: letting go changes nothing
    const under = Math.min(Math.max(y, box.top), box.bottom);
    let gap = rows.findIndex((r) => { const b = r.getBoundingClientRect(); return under < b.top + b.height / 2; });
    if (gap < 0) gap = rows.length;
    to = gap > from ? gap - 1 : gap;
    if (to === from) return;
    if (gap < rows.length) rows[gap]!.classList.add('over-above');
    else rows[rows.length - 1]!.classList.add('over-below');
  };

  const scroll = () => {
    const box = list.getBoundingClientRect();
    const past = y < box.top + EDGE ? y - box.top - EDGE : y > box.bottom - EDGE ? y - box.bottom + EDGE : 0;
    if (past) { list.scrollTop += Math.sign(past) * Math.ceil(Math.min(Math.abs(past), EDGE) / 4); mark(); }
    frame = requestAnimationFrame(scroll);
  };

  const move = (e: PointerEvent) => {
    if (e.pointerId !== down.pointerId) return;
    x = e.clientX;
    y = e.clientY;
    if (!started) {
      if (Math.hypot(x - down.clientX, y - down.clientY) < START) return;
      started = true;
      // Store anything still being typed now, because dropping redraws the page.
      if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur();
      row.classList.add('dragging');
      document.body.classList.add('reordering');
      frame = requestAnimationFrame(scroll);
    }
    mark();
  };

  const end = (drop: boolean) => {
    reordering = false;
    cancelAnimationFrame(frame);
    document.removeEventListener('pointermove', move);
    document.removeEventListener('pointerup', up);
    document.removeEventListener('pointercancel', cancel);
    document.removeEventListener('keydown', key);
    if (!started) return;
    unmark();
    row.classList.remove('dragging');
    document.body.classList.remove('reordering');
    // Letting go over the row it started on must not also select it.
    const swallow = (e: Event) => { e.stopPropagation(); e.preventDefault(); };
    const done = () => setTimeout(() => document.removeEventListener('click', swallow, true), 0);
    document.addEventListener('click', swallow, true);
    if (drop) done(); else document.addEventListener('pointerup', done, { once: true, capture: true });
    if (drop && to !== from && row.isConnected) onDrop(to);
  };
  const up = (e: PointerEvent) => { if (e.pointerId === down.pointerId) end(true); };
  const cancel = (e: PointerEvent) => { if (e.pointerId === down.pointerId) end(false); };
  const key = (e: KeyboardEvent) => { if (e.key === 'Escape') end(false); };

  reordering = true;
  document.addEventListener('pointermove', move);
  document.addEventListener('pointerup', up);
  document.addEventListener('pointercancel', cancel);
  document.addEventListener('keydown', key);
}
