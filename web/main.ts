// Web editor. Everything runs in the browser: the file is read, edited and saved locally.
// The forms are generated from src/core/fields.ts, so a newly mapped setting needs no change here.

import {
  BATTERY_TYPES, FIELDS, FIELD_BY_KEY, TABS, displayNumber, findOption, formatValue, valueProblem,
  type FieldDef, type Tab,
} from '../src/core/fields.ts';
import { NAME_END, NAME_MAX, NAME_OFFSET, getDisplayName, getField, listRecords, moveInOrder, parseBak, setField, setName, recordOffset, RECORD_SIZE, type Bak } from '../src/core/bak.ts';
import { cautions, isKnownCharger, layoutProblems, listChanges, unexpectedChanges } from '../src/core/review.ts';

declare const __APP_VERSION__: string;

interface Session {
  fileName: string;
  original: Bak;
  bak: Bak;
  readOnly: boolean; // unknown charger or firmware: look, but do not save
  slot: number;
  tab: Tab;
  invalid: Map<string, string>; // "slot:key" -> rejected text, kept so the person can correct it
  saved: Uint8Array; // bytes at the last download, for the "unsaved changes" prompt
}

let session: Session | null = null;

// ---------- small DOM helpers ----------
type Child = Node | string | null | undefined | false;
function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === false) continue;
    if (k.startsWith('on')) node.addEventListener(k.slice(2), v as EventListener);
    else if (k === 'value') (node as unknown as HTMLInputElement).value = String(v);
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  node.append(...children.filter((c): c is Node | string => c !== null && c !== undefined && c !== false));
  return node;
}
const byId = (id: string) => document.getElementById(id)!;
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

function notice(text: string | null): void {
  const n = byId('notice');
  n.hidden = !text;
  n.textContent = text ?? '';
}

// ---------- opening and closing ----------
async function openFile(file: File): Promise<void> {
  if (session && hasUnsaved() && !confirm('Discard your unsaved changes and open another file?')) return;
  notice(null);
  try {
    if (file.size > 1_000_000) throw new Error('This file is too large to be a DX8 backup.');
    const bytes = new Uint8Array(await file.arrayBuffer());
    const original = parseBak(bytes);
    const problems = layoutProblems(original);
    if (problems.length) throw new Error(problems.join(' '));
    const bak = parseBak(bytes);
    session = {
      fileName: file.name, original, bak, readOnly: !isKnownCharger(bak),
      slot: bak.order[0]!, tab: 'Setup', invalid: new Map(), saved: Uint8Array.from(bytes),
    };
    if (session.readOnly) {
      notice('View only: this file has a different header from the DX8 this tool was verified with. It may come from another model or firmware, so editing is switched off.');
    }
  } catch (e) {
    notice(`Could not open ${file.name}. ${(e as Error).message} The file was not changed.`);
  }
  render();
}

function closeFile(): void {
  if (hasUnsaved() && !confirm('Close the file and discard your unsaved changes?')) return;
  session = null;
  notice(null);
  render();
}

/** Text typed into the focused field that has not been stored yet; that happens when the field loses focus. */
const hasDraft = () => {
  const a = document.activeElement;
  return a instanceof HTMLInputElement && a.dataset.shown !== undefined && a.value !== a.dataset.shown;
};
const hasUnsaved = () => session !== null && (hasDraft() || session.invalid.size > 0 || !sameBytes(session.bak.bytes, session.saved));

