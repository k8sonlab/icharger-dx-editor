// Web editor. Everything runs in the browser: the file is read, edited and saved locally.
// The forms are generated from src/core/fields.ts, so a newly mapped setting needs no change here.

import './frame.ts'; // first, so that nothing else runs in a frame
import {
  BATTERY_TYPES, VOLTAGES, FIELDS, FIELD_BY_KEY, TABS, displayNumber, findOption, formatValue, valueProblem, isActive, appliesTo, fieldFor, EXTRA_CHOICE,
  type BatteryType, type FieldDef, type Tab,
} from '../src/core/fields.ts';
import { MAX_MEMORIES, NAME_END, NAME_MAX, NAME_OFFSET, addMemory, deleteMemory, hasMemory, insertMemory, isBuiltIn, removeAddedMemory, getDisplayName, getField, getChoice, setChoice, formatChoice, changeType, retypeProblem, batteryType, listRecords, moveInOrder, parseBak, setField, setName, setSystem, recordOffset, RECORD_SIZE, type Bak, serialNumber } from '../src/core/bak.ts';
import { applyJson, exportJson } from '../src/core/json.ts';
import { convert, planConversion } from '../src/core/convert.ts';
import { formatSystem, getSystem, systemProblem, systemSize, type SystemField } from '../src/core/system.ts';
import { CHARGERS, type Charger } from '../src/core/chargers.ts';
import { dx8Defaults } from './defaults/dx8.ts';
import { reordering, startReorder } from './reorder.ts';
import { setUpTheme } from './theme.ts';
import { setUpMenu } from './menu.ts';
import { countModel, countView, viewName, type View } from './count.ts';
import { openCharger, usbSupported } from './hid.ts';
import { logUsb, setUpUsbLog } from './usblog.ts';
import { QUESTION, canClear, controlText, errorText, follow, hasFailed, isAsking, isKnownStatus, stateText, timeText, type Seen } from '../src/core/live.ts';
import { addSample, recordingCsv, type Recording } from '../src/core/record.ts';
import { drawCells, drawCharts } from './chart.ts';
import { PROGRAM_NAME, canBeStarted, planStart, type Program } from '../src/core/start.ts';
import { canReadRunning, MEMORY_BYTES, SYSTEM_BYTES, SYSTEM_OFFSET, UsbCharger, WriteError, StartError, canStart, canStop, canWrite, startNumberProblem, exportSnapshot, firmwareText, importSnapshot, listWith, modelOf, snapshotToBak, type ChannelStatus, type UsbInfo, type UsbSnapshot } from '../src/core/usb.ts';
import { cautions, isKnownCharger, layoutProblems, listChanges, unexpectedChanges } from '../src/core/review.ts';

declare const __APP_VERSION__: string;

interface Session {
  fileName: string;
  original: Bak;
  bak: Bak;
  baseline: Bak; // the file as opened, plus each added memory as it was when added: what "Undo" returns to
  readOnly: boolean; // unknown charger or firmware: look, but do not save
  slot: number;
  tab: Tab;
  setup?: boolean; // the charger setup is shown instead of the selected memory
  usb?: UsbSnapshot; // read from a charger or a USB backup, so there is no .bak to save
  live?: boolean; // the live values are shown
  backupOffered?: boolean; // a USB backup is offered once per connection, before the first write
  lastWrite?: MemoryWrite[]; // what "Undo last write" puts back
  source?: number; // the input source shown in the charger setup, 1 to 4
  fromDefaults?: boolean; // started from the bundled defaults, not from the person's own backup
  invalid: Map<string, string>; // "slot:key" or "setup:key" -> rejected text, kept so the person can correct it
  saved: Uint8Array; // bytes at the last download, for the "unsaved changes" prompt
}

/** One memory on the charger, before and after a write. Undoing an add is a delete, and the other way round. */
const SETUP_SLOT = -1;
const ORDER_SLOT = -2;

interface MemoryWrite {
  kind: 'edit' | 'add' | 'delete' | 'order' | 'setup';
  slot: number; name: string; // the charger setup and the list order are in no slot: SETUP_SLOT, ORDER_SLOT
  before: Uint8Array; after: Uint8Array; // the same for an add and a delete, empty for an order
  order?: readonly number[]; // add and delete: the charger's list with this memory in it. order: the new order
  previous?: readonly number[]; // order: the order it replaces
}

let session: Session | null = null;
// For the first tests of stop and start on a real charger: ?trial, and only on this computer's own test server.
const TRIAL = new URLSearchParams(location.search).has('trial') && ['localhost', '127.0.0.1'].includes(location.hostname);
const stops = (usb: UsbInfo | UsbSnapshot) => canStop(usb) || (TRIAL && canWrite(usb));
// A start needs the memories, which are not read yet while a charger is only watched.
const starts = (usb: UsbInfo | UsbSnapshot) => usb === session?.usb && (canStart(usb) || (TRIAL && canWrite(usb)));

const readsRunning = (usb: UsbInfo) => canReadRunning(usb) || (TRIAL && canWrite(usb));

// Changing the limits of a running program was not tried on a charger yet, so it shows only with ?amps in the address.
const TRY_AMPS = new URLSearchParams(location.search).has('amps');
let writing = false; // a memory is being written: no live values, and no leaving the page unasked

// The graphs. Kept apart from the connection, so that a run stays after a lost connection and goes on after the next one.
let recordings: Recording[] = [[], []];
let recordedFrom = 0; // the device ID of the charger they came from
let links = 0; // counts the connections, so that a graph shows where one was lost
const hovered: (number | null)[] = [null, null];
const graphShown = [true, true]; // the checkbox of each channel; a hidden graph is still recorded

/** What a charge or discharge was started with, and its limits now. */
interface Amps { program: 'charge' | 'discharge'; now: number; max: number; mv: number; floorMV: number; ceilingMV: number; cells: number; minV: number; maxV: number; note: string /* about the last change; the form is drawn anew with the page */ }

/** What the Live tab knows of a channel. `busy`: an order was given and its result is awaited. */
interface LiveChannel { amps?: Amps | undefined /* of a run started here */; seen: Seen | null; busy: 'start' | 'stop' | 'clear' | 'amps' | null; problem: string; now: ChannelStatus | null; job: string /* what was started from here */; cells: string /* set in its memory */; reply: string /* to the last question */ }
interface Connection {
  usb: UsbCharger;
  channels: LiveChannel[];
  watching?: UsbInfo | undefined; // connected while a channel was in use: live values only, nothing read yet
  reading?: boolean; // the memories are being read now
  close(): Promise<void>;
}
let connection: Connection | null = null; // the charger on the USB cable, while its session is open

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
let openRequest = 0; // only the latest open counts, and Close cancels it

async function openFile(file: File): Promise<void> {
  if (session && hasUnsaved() && !confirm('Discard your unsaved changes and open another file?')) return;
  const request = ++openRequest;
  notice(null);
  try {
    if (file.size > 1_000_000) throw new Error('This file is too large to be a DX8 backup.');
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (request !== openRequest) return;
    const original = parseBak(bytes);
    const problems = layoutProblems(original);
    if (problems.length) throw new Error(problems.join(' '));
    const bak = parseBak(bytes);
    countModel(isKnownCharger(bak) || bak.charger.match.model !== undefined ? bak.charger : undefined, 'file');
    disconnect();
    session = {
      fileName: file.name, original, bak, baseline: parseBak(bytes), readOnly: !isKnownCharger(bak),
      slot: bak.order[0]!, tab: 'Setup', invalid: new Map(), saved: Uint8Array.from(bytes),
    };
    if (bak.charger.untried && !bak.charger.viewOnly) {
      notice(`Editing ${bak.charger.name} files has not been tried on a charger yet. Keep your original backup, and check every value on the charger after restoring.`);
    }
    if (session.readOnly) {
      notice(bak.charger.viewOnly
        ? `View only: this ${bak.charger.name} backup is from a firmware this tool has not seen, so editing is switched off.`
        : 'View only: this file has a header this tool does not know. It may come from another model or firmware, so editing is switched off.');
    }
  } catch (e) {
    if (request !== openRequest) return;
    notice(`Could not open ${file.name}. ${(e as Error).message} The file was not changed.`);
  }
  render();
}

function closeFile(): void {
  if (hasUnsaved() && !confirm(`${connection ? 'Disconnect' : 'Close the file'} and discard your unsaved changes?`)) return;
  openRequest++;
  disconnect();
  session = null;
  notice(null);
  render();
}

// ---------- a charger on the USB cable ----------
function disconnect(): void {
  const old = connection;
  if (old) logUsb('The page closed the connection');
  connection = null;
  void old?.close().catch(() => {}); // it may be unplugged already
}

/** The connection is gone, so nothing can be written any more. Edits stay visible. */
function lostCharger(s: Session): void {
  s.live = false;
  s.readOnly = true;
  s.lastWrite = undefined;
}

function showSnapshot(usb: UsbSnapshot, fileName: string, text: string, readOnly = true): void {
  const bak = snapshotToBak(usb);
  session = {
    fileName, usb, original: snapshotToBak(usb), bak, baseline: snapshotToBak(usb), readOnly,
    slot: bak.order[0]!, tab: 'Setup', invalid: new Map(), saved: Uint8Array.from(bak.bytes),
  };
  notice(text);
  render();
}

/** Shows what was read from the connected charger. */
function showUsb(snapshot: UsbSnapshot): void {
  const editable = canWrite(snapshot);
  showSnapshot(snapshot, `Firmware ${firmwareText(snapshot.firmware)}`, editable
    ? 'Connected over USB. You can add memories, edit your own and the charger setup, and write them to the charger. You can also move memories in the list. Built-in memories cannot be edited.'
    : `Connected over USB. View only: writing has not been tried on a ${modelOf(snapshot)} with firmware ${firmwareText(snapshot.firmware)} yet. You can look at everything, watch the live values and save a USB backup.`, !editable);
}

/** Reads the memories of a charger that was connected while a channel was in use. */
async function readWatched(): Promise<void> {
  const mine = connection;
  if (!mine?.watching || mine.reading) return;
  mine.reading = true;
  (byId('read-memories') as HTMLButtonElement).disabled = true;
  try {
    const snapshot = await mine.usb.pull((done, total) => {
      if (connection === mine) byId('read-status').textContent = `Reading memory ${done} of ${total}\u2026`;
    }, true);
    if (connection !== mine) return;
    mine.watching = undefined;
    const runs = !mine.channels.every((c) => c.seen?.state === 'ready');
    showUsb(snapshot);
    if (runs && session) { session.live = true; render(); }
  } catch (e) {
    if (connection !== mine) return;
    const text = `Could not read the memories. ${(e as Error).message}.`;
    logUsb(text);
    if (mine.usb.usable) byId('read-status').textContent = text;
    else {
      disconnect();
      notice(text);
      render();
    }
  } finally {
    mine.reading = false;
  }
}

/** The whole page while a charger is watched: the live values, and the way on. */
function watchView(info: UsbInfo): HTMLElement {
  return el('div', { class: 'watch' },
    el('p', {}, `${info.model}, firmware ${firmwareText(info.firmware)}. Connected. Only live values are read, and nothing on the charger is changed until you use a button here.`),
    el('p', { class: 'hint' }, `Read the memories to edit them or to start one. This selects each memory on the charger for a moment, so leave the charger's screen and buttons alone until it is done. ${readsRunning(info) ? 'If a channel is running, it is stopped when reading disturbs it.' : 'Both channels must be ready.'}`),
    liveView(),
    el('div', { class: 'buttons' },
      el('button', { type: 'button', id: 'read-memories', class: 'primary', disabled: true, onclick: () => void readWatched() }, 'Read the memories'),
      el('button', { type: 'button', id: 'disconnect', onclick: () => { disconnect(); notice(null); render(); } }, 'Disconnect')),
    el('p', { id: 'read-status', class: 'hint', role: 'status' }));
}

async function connectUsb(): Promise<void> {
  if (connection) return;
  const request = ++openRequest;
  const status = byId('usb-status');
  let mine: Connection | null = null;
  try {
    const link = await openCharger(() => {
      if (!mine || connection !== mine) return;
      logUsb('The computer lost the USB device');
      connection = null;
      const edited = session !== null && hasUnsaved();
      if (session) lostCharger(session);
      notice(mine.watching
        ? 'The charger was disconnected. A channel may still be running, so check the charger.'
        : `The charger was disconnected. What was read from it is still shown${edited ? ', but your unwritten changes can no longer be written' : ''}.`);
      render();
    });
    if (!link) return; // nothing was picked
    if (request !== openRequest) { await link.close(); return; }
    const usb = new UsbCharger(link);
    usb.trial = TRIAL;
    usb.log = logUsb;
    mine = { usb, channels: [1, 2].map(() => ({ seen: null, busy: null, problem: '', now: null, job: '', cells: '', reply: '' })), close: () => link.close() };
    connection = mine;
    links++;
    // Only reads: the charger may be in use on its own screen. Reading the memories selects each one, so that waits for a click.
    const info = await usb.info();
    logUsb(`Connected: ${info.model ?? `unknown ID ${info.deviceId}`}, firmware ${firmwareText(info.firmware)}, hardware ${info.hardware}`);
    countModel(CHARGERS.find((c) => c.name === info.model), 'usb');
    if (!info.model) await usb.pull(); // says why this charger cannot be used, before anything is selected
    if (connection !== mine) return;
    mine.watching = info;
    if (info.deviceId !== recordedFrom) recordings = [[], []];
    recordedFrom = info.deviceId;
    session = null;
    notice(null);
    render();
    void pollLive(mine);
  } catch (e) {
    logUsb(`Could not connect: ${(e as Error).message}`);
    if (mine && connection === mine) disconnect();
    if (request === openRequest) notice(`Could not read the charger. ${(e as Error).message}.`);
    status.textContent = '';
  }
}

async function openUsbBackup(file: File): Promise<void> {
  const request = ++openRequest;
  try {
    if (file.size > 1_000_000) throw new Error('This file is too large to be a USB backup');
    const usb = importSnapshot(await file.text());
    if (request !== openRequest) return;
    countModel(CHARGERS.find((c) => c.name === modelOf(usb)), 'file');
    disconnect();
    showSnapshot(usb, file.name, 'View only: this is a USB backup. It cannot be restored to a charger yet.');
  } catch (e) {
    if (request === openRequest) notice(`Could not open ${file.name}. ${(e as Error).message}.`);
  }
}

