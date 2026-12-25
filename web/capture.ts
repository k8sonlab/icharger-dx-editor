// The page for sending in what an unknown charger answers: capture.html.

import './frame.ts'; // first, so that nothing else runs in a frame
import { captureCharger, capturedNames, type Capture } from '../src/core/capture.ts';
import { UsbCharger, firmwareText } from '../src/core/usb.ts';
import { openCharger, usbSupported } from './hid.ts';
import { setUpTheme } from './theme.ts';

declare const __APP_VERSION__: string;

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const connect = byId<HTMLButtonElement>('connect');
const status = byId('status');
let capture: Capture | null = null;

byId('version').textContent = `Version ${__APP_VERSION__}`;
connect.disabled = !usbSupported;
if (!usbSupported) status.textContent = 'This browser cannot read USB chargers. Use Chrome or Edge on a computer.';

const items = (id: string, texts: string[]) => byId(id).replaceChildren(...texts.map((text) => {
  const li = document.createElement('li');
  li.textContent = text;
  return li;
}));

function show(c: Capture): void {
  const { info } = c;
  byId('summary').textContent = info
    ? `Model ID ${info.deviceId}, firmware ${info.firmware === null ? 'not read' : firmwareText(info.firmware)}. ${c.memories.length} memories${c.memories.length ? ':' : '.'}`
    : 'The charger did not say which model it is.';
  items('names', capturedNames(c));
  items('problems', c.problems);
  byId('saved').textContent = '';
  byId('result').hidden = false;
}

async function run(): Promise<void> {
  connect.disabled = true;
  let link: Awaited<ReturnType<typeof openCharger>> = null;
  try {
    let unplugged = false;
    link = await openCharger(() => { unplugged = true; });
    if (!link) { status.textContent = 'No charger was picked. If the list was empty, check the cable and the power.'; return; }
    capture = await captureCharger(new UsbCharger(link), __APP_VERSION__, new Date().toISOString(), (text) => { status.textContent = `${text} Do not touch the charger.`; });
    show(capture);
    const nothing = !capture.info && !capture.setup && !capture.list && !capture.memories.length && !capture.channels.some(Boolean);
    status.textContent = unplugged ? 'The charger was unplugged. Plug it in and try again.'
      : nothing ? 'The charger answered nothing. Save the file and send it anyway, or unplug the cable and try again.'
      : capture.problems.length ? 'Done, but not everything could be read. Save the file and send it anyway.'
      : 'Done. Save the file and send it.';
  } catch (e) {
    status.textContent = `${(e as Error).message}.`;
  } finally {
    await link?.close().catch(() => {});
    connect.disabled = false;
  }
}

connect.addEventListener('click', () => void run());
byId('save').addEventListener('click', () => {
  if (!capture) return;
  const name = `icharger-capture-${capture.info?.deviceId ?? 'unknown'}-${capture.created.slice(0, 19).replace(/:/g, '-')}.json`;
  const url = URL.createObjectURL(new Blob([JSON.stringify(capture, null, 2) + '\n'], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  byId('saved').textContent = `Saved as ${name}, usually in your Downloads folder.`;
});