// ---------- start screen ----------
function startScreen(): HTMLElement {
  const input = el('input', { type: 'file', id: 'file', accept: '.bak,.BAK', class: 'visually-hidden', onchange: () => {
    const f = input.files?.[0];
    if (f) void openFile(f);
  } });
  return el('section', { class: 'start' },
    el('h1', {}, 'Edit your battery memories'),
    el('p', {}, 'Open a backup file saved by the charger, change its memories, and download a new file to restore.'),
    el('p', {}, el('strong', {}, 'Currently supported: DX8.'), ' DX12 and DX6 are planned.'),
    el('div', { class: 'drop' },
      input,
      el('label', { for: 'file', class: 'button primary' }, 'Choose a .bak file'),
      el('p', {}, 'or drop it anywhere on this page')),
    el('p', { class: 'private' }, 'Your file stays on this device. It is read and changed in your browser and never uploaded.'),
    el('h2', {}, 'Before you use an edited file'),
    el('ul', {},
      el('li', {}, 'Keep the original backup. This page never changes it.'),
      el('li', {}, 'The file format was worked out from one DX8, without documentation from the maker.'),
      el('li', {}, 'After restoring, check the battery type, cells, voltages and currents on the charger before you connect a battery. Wrong values can cause a fire.')));
}

// ---------- editor ----------
const RECORD_CHANGED = (s: Session, slot: number) => {
  const o = recordOffset(slot);
  return !sameBytes(s.bak.bytes.subarray(o, o + RECORD_SIZE), s.original.bytes.subarray(o, o + RECORD_SIZE));
};
const batteryName = (s: Session, slot: number) => {
  const t = getField(s.bak, slot, FIELD_BY_KEY.get('battery_type')!);
  return BATTERY_TYPES[t] ?? `Type ${t}`;
};
const slotInvalid = (s: Session, slot: number) => [...s.invalid.keys()].some((k) => k.startsWith(`${slot}:`));

let dragged: number | null = null;

function memoryList(s: Session): HTMLElement {
  const records = new Map(listRecords(s.bak).map((r) => [r.slot, r]));
  const move = (slot: number, pos: number, focus?: string) => {
    moveInOrder(s.bak, slot, pos);
    render();
    if (focus) document.querySelector<HTMLElement>(`[data-slot="${slot}"] .${focus}:not(:disabled)`)?.focus();
  };
  const list = el('ol', { class: 'memories' });
  s.bak.order.forEach((slot, pos) => {
    const r = records.get(slot)!;
    const flag = slotInvalid(s, slot) ? 'needs fixing' : RECORD_CHANGED(s, slot) ? 'edited' : '';
    list.append(el('li', {
      'data-slot': slot, class: slot === s.slot ? 'selected' : undefined, draggable: s.readOnly ? undefined : 'true',
      ondragstart: (e: DragEvent) => { dragged = slot; e.dataTransfer!.effectAllowed = 'move'; e.dataTransfer!.setData('text/plain', r.name); },
      ondragend: () => { dragged = null; },
      ondragover: (e: DragEvent) => { if (dragged !== null) { e.preventDefault(); (e.currentTarget as HTMLElement).classList.add(s.bak.order.indexOf(dragged) < pos ? 'over-below' : 'over-above'); } },
      ondragleave: (e: DragEvent) => {
        const li = e.currentTarget as HTMLElement;
        if (!li.contains(e.relatedTarget as Node | null)) li.classList.remove('over-above', 'over-below'); // not when moving onto a child
      },
      ondrop: (e: DragEvent) => { if (dragged !== null) { e.preventDefault(); e.stopPropagation(); const d = dragged; dragged = null; move(d, pos); } },
    },
      el('button', { type: 'button', class: 'pick', 'aria-current': slot === s.slot ? 'true' : undefined, onclick: () => { s.slot = slot; render(); document.querySelector<HTMLElement>('.selected .pick')?.focus(); } },
        el('span', { class: 'pos' }, String(pos).padStart(2, '0')),
        el('span', { class: 'who' }, el('span', { class: 'name' }, r.name || '(no name)'),
          el('span', { class: 'meta' }, batteryName(s, slot) + (r.builtIn ? ', built-in' : ''), flag && el('b', { class: flag === 'edited' ? 'edited' : 'bad' }, flag)))),
      !s.readOnly && el('span', { class: 'move' },
        el('button', { type: 'button', class: 'up', disabled: pos === 0, 'aria-label': `Move ${r.name} up`, onclick: () => move(slot, pos - 1, 'up') }, '↑'),
        el('button', { type: 'button', class: 'down', disabled: pos === s.bak.order.length - 1, 'aria-label': `Move ${r.name} down`, onclick: () => move(slot, pos + 1, 'down') }, '↓'))));
  });
  return el('nav', { class: 'side', 'aria-label': 'Memories' }, el('h2', {}, `Memories (${s.bak.recordCount})`), list);
}