const isJson = (f: File) => /\.json$/i.test(f.name);

/** A run is going on, so it is read for the graph also while another tab or window is shown. */
const recording = (mine: Connection) => mine.channels.some((c) => c.seen?.state === 'running' || c.seen?.state === 'starting');

/** Refreshes the live values about once a second, for as long as this connection is open. */
async function pollLive(mine: Connection): Promise<void> {
  let missed = 0;
  let answered = '';
  let first = 0; // the channel asked first
  while (connection === mine) {
    if ((recording(mine) || ((session?.live || mine.watching) && !document.hidden)) && !mine.reading && !writing) {
      // Each channel is shown by itself: one that gives no usable answer does not hold back the other one.
      const failed: number[] = [];
      let error: Error | null = null;
      let got = 0;
      for (const i of [first, 1 - first]) {
        try {
          const c = await mine.usb.channel(i + 1);
          got++;
          if (connection === mine) showChannel(mine, i, c);
        } catch (e) {
          error = e as Error;
          logUsb(`Live values, CH-${i + 1}: ${error.message}`);
          failed.push(i + 1);
          if (!mine.usb.usable) {
            first = 1 - i; // so that a channel that stays silent does not keep the other one from being asked
            break;
          }
        }
      }
      if (connection !== mine) return;
      if (!error) {
        missed = 0;
        answered = new Date().toLocaleTimeString();
        linkState(`Connected. Last answer from the charger at ${answered}.`, true);
      } else {
        // One missed or odd answer is no reason to give up the Stop button. While an order is given, its own code decides.
        // A charger that answers, but oddly, is never given up on. One that stays silent is, after five tries in a row.
        const silent = !mine.usb.usable;
        missed = silent && !got ? missed + 1 : 0;
        if (missed <= 5) {
          linkState(`${silent ? 'No answer' : 'No usable answer'}${answered ? ` since ${answered}` : ''}. Trying again. Old values may be shown, so check the charger.`, false);
          for (const n of silent ? [1, 2] : failed) {
            const badge = document.getElementById(`state-${n}`);
            if (badge && !mine.channels[n - 1]!.busy) badge.textContent = `${silent ? 'No answer' : 'No usable answer'}, trying again\u2026`;
          }
          if (mine.channels.every((c) => !c.busy)) await mine.usb.recover();
          await new Promise((resolve) => setTimeout(resolve, 500));
          continue;
        }
        disconnect();
        if (session) lostCharger(session);
        notice(`Live values stopped. ${error.message}. A channel may still be running, so check the charger.`);
        render();
        return;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

function linkState(text: string, ok: boolean): void {
  const line = document.getElementById('link-state');
  if (!line) return;
  line.textContent = text;
  line.className = ok ? 'hint' : 'hint bad';
}

function graphSwitch(index: number): HTMLElement {
  const n = index + 1;
  const box = el('input', { type: 'checkbox', id: `graph-on-${n}`, checked: graphShown[index] });
  box.addEventListener('change', () => { graphShown[index] = box.checked; showGraph(index); });
  return el('label', { class: 'graph-on', for: box.id }, box, `Live graph of CH-${n}`);
}

/** The cells added up over the run. Opens on a click. */
function cellDetail(index: number): HTMLElement {
  const n = index + 1;
  const detail = el('details', { class: 'cell-detail', id: `detail-${n}`, hidden: true },
    el('summary', {}, `Cell details of CH-${n}`),
    el('p', { class: 'hint' }, 'The cells are added on top of each other, up to the pack voltage. In the dots below, a large one is a minute in which the charger reported the cell as balancing.'),
    el('div', { id: `cell-charts-${n}` }));
  detail.addEventListener('toggle', () => showGraph(index));
  return detail;
}

/** The part of the page for one channel. Its buttons stay in place: they are switched on and off, never replaced. */
function channelView(index: number): HTMLElement {
  const usb = session?.usb ?? connection?.watching;
  const n = index + 1;
  return el('section', { class: 'channel', 'aria-labelledby': `live-${n}` },
    el('h2', { id: `live-${n}` }, `CH-${n} `, el('span', { class: 'badge', id: `state-${n}` }, 'Reading\u2026'), ' ', el('small', { id: `code-${n}` })),
    el('p', { class: 'hint', id: `job-${n}`, hidden: true }),
    el('p', { class: 'finished', id: `finished-${n}`, role: 'status', hidden: true }),
    el('div', { id: `values-${n}` }),
    el('p', { class: 'hint', id: `no-cells-${n}`, hidden: true }, 'No cells connected.'),
    el('div', { class: 'start-panel', id: `question-${n}`, role: 'group', 'aria-label': `Question on channel ${n}`, hidden: true }),
    usb && starts(usb) && el('div', { class: 'start-panel', id: `start-panel-${n}`, hidden: true }),
    usb && stops(usb) && el('div', { class: 'orders' },
      starts(usb) && el('button', { type: 'button', id: `start-${n}`, disabled: true, 'aria-label': `Start channel ${n}`, onclick: () => choosePanel(index) }, 'Start\u2026'),
      el('button', { type: 'button', id: `stop-${n}`, class: 'stop', disabled: true, 'aria-label': `Stop channel ${n}`, onclick: () => void order(index, 'stop') }, 'Stop'),
      el('button', { type: 'button', id: `clear-${n}`, disabled: true, 'aria-label': `Clear the results of channel ${n}`, onclick: () => void order(index, 'clear') }, 'Clear results')),
    TRY_AMPS && usb && starts(usb) && ampsForm(index),
    el('p', { class: 'hint bad', id: `problem-${n}`, role: 'alert' }),
    graphSwitch(index),
    el('div', { class: 'graph', id: `graph-${n}`, role: 'group', 'aria-label': `Graphs of channel ${n}`, hidden: true },
      el('div', { id: `charts-${n}` }),
      el('button', { type: 'button', id: `csv-${n}`, 'aria-label': `Save the graph values of channel ${n} as CSV`, onclick: () => saveCsv(index) }, 'Save as CSV')),
    cellDetail(index));
}

/** The difference between the highest and the lowest cell, in mV. */
const spread = (cells: number[]) => Math.max(...cells) - Math.min(...cells);

/** One row for each cell. `ran`: resistance and balancing belong to this run, not to the one before. */
function cellTable(c: ChannelStatus, ran: boolean): HTMLElement {
  const head = (text: string) => el('th', { scope: 'col' }, text);
  return el('table', { class: 'cells' },
    el('caption', { class: 'visually-hidden' }, 'Cells'),
    el('thead', {}, el('tr', {}, head('Cell'), head('Voltage'), head('Resistance'), head('Balancing'))),
    el('tbody', {}, ...c.cellsMV.map((mv, i) => {
      const on = ran && c.cellsBalancing[i] === true;
      return el('tr', {}, el('th', { scope: 'row' }, String(i + 1)), el('td', {}, `${(mv / 1000).toFixed(3)} V`),
        el('td', {}, ran && c.cellsMOhm[i]! > 0 ? `${c.cellsMOhm[i]!.toFixed(1)} m\u03A9` : '\u2013'),
        el('td', {}, el('span', { class: on ? 'balance on' : 'balance', title: on ? 'Balancing' : 'Not balancing' }), el('span', { class: 'visually-hidden' }, on ? 'Yes' : 'No')));
    })),
    c.cellsMV.length > 1 && el('tfoot', {}, el('tr', {}, el('th', { scope: 'row' }, 'Difference'), el('td', { colspan: '3' }, `${spread(c.cellsMV)} mV`))));
}

/** A new current for a charge or discharge that was started from this page, and for a discharge a new end voltage. */
function ampsForm(index: number): HTMLElement {
  const n = index + 1;
  const input = el('input', { type: 'number', id: `amps-value-${n}`, min: '0.05', step: '0.01' });
  const form = el('form', { class: 'start-panel', id: `amps-${n}`, hidden: true },
    el('label', { for: input.id, id: `amps-label-${n}` }), input,
    el('label', { for: `amps-volts-${n}`, id: `amps-volts-label-${n}`, hidden: true }, `Discharge CH-${n} to (V per cell)`),
    el('input', { type: 'number', id: `amps-volts-${n}`, step: '0.001', hidden: true }),
    el('p', { class: 'hint', id: `amps-hint-${n}` }),
    el('div', { class: 'orders' }, el('button', { type: 'submit', id: `amps-go-${n}` }, 'Change')),
    el('p', { class: 'hint', id: `amps-note-${n}`, role: 'status' }));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const volts = byId(`amps-volts-${n}`) as HTMLInputElement;
    void changeAmps(index, input.value, volts.value);
  });
  return form;
}

function showAmps(own: LiveChannel, n: number, c: ChannelStatus): void {
  const form = document.getElementById(`amps-${n}`);
  if (!form) return;
  const amps = own.amps;
  form.hidden = !amps || own.seen?.state !== 'running' || c.run !== (amps.program === 'charge' ? 7 : 13);
  if (!amps || form.hidden) return;
  const discharge = amps.program === 'discharge';
  const amperes = byId(`amps-value-${n}`) as HTMLInputElement;
  const volts = byId(`amps-volts-${n}`) as HTMLInputElement;
  byId(`amps-label-${n}`).textContent = `${discharge ? 'Discharge' : 'Charge'} current of CH-${n} (A)`;
  amperes.max = String(amps.max);
  volts.hidden = byId(`amps-volts-label-${n}`).hidden = !discharge;
  volts.min = String(amps.floorMV / 1000);
  volts.max = String(amps.ceilingMV / 1000);
  const now = discharge ? `Now up to ${amps.now} A, to ${amps.mv / 1000} V per cell.` : `Now limited to ${amps.now} A.`;
  const bounds = discharge ? `At most ${amps.max} A and no lower than ${amps.floorMV / 1000} V, as saved in the memory.` : `At most ${amps.max} A, as saved in the memory.`;
  byId(`amps-hint-${n}`).textContent = `${now} ${bounds} Leave a box empty to keep it. This was not tried on a charger yet, so try fewer amps first and stay at the charger.`;
  (byId(`amps-go-${n}`) as HTMLButtonElement).disabled = own.busy !== null;
  byId(`amps-note-${n}`).textContent = amps.note;
}

async function changeAmps(index: number, amperes: string, volts: string): Promise<void> {
  const mine = connection;
  const own = mine?.channels[index];
  if (!mine || !own?.amps || own.busy) return;
  const n = index + 1;
  const amps = own.amps;
  const to = amperes ? Number(amperes) : amps.now;
  const toMV = volts && amps.program === 'discharge' ? Math.round(Number(volts) * 1000) : amps.mv;
  if (to === amps.now && toMV === amps.mv) return;
  const what = `${to} A${toMV === amps.mv ? '' : ` and ${toMV / 1000} V per cell`}`;
  own.busy = 'amps';
  own.problem = '';
  (byId(`amps-go-${n}`) as HTMLButtonElement).disabled = true;
  const say = (text: string) => {
    amps.note = text;
    const line = document.getElementById(`amps-note-${n}`);
    if (line) line.textContent = text;
  };
  say(`Changing to ${what}\u2026`);
  try {
    const { status, followed } = await mine.usb.changeLimits({ channel: n, program: amps.program, from: amps.now, to, maxA: amps.max, fromMV: amps.mv, toMV, floorMV: amps.floorMV, ceilingMV: amps.ceilingMV, cells: amps.cells, minV: amps.minV, maxV: amps.maxV });
    const onlyVolts = to === amps.now;
    amps.now = to;
    amps.mv = toMV;
    // A Stop pressed meanwhile has taken over, and there is nothing left to say about the current.
    if (own.busy !== 'amps') say('');
    else {
      own.busy = null;
      const drawn = `${Math.abs(status.currentA).toFixed(2)} A`;
      const short = to < Math.abs(status.currentA) ? 'It did not follow, so use Stop if it must not draw this.'
        : amps.program === 'charge' ? 'It may still be rising, or the battery is nearly full.' : 'It may still be rising, or the battery is nearly down to the voltage.';
      say(onlyVolts ? `The charger took ${what}.` : followed ? `The charger followed: ${drawn}.` : `The charger took ${what}, but the current is ${drawn}. ${short}`);
      showAmps(own, n, status);
    }
  } catch (e) {
    const error = e as Error;
    logUsb(`CH-${n} amps: ${error.message}`);
    // With nothing ordered, the reason stays in the form: a running channel clears its problem line at the next read.
    say(error instanceof StartError ? '' : `${error.message}.`);
    own.problem = !(error instanceof StartError) ? ''
      : error.stopped ? `CH-${n} was stopped. ${error.message}.`
        : `CH-${n} may be running. Stop it with the button on the charger. ${error.message}.`;
    if (error instanceof StartError) {
      own.amps = undefined;
      if (error.stopped) own.seen = { state: 'stopped', since: Date.now(), at: Date.now() };
    }
    if (!mine.usb.usable) {
      if (connection === mine) disconnect();
      if (session) lostCharger(session);
      notice(own.problem || `${error.message}.`);
      render();
      return;
    }
  } finally {
    if (own.busy === 'amps') own.busy = null;
  }
  if (connection !== mine) return;
  const problem = document.getElementById(`problem-${n}`);
  if (problem) problem.textContent = own.problem;
}

function showChannel(mine: Connection, index: number, c: ChannelStatus): void {
  const n = index + 1;
  const own = mine.channels[index]!;
  const now = Date.now();
  const before = own.seen?.state;
  own.seen = follow(own.seen, c, now);
  own.now = c;
  recordings[index] = addSample(recordings[index]!, c, now, links);
  // Forgotten also while the Live tab is not shown: the next charge may be one that was started on the charger.
  // A charge that ended in an error still reads as running.
  if (!own.busy && (hasFailed(c) || (own.seen.state !== 'running' && own.seen.state !== 'starting'))) own.amps = undefined;
  // "May be running" stays until the channel is seen to be ready, or to have stopped since; any other problem until it runs.
  const state = own.seen.state;
  if (!own.busy && (own.problem.includes(' may ') ? state === 'ready' || (state === 'stopped' && before !== 'stopped') : state === 'running')) own.problem = '';
  if (!document.getElementById(`values-${n}`)) return;
  const item = (label: string, value: string) => el('div', {}, el('dt', {}, label), el('dd', {}, value));
  const cells = c.cellsMV;
  const ran = own.seen.state !== 'ready'; // before that, these are left from the last run
  if (!ran && !own.busy) own.job = own.cells = '';
  showAmps(own, n, c);
  byId(`state-${n}`).textContent = own.busy === 'stop' ? 'Stopping\u2026' : stateText(own.seen, c);
  // Names only. A number the page has no name for is shown, to report it: the badge holds it for a status, unless
  // the current already says charging or discharging.
  const status = isKnownStatus(c.run) || byId(`state-${n}`).textContent === `Status ${c.run}` ? '' : `status ${c.run}`;
  const limit = c.currentA !== 0 && c.control !== null ? controlText(c.control) : '';
  byId(`code-${n}`).textContent = [status, limit].filter(Boolean).join(', ');
  const finished = byId(`finished-${n}`);
  finished.hidden = own.seen.state !== 'finished';
  const end = finished.hidden ? '' : `CH-${n} finished: ${c.capacityMAh} mAh in ${timeText(c.timeS)}.${cells.length > 1 ? ` The cells differ by ${spread(cells)} mV.` : ''} Clear the results to use it again.`;
  if (finished.textContent !== end) finished.textContent = end;
  byId(`job-${n}`).textContent = own.job;
  byId(`job-${n}`).hidden = !own.job;
  byId(`values-${n}`).replaceChildren(
    el('dl', { class: 'meter main' }, item('Voltage', `${c.outputV.toFixed(2)} V`), item('Current', `${c.currentA.toFixed(2)} A`),
      item('Capacity', `${ran ? c.capacityMAh : 0} mAh`), item('Time', timeText(ran ? c.timeS : 0))),
    el('dl', { class: 'meter' }, item('Power', `${(ran ? c.powerW : 0).toFixed(2)} W`), item('Input', `${c.inputV.toFixed(2)} V`),
      item('Charger', `${c.internalC.toFixed(1)} \u00B0C`), c.externalC !== 0 && item('Sensor', `${c.externalC.toFixed(1)} \u00B0C`),
      ran && c.packMOhm > 0 && item('Battery IR', `${c.packMOhm.toFixed(1)} m\u03A9`),
      ran && c.lineMOhm > 0 && item('Wires', `${c.lineMOhm.toFixed(1)} m\u03A9`),
      ran && c.cycles > 0 && item('Cycles', String(c.cycles)),
      hasFailed(c) && item('Error', errorText(c.error) ? `${errorText(c.error)} (${c.error})` : String(c.error))),
    ...(cells.length ? [cellTable(c, ran)] : []));
  showQuestion(mine, index, c);
  const read = document.getElementById('read-memories') as HTMLButtonElement | null;
  if (read) read.disabled = !!mine.reading || !(mine.watching && readsRunning(mine.watching)) && !mine.channels.every((other) => other.seen?.state === 'ready');
  byId(`no-cells-${n}`).hidden = cells.length > 0;
  showGraph(index);
  byId(`problem-${n}`).textContent = own.problem;
  const stop = document.getElementById(`stop-${n}`) as HTMLButtonElement | null;
  if (!stop) return;
  const start = document.getElementById(`start-${n}`) as HTMLButtonElement | null;
  const panel = document.getElementById(`start-panel-${n}`);
  if (panel && !panel.hidden && (own.busy || own.seen.state !== 'ready')) closePanel(n);
  if (start) start.disabled = own.busy !== null || own.seen.state !== 'ready' || !panel?.hidden;
  if (own.busy === 'start' || own.busy === 'amps') { stop.disabled = false; return; } // Stop must work from the first moment
  stop.disabled = own.busy !== null || (own.seen.state !== 'running' && own.seen.state !== 'starting');
  (byId(`clear-${n}`) as HTMLButtonElement).disabled = own.busy !== null || !canClear(own.seen, now);
}

/** Once the charger is gone there is no Live tab, but what was recorded can still be saved. */
function savedRuns(): HTMLElement | false {
  const runs = recordings.flatMap((rec, index) => (rec.length > 0 ? [el('button', { type: 'button', id: `saved-csv-${index + 1}`, onclick: () => saveCsv(index) }, `Save CH-${index + 1} graph as CSV`)] : []));
  return !connection && runs.length > 0 && el('p', { class: 'saved-runs' }, el('span', { class: 'hint' }, 'Recorded before the connection ended:'), ...runs);
}

/** The graphs of a channel, from what was recorded of its last run. */
function showGraph(index: number): void {
  const n = index + 1;
  const rec = recordings[index]!;
  const box = document.getElementById(`graph-${n}`);
  if (!box) return;
  const onHover = (timeS: number | null) => { hovered[index] = timeS; showGraph(index); };
  box.hidden = !graphShown[index] || rec.length === 0;
  if (!box.hidden) drawCharts(byId(`charts-${n}`), rec, hovered[index]!, onHover);
  // Drawn only while open. It does not depend on the checkbox of the graph.
  const detail = byId(`detail-${n}`) as HTMLDetailsElement;
  detail.hidden = rec.length === 0 || !rec.some((s) => s.cellsMV.length > 0);
  if (!detail.hidden && detail.open) drawCells(byId(`cell-charts-${n}`), rec, hovered[index]!, onHover);
}

function saveCsv(index: number): void {
  const rec = recordings[index]!;
  if (rec.length) saveFile(recordingCsv(rec), 'text/csv', `icharger-CH${index + 1}-${new Date(rec[0]!.at).toISOString().slice(0, 16).replace(':', '')}.csv`);
}

/** The question on the charger's screen, with its answers. Drawn once for each question, so that its buttons stay in place. */
function showQuestion(mine: Connection, index: number, c: ChannelStatus): void {
  const n = index + 1;
  const box = byId(`question-${n}`);
  const key = isAsking(c) ? String(c.question) : '';
  const last = box.dataset['question'] ?? '';
  if (last === key) return;
  box.dataset['question'] = key;
  const own = mine.channels[index]!;
  if (!key) {
    // An unknown question leaves its number here, so that it can still be reported.
    const unknown = !QUESTION[Number(last)];
    box.hidden = !unknown;
    box.replaceChildren(...(unknown ? [el('p', { class: 'hint' }, `The charger asked question No. ${last}${own.reply ? `, answered here with ${own.reply}` : ''}. Please `,
      el('a', { href: 'https://github.com/k8sonlab/icharger-dx-editor/issues', target: '_blank', rel: 'noreferrer' }, 'report this number'), ' with the exact text that was on the screen.')] : []));
    return;
  }
  own.reply = '';
  box.hidden = false;
  const usb = session?.usb ?? mine.watching;
  const text = QUESTION[c.question];
  const problem = el('p', { class: 'hint bad', role: 'alert' });
  const reply = async (yes: boolean) => {
    for (const b of buttons) b.disabled = true;
    problem.textContent = '';
    own.reply = yes ? 'Yes' : 'No';
    try { await mine.usb.answerQuestion(n, c.question, yes); } catch (e) {
      own.reply = '';
      problem.textContent = `${(e as Error).message}.`;
      logUsb(`CH-${n} answer: ${(e as Error).message}`);
      for (const b of buttons) b.disabled = false;
      if (!mine.usb.usable && connection === mine) {
        disconnect();
        if (session) lostCharger(session);
        notice(`CH-${n} may be running. Check the charger. ${(e as Error).message}.`);
        render();
      }
    }
  };
  // An unknown question is answered only after it was read on the charger.
  const buttons = !usb || !(canStart(usb) || (TRIAL && canWrite(usb))) ? [] : [
    el('button', { type: 'button', disabled: !text, onclick: () => void reply(false) }, 'No'),
    el('button', { type: 'button', disabled: !text, onclick: () => void reply(true) }, c.question === 1 ? 'Yes, discharge normally' : c.question === 18 && own.cells ? `Yes, run as ${own.cells}` : 'Yes')];
  const wasRead = el('input', { type: 'checkbox', id: `question-read-${n}` });
  wasRead.addEventListener('change', () => { for (const b of buttons) b.disabled = !wasRead.checked; });
  box.replaceChildren(el('h3', {}, 'The charger is asking ', el('small', {}, `No. ${c.question}`)),
    el('p', { class: 'hint', role: 'alert' }, text ?? 'This question is not known here yet. Read it on the charger\u2019s screen, and note its exact text before you answer.'),
    ...(c.question === 18 ? [el('p', { class: 'hint' }, `${own.cells ? `Set: ${own.cells}. ` : 'The charger shows the number that is set. '}Measured: ${c.outputV.toFixed(2)} V. A wrong number of cells can cause a fire.`)] : []),
    ...(!text && buttons.length ? [el('label', { class: 'ack', for: wasRead.id }, wasRead, el('span', {}, 'I have read the question on the charger, and know what Yes and No do.'))] : []),
    ...(buttons.length ? [el('div', { class: 'orders' }, ...buttons)] : [el('p', { class: 'hint' }, 'Answer it on the charger.')]), problem);
}

/** Stops a channel, without asking first, or clears the results of a stopped one. */
async function order(index: number, what: 'stop' | 'clear'): Promise<void> {
  const mine = connection;
  const own = mine?.channels[index];
  if (!mine || !own || (own.busy && !((own.busy === 'start' || own.busy === 'amps') && what === 'stop'))) return;
  const n = index + 1;
  const starting = own.busy === 'start' || own.seen?.state === 'starting';
  own.busy = what;
  own.problem = '';
  for (const id of [`stop-${n}`, `clear-${n}`]) (byId(id) as HTMLButtonElement).disabled = true;
  if (what === 'stop') byId(`state-${n}`).textContent = 'Stopping\u2026';
  let after: ChannelStatus | null = null;
  try {
    after = what === 'stop' ? await mine.usb.stopChannel(n, starting) : await mine.usb.clearChannel(n);
    // A start that was stopped at once also ends in status 1.
    if (what === 'stop') own.seen = { state: 'stopped', since: Date.now(), at: Date.now() };
  } catch (e) {
    const advice = what === 'stop' ? `CH-${n} may still be running. Stop it with the button on the charger. ` : '';
    own.problem = `${advice}${(e as Error).message}.`;
    logUsb(`CH-${n} ${what}: ${(e as Error).message}`);
    if (!mine.usb.usable) {
      if (connection === mine) disconnect();
      if (session) lostCharger(session);
      notice(own.problem);
      render();
      return;
    }
  } finally {
    own.busy = null;
  }
  if (connection !== mine) return;
  if (after) showChannel(mine, index, after);
  else byId(`problem-${n}`).textContent = own.problem;
}

function closePanel(n: number): void {
  const panel = document.getElementById(`start-panel-${n}`);
  if (!panel) return;
  panel.hidden = true;
  panel.replaceChildren();
}

/** Step 1 of a start: which memory and which program. Shown inside the channel, so that the other one can be stopped meanwhile. */
function choosePanel(index: number, slot?: number, program: Program = 'charge'): void {
  const s = session;
  const n = index + 1;
  if (!s?.usb) return;
  const slots = s.original.order.filter((x) => canBeStarted(s.original, x));
  const name = (x: number) => `${getDisplayName(s.original, x).name || '(no name)'} (${batteryType(s.original, x)}, ${formatChoice(s.original, x, FIELD_BY_KEY.get('cells')!)}, ${formatChoice(s.original, x, FIELD_BY_KEY.get('capacity_mAh')!)})`;
  const memory = el('select', { id: `start-memory-${n}` }, ...slots.map((x) => el('option', { value: String(x), selected: x === slot }, name(x))));
  const kind = el('select', { id: `start-program-${n}` }, ...(Object.keys(PROGRAM_NAME) as Program[]).map((p) => el('option', { value: p, selected: p === program }, PROGRAM_NAME[p])));
  const panel = byId(`start-panel-${n}`);
  panel.replaceChildren(
    el('label', { for: memory.id }, 'Memory'), memory, el('label', { for: kind.id }, 'Program'), kind,
    el('p', { class: 'hint' }, 'Lithium batteries only. Start anything else on the charger.'),
    el('div', { class: 'orders' },
      el('button', { type: 'button', onclick: () => leavePanel(n) }, 'Cancel'),
      slots.length > 0 && el('button', { type: 'button', id: `start-next-${n}`, onclick: () => checkPanel(index, Number(memory.value), kind.value as Program) }, 'Next')));
  panel.hidden = false;
  (byId(`start-${n}`) as HTMLButtonElement).disabled = true;
  memory.focus();
}

function leavePanel(n: number): void {
  closePanel(n);
  const start = byId(`start-${n}`) as HTMLButtonElement;
  start.disabled = false;
  start.focus();
}

/** Step 2: what will run, next to what is measured. The battery itself can only be checked by the person. */
function checkPanel(index: number, slot: number, program: Program): void {
  const s = session;
  const now = connection?.channels[index]?.now;
  if (!s?.usb || !now) return;
  const n = index + 1;
  const plan = planStart(s.original, slot, program, now);
  const number = startNumberProblem(s.usb.deviceId, slot, s.original.order.indexOf(slot));
  const problems = [...plan.problems, ...(number ? [number] : []),
    ...(RECORD_CHANGED(s, slot) || slotInvalid(s, slot) ? ['This memory has changes that are not written to the charger yet. Write or undo them first'] : [])];
  const fits = el('input', { type: 'checkbox', id: `start-fits-${n}` });
  const go = el('button', { type: 'button', class: 'primary', id: `start-now-${n}`, disabled: true, onclick: () => void startNow(index, slot, program, plan.cells) }, `Start ${PROGRAM_NAME[program].toLowerCase()} on CH-${n}`);
  fits.addEventListener('change', () => { go.disabled = !fits.checked; });
  const title = el('h3', { tabindex: '-1' }, getDisplayName(s.original, slot).name || '(no name)');
  byId(`start-panel-${n}`).replaceChildren(title,
    el('dl', { class: 'live' }, ...plan.rows.flatMap(([label, value]) => [el('dt', {}, label), el('dd', {}, value)])),
    ...plan.notes.map((x) => el('p', { class: 'hint' }, x)),
    ...problems.map((x) => el('p', { class: 'hint bad', role: 'alert' }, `Cannot start: ${x}.`)),
    ...(problems.length ? [] : [el('label', { class: 'ack', for: fits.id }, fits, el('span', {}, plan.counted ? `The battery on CH-${n} has ${plan.cells} cell${plan.cells > 1 ? 's' : ''} and matches this type and capacity.` : `The battery on CH-${n} matches this type, number of cells and capacity.`))]),
    el('div', { class: 'orders' }, el('button', { type: 'button', onclick: () => choosePanel(index, slot, program) }, 'Back'), problems.length === 0 && go));
  title.focus();
}

async function startNow(index: number, slot: number, program: Program, cells: number): Promise<void> {
  const s = session;
  const mine = connection;
  const own = mine?.channels[index];
  if (!s?.usb || !mine || !own?.now || own.busy) return;
  const n = index + 1;
  // Looked at once more: the battery may have been changed since the check was shown.
  const plan = planStart(s.original, slot, program, own.now);
  if (plan.problems.length || plan.cells !== cells || own.seen?.state !== 'ready') { checkPanel(index, slot, program); return; }
  own.busy = 'start';
  own.problem = '';
  own.job = `${getDisplayName(s.original, slot).name || '(no name)'}: ${plan.rows.filter(([label]) => /^(Program|Charge to|Bring to|Discharge to)$/.test(label)).map(([label, value]) => (label === 'Program' ? value : `to ${value}`)).join(' ')}`;
  own.cells = plan.counted ? `${plan.cells}S` : plan.rows.find(([label]) => label === 'Cells')?.[1] ?? '';
  own.amps = undefined;
  const saved = (key: string) => getField(s.original, slot, FIELD_BY_KEY.get(key)!);
  // A storage run can go either way, so it is left as it is.
  const range = VOLTAGES.discharge[batteryType(s.original, slot) as BatteryType];
  const amps: Amps | undefined = program === 'storage' || !range ? undefined : {
    program, now: program === 'charge' ? plan.limits.chargeA : plan.limits.dischargeA, max: program === 'charge' ? plan.limits.chargeA : plan.limits.dischargeA,
    mv: saved(program === 'charge' ? 'full_charge_mV' : 'discharge_cutoff_mV'), floorMV: saved('discharge_cutoff_mV'), ceilingMV: range.max,
    cells: plan.cells, minV: program === 'charge' ? 0 : (plan.cells * (range.min - 100)) / 1000, maxV: plan.limits.maxV, note: '' };
  closePanel(n);
  const stop = byId(`stop-${n}`) as HTMLButtonElement;
  stop.disabled = false;
  stop.focus();
  byId(`state-${n}`).textContent = 'Starting';
  let error: Error | null = null;
  try {
    await mine.usb.startChannel({ channel: n, slot, program, list: s.usb.order, memory: memoryBytes(s.original, slot), limits: plan.limits });
    own.amps = amps;
  } catch (e) {
    logUsb(`CH-${n} start: ${(e as Error).message}`);
    error = e as Error;
  }
  if (own.busy === 'start') own.busy = null; // a stop that was asked for meanwhile ends by itself
  if (error) {
    if (!(error instanceof StartError)) own.job = '';
    if (error instanceof StartError && error.stopped) own.seen = { state: 'stopped', since: Date.now(), at: Date.now() };
    own.problem = !(error instanceof StartError) ? `Nothing was started. ${error.message}.`
      : error.stopped ? `CH-${n} was stopped again. ${error.message}.`
        : `CH-${n} may be running. Stop it with the button on the charger. ${error.message}.`;
    if (!mine.usb.usable) {
      if (connection === mine) disconnect();
      if (session) lostCharger(session);
      notice(own.problem);
      render();
      return;
    }
  }
  if (connection !== mine) return;
  const problem = document.getElementById(`problem-${n}`);
  if (problem) problem.textContent = own.problem;
}

function liveView(): HTMLElement {
  const usb = session?.usb ?? connection?.watching;
  return el('section', { class: 'editor', 'aria-label': 'Live values' },
    el('div', { class: 'title' }, el('h1', {}, 'Live values')),
    TRIAL && el('p', { class: 'hint bad' }, 'Trial: stop and start are switched on here although they were not tried on every charger. Stay at the charger.'),
    el('p', { class: 'hint' }, usb && stops(usb)
      ? `Read about once a second. ${starts(usb) ? '' : 'Start on the charger. '}Stop works here only while this page is connected, so stay near the charger\u2019s own button and never leave a battery unattended.`
      : 'Read about once a second. Use the charger itself to start and stop, and never leave a battery unattended.'),
    el('p', { class: 'hint' }, 'The graphs hold what this page has read of a run. They are lost when you close or reload it, so save what you want to keep.'),
    el('p', { id: 'link-state', class: 'hint' }, 'Reading\u2026'),
    el('div', { id: 'live', class: 'channels' }, channelView(0), channelView(1)));
}

/** Text typed into the focused field that has not been stored yet; that happens when the field loses focus. */
const hasDraft = () => {
  const a = document.activeElement;
  return a instanceof HTMLInputElement && a.dataset.shown !== undefined && a.value !== a.dataset.shown;
};
const hasUnsaved = () => session !== null && (hasDraft() || session.invalid.size > 0 || !sameBytes(session.bak.bytes, session.saved));

const DEFAULTS_NOTICE = 'This is a try-out with DX8 defaults, so it cannot be saved as a .bak. To make a file for your charger, open a backup from it.';

/** Opens the bundled DX8 defaults, to try the editor without a backup at hand. */
function openDefaults(): void {
  openRequest++;
  const bytes = dx8Defaults();
  const bak = parseBak(bytes);
  disconnect();
  session = {
    fileName: 'DX8-defaults.bak', original: parseBak(bytes), bak, baseline: parseBak(bytes), readOnly: !isKnownCharger(bak),
    slot: bak.order[0]!, tab: 'Setup', fromDefaults: true, invalid: new Map(), saved: Uint8Array.from(bytes),
  };
  notice(DEFAULTS_NOTICE);
  render();
}

// ---------- start screen ----------
const PLANNED = ['S6', 'S8', '456 Duo', '458 Duo', '4512 Duo', 'X6']; // no profile yet

/** One row per profile, so a new charger, or new USB support, shows here without touching the page. */
function chargerTable(): HTMLElement {
  const state = (kind: 'ok' | 'trial' | 'none', text: string) => el('td', {}, el('span', { class: `state ${kind}` }, text));
  const usb = (c: Charger) => (!c.usb ? state('none', 'Not yet')
    : !c.usb.write.length ? state('ok', 'Read only')
      : el('td', {}, el('span', { class: 'state ok' }, 'Read and write'), ' ', el('span', { class: 'hint' }, `firmware ${c.usb.write.map(firmwareText).join(', ')}`)));
  return el('table', { class: 'support', 'aria-labelledby': 'chargers-title' },
    el('thead', {}, el('tr', {}, ...['Model', 'Backup file', 'Live over USB'].map((h) => el('th', { scope: 'col' }, h)))),
    el('tbody', {}, ...CHARGERS.map((c) => el('tr', {},
      el('th', { scope: 'row' }, c.name),
      c.untried ? state('trial', 'Experimental') : state('ok', 'Supported'),
      usb(c)))));
}

function startScreen(): HTMLElement {
  const input = el('input', { type: 'file', id: 'file', accept: '.bak,.BAK,.json', class: 'visually-hidden', onchange: () => {
    const f = input.files?.[0];
    if (f) void (isJson(f) ? openUsbBackup(f) : openFile(f));
  } });
  const planned = PLANNED.filter((name) => !CHARGERS.some((c) => c.name === name));
  return el('section', { class: 'start' },
    el('h1', {}, 'Edit your battery memories'),
    el('div', { class: 'ways' },
      el('div', { class: 'way drop' },
        el('h2', {}, 'Backup file'),
        el('p', {}, 'Open a .bak saved by the charger and download a new one to restore.'),
        input,
        el('label', { for: 'file', class: 'button primary' }, 'Choose a .bak file'),
        el('p', { class: 'hint' }, 'or drop it anywhere on this page'),
        el('button', { type: 'button', onclick: openDefaults }, 'Try it with DX8 defaults')),
      el('div', { class: 'way' },
        el('h2', {}, 'Live over USB'),
        el('p', {}, 'Read and write the charger directly, and watch its values.'),
        el('button', { type: 'button', id: 'connect', class: 'primary', disabled: !usbSupported, onclick: (e: Event) => {
          const button = e.currentTarget as HTMLButtonElement;
          button.disabled = true;
          void connectUsb().finally(() => { button.disabled = false; });
        } }, 'Connect to a USB charger'),
        el('p', { id: 'usb-status', class: 'hint', role: 'status' }, usbSupported ? 'Chrome or Edge on a computer. Other firmware is read only.' : 'Needs Chrome or Edge on a computer.'))),
    el('h2', { id: 'chargers-title' }, 'Chargers'),
    chargerTable(),
    planned.length ? el('p', { class: 'hint' }, `Planned: ${planned.join(', ')}`) : '',
    el('p', { class: 'private' }, 'Your file stays on this device. It is read and changed in your browser and never uploaded.'),
    el('h2', {}, 'Before you use an edited file'),
    el('ul', {},
      el('li', {}, 'Keep the original backup. This page never changes it.'),
      el('li', {}, 'The file formats were worked out from a few backups, without documentation from the maker.'),
      el('li', {}, 'After restoring, check the battery type, cells, voltages and currents on the charger before you connect a battery. Wrong values can cause a fire.')));
}

// ---------- editor ----------
const RECORD_CHANGED = (s: Session, slot: number) => {
  const o = recordOffset(slot);
  return !sameBytes(s.bak.bytes.subarray(o, o + RECORD_SIZE), s.baseline.bytes.subarray(o, o + RECORD_SIZE));
};
const slotInvalid = (s: Session, slot: number) => [...s.invalid.keys()].some((k) => k.startsWith(`${slot}:`));

function memoryList(s: Session): HTMLElement {
  const records = new Map(listRecords(s.bak).map((r) => [r.slot, r]));
  const list = el('ol', { class: 'memories' });
  s.bak.order.forEach((slot, pos) => {
    const r = records.get(slot)!;
    const flag = slotInvalid(s, slot) ? 'needs fixing' : !hasMemory(s.original, slot) ? 'new' : RECORD_CHANGED(s, slot) ? 'edited' : '';
    list.append(el('li', {
      'data-slot': slot, class: slot === s.slot && !s.setup ? 'selected' : undefined,
      onpointerdown: s.readOnly ? undefined : (e: PointerEvent) => startReorder(e, e.currentTarget as HTMLElement, (to) => { moveInOrder(s.bak, slot, to); render(); }),
    },
      !s.readOnly && el('span', { class: 'grip', title: 'Drag to move', 'aria-hidden': 'true' }, '\u283F'),
      el('button', { type: 'button', class: 'pick', 'aria-current': slot === s.slot && !s.setup ? 'true' : undefined, onclick: () => { s.slot = slot; s.setup = false; render(); document.querySelector<HTMLElement>('.selected .pick')?.focus(); } },
        el('span', { class: 'pos' }, String(pos).padStart(2, '0')),
        el('span', { class: 'who' }, el('span', { class: 'name' }, r.name || '(no name)'),
          el('span', { class: 'meta' }, batteryType(s.bak, slot) + (r.builtIn ? ', built-in' : ''), flag && el('b', { class: flag === 'needs fixing' ? 'bad' : 'edited' }, flag)))),
      // Next to the selected row, so that it is one Tab away from it.
      !s.readOnly && !s.setup && slot === s.slot && s.bak.recordCount > 1 && el('button', { type: 'button', id: 'move-memory', 'aria-label': 'Move to position\u2026', title: 'Move to position\u2026', onclick: () => moveDialog(s, slot) }, 'Move\u2026')));
  });
  return el('nav', { class: 'side', 'aria-label': 'Memories' },
    el('div', { class: 'side-head' }, el('h2', {}, `Memories (${s.bak.recordCount})`),
      !s.readOnly && el('button', { type: 'button', id: 'new-memory', disabled: s.bak.recordCount >= MAX_MEMORIES, onclick: () => newMemoryDialog(s, s.slot) }, 'New memory')),
    list);
}

const rangeText = (f: FieldDef): string => {
  const unit = f.display?.unit ?? f.unit;
  const range = `${Number(displayNumber(f, f.min))} to ${Number(displayNumber(f, f.max))}${unit ? ` ${unit}` : ''}`;
  return f.zeroMeans ? `${range}, or 0 for ${f.zeroMeans}` : range;
};

/** The file as this memory's current type would read it, which is what a setting's "Was" and Undo go by. */
function asOpened(s: Session): Bak {
  const at = recordOffset(s.slot) + FIELD_BY_KEY.get('battery_type')!.offset;
  if (s.baseline.bytes[at] === s.bak.bytes[at]) return s.baseline;
  const bytes = Uint8Array.from(s.baseline.bytes);
  bytes[at] = s.bak.bytes[at]!;
  return { ...s.baseline, bytes };
}

function retype(s: Session, type: BatteryType): void {
  changeType(s.bak, s.slot, type, s.baseline);
  // Rejected entries were typed against the other type's ranges.
  for (const k of [...s.invalid.keys()]) if (k.startsWith(`${s.slot}:`) && k !== `${s.slot}:name`) s.invalid.delete(k);
  refreshKeepingFocus('f-battery_type');
}

function typeRow(s: Session, def: FieldDef): HTMLElement {
  const { slot, bak } = s;
  const type = batteryType(bak, slot);
  const before = batteryType(s.baseline, slot);
  const id = `f-${def.key}`;
  const types = bak.charger.retype!;
  const select = el('select', { id, 'aria-describedby': `${id}-hint`, onchange: (e: Event) => retype(s, (e.target as HTMLSelectElement).value as BatteryType) },
    ...types.map((t) => el('option', { value: t }, t)));
  select.value = type;
  return el('div', { class: `row${type !== before ? ' changed' : ''}` },
    el('label', { for: id }, def.label),
    el('div', { class: 'control' }, select,
      el('p', { id: `${id}-hint`, class: 'hint' }, type === before
        ? 'Changing it keeps your other settings and sets the cell voltages to the new type\u2019s defaults.'
        : 'The cell voltages are now this type\u2019s defaults. Check the cell count and currents for this battery.'),
      type !== before && el('p', { class: 'was' }, `Was ${before}. `,
        el('button', { type: 'button', id: `${id}-undo`, class: 'link', 'aria-label': 'Undo change to Battery type', onclick: () => retype(s, before as BatteryType) }, 'Undo'))));
}

function fieldRow(s: Session, def: FieldDef): HTMLElement {
  if (def.key === 'battery_type' && !s.readOnly && !retypeProblem(s.bak, s.slot)) return typeRow(s, def);
  const { slot, bak } = s;
  const f = fieldFor(def, batteryType(bak, slot), bak.charger);
  const id = `f-${f.key}`;
  const stateKey = `${slot}:${f.key}`;
  const value = getChoice(bak, slot, f);
  const opened = asOpened(s);
  const before = getChoice(opened, slot, f);
  const merged = f.extraChoice && FIELD_BY_KEY.get(f.extraChoice.key)!;
  const rejected = s.invalid.get(stateKey);
  const otherChemistry = f.unmapped === true;
  const parent = f.activeWhen && FIELD_BY_KEY.get(f.activeWhen.key)!;
  const inactive = !!parent && !isActive(f, getChoice(bak, slot, parent));
  if (otherChemistry) s.invalid.delete(stateKey); // the field cannot be edited, so nothing can be pending in it
  // A rejected entry stays editable, even if another setting has made the field unused since.
  const builtInOverUsb = !!s.usb && isBuiltIn(bak, slot);
  const locked = s.readOnly || builtInOverUsb || !f.writable || otherChemistry || (inactive && s.invalid.get(stateKey) === undefined);

  let hint = f.options ? '' : rangeText(f);
  if (otherChemistry) {
    const type = batteryType(s.bak, slot);
    // These ranges are the DX8's.
    const range = !bak.charger.viewOnly && f.voltage && VOLTAGES[f.voltage][type as BatteryType];
    const volts = (mv: number) => (mv / 1000).toFixed(2);
    hint = `Not available for ${type} yet. Its position in the file is not known.`
      + (range ? ` On the charger${range.wholePack ? ', for the whole pack' : ''}: ${volts(range.min)} to ${volts(range.max)} V, default ${volts(range.def)} V.` : '');
  }
  else if (inactive) {
    const { value: only, not } = f.activeWhen!;
    const name = not === EXTRA_CHOICE ? parent!.extraChoice!.label : formatValue(parent!, only ?? not!);
    hint = `${not === undefined ? 'Used only' : 'Not used'} when ${parent!.label.toLowerCase()} is ${name}.`;
  }
  else if (!f.writable) hint = 'Can be viewed but not changed here yet.';
  const problem = rejected === undefined ? '' : `Enter ${f.options ? 'one of the choices' : rangeText(f)}.`;

  const restore = (d: FieldDef) => restoreBytes(s, recordOffset(slot) + d.offset, d.kind === 'u32' ? 4 : d.kind === 'u16' ? 2 : 1);
  const restoreField = () => {
    if (f.bit !== undefined) setField(bak, slot, f.key, getField(s.baseline, slot, f)); // the byte is shared
    else { restore(f); if (merged) restore(merged); }
  };

  const store = (v: number, text: string) => {
    if (merged) {
      if (v === before) restoreField(); // the exact bytes, whatever is stored behind the extra choice
      else setChoice(bak, slot, f, v);
    } else if (valueProblem(f, v)) s.invalid.set(stateKey, text);
    else { s.invalid.delete(stateKey); setField(bak, slot, f.key, v); }
    refreshKeepingFocus(id);
  };

  let control: HTMLElement;
  if (otherChemistry) {
    control = el('input', { id, type: 'text', value: 'Unknown', disabled: true, 'aria-describedby': `${id}-hint` });
  } else if (f.options?.length === 2 && f.options[0]!.label === 'Off' && f.options[1]!.label === 'On' && findOption(f, value)) {
    control = el('input', { id, type: 'checkbox', checked: value !== 0, disabled: locked, 'aria-describedby': `${id}-hint`, onchange: (e: Event) => store((e.target as HTMLInputElement).checked ? 1 : 0, '') });
  } else if (f.options) {
    const known = value === EXTRA_CHOICE && f.extraChoice ? { value } : findOption(f, value);
    control = el('select', { id, disabled: locked, 'aria-describedby': `${id}-hint`, onchange: (e: Event) => store(Number((e.target as HTMLSelectElement).value), '') },
      !known && el('option', { value: String(value), disabled: true }, formatValue(f, value)),
      ...f.options.map((o) => el('option', { value: String(o.value), disabled: o.unverified }, o.label + (o.unverified ? ' (not verified)' : ''))),
      f.extraChoice && el('option', { value: String(EXTRA_CHOICE) }, f.extraChoice.label));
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
  // Compared as stored: an import can change what sits behind "Not Balance" without changing what is shown.
  const changed = [f, merged].some((d) => !!d && getField(bak, slot, d) !== getField(opened, slot, d));
  // After a change of type, what the file held may be something the new type does not take.
  const undoable = opened === s.baseline || !valueProblem(f, getField(opened, slot, f));
  return el('div', { class: `row${changed ? ' changed' : ''}${locked ? ' locked' : ''}` },
    el('label', { for: id }, f.label),
    el('div', { class: 'control' }, control,
      value === 0 && f.zeroMeans && rejected === undefined && el('span', { class: 'zero' }, f.zeroMeans),
      el('p', { id: `${id}-hint`, class: problem ? 'hint bad' : 'hint' }, problem || hint),
      changed && el('p', { class: 'was' }, `Was ${formatChoice(opened, slot, f)}. `,
        undoable && el('button', { type: 'button', id: `${id}-undo`, class: 'link', 'aria-label': `Undo change to ${f.label}`, onclick: () => {
          s.invalid.delete(stateKey);
          restoreField();
          refreshKeepingFocus(id);
        } }, 'Undo'))));
}

/** Undo copies the original bytes back, so it also works for values the tool would not accept as new input. */
function restoreBytes(s: Session, offset: number, length: number): void {
  s.bak.bytes.set(s.baseline.bytes.subarray(offset, offset + length), offset);
}

function nameRow(s: Session): HTMLElement {
  const { slot, bak } = s;
  const { name, guessed } = getDisplayName(bak, slot);
  const before = getDisplayName(s.baseline, slot).name;
  const builtIn = isBuiltIn(bak, slot);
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
            : guessed ? `The file does not hold the first letter of this name. "${name[0]}" is a guess.` : `Up to ${NAME_MAX} characters`),
      name !== before && el('p', { class: 'was' }, `Was ${before}.`)));
}

