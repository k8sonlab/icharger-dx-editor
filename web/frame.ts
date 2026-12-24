// Another site could show this page in an invisible frame and steer the person's clicks onto the USB buttons.
// GitHub Pages cannot send the header that forbids framing, and browsers ignore that rule in a <meta> tag, so the
// page empties itself. Import this first: the throw keeps the rest of the page's script from running.
if (window.top !== window.self) {
  document.body.replaceChildren();
  throw new Error('This page does not work inside a frame');
}