const rangeText = (f: FieldDef): string => {
  const unit = f.display?.unit ?? f.unit;
  const range = `${Number(displayNumber(f, f.min))} to ${Number(displayNumber(f, f.max))}${unit ? ` ${unit}` : ''}`;
  return f.zeroMeans ? `${range}, or 0 for ${f.zeroMeans}` : range;
};

function fieldRow(s: Session, f: FieldDef): HTMLElement {
  const { slot, bak } = s;
  const id = `f-${f.key}`;
  const stateKey = `${slot}:${f.key}`;
  const value = getField(bak, slot, f);
  const before = getField(s.original, slot, f);
  const rejected = s.invalid.get(stateKey);
  const otherChemistry = f.lipoOnly && batteryName(s, slot) !== 'LiPo';
  const parent = f.activeWhen && FIELD_BY_KEY.get(f.activeWhen.key)!;
  const inactive = !!parent && getField(bak, slot, parent) !== f.activeWhen!.value;
  const locked = s.readOnly || !f.writable || otherChemistry || inactive;

  let hint = f.options ? '' : rangeText(f);
  if (otherChemistry) hint = `Not available for ${batteryName(s, slot)} yet. Its position in the file is not known.`;
  else if (inactive) hint = `Used only when ${parent!.label.toLowerCase()} is ${formatValue(parent!, f.activeWhen!.value)}.`;
  else if (!f.writable) hint = 'Can be viewed but not changed here yet.';
  const problem = rejected === undefined ? '' : `Enter ${f.options ? 'one of the choices' : rangeText(f)}.`;

  const store = (v: number, text: string) => {
    if (valueProblem(f, v)) s.invalid.set(stateKey, text);
    else { s.invalid.delete(stateKey); setField(bak, slot, f.key, v); }
    refreshKeepingFocus(id);
  };

  let control: HTMLElement;
  if (otherChemistry) {
    control = el('input', { id, type: 'text', value: 'Unknown', disabled: true, 'aria-describedby': `${id}-hint` });
  } else if (f.options) {
    const known = findOption(f, value);
    control = el('select', { id, disabled: locked, 'aria-describedby': `${id}-hint`, onchange: (e: Event) => store(Number((e.target as HTMLSelectElement).value), '') },
      !known && el('option', { value: String(value), disabled: true }, formatValue(f, value)),
      ...f.options.map((o) => el('option', { value: String(o.value), disabled: o.unverified }, o.label + (o.unverified ? ' (not verified)' : ''))));
    (control as HTMLSelectElement).value = String(known?.value ?? value);
  } else {
    const unit = f.display?.unit ?? f.unit;
    const factor = f.display?.factor ?? 1;
    control = el('span', { class: 'number' },
      el('input', {
        id, type: 'text', inputmode: 'decimal', autocomplete: 'off', disabled: locked,
        value: rejected ?? displayNumber(f, value), 'data-shown': rejected ?? displayNumber(f, value), 'aria-describedby': `${id}-hint`, 'aria-invalid': rejected !== undefined ? 'true' : undefined,
        onchange: (e: Event) => {
          const text = (e.target as HTMLInputElement).value.trim();
          const n = f.zeroMeans && text.toLowerCase() === f.zeroMeans.toLowerCase() ? 0 : text === '' ? NaN : Number(text.replace(',', '.'));
          // Round to what the file can hold, so the value shown is the value saved.
          store(Number.isFinite(n) ? Math.round((n / factor) / f.scale) * f.scale : NaN, text);
        },
      }),
      unit && el('span', { class: 'unit' }, unit));
  }
  const changed = value !== before;
  return el('div', { class: `row${changed ? ' changed' : ''}${locked ? ' locked' : ''}` },
    el('label', { for: id }, f.label),
    el('div', { class: 'control' }, control,
      value === 0 && f.zeroMeans && rejected === undefined && el('span', { class: 'zero' }, f.zeroMeans),
      el('p', { id: `${id}-hint`, class: problem ? 'hint bad' : 'hint' }, problem || hint),
      changed && el('p', { class: 'was' }, `Was ${formatValue(f, before)}. `,
        el('button', { type: 'button', class: 'link', 'aria-label': `Undo change to ${f.label}`, onclick: () => {
          s.invalid.delete(stateKey);
          restoreBytes(s, recordOffset(slot) + f.offset, f.kind === 'u32' ? 4 : f.kind === 'u16' ? 2 : 1);
          refreshKeepingFocus(id);
        } }, 'Undo'))));
}