const listSetupChanges = (s: Session) => (s.bak.charger.system ?? []).some((d) => getSystem(s.bak.bytes, d) !== getSystem(s.baseline.bytes, d));

/** The two halves of a backup, for chargers whose setup is known. */
function viewSwitch(s: Session): HTMLElement {
  const tab = (setup: boolean, id: string, label: string, flag?: Child) =>
    el('button', { type: 'button', id, 'aria-current': !s.live && !!s.setup === setup ? 'page' : undefined, onclick: () => { s.setup = setup; s.live = false; render(); byId(id).focus(); } }, label, flag);
  return el('nav', { class: 'views', 'aria-label': 'Sections' },
    tab(false, 'memories-tab', 'Battery memories'),
    tab(true, 'setup', 'Charger setup',
      [...s.invalid.keys()].some((k) => k.startsWith('setup:')) ? el('b', { class: 'bad' }, 'needs fixing') : listSetupChanges(s) && el('b', { class: 'edited' }, 'edited')),
    s.usb && connection && el('button', { type: 'button', id: 'live-tab', 'aria-current': s.live ? 'page' : undefined, onclick: () => { s.live = true; render(); byId('live-tab').focus(); } }, 'Live'));
}

function setupRow(s: Session, d: SystemField, unused = false, label: Child | Child[] = d.label): HTMLElement {
  const id = `s-${d.key}`;
  const stateKey = `setup:${d.key}`;
  const value = getSystem(s.bak.bytes, d);
  const before = getSystem(s.baseline.bytes, d);
  const rejected = s.invalid.get(stateKey);
  // A rejected entry stays editable, so that it can be corrected.
  const locked = s.readOnly || !d.writable || (unused && rejected === undefined);
  const range = `${d.min} to ${d.max}${d.unit ? ` ${d.unit}` : ''}${d.zeroMeans ? `, or 0 for ${d.zeroMeans}` : ''}`;
  const restore = () => restoreBytes(s, d.offset, systemSize(d));
  const store = (v: number, text: string) => {
    if (v === before) { s.invalid.delete(stateKey); restore(); }
    else if (systemProblem(d, v)) s.invalid.set(stateKey, text);
    else { s.invalid.delete(stateKey); setSystem(s.bak, d.key, v); }
    refreshKeepingFocus(id);
  };
  const hint = !d.writable ? 'Can be viewed but not changed here yet.' : unused ? 'Used only when regenerative is on.' : d.options || (d.slider && value >= d.min && value <= d.max) ? '' : range;
  let control: HTMLElement;
  if (d.options?.[0]?.label === 'Off' && value <= 1) {
    control = el('input', { id, type: 'checkbox', checked: value === 1, disabled: locked, 'aria-describedby': `${id}-hint`, onchange: (e: Event) => store((e.target as HTMLInputElement).checked ? 1 : 0, '') });
  } else if (d.options) {
    control = el('select', { id, disabled: locked, 'aria-describedby': `${id}-hint`, onchange: (e: Event) => store(Number((e.target as HTMLSelectElement).value), '') },
      !d.options.some((o) => o.value === value) && el('option', { value, disabled: true }, String(value)),
      ...d.options.map((o) => el('option', { value: o.value, disabled: o.value > d.max }, o.label + (o.value > d.max ? ' (not verified)' : ''))));
    (control as HTMLSelectElement).value = String(value);
  } else if (d.slider && value >= d.min && value <= d.max) {
    const now = el('output', { for: id }, String(value));
    control = el('span', { class: 'slider' },
      el('input', { id, type: 'range', min: d.min, max: d.max, step: 1, value, disabled: locked, 'aria-describedby': `${id}-hint`,
        oninput: (e: Event) => { now.textContent = (e.target as HTMLInputElement).value; },
        onchange: (e: Event) => store(Number((e.target as HTMLInputElement).value), '') }),
      now);
  } else {
    const shown = rejected ?? value.toFixed(d.decimals);
    control = el('span', { class: 'number' },
      el('input', {
        id, type: 'text', inputmode: 'decimal', autocomplete: 'off', disabled: locked, value: shown, 'data-shown': shown,
        'aria-describedby': `${id}-hint`, 'aria-invalid': rejected !== undefined ? 'true' : undefined,
        onchange: (e: Event) => {
          const text = (e.target as HTMLInputElement).value.trim();
          const n = d.zeroMeans && text.toLowerCase() === d.zeroMeans.toLowerCase() ? 0 : text === '' ? NaN : Number(text.replace(',', '.'));
          // Round to what the file can hold, so the value shown is the value saved.
          store(Number.isFinite(n) ? Math.round(n / d.scale) * d.scale : NaN, text);
        },
      }),
      d.unit && el('span', { class: 'unit' }, d.unit));
  }
  const changed = value !== before;
  return el('div', { class: `row${changed ? ' changed' : ''}${locked ? ' locked' : ''}` },
    el('label', { for: id }, ...[label].flat()),
    el('div', { class: 'control' }, control,
      value === 0 && d.zeroMeans && rejected === undefined && el('span', { class: 'zero' }, d.zeroMeans),
      el('p', { id: `${id}-hint`, class: rejected !== undefined ? 'hint bad' : 'hint' }, rejected !== undefined ? `Enter ${range}.` : hint),
      changed && el('p', { class: 'was' }, `Was ${formatSystem(d, before)}. `,
        el('button', { type: 'button', id: `${id}-undo`, class: 'link', 'aria-label': `Undo change to ${d.label}`, onclick: () => {
          s.invalid.delete(stateKey);
          restore();
          refreshKeepingFocus(id);
        } }, 'Undo'))));
}

