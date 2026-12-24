import { until } from "./process.mjs";

/**
 * Drive a WebView2 page over its own debugging port.
 *
 * Direct, instead of through tauri-driver and msedgedriver: a WebDriver session
 * starts and kills the app itself, and this test is about how the app starts,
 * ends, crashes and refuses a second copy. It also removes the need to match a
 * driver to the WebView2 version of the day.
 */
export async function connectToPage(port, { timeoutMs = 60_000 } = {}) {
  const target = await until(
    "the app's page can be reached",
    async () => {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      return targets.find(({ type, url }) => type === "page" && url.startsWith("http"));
    },
    { timeoutMs }
  );
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("debugger refused")), { once: true });
  });
  const page = pageOver(socket);
  // The address is listed before the document, and with it the bridge, exists.
  await until("the app's page has loaded", () =>
    page.evaluate("location.protocol.startsWith('http') && document.readyState === 'complete'")
  );
  return page;
}

/** The few protocol calls the tests need, over an open socket. */
export function pageOver(socket) {
  const waiting = new Map();
  let lastId = 0;
  socket.addEventListener("message", ({ data }) => {
    const { id, result, error } = JSON.parse(data);
    waiting.get(id)?.({ result, error });
    waiting.delete(id);
  });
  socket.addEventListener("close", () => {
    for (const settle of waiting.values()) settle({ error: { message: "the page is gone" } });
    waiting.clear();
  });

  const call = (method, params = {}, timeoutMs = 45_000) =>
    new Promise((resolve, reject) => {
      const id = ++lastId;
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error(`${method}: no answer within ${timeoutMs} ms`));
      }, timeoutMs);
      waiting.set(id, ({ result, error }) => {
        clearTimeout(timer);
        if (error) reject(new Error(`${method}: ${error.message}`));
        else resolve(result);
      });
      socket.send(JSON.stringify({ id, method, params }));
    });

  /** The value of a JavaScript expression in the page, awaited. */
  const evaluate = async (expression, options = {}) => {
    const { result, exceptionDetails } = await call("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      ...options,
    });
    if (exceptionDetails) {
      const { exception, text } = exceptionDetails;
      throw new Error(String(exception?.description ?? exception?.value ?? text));
    }
    return result.value;
  };

  return {
    evaluate,
    /** Run an app command through the bridge the real pages use. */
    invoke: (command, args = {}) =>
      evaluate(`window.__TAURI__.core.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`),
    /** Copy a text as a person does who has selected it. */
    copy: (text) =>
      evaluate(
        `(() => {
          const box = document.body.appendChild(document.createElement("textarea"));
          box.value = ${JSON.stringify(text)};
          box.select();
          const copied = document.execCommand("copy");
          box.remove();
          if (!copied) throw new Error("the page may not copy");
        })()`,
        { userGesture: true }
      ),
    /** A real click as far as the browser is concerned, unlike a script's. */
    rightClick: async (x, y) => {
      const at = { x, y, button: "right", clickCount: 1 };
      await call("Input.dispatchMouseEvent", { ...at, type: "mousePressed" });
      await call("Input.dispatchMouseEvent", { ...at, type: "mouseReleased" });
    },
    screenshot: async () =>
      Buffer.from((await call("Page.captureScreenshot", { format: "png" })).data, "base64"),
    close: () => socket.close(),
  };
}