/** Undo copies the original bytes back, so it also works for values the tool would not accept as new input. */
function restoreBytes(s: Session, offset: number, length: number): void {
  s.bak.bytes.set(s.original.bytes.subarray(offset, offset + length), offset);
}

function nameRow(s: Session): HTMLElement {
  const { slot, bak } = s;
  const { name, guessed } = getDisplayName(bak, slot);
  const before = getDisplayName(s.original, slot).name;
  const builtIn = listRecords(bak)[slot]!.builtIn;
  const stateKey = `${slot}:name`;
  const rejected = s.invalid.get(stateKey);
  const id = 'f-name';
  return el('div', { class: `row${name !== before ? ' changed' : ''}` },
    el('label', { for: id }, 'Name'),
    el('div', { class: 'control' },
      el('input', {
        id, type: 'text', maxlength: NAME_MAX, spellcheck: 'false', autocomplete: 'off', disabled: s.readOnly || builtIn, value: rejected ?? name, 'data-shown': rejected ?? name,
        class: 'wide', 'aria-describedby': `${id}-hint`, 'aria-invalid': rejected !== undefined ? 'true' : undefined,
        onchange: (e: Event) => {
          const text = (e.target as HTMLInputElement).value;
          try {
            // Going back to the old name restores its exact bytes, including a lost first letter.
            if (text === before) restoreBytes(s, recordOffset(slot) + NAME_OFFSET, NAME_END - NAME_OFFSET);
            else if (text !== name) setName(bak, slot, text);
            s.invalid.delete(stateKey);
          } catch { s.invalid.set(stateKey, text); }
          refreshKeepingFocus(id);
        },
      }),
      el('p', { id: `${id}-hint`, class: rejected !== undefined ? 'hint bad' : 'hint' },
        rejected !== undefined ? `Enter 1 to ${NAME_MAX} plain characters, without accents or symbols outside ASCII.`
          : builtIn ? 'Built-in memories keep their name.'
            : guessed ? 'The file does not hold the first letter of this name. "L" is a guess.' : `Up to ${NAME_MAX} characters`),
      name !== before && el('p', { class: 'was' }, `Was ${before}.`)));
}