/** The four input sources share one panel: pick one, and see its limits. */
function inputSources(s: Session): HTMLElement {
  const fields = s.bak.charger.system!;
  const source = s.source ?? 1;
  const of = (n: number) => fields.filter((d) => d.key.startsWith(`input${n}_`));
  const value = (bak: Bak, key: string) => { const d = fields.find((f) => f.key === key)!; return formatSystem(d, getSystem(bak.bytes, d)); };
  const pick = (n: number) => {
    const bad = of(n).some((d) => s.invalid.has(`setup:${d.key}`));
    const edited = of(n).some((d) => getSystem(s.bak.bytes, d) !== getSystem(s.baseline.bytes, d));
    return el('button', { type: 'button', id: `source-${n}`, 'aria-pressed': String(n === source), onclick: () => { s.source = n; render(); byId(`source-${n}`).focus(); } },
      el('span', { class: 'what' }, `Source ${n}`, bad ? el('b', { class: 'bad' }, 'needs fixing') : edited && el('b', { class: 'edited' }, 'edited')),
      el('span', { class: 'meta' }, `${value(s.bak, `input${n}_low_voltage_V`)}, ${value(s.bak, `input${n}_current_A`)}`),
      el('span', { class: 'meta' }, value(s.bak, `input${n}_regen`) === 'On' ? 'Regenerative on' : 'Regenerative off'));
  };
  const on = value(s.bak, `input${source}_regen`) === 'On';
  return el('fieldset', { class: 'group' },
    el('legend', {}, 'Input limit'),
    el('div', { class: 'sources', role: 'group', 'aria-label': 'Input source' }, ...[1, 2, 3, 4].map(pick)),
    // As on the charger, the regeneration limits are greyed out while it is off. Their values stay in the file.
    ...of(source).map((d) => setupRow(s, d, !on && d.key.includes('_regen_'))));
}

