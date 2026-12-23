// Drag a memory to another place in the list, with a mouse, pen or finger.
// The mouse can drag a row from anywhere on it. Touch and pen use the grip only, so that swiping still scrolls.

const START = 5; // pixels before a press counts as a drag, so that a click still selects
const EDGE = 40; // this close to the top or bottom of the list, it scrolls

export let reordering = false;

/** The release that ends a drag must not also click what is under it. After Escape that release is still to come. */
function swallowClick(pointerId: number, stillDown: boolean): void {
  const swallow = (e: Event) => { e.stopPropagation(); e.preventDefault(); };
  const stop = () => {
    document.removeEventListener('click', swallow, true);
    document.removeEventListener('pointerup', released, true);
    document.removeEventListener('pointercancel', released, true);
  };
  const released = (e: PointerEvent) => {
    if (e.pointerId !== pointerId) return;
    if (e.type === 'pointerup') setTimeout(stop, 0); else stop(); // the click comes right after pointerup
  };
  document.addEventListener('click', swallow, true);
  if (!stillDown) { setTimeout(stop, 0); return; }
  document.addEventListener('pointerup', released, true);
  document.addEventListener('pointercancel', released, true);
}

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

  const outside = (box: DOMRect) => x < box.left || x > box.right || y < box.top || y > box.bottom;

  const mark = () => {
    const box = list.getBoundingClientRect();
    unmark();
    to = from;
    if (outside(box)) return; // dragged off the list: letting go changes nothing
    let gap = rows.findIndex((r) => { const b = r.getBoundingClientRect(); return y < b.top + b.height / 2; });
    if (gap < 0) gap = rows.length;
    to = gap > from ? gap - 1 : gap;
    if (to === from) return;
    if (gap < rows.length) rows[gap]!.classList.add('over-above');
    else rows[rows.length - 1]!.classList.add('over-below');
  };

  const scroll = () => {
    const box = list.getBoundingClientRect();
    const past = outside(box) ? 0 : y < box.top + EDGE ? y - box.top - EDGE : y > box.bottom - EDGE ? y - box.bottom + EDGE : 0;
    if (past) { list.scrollTop += Math.sign(past) * Math.ceil(Math.abs(past) / 4); mark(); }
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

  const end = (how: 'drop' | 'escape' | 'cancel') => {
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
    if (how === 'cancel') return; // no click follows a cancelled pointer
    swallowClick(down.pointerId, how === 'escape');
    if (how === 'drop' && to !== from && row.isConnected) onDrop(to);
  };
  const up = (e: PointerEvent) => { if (e.pointerId === down.pointerId) end('drop'); };
  const cancel = (e: PointerEvent) => { if (e.pointerId === down.pointerId) end('cancel'); };
  const key = (e: KeyboardEvent) => { if (e.key === 'Escape') end('escape'); };

  reordering = true;
  document.addEventListener('pointermove', move);
  document.addEventListener('pointerup', up);
  document.addEventListener('pointercancel', cancel);
  document.addEventListener('keydown', key);
}