function editor(s: Session): HTMLElement {
  const { slot } = s;
  const tabFields = FIELDS.filter((f) => f.tab === s.tab);
  const sections = [...new Set(tabFields.map((f) => f.section ?? ''))];
  const warn = cautions(s.bak, slot);
  const dirty = RECORD_CHANGED(s, slot) || slotInvalid(s, slot);
  const selectTab = (t: Tab) => { s.tab = t; render(); byId(`tab-${t}`).focus(); };
  return el('section', { class: 'editor', 'aria-label': 'Memory settings' },
    el('div', { class: 'title' },
      el('h1', {}, getDisplayName(s.bak, slot).name || '(no name)'),
      dirty && !s.readOnly && el('button', { type: 'button', onclick: () => {
        restoreBytes(s, recordOffset(slot), RECORD_SIZE);
        for (const k of [...s.invalid.keys()]) if (k.startsWith(`${slot}:`)) s.invalid.delete(k);
        render();
      } }, 'Undo changes to this memory')),
    warn.length > 0 && el('ul', { class: 'cautions' }, ...warn.map((w) => el('li', {}, w))),
    el('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Settings' }, ...TABS.map((t, i) => el('button', {
      type: 'button', role: 'tab', id: `tab-${t}`, 'aria-selected': String(t === s.tab), 'aria-controls': 'panel', tabindex: t === s.tab ? '0' : '-1',
      onclick: () => selectTab(t),
      onkeydown: (e: KeyboardEvent) => {
        const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
        if (step) { e.preventDefault(); selectTab(TABS[(i + step + TABS.length) % TABS.length]!); }
      },
    }, t))),
    el('div', { id: 'panel', role: 'tabpanel', 'aria-labelledby': `tab-${s.tab}` },
      ...sections.map((sec) => el('fieldset', {},
        el('legend', { class: sec ? undefined : 'visually-hidden' }, sec || s.tab),
        s.tab === 'Setup' && !sec && nameRow(s),
        ...tabFields.filter((f) => (f.section ?? '') === sec).map((f) => fieldRow(s, f))))));
}

// ---------- review and download ----------
function reviewDialog(s: Session): void {
  const dialog = byId('dialog') as HTMLDialogElement;
  const changes = listChanges(s.original, s.bak);
  const close = () => dialog.close();
  if (s.invalid.size) {
    const slots = [...new Set([...s.invalid.keys()].map((k) => Number(k.split(':')[0])))];
    dialog.replaceChildren(el('h2', { id: 'dialog-title' }, 'Some values need fixing'),
      el('p', {}, `Correct the values marked in red first: ${slots.map((x) => getDisplayName(s.bak, x).name).join(', ')}.`),
      el('div', { class: 'buttons' }, el('button', { type: 'button', class: 'primary', onclick: () => { close(); s.slot = slots[0]!; const k = [...s.invalid.keys()][0]!.split(':')[1]!; s.tab = FIELD_BY_KEY.get(k)?.tab ?? 'Setup'; render(); byId(`f-${k}`).focus(); } }, 'Show me')));
    dialog.showModal();
    return;
  }
  const slots = [...new Set(changes.map((c) => c.slot).filter((x): x is number => x !== null))];
  const warn = slots.flatMap((x) => cautions(s.bak, x).map((w) => `${getDisplayName(s.bak, x).name}: ${w}`));
  const check = el('input', { type: 'checkbox', id: 'ack', onchange: () => { save.disabled = !check.checked; } });
  const save = el('button', { type: 'button', class: 'primary', disabled: true, onclick: () => { if (download(s)) close(); } }, 'Download new .bak');
  dialog.replaceChildren(
    el('h2', { id: 'dialog-title' }, changes.length === 1 ? '1 change' : `${changes.length} changes`),
    el('div', { class: 'scroll' }, el('table', {},
      el('thead', {}, el('tr', {}, ...['Memory', 'Setting', 'Before', 'After'].map((h) => el('th', { scope: 'col' }, h)))),
      el('tbody', {}, ...changes.map((c) => el('tr', {}, ...[c.memory, c.label, c.from, c.to].map((t) => el('td', {}, t))))))),
    ...(warn.length ? [el('ul', { class: 'cautions' }, ...warn.map((w) => el('li', {}, w)))] : []),
    el('label', { class: 'ack', for: 'ack' }, check, el('span', {}, 'I will keep my original backup, and check these values on the charger before I connect a battery.')),
    el('div', { class: 'buttons' }, el('button', { type: 'button', onclick: close }, 'Keep editing'), save));
  dialog.showModal();
}