/** The two output channels side by side, then the settings they share. */
function outputPower(s: Session, fields: readonly SystemField[]): HTMLElement {
  const channel = (n: number) => el('div', { class: 'channel', role: 'group', 'aria-labelledby': `channel-${n}` },
    el('h2', { id: `channel-${n}` }, `CH-${n}`),
    ...fields.filter((d) => d.key.startsWith(`ch${n}_`)).map((d) => {
      // The card names the channel on screen; a screen reader still hears it with each box.
      const text = d.label.replace(`CH-${n} `, '');
      return setupRow(s, d, false, [el('span', { class: 'visually-hidden' }, `CH-${n} `), text[0]!.toUpperCase() + text.slice(1)]);
    }));
  return el('fieldset', { class: 'group' },
    el('legend', {}, 'Output power'),
    el('div', { class: 'channels' }, channel(1), channel(2)),
    ...fields.filter((d) => !/^ch\d_/.test(d.key)).map((d) => setupRow(s, d)));
}

function setupEditor(s: Session): HTMLElement {
  const fields = s.bak.charger.system!;
  const isInput = (d: SystemField) => d.key.startsWith('input');
  const sections = [...new Set(fields.map((d) => (isInput(d) ? 'Input limit' : d.section)))];
  return el('section', { class: 'editor', 'aria-label': 'Charger setup' },
    el('div', { class: 'title' }, el('h1', {}, 'Charger setup')),
    el('p', { class: 'hint' }, 'Settings from the System Menu, for the whole charger. Temperatures are shown in Celsius here, whichever unit the charger uses.'),
    el('div', { id: 'panel' }, ...sections.map((sec) => sec === 'Input limit' ? inputSources(s) : sec === 'Output power' ? outputPower(s, fields.filter((d) => d.section === sec)) : el('fieldset', { class: 'group' },
      el('legend', {}, sec),
      ...fields.filter((d) => d.section === sec).map((d) => setupRow(s, d))))));
}

