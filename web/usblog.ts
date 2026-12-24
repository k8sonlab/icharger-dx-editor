// A record of what went wrong on USB, to report it. Kept in this page until it is closed or cleared, also after the
// charger is gone. It holds no serial number and no memory contents, and is never sent anywhere.

declare const __APP_VERSION__: string;

const MAX = 2000;
let lines: { at: string; text: string; times: number }[] = [];
let dropped = 0;

const panel = () => document.getElementById('usb-log') as HTMLDetailsElement;
const shown = (l: (typeof lines)[number]) => `${l.at}  ${l.text}${l.times > 1 ? `  (${l.times} times)` : ''}`;

export const usbLogText = () => [
  `iCharger editor ${__APP_VERSION__}`,
  navigator.userAgent,
  ...(dropped ? [`${dropped} older lines were dropped`] : []),
  ...lines.map(shown),
].join('\n') + '\n';

function draw(): void {
  const box = panel();
  box.hidden = !lines.length;
  box.querySelector('summary')!.textContent = `USB debug log (${lines.length})`;
  if (box.open) box.querySelector('pre')!.textContent = lines.map(shown).join('\n');
}

export function logUsb(text: string): void {
  const at = new Date().toISOString().slice(11, 23);
  const last = lines.at(-1);
  if (last?.text === text) { last.times++; last.at = at; }
  else lines.push({ at, text, times: 1 });
  if (lines.length > MAX) { lines.shift(); dropped++; }
  draw();
}

export function setUpUsbLog(save: (text: string) => void): void {
  panel().addEventListener('toggle', draw);
  document.getElementById('usb-log-save')!.addEventListener('click', () => save(usbLogText()));
  document.getElementById('usb-log-clear')!.addEventListener('click', () => { lines = []; dropped = 0; draw(); });
}