function download(s: Session): boolean {
  const stray = unexpectedChanges(s.original, s.bak);
  if (stray.length || layoutProblems(parseBak(s.bak.bytes)).length) {
    byId('dialog').append(el('p', { class: 'hint bad', role: 'alert' }, 'The file was not saved: a safety check found a change outside the known settings. Please report this problem.'));
    return false;
  }
  const url = URL.createObjectURL(new Blob([Uint8Array.from(s.bak.bytes)], { type: 'application/octet-stream' }));
  const name = `${s.fileName.replace(/\.bak$/i, '')}-edited.bak`;
  const a = el('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  s.saved = Uint8Array.from(s.bak.bytes);
  render();
  return true;
}

// ---------- render ----------
// Leaving a field stores its value while the mouse button is still down on the next control. Re-rendering
// then would remove that control before the click or drag reaches it, so the refresh waits for the release.
let pointerDown = false;
let refresh: (() => void) | null = null;
const runRefresh = () => setTimeout(() => { if (!pointerDown) refresh?.(); }, 0);
document.addEventListener('pointerdown', () => { pointerDown = true; }, true);
document.addEventListener('pointerup', () => { pointerDown = false; runRefresh(); }, true);
document.addEventListener('pointercancel', () => { if (dragged === null) { pointerDown = false; runRefresh(); } }, true);
document.addEventListener('dragend', () => { pointerDown = false; runRefresh(); }, true);
document.addEventListener('drop', () => { pointerDown = false; runRefresh(); }, true);

/** Re-render after an edit, once Tab or a click has moved the focus, then put the focus back. */
function refreshKeepingFocus(fallbackId: string): void {
  refresh = () => {
    const active = document.activeElement as HTMLElement | null;
    const id = active && active !== document.body ? active.id : fallbackId;
    render();
    if (id) document.getElementById(id)?.focus();
  };
  runRefresh();
}

function render(): void {
  refresh = null; // this render covers it
  const s = session;
  const app = byId('app');
  const scroll = document.querySelector('.memories')?.scrollTop ?? 0;
  byId('actions').hidden = !s;
  byId('filename').textContent = s ? s.fileName : '';
  if (!s) { app.className = ''; app.replaceChildren(startScreen()); return; }
  app.className = 'workspace';
  app.replaceChildren(memoryList(s), editor(s));
  document.querySelector('.memories')!.scrollTop = scroll;
  const tabs = document.querySelector<HTMLElement>('.tabs')!;
  const tab = byId(`tab-${s.tab}`);
  tabs.scrollLeft = tab.offsetLeft - tabs.offsetLeft - (tabs.clientWidth - tab.offsetWidth) / 2; // keep it visible on phones
  updateReviewButton(s);
}

function updateReviewButton(s: Session): void {
  const n = listChanges(s.original, s.bak).length;
  const button = byId('review') as HTMLButtonElement;
  button.disabled = s.readOnly || (n === 0 && s.invalid.size === 0 && !hasDraft());
  button.textContent = n ? `Review and save (${n})` : 'Review and save';
}

const convertMenu = byId('convert') as HTMLDetailsElement;
document.addEventListener('click', (e) => { if (!convertMenu.contains(e.target as Node)) convertMenu.open = false; });
convertMenu.addEventListener('keydown', (e) => { if (e.key === 'Escape') { convertMenu.open = false; convertMenu.querySelector('summary')!.focus(); } });

byId('close').addEventListener('click', closeFile);
byId('review').addEventListener('click', () => {
  if (!session) return;
  if (session.invalid.size || listChanges(session.original, session.bak).length) reviewDialog(session);
  else render(); // the typed text turned out to be the value already there
});
// Typing makes the button clickable at once; the click itself stores the value first.
byId('app').addEventListener('input', () => { if (session) updateReviewButton(session); });
byId('version').textContent = `Version ${__APP_VERSION__}`;
document.addEventListener('dragover', (e) => { if (e.dataTransfer?.types.includes('Files')) { e.preventDefault(); document.body.classList.add('dropping'); } });
document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dropping'); });
document.addEventListener('drop', (e) => {
  document.body.classList.remove('dropping');
  const f = e.dataTransfer?.files[0];
  if (f) { e.preventDefault(); void openFile(f); }
});
window.addEventListener('beforeunload', (e) => { if (hasUnsaved()) e.preventDefault(); });
render();