function editor(s: Session): HTMLElement {
  const { slot } = s;
  const type = batteryType(s.bak, slot);
  const shown = FIELDS.filter((f) => appliesTo(f, type, s.bak.charger) && !FIELDS.some((o) => o.extraChoice?.key === f.key));
  const tabOf = (f: FieldDef) => fieldFor(f, type, s.bak.charger).tab;
  const tabs = TABS.filter((t) => shown.some((f) => tabOf(f) === t));
  if (!tabs.includes(s.tab)) s.tab = 'Setup'; // the memory picked has no such menu
  const tabFields = shown.filter((f) => tabOf(f) === s.tab);
  const sections = [...new Set(tabFields.map((f) => f.section ?? ''))];
  // Their charger menus have settings whose place in the file is still unknown.
  const unmapped = type === 'Pb' || (s.bak.charger.match.model !== undefined && ['NiMH', 'NiCd'].includes(type));
  const warn = cautions(s.bak, slot);
  const dirty = RECORD_CHANGED(s, slot) || slotInvalid(s, slot);
  const selectTab = (t: Tab) => { s.tab = t; render(); byId(`tab-${t}`).focus(); };
  return el('section', { class: 'editor', 'aria-label': 'Memory settings' },
    el('div', { class: 'title' },
      el('h1', {}, getDisplayName(s.bak, slot).name || '(no name)'),
      el('div', { class: 'title-actions' },
      !s.readOnly && el('button', { type: 'button', id: 'copy-memory', disabled: s.bak.recordCount >= MAX_MEMORIES, onclick: () => newMemoryDialog(s, slot) }, 'Copy'),
      !s.readOnly && !hasMemory(s.original, slot) && el('button', { type: 'button', id: 'remove-memory', onclick: () => removeMemory(s, slot) }, 'Remove new memory'),
      !s.readOnly && s.usb && hasMemory(s.original, slot) && !isBuiltIn(s.original, slot) && el('button', { type: 'button', id: 'delete-memory', onclick: () => deleteDialog(s, slot) }, 'Delete\u2026'),
      dirty && !s.readOnly && el('button', { type: 'button', id: 'undo-memory', onclick: () => {
        restoreBytes(s, recordOffset(slot), RECORD_SIZE);
        for (const k of [...s.invalid.keys()]) if (k.startsWith(`${slot}:`)) s.invalid.delete(k);
        render();
      } }, 'Undo changes to this memory')),
    ),
    warn.length > 0 && el('ul', { class: 'cautions' }, ...warn.map((w) => el('li', {}, w))),
    el('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Settings' }, ...tabs.map((t, i) => el('button', {
      type: 'button', role: 'tab', id: `tab-${t}`, 'aria-selected': String(t === s.tab), 'aria-controls': 'panel', tabindex: t === s.tab ? '0' : '-1',
      onclick: () => selectTab(t),
      onkeydown: (e: KeyboardEvent) => {
        const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
        if (step) { e.preventDefault(); selectTab(tabs[(i + step + tabs.length) % tabs.length]!); }
      },
    }, t))),
    el('div', { id: 'panel', role: 'tabpanel', 'aria-labelledby': `tab-${s.tab}` },
      unmapped && el('p', { class: 'hint' }, `Some ${type} settings on the charger are not shown, because their place in the file is not known yet.`),
      ...sections.map((sec) => el('fieldset', {},
        el('legend', { class: sec ? undefined : 'visually-hidden' }, sec || s.tab),
        s.tab === 'Setup' && !sec && nameRow(s),
        ...tabFields.filter((f) => (f.section ?? '') === sec).map((f) => fieldRow(s, f))))));
}

// ---------- moving, adding and removing memories ----------
/** For the keyboard, and for moves too long to drag comfortably. */
function moveDialog(s: Session, slot: number): void {
  const dialog = byId('dialog') as HTMLDialogElement;
  const last = s.bak.recordCount - 1;
  const position = el('input', { type: 'number', id: 'move-to', min: 0, max: last, step: 1, required: true, value: s.bak.order.indexOf(slot) });
  dialog.replaceChildren(el('form', { class: 'new-memory', onsubmit: (e: Event) => {
    e.preventDefault(); // the browser has already checked that it is a whole number in range
    dialog.close();
    moveInOrder(s.bak, slot, Number(position.value));
    render();
    // Bring the row into view by scrolling the list only, so that the page stays where it is.
    const list = document.querySelector('.memories')!;
    const row = list.querySelector('.selected')!.getBoundingClientRect();
    const box = list.getBoundingClientRect();
    list.scrollTop += Math.min(0, row.top - box.top) + Math.max(0, row.bottom - box.bottom);
    byId('move-memory').focus({ preventScroll: true });
  } },
    el('h2', { id: 'dialog-title' }, `Move ${getDisplayName(s.bak, slot).name || '(no name)'}`),
    el('label', { for: 'move-to' }, `New position (0 to ${last})`), position,
    el('div', { class: 'buttons' }, el('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'), el('button', { type: 'submit', class: 'primary' }, 'Move'))));
  dialog.showModal();
  position.select();
}

function newMemoryDialog(s: Session, from: number): void {
  const dialog = byId('dialog') as HTMLDialogElement;
  const records = new Map(listRecords(s.bak).map((r) => [r.slot, r]));
  const suggest = (slot: number) => {
    const r = records.get(slot)!;
    return (r.builtIn ? `New ${r.name}` : `${r.name} copy`).slice(0, NAME_MAX);
  };
  const option = (slot: number) => el('option', { value: slot }, `${records.get(slot)!.name} (${batteryType(s.bak, slot)})`);
  const group = (label: string, builtIn: boolean) => {
    const slots = s.bak.order.filter((x) => records.get(x)!.builtIn === builtIn);
    return slots.length > 0 && el('optgroup', { label }, ...slots.map(option));
  };
  const name = el('input', { type: 'text', id: 'new-name', maxlength: NAME_MAX, spellcheck: 'false', autocomplete: 'off', value: suggest(from) });
  let typed = false;
  name.addEventListener('input', () => { typed = true; });
  const source = el('select', { id: 'new-source', onchange: () => { if (!typed) name.value = suggest(Number(source.value)); } },
    group('Default templates (built-in)', true), group('Your memories', false));
  source.value = String(from);
  const problem = el('p', { class: 'hint bad', role: 'alert' });
  dialog.replaceChildren(el('form', { class: 'new-memory', onsubmit: (e: Event) => {
    e.preventDefault();
    const src = Number(source.value);
    try {
      const taken = s.lastWrite?.filter((w) => w.kind === 'delete').map((w) => w.slot); // "Undo last write" needs that slot
      const slot = addMemory(s.bak, src, name.value, taken);
      addMemory(s.baseline, src, name.value, taken);
      s.baseline.bytes.set(s.bak.bytes.subarray(recordOffset(slot), recordOffset(slot) + RECORD_SIZE), recordOffset(slot));
      s.slot = slot;
      s.tab = 'Setup';
      s.setup = false;
      dialog.close();
      render();
      document.querySelector<HTMLElement>('.selected .pick')?.focus();
    } catch {
      problem.textContent = `Enter 1 to ${NAME_MAX} plain characters, without accents or symbols outside ASCII.`;
    }
  } },
    el('h2', { id: 'dialog-title' }, 'New memory'),
    el('label', { for: 'new-source' }, 'Start from'), source,
    el('p', { class: 'hint' }, 'All settings are copied. Built-in templates hold what your charger has stored in them.'),
    el('label', { for: 'new-name' }, 'Name'), name, problem,
    el('div', { class: 'buttons' }, el('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'), el('button', { type: 'submit', class: 'primary' }, 'Add memory'))));
  dialog.showModal();
  name.select();
}

function removeMemory(s: Session, slot: number): void {
  if (!confirm(`Remove the new memory "${getDisplayName(s.bak, slot).name}"?`)) return;
  removeAddedMemory(s.bak, s.original, slot);
  const moved = removeAddedMemory(s.baseline, s.original, slot);
  // Later new memories moved to another slot, so their pending invalid values move with them.
  s.invalid = new Map([...s.invalid].flatMap(([key, text]) => {
    const [at, field] = key.split(':') as [string, string];
    const n = Number(at);
    if (at === 'setup') return [[key, text] as [string, string]];
    return n === slot ? [] : [[`${moved.get(n) ?? n}:${field}`, text] as [string, string]];
  }));
  s.slot = s.bak.order[0]!;
  render();
}

// ---------- JSON export and import ----------
function message(title: string, text: string): void {
  const dialog = byId('dialog') as HTMLDialogElement;
  dialog.replaceChildren(el('h2', { id: 'dialog-title' }, title), el('p', {}, text),
    el('div', { class: 'buttons' }, el('button', { type: 'button', class: 'primary', onclick: () => dialog.close() }, 'OK')));
  dialog.showModal();
}

/** The values as they are on screen now, including unsaved edits. Does not count as saving the .bak. */
function exportDialog(s: Session): void {
  const dialog = byId('dialog') as HTMLDialogElement;
  const raw = el('input', { type: 'checkbox', id: 'export-raw' });
  dialog.replaceChildren(el('form', { onsubmit: (e: Event) => {
    e.preventDefault();
    dialog.close();
    saveFile(exportJson(s.bak, { appVersion: __APP_VERSION__, raw: raw.checked }), 'application/json', `${baseName(s)}.json`);
  } },
    el('h2', { id: 'dialog-title' }, 'Export JSON'),
    el('p', {}, 'All memories with their settings, the charger setup where it is known, the charger model and the editor version.'),
    el('label', { class: 'ack' }, raw, ' Include raw record bytes (hex)'),
    el('p', { class: 'hint' }, 'For reference and troubleshooting. Import ignores them.'),
    el('div', { class: 'buttons' }, el('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'), el('button', { type: 'submit', class: 'primary' }, 'Export'))));
  dialog.showModal();
}

/** Applies an export to the open file, all of it or nothing, then shows every change for review. */
async function importJson(s: Session, file: File): Promise<void> {
  let draft: Bak;
  let changed: ReturnType<typeof applyJson> = [];
  try {
    if (file.size > 1_000_000) throw new Error('This file is too large to be an export of this editor.');
    const text = await file.text();
    if (session !== s) return; // the file was closed meanwhile
    draft = parseBak(s.bak.bytes, s.bak.charger); // copied after reading, so no edit made meanwhile is lost
    changed = applyJson(draft, text);
  } catch (e) {
    message('JSON not imported', `${(e as Error).message}. Nothing was changed.`);
    return;
  }
  if (!changed.length) { message('Nothing to import', 'The JSON holds the same values as the open file.'); return; }
  s.bak = draft;
  // Rejected setup entries stay, unless the import brought a value of its own for that setting.
  const imported = new Set(changed.filter((c) => c.slot === null).map((c) => `setup:${c.column}`));
  s.invalid = new Map([...s.invalid].filter(([key]) => key.startsWith('setup:') && !imported.has(key)));
  render();
  reviewDialog(s);
}

// ---------- converting into another charger's backup ----------
/** Asks for a backup of the target charger, then which memories to add to it. */
function convertDialog(s: Session, to: Charger): void {
  const dialog = byId('dialog') as HTMLDialogElement;
  const body = el('div', {});
  let latest = 0; // a file that finishes reading after a later choice is dropped
  const input = el('input', { type: 'file', id: 'target', accept: '.bak,.BAK', onchange: async () => {
    const file = input.files?.[0];
    const mine = ++latest;
    body.replaceChildren();
    if (!file) return;
    try {
      if (file.size > 1_000_000) throw new Error(`This file is too large to be a ${to.name} backup`);
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (session !== s || mine !== latest) return; // the file was closed, or another one chosen
      body.replaceChildren(chooseMemories(s, to, file.name, bytes));
    } catch (e) {
      if (mine !== latest) return;
      body.replaceChildren(el('p', { class: 'hint bad', role: 'alert' }, `${(e as Error).message}. Nothing was changed.`));
    }
  } });
  dialog.replaceChildren(
    el('h2', { id: 'dialog-title' }, `Copy ${s.bak.charger.name} memories to a ${to.name}`),
    el('p', {}, `Choose a backup saved by your ${to.name}. The memories are added to a copy of it; its own memories and settings stay.`),
    ...(to.untried ? [el('p', { class: 'hint bad' }, `No file written for a ${to.name} has been restored on a charger yet.`)] : []),
    el('label', { for: 'target' }, `${to.name} backup`), input, body,
    el('div', { class: 'buttons' }, el('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel')));
  dialog.showModal();
}

