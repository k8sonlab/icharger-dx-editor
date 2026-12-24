// The browser's side of a USB connection (WebHID: Chrome, Edge and other Chromium browsers on a computer).

import { USB_PRODUCT, USB_VENDOR, type HidLink } from '../src/core/usb.ts';

// WebHID is not in TypeScript's own DOM types yet. Only what is used here.
interface HidDevice extends EventTarget {
  opened: boolean;
  collections: { outputReports?: { reportId: number }[] }[];
  open(): Promise<void>;
  close(): Promise<void>;
  sendReport(reportId: number, data: Uint8Array): Promise<void>;
}
interface Hid extends EventTarget {
  requestDevice(options: { filters: { vendorId: number; productId: number }[] }): Promise<HidDevice[]>;
}
const hid = (navigator as unknown as { hid?: Hid }).hid;

export const usbSupported = hid !== undefined;

export interface OpenLink extends HidLink { close(): Promise<void> }

/** Lets the person pick the charger. Null when they pick none. `gone` runs when it is unplugged. */
export async function openCharger(gone: () => void): Promise<OpenLink | null> {
  if (!hid) throw new Error('This browser cannot use USB chargers');
  const devices = await hid.requestDevice({ filters: [{ vendorId: USB_VENDOR, productId: USB_PRODUCT }] });
  const outputs = (d: HidDevice) => d.collections.flatMap((c) => c.outputReports ?? []);
  const device = devices.find((d) => outputs(d).length > 0) ?? devices[0];
  if (!device) return null;
  if (!device.opened) await device.open();
  const reportId = outputs(device)[0]?.reportId ?? 0;

  let reports: Uint8Array[] = [];
  let wake: (() => void) | null = null;
  const onReport = (e: Event) => {
    const { data } = e as Event & { data: DataView };
    reports.push(Uint8Array.from({ length: data.byteLength }, (_, i) => data.getUint8(i)));
    wake?.();
  };
  const onDisconnect = (e: Event) => {
    if ((e as Event & { device: HidDevice }).device !== device) return;
    hid.removeEventListener('disconnect', onDisconnect);
    gone();
  };
  device.addEventListener('inputreport', onReport);
  hid.addEventListener('disconnect', onDisconnect);

  return {
    send: (report) => device.sendReport(reportId, report),
    async receive(timeoutMs) {
      if (!reports.length) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, timeoutMs);
          wake = () => { clearTimeout(timer); resolve(); };
        });
        wake = null;
      }
      return reports.shift() ?? null;
    },
    drain() { const old = reports; reports = []; return old; },
    async close() {
      device.removeEventListener('inputreport', onReport);
      hid.removeEventListener('disconnect', onDisconnect);
      if (device.opened) await device.close();
    },
  };
}
