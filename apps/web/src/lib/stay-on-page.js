// The way back and forward in this app are its own buttons, on every screen. So nothing
// else goes there: not the side buttons of a mouse, and no key, gesture or menu.
//
// This runs before the page's own code, twice: the root layout puts it into every page,
// and the desktop app also into what it shows besides them. The first run counts.
(() => {
  if (history.hasOwnProperty("pushState")) return;

  // The release decides, as an event of the pointer or of the mouse, and either can be
  // missing. So no event of such a press has its usual effect.
  for (const name of ["pointerdown", "mousedown", "pointerup", "mouseup", "auxclick"])
    addEventListener(
      name,
      (event) => {
        if (event.button === 3 || event.button === 4) event.preventDefault();
      },
      true
    );

  // Whatever else asks for it: there is no other screen in the history. Each new address
  // replaces the one before. Under it lies one entry of the same document, and a step back
  // ends there: the address returns at once, and the router never hears of it, so the
  // screen stays as it is.
  let here = [history.state, location.href];
  const noted = (change) => (state, _, address) => {
    change(state, "", address);
    here = [state, location.href];
  };
  const add = noted(history.pushState.bind(history));
  history.pushState = history.replaceState = noted(history.replaceState.bind(history));
  addEventListener(
    "popstate",
    (event) => {
      event.stopImmediatePropagation();
      add(here[0], "", here[1]);
      counts = false;
    },
    true
  );
  add(history.state, "", location.href);
  // An engine passes over entries that a page made by itself, and would so reach a document
  // that was open before. The next press or key makes one that counts.
  let counts = false;
  for (const name of ["mousedown", "keydown"])
    addEventListener(
      name,
      (event) => {
        if (counts || !event.isTrusted) return;
        add(here[0], "", here[1]);
        counts = true;
      },
      true
    );
})();