function chooseMemories(s: Session, to: Charger, fileName: string, bytes: Uint8Array): HTMLElement {
  const target = parseBak(bytes);
  if (target.charger.id !== to.id) throw new Error(`This is not a ${to.name} backup`);
  const plan = planConversion(s.bak, target);
  const boxes = plan.map((c) => el('input', { type: 'checkbox', value: c.slot, checked: !c.builtIn && !c.problems.length, disabled: c.problems.length > 0 }));
  const problem = el('p', { class: 'hint bad', role: 'alert' });
  return el('form', { onsubmit: (e: Event) => {
    e.preventDefault();
    if (hasUnsaved() && !confirm(`Discard your unsaved changes and open the ${to.name} file?`)) return;
    try {
      const bak = convert(s.bak, target, boxes.filter((b) => b.checked).map((b) => Number(b.value)));
      openRequest++;
      session = {
        fileName, original: target, bak, baseline: parseBak(bak.bytes), readOnly: false,
        slot: bak.order[target.recordCount]!, tab: 'Setup', invalid: new Map(), saved: Uint8Array.from(bytes),
      };
      (byId('dialog') as HTMLDialogElement).close();
      notice(`These are your ${to.name} memories with ${bak.recordCount - target.recordCount} added from the other charger. Check them, then use Review and save.${to.untried ? ` No file written for a ${to.name} has been restored on a charger yet.` : ''}`);
      render();
    } catch (err) { problem.textContent = (err as Error).message; }
  } },
    el('div', { class: 'scroll' }, el('ul', { class: 'pick-list' }, ...plan.map((c, i) => el('li', {},
      el('label', {}, boxes[i]!, ` ${c.name} (${c.type}${c.builtIn ? ', built-in' : ''})`),
      ...(c.problems.length ? c.problems : c.notes).map((t) => el('p', { class: c.problems.length ? 'hint bad' : 'hint' }, t)))))),
    problem,
    el('div', { class: 'buttons' }, el('button', { type: 'submit', class: 'primary' }, `Add to the ${to.name} backup`)));
}

// ---------- review and download ----------
function reviewDialog(s: Session): void {
  const dialog = byId('dialog') as HTMLDialogElement;
  const changes = listChanges(s.original, s.bak, s.baseline);
  const close = () => dialog.close();
  if (s.invalid.size) {
    const where = [...new Set([...s.invalid.keys()].map((k) => k.split(':')[0]!))];
    dialog.replaceChildren(el('h2', { id: 'dialog-title' }, 'Some values need fixing'),
      el('p', {}, `Correct the values marked in red first: ${where.map((x) => (x === 'setup' ? 'Charger setup' : getDisplayName(s.bak, Number(x)).name)).join(', ')}.`),
      el('div', { class: 'buttons' }, el('button', { type: 'button', class: 'primary', onclick: () => {
        close();
        const [at, k] = [...s.invalid.keys()][0]!.split(':') as [string, string];
        s.setup = at === 'setup';
        const input = s.setup && /^input(\d)_/.exec(k);
        if (input) s.source = Number(input[1]);
        if (!s.setup) { s.slot = Number(at); const f = FIELD_BY_KEY.get(k); s.tab = f ? fieldFor(f, batteryType(s.bak, s.slot), s.bak.charger).tab : 'Setup'; }
        render();
        byId(`${s.setup ? 's' : 'f'}-${k}`).focus();
      } }, 'Show me')));
    dialog.showModal();
    return;
  }
  const slots = [...new Set(changes.map((c) => c.slot).filter((x): x is number => x !== null))];
  const retyped = slots.some((x) => hasMemory(s.original, x) ? batteryType(s.original, x) !== batteryType(s.bak, x) : batteryType(s.baseline, x) !== batteryType(s.bak, x));
  const added = s.bak.recordCount > s.original.recordCount;
  const warn = slots.flatMap((x) => cautions(s.bak, x).map((w) => `${getDisplayName(s.bak, x).name}: ${w}`));
  if (changes.some((c) => c.memory === 'Charger setup' && c.slot === null)) warn.unshift(s.usb
    ? 'Writing the charger setup over USB has had little testing. Afterwards, check the System Menu before you connect a battery.'
    : 'Changed charger setup values have not been tried on a charger yet. After restoring, check them in the System Menu before you connect power or a battery.');
  const order = s.bak.order.filter((x) => hasMemory(s.original, x)); // without the new memories
  const moved = String(order) !== String(s.original.order);
  if (s.usb && moved) warn.unshift('After moving memories, check the whole memory list on the charger.');
  if (retyped) warn.unshift('A changed battery type has not been tried on a charger yet. Afterwards, check that memory\u2019s type, cells, voltages and currents on the charger.');
  const check = el('input', { type: 'checkbox', id: 'ack', onchange: () => { save.disabled = !check.checked; } });
  const backup = backupOffer(s);
  const save = s.usb
    ? el('button', { type: 'button', class: 'primary', id: 'write', disabled: true, onclick: () => {
      backup.take();
      const writes = slots.map((slot): MemoryWrite => {
        const after = memoryBytes(s.bak, slot);
        const known = { slot, name: getDisplayName(s.bak, slot).name, after };
        return hasMemory(s.original, slot) ? { ...known, kind: 'edit', before: memoryBytes(s.original, slot) } : { ...known, kind: 'add', before: after };
      });
      const [before, after] = [setupBytes(s.original), setupBytes(s.bak)];
      const setup: MemoryWrite[] = sameBytes(before, after) ? [] : [{ kind: 'setup', slot: SETUP_SLOT, name: 'Charger setup', before, after }];
      const empty = new Uint8Array(0);
      const move: MemoryWrite[] = moved ? [{ kind: 'order', slot: ORDER_SLOT, name: 'List order', before: empty, after: empty, order, previous: s.original.order }] : [];
      // The order comes before the new memories, which are then added to the list as it is on screen.
      void writeMemories(s, [...writes.filter((w) => w.kind === 'edit'), ...move, ...writes.filter((w) => w.kind === 'add'), ...setup]);
    } }, 'Write to charger')
    : el('button', { type: 'button', class: 'primary', disabled: true, onclick: () => { if (download(s)) close(); } }, 'Download new .bak');
  dialog.replaceChildren(
    el('h2', { id: 'dialog-title' }, changes.length === 1 ? '1 change' : `${changes.length} changes`),
    el('div', { class: 'scroll' }, el('table', {},
      el('thead', {}, el('tr', {}, ...['Memory', 'Setting', 'Before', 'After'].map((h) => el('th', { scope: 'col' }, h)))),
      el('tbody', {}, ...changes.map((c) => el('tr', {}, ...[c.memory, c.label, c.from, c.to].map((t) => el('td', {}, t))))))),
    ...(warn.length || added || s.bak.charger.untried ? [el('ul', { class: 'cautions' },
      s.bak.charger.untried && el('li', {}, `No edited ${s.bak.charger.name} file has been restored on a charger yet.`),
      added && el('li', {}, `${s.bak.charger.untried ? 'Adding memories has not been tested on this charger yet. ' : ''}${s.usb ? 'Afterwards' : 'After restoring'}, check the whole memory list.`),
      ...warn.map((w) => el('li', {}, w)))] : []),
    ...backup.row,
    el('label', { class: 'ack', for: 'ack' }, check, el('span', {}, s.usb
      ? 'No battery is connected, and I will check these values on the charger before I connect one.'
      : 'I will keep my original backup, and check these values on the charger before I connect a battery.')),
    el('div', { class: 'buttons' }, el('button', { type: 'button', onclick: close }, 'Keep editing'), save));
  dialog.showModal();
}

// ---------- writing to the charger ----------
const memoryBytes = (bak: Bak, slot: number) => bak.bytes.slice(recordOffset(slot), recordOffset(slot) + MEMORY_BYTES);
const setupBytes = (bak: Bak) => bak.bytes.slice(SYSTEM_OFFSET, SYSTEM_OFFSET + SYSTEM_BYTES);

function saveUsbBackup(s: Session): void {
  const now = new Date().toISOString();
  saveFile(exportSnapshot(s.usb!, __APP_VERSION__, now), 'application/json', `${modelOf(s.usb!)}-usb-backup-${now.slice(0, 19).replace(/:/g, '-')}.json`);
}

/** The offer of a backup, made once per connection. `take` runs when the person goes ahead. */
function backupOffer(s: Session): { row: HTMLElement[]; take: () => void } {
  if (!s.usb || s.backupOffered) return { row: [], take: () => {} };
  const box = el('input', { type: 'checkbox', id: 'backup-first', checked: true });
  return {
    row: [el('label', { class: 'ack', for: 'backup-first' }, box, el('span', {}, 'Save a USB backup first. Without one, the old version is lost when this page closes.'))],
    take: () => { s.backupOffered = true; if (box.checked) saveUsbBackup(s); },
  };
}

/** Sends one write to the charger and then records what it holds, so that it is no longer listed as a change. */
async function send(s: Session, charger: UsbCharger, w: MemoryWrite, undoing: boolean): Promise<void> {
  const usb = s.usb!;
  const list = usb.order;
  const at = recordOffset(w.slot);
  if (w.kind === 'setup') {
    await charger.writeSystem(w.before, w.after, undoing);
    usb.system = Uint8Array.from(w.after);
    s.original = snapshotToBak(usb);
    s.saved = Uint8Array.from(s.original.bytes);
    for (const b of undoing ? [s.baseline, s.bak] : [s.baseline]) b.bytes.set(w.after, SYSTEM_OFFSET);
    return;
  }
  if (w.kind === 'order') {
    const next = listWith(list, w.order!);
    await charger.writeOrder(list, next);
    usb.order = next;
    s.original = snapshotToBak(usb);
    s.saved = Uint8Array.from(s.original.bytes);
    if (undoing) reorder(s.bak, w.order!);
    return;
  }
  if (w.kind === 'edit') await charger.writeMemory(w.slot, w.before, w.after);
  else if (w.kind === 'add') {
    // A new memory is listed where it is on screen, next to the ones the charger has by now.
    w.order ??= s.bak.order.filter((x) => x === w.slot || hasMemory(s.original, x));
    const next = listWith(list, w.order);
    await charger.addMemory(list, next, w.after);
    usb.order = next;
  } else {
    w.order ??= [...s.original.order];
    const next = listWith(list, s.original.order.filter((x) => x !== w.slot));
    await charger.deleteMemory(list, next, w.before);
    usb.order = next;
  }
  usb.memories[w.slot] = w.kind === 'delete' ? null : Uint8Array.from(w.after);
  while (usb.memories.at(-1) === null) usb.memories.pop();
  s.original = snapshotToBak(usb);
  s.saved = Uint8Array.from(s.original.bytes);
  if (w.kind === 'delete') {
    const pos = s.bak.order.indexOf(w.slot);
    for (const b of [s.bak, s.baseline]) { deleteMemory(b, w.slot); b.bytes.fill(0xff, at, at + RECORD_SIZE); } // like `original`
    if (s.slot === w.slot) s.slot = s.bak.order[Math.min(pos, s.bak.recordCount - 1)]!;
  } else if (!hasMemory(s.bak, w.slot)) { // a delete that is undone: back after the memory it followed
    const before = w.order!.slice(0, w.order!.indexOf(w.slot)).filter((x) => hasMemory(s.bak, x)).at(-1);
    const pos = before === undefined ? 0 : s.bak.order.indexOf(before) + 1;
    const record = s.original.bytes.slice(at, at + RECORD_SIZE);
    for (const b of [s.bak, s.baseline]) insertMemory(b, w.slot, record, pos);
    s.slot = w.slot;
  } else {
    s.baseline.bytes.set(w.after, at);
    if (undoing) s.bak.bytes.set(w.after, at);
  }
}

/** Puts the memories of `order` in that order, in the places they hold now. Any other memory stays where it is. */
function reorder(bak: Bak, order: readonly number[]): void {
  const next = [...order];
  bak.order.map((x) => (order.includes(x) ? next.shift()! : x)).forEach((slot, pos) => moveInOrder(bak, slot, pos));
}

function deleteDialog(s: Session, slot: number): void {
  const dialog = byId('dialog') as HTMLDialogElement;
  const { name } = getDisplayName(s.original, slot);
  const memory = memoryBytes(s.original, slot);
  const backup = backupOffer(s);
  const changed = RECORD_CHANGED(s, slot) || slotInvalid(s, slot);
  dialog.replaceChildren(el('h2', { id: 'dialog-title' }, `Delete "${name}" from the charger?`),
    el('p', {}, `${batteryType(s.original, slot)} memory at position ${String(s.original.order.indexOf(slot)).padStart(2, '0')}. "Undo last write" can bring it back while this page stays open.`),
    ...(changed ? [el('p', { class: 'hint bad' }, 'Your unwritten changes to it will be lost.')] : []),
    ...backup.row,
    el('div', { class: 'buttons' }, el('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'),
      el('button', { type: 'button', class: 'primary', id: 'delete-now', onclick: () => {
        backup.take();
        forgetInvalid(s, [slot]);
        void writeMemories(s, [{ kind: 'delete', slot, name, before: memory, after: memory }]);
      } }, 'Delete')));
  dialog.showModal();
}

function forgetInvalid(s: Session, slots: number[]): void {
  for (const k of [...s.invalid.keys()]) if (slots.some((x) => k.startsWith(`${x === SETUP_SLOT ? 'setup' : x}:`))) s.invalid.delete(k);
}

