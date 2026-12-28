/** Setup, open and not begun, shows this step: the ones before it need a camera and a face. */
export function showStage(page, stage) {
  return page.evaluate((stage) => {
    // Match the unique initial setup hook values, independent of production minification.
    const candidates = new Set();
    for (const element of document.querySelectorAll("*")) {
      const key = Object.keys(element).find((key) => key.startsWith("__reactFiber$"));
      for (let fiber = key && element[key]; fiber; fiber = fiber.return) {
        if (candidates.has(fiber)) continue;
        candidates.add(fiber);
        const hooks = [];
        for (let hook = fiber.memoizedState; hook; hook = hook.next)
          if (hook.queue?.dispatch) hooks.push(hook);
        if (
          hooks[0]?.memoizedState === false &&
          hooks[1]?.memoizedState === "skipped" &&
          hooks[2]?.memoizedState === 0
        ) {
          hooks[2].queue.dispatch(stage);
          return;
        }
      }
    }
    throw Error("Setup rendered-state fixture did not find the expected initial hooks");
  }, stage);
}
