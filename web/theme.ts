// Light, dark, or follow the system. The choice is kept in this browser only.
const KEY = 'theme';

export function setUpTheme(select: HTMLSelectElement): void {
  const apply = (value: string) => {
    if (value === 'light' || value === 'dark') document.documentElement.dataset.theme = value;
    else delete document.documentElement.dataset.theme;
  };
  let saved: string | null = null;
  try { saved = localStorage.getItem(KEY); } catch { /* storage blocked: the choice lasts until reload */ }
  select.value = saved === 'light' || saved === 'dark' ? saved : 'auto';
  apply(select.value);
  select.addEventListener('change', () => {
    apply(select.value);
    try { localStorage.setItem(KEY, select.value); } catch { /* as above */ }
  });
}