/** Writes the memories one by one, in the open dialog. Stops at the first that does not end well. */
async function writeMemories(s: Session, writes: MemoryWrite[], undoing = false): Promise<void> {
  const dialog = byId('dialog') as HTMLDialogElement;
  const name = (w: MemoryWrite) => w.name || '(no name)';
  const deleting = !undoing && writes.every((w) => w.kind === 'delete');
  const listOnly = writes.every((w) => w.kind === 'order');
  const status = el('p', { role: 'status' }, 'Starting\u2026');
  const show = (title: string, body: Child[], ...buttons: Child[]) => {
    dialog.replaceChildren(el('h2', { id: 'dialog-title' }, title), ...body.filter((c): c is Node | string => !!c),
      ...(buttons.length ? [el('div', { class: 'buttons' }, ...buttons)] : []));
    dialog.querySelector<HTMLElement>('.buttons button:last-child')?.focus();
  };
  const closeButton = (label: string) => el('button', { type: 'button', class: 'primary', onclick: () => dialog.close() }, label);
  const mine = connection;
  // The last look before anything is sent: only known settings, and new memories made from one that was there.
  const problem = !mine ? 'The charger is not connected.'
    : !undoing && (unexpectedChanges(s.original, s.bak).length || layoutProblems(parseBak(s.bak.bytes, s.bak.charger)).length || s.bak.recordCount < s.original.recordCount)
      ? 'A safety check found a change outside the known settings. Please report this problem.' : null;
  if (!mine || problem) { show('Nothing was written', [el('p', {}, problem)], closeButton('Close')); return; }

  const stay = (e: Event) => e.preventDefault(); // Escape must not hide a write that is going on
  dialog.addEventListener('cancel', stay);
  writing = true;
  show(undoing ? 'Putting back the old version' : deleting ? 'Deleting from the charger' : 'Writing to the charger', [status, el('p', { class: 'hint' }, 'Do not unplug the cable or use the charger.')]);
  const done: MemoryWrite[] = [];
  let failure: { at: MemoryWrite; error: Error } | null = null;
  for (const w of writes) {
    status.textContent = `${name(w)} (${done.length + 1} of ${writes.length})`;
    try {
      await send(s, mine.usb, w, undoing);
      done.push(w);
    } catch (error) {
      logUsb(`Writing stopped: ${(error as Error).message}`);
      failure = { at: w, error: error as Error };
      break;
    }
  }
  writing = false;
  dialog.removeEventListener('cancel', stay);
  if (undoing) {
    s.lastWrite = s.lastWrite?.filter((w) => !done.some((d) => d.slot === w.slot));
  } else if (done.length) s.lastWrite = done;
  if (connection === mine && !mine.usb.usable) disconnect();
  if (connection !== mine) lostCharger(s);
  render();

  const verified = done.length > 0 && el('p', {}, `${undoing ? 'Put back' : deleting ? 'Deleted, and the list' : 'Written'} ${deleting ? 'was' : 'and'} read back without a difference: ${done.map(name).join(', ')}.`);
  if (!failure) {
    show(undoing ? 'The old version is back' : deleting ? 'Deleted from the charger' : 'Written to the charger',
      [verified, el('p', {}, deleting || listOnly ? 'Check the list on the charger.' : done.some((w) => w.kind === 'setup') ? 'Check the values and the System Menu on the charger before you connect a battery.' : 'Check the values on the charger before you connect a battery.')], closeButton('Done'));
    return;
  }
  const { at, error } = failure;
  const found = error instanceof WriteError ? error.found : null;
  const outcome = at.kind === 'setup' ? (!(error instanceof WriteError) ? 'The charger setup was not written.'
    : !error.maybeChanged ? 'The charger still has its old setup.'
      : 'The charger setup may be wrong. Do not connect a battery until you have checked the whole System Menu on the charger.')
    : at.kind === 'order' ? (error instanceof WriteError && error.maybeChanged
      ? 'The memory list may be damaged. Do not use the charger until you have checked every memory in its list.'
      : 'The order was not changed.')
    : at.kind !== 'edit' ? (error instanceof WriteError && error.maybeChanged
    ? 'The memory list may be damaged. Do not use the charger until you have checked every memory in its list.'
    : `${name(at)} was not ${at.kind === 'delete' ? 'deleted' : 'added'}, and the list is as before.`)
    : !(error instanceof WriteError) ? `${name(at)} was not written.`
    : !error.maybeChanged ? `${name(at)} still has its old version on the charger.`
      : `${name(at)} may be damaged on the charger. Do not use it until you have checked it there.`;
  const old = undoing ? at.after : at.before;
  show('The write was stopped', [verified, el('p', { class: 'hint bad', role: 'alert' }, `${error.message}. ${outcome}`)],
    closeButton('Close'),
    found && at.kind === 'edit' && connection === mine && el('button', { type: 'button', class: 'primary', onclick: () => {
      void writeMemories(s, [{ ...at, before: found, after: old }], true);
    } }, 'Put the old version back'));
}

function undoWriteDialog(s: Session): void {
  const writes = s.lastWrite;
  if (!writes?.length) return;
  const dialog = byId('dialog') as HTMLDialogElement;
  const names = (kind: MemoryWrite['kind']) => writes.filter((w) => w.kind === kind).map((w) => w.name).join(', ');
  const changedSince = (w: MemoryWrite) => (w.kind === 'setup'
    ? listSetupChanges(s) || [...s.invalid.keys()].some((k) => k.startsWith('setup:'))
    : w.kind === 'order' ? String(s.bak.order.filter((x) => w.order!.includes(x))) !== String(s.original.order.filter((x) => w.order!.includes(x)))
    : RECORD_CHANGED(s, w.slot) || slotInvalid(s, w.slot));
  const edited = writes.some((w) => w.kind !== 'delete') && writes.some(changedSince);
  dialog.replaceChildren(el('h2', { id: 'dialog-title' }, 'Undo last write'),
    ...(names('edit') ? [el('p', {}, `This writes the previous version back to the charger: ${names('edit')}.`)] : []),
    ...(names('add') ? [el('p', {}, `This removes the new memory from the charger: ${names('add')}.`)] : []),
    ...(names('delete') ? [el('p', {}, `This puts the deleted memory back on the charger: ${names('delete')}.`)] : []),
    ...(names('order') ? [el('p', {}, 'This puts the list back in its old order.')] : []),
    ...(names('setup') ? [el('p', {}, 'This writes the previous charger setup back to the charger.')] : []),
    ...(edited ? [el('p', { class: 'hint bad' }, 'You have changed this again since. Those unwritten changes will be lost.')] : []),
    el('div', { class: 'buttons' }, el('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'),
      el('button', { type: 'button', class: 'primary', id: 'undo-now', onclick: () => {
        forgetInvalid(s, writes.map((w) => w.slot));
        const opposite = { edit: 'edit', add: 'delete', delete: 'add', order: 'order', setup: 'setup' } as const;
        void writeMemories(s, [...writes].reverse().map((w) => ({ ...w, kind: opposite[w.kind], before: w.after, after: w.before, ...(w.kind === 'order' && { order: w.previous!, previous: w.order! }) })), true); // the last one added goes first
      } }, 'Put back')));
  dialog.showModal();
}

const baseName = (s: Session) => s.fileName.replace(/\.bak$/i, '');

function saveFile(data: BlobPart, type: string, name: string): void {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = el('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function download(s: Session): boolean {
  if (s.fromDefaults || s.usb) return false;
  const stray = unexpectedChanges(s.original, s.bak);
  if (stray.length || layoutProblems(parseBak(s.bak.bytes)).length) {
    byId('dialog').append(el('p', { class: 'hint bad', role: 'alert' }, 'The file was not saved: a safety check found a change outside the known settings. Please report this problem.'));
    return false;
  }
  saveFile(Uint8Array.from(s.bak.bytes), 'application/octet-stream', `${baseName(s)}-edited.bak`);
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
document.addEventListener('pointercancel', () => { pointerDown = false; runRefresh(); }, true);
document.addEventListener('drop', () => { pointerDown = false; runRefresh(); }, true);

/** Re-render after an edit, once Tab or a click has moved the focus, then put the focus back. */
function refreshKeepingFocus(fallbackId: string): void {
  refresh = () => {
    if (reordering) return; // the release at the end of the drag runs it
    const active = document.activeElement as HTMLElement | null;
    const id = active && active !== document.body ? active.id : fallbackId;
    render();
    if (id) document.getElementById(id)?.focus();
  };
  runRefresh();
}

/** The model of the open file or connected charger, if it is one of our own list. */
function shownModel(): Charger | undefined {
  const s = session;
  if (!s) return CHARGERS.find((c) => c.name === connection?.watching?.model);
  if (s.usb) return CHARGERS.find((c) => c.name === modelOf(s.usb!));
  return isKnownCharger(s.bak) || s.bak.charger.match.model !== undefined ? s.bak.charger : undefined;
}

// Each view of each model has its own address, such as #dx12/memories, and visits are counted by it. Entries are
// replaced, not added, so Back leaves the page as before, past the same "unsaved changes" prompt.
function showAddress(): void {
  const s = session;
  const view: View | null = s ? (s.live ? 'live' : s.setup && s.bak.charger.system ? 'setup' : 'memories') : connection?.watching ? 'live' : null;
  const name = view ? viewName(view, shownModel()) : '';
  const hash = name && `#${name}`;
  if (location.hash !== hash) history.replaceState(history.state, '', `${location.pathname}${location.search}${hash}`);
  countView(`/${name}`);
}

/** An address typed or picked in the browser. One that cannot be shown now is put back by render(). */
function openAddress(): void {
  const s = session;
  // The view is the last part. A model in front that is not the open one is put right by render().
  const want = location.hash.slice(1).split('/').pop();
  if (s && want === 'live' && s.usb && connection) s.live = true;
  else if (s && (want === 'memories' || (want === 'setup' && s.bak.charger.system))) {
    s.live = false;
    s.setup = want === 'setup';
  } else return showAddress(); // nothing to switch to, so the page is left as it is
  render();
}

function render(): void {
  refresh = null; // this render covers it
  const s = session;
  const app = byId('app');
  const scroll = document.querySelector('.memories')?.scrollTop ?? 0;
  byId('actions').hidden = !s;
  byId('close').textContent = connection ? 'Disconnect' : 'Close file';
  if (!s) byId('review').hidden = true;
  byId('filename').textContent = s ? s.fileName : '';
  const device = byId('device');
  device.hidden = !s;
  const serial = s && !s.usb ? serialNumber(s.bak.bytes) : null; // over USB it is not kept
  byId('serial').hidden = !serial;
  byId('serial').textContent = serial ? `S/N ${serial}` : '';
  if (s) {
    const known = isKnownCharger(s.bak);
    const named = s.bak.charger.match.model !== undefined; // the file says which model it is
    device.textContent = s.usb ? modelOf(s.usb) : known || named ? s.bak.charger.name : 'Unrecognized charger';
    device.className = known || named || s.usb ? 'badge' : 'badge unknown';
    device.title = s.usb ? 'Named by the charger over USB' : named ? 'Named in the file' : known ? 'Recognized from the file header' : 'This file header is not a known charger, so it opens view only';
    // Memories of a recognised file can be copied into a backup of any other charger that has a profile.
    const into = known || named ? CHARGERS.filter((c) => c.id !== s.bak.charger.id) : [];
    byId('convert').replaceChildren(el('option', { value: '' }, 'Convert to\u2026'),
      ...into.map((c) => el('option', { value: c.id }, c.name)));
  }
  if (!s) {
    app.className = '';
    app.replaceChildren(connection?.watching ? watchView(connection.watching) : startScreen());
    const runs = savedRuns();
    if (runs) app.prepend(runs);
    showAddress();
    return;
  }
  app.className = 'workspace';
  const setup = !!s.setup && !!s.bak.charger.system;
  const runs = savedRuns();
  app.replaceChildren(...(runs ? [runs] : []), ...(s.bak.charger.system ? [viewSwitch(s)] : []), ...(s.live ? [liveView()] : setup ? [setupEditor(s)] : [memoryList(s), editor(s)]));
  const list = document.querySelector('.memories');
  if (list) list.scrollTop = scroll;
  const tabs = document.querySelector<HTMLElement>('.tabs');
  if (tabs) {
    const tab = byId(`tab-${s.tab}`);
    tabs.scrollLeft = tab.offsetLeft - tabs.offsetLeft - (tabs.clientWidth - tab.offsetWidth) / 2; // keep it visible on phones
  }
  updateReviewButton(s);
  showAddress();
}

function updateReviewButton(s: Session): void {
  (byId('import-json') as HTMLButtonElement).disabled = s.readOnly || !!s.usb;
  const n = listChanges(s.original, s.bak, s.baseline).length;
  const button = byId('review') as HTMLButtonElement;
  // A USB snapshot is not a .bak: it is written to the charger, or saved in its own format.
  button.hidden = !!s.usb && s.readOnly;
  byId('undo-write').hidden = !s.lastWrite?.length || !connection;
  byId('convert').hidden = !!s.usb;
  byId('save-usb').hidden = !s.usb;
  button.disabled = s.readOnly || s.fromDefaults === true || (n === 0 && s.invalid.size === 0 && !hasDraft());
  const action = s.usb ? 'Review and write' : 'Review and save';
  button.textContent = n ? `${action} (${n})` : action;
}


setUpTheme(byId('theme') as HTMLSelectElement);
setUpMenu(byId('menu'), byId('menu-button'));
setUpUsbLog((text) => saveFile(text, 'text/plain', `usb-log-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.txt`));
byId('close').addEventListener('click', closeFile);
byId('convert').addEventListener('change', (e) => {
  const select = e.target as HTMLSelectElement;
  const to = CHARGERS.find((c) => c.id === select.value);
  if (session && to) convertDialog(session, to);
  select.value = ''; // so it can be chosen again
});
const jsonInput = byId('json-file') as HTMLInputElement;
byId('import-json').addEventListener('click', () => jsonInput.click());
jsonInput.addEventListener('change', () => {
  const f = jsonInput.files?.[0];
  jsonInput.value = ''; // so the same file can be chosen again
  if (f && session) void importJson(session, f);
});
byId('save-usb').addEventListener('click', () => {
  if (session?.usb) saveUsbBackup(session);
});
byId('undo-write').addEventListener('click', () => { if (session) undoWriteDialog(session); });
byId('export-json').addEventListener('click', () => { if (session) exportDialog(session); });
byId('review').addEventListener('click', () => {
  if (!session) return;
  if (session.invalid.size || listChanges(session.original, session.bak, session.baseline).length) reviewDialog(session);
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
  if (!f) return;
  e.preventDefault();
  if (!isJson(f)) void openFile(f);
  else if (session?.usb) notice('JSON files cannot be imported while a charger is connected yet.');
  else if (session && !session.readOnly) void importJson(session, f);
  else if (!session) void openUsbBackup(f);
  else notice('Open a .bak file first, then import the JSON into it.');
});
window.addEventListener('hashchange', openAddress);
window.addEventListener('beforeunload', (e) => { if (writing || hasUnsaved()) e.preventDefault(); });
render();
