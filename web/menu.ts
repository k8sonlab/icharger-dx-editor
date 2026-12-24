// The header menu. The popover attribute opens it and closes it on Escape or a click outside.
export function setUpMenu(menu: HTMLElement, button: HTMLElement): void {
  // The header wraps on narrow screens, so the menu is placed under the button each time it opens.
  menu.addEventListener('beforetoggle', (e) => {
    if ((e as ToggleEvent).newState !== 'open') return;
    const at = button.getBoundingClientRect();
    menu.style.top = `${at.bottom + 4}px`;
    menu.style.right = `${document.documentElement.clientWidth - at.right}px`;
  });
  // Closed before the item acts, so that focus is back on the button when a dialog opens.
  const close = (e: Event) => { if ((e.target as Element).closest(e.type === 'click' ? 'button, a' : '#convert')) menu.hidePopover(); };
  menu.addEventListener('click', close, true);
  menu.addEventListener('change', close, true);
  window.addEventListener('resize', () => menu.hidePopover());
}
