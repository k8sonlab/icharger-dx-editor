// Visit counting with GoatCounter, by its image method: no outside script runs on a page that controls a charger.
// It is told which view was opened, the charger model of an opened backup or connected charger and, once, which site
// the visitor came from. Never anything else about a file or a charger, and nothing from the address bar.

import type { Charger } from '../src/core/chargers.ts';

const HOST = 'icharger-editor.k8sonlab.eu'; // only the published page counts, not test servers or copies
const COUNT = 'https://k8sonlab.goatcounter.com/count'; // vite.config.ts lets images load from here

export type View = 'memories' | 'setup' | 'live';

let counted: string | null = null;

/** "dx12/memories": how a view is named in the address and in the count. No model when it is not one of our own. */
export const viewName = (view: View, charger: Charger | undefined): string => (charger ? `${charger.id.toLowerCase()}/${view}` : view);

function send(query: URLSearchParams): void {
  query.set('rnd', String(Math.random()));
  new Image().src = `${COUNT}?${query}`;
}

/** Counts a view when it differs from the one counted last, so that a redraw counts nothing. */
export function countView(view: string): void {
  if (view === counted || location.hostname !== HOST) return;
  const query = new URLSearchParams({ p: view });
  if (counted === null) {
    const from = externalSite(document.referrer);
    if (from) query.set('r', from);
  }
  counted = view;
  send(query);
}

/** Counts a charger model each time its backup is opened or it connects. Only an id from our own list is sent. */
export function countModel(charger: Charger | undefined, from: 'file' | 'usb'): void {
  if (location.hostname === HOST) send(new URLSearchParams({ p: `model/${charger?.id ?? 'unknown'}/${from}`, e: 'true' }));
}

/** The other site a visitor came from, without its path. */
function externalSite(referrer: string): string | null {
  try {
    const url = new URL(referrer);
    return url.host === HOST ? null : url.origin;
  } catch {
    return null; // none
  }
}
