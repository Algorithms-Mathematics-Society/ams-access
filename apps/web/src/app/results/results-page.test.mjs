// The results page when loading fails: what it says must match what is on
// screen, on a first visit and after an earlier good load.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { loadForSession, resultsErrorMessage } from "./session-lookup.ts";

const { outputText } = ts.transpileModule(
  readFileSync(new URL("./page.tsx", import.meta.url), "utf8"),
  {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }
);
const KEPT = "Any results below are from the last successful update.";

class ProctorApiError extends Error {
  constructor(status) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

/** The real page with a minimal React. `server.fail` decides the next load. */
function openPage(server) {
  const cells = [];
  let index = 0;
  let effects = [];
  const cell = (initial) => {
    const i = index++;
    if (!(i in cells)) cells[i] = initial();
    return i;
  };
  const same = (a, b) => a.length === b.length && a.every((dep, n) => Object.is(dep, b[n]));
  const react = {
    memo: (component) => component,
    Suspense: "Suspense",
    useState: (initial) => {
      const i = cell(() => initial);
      return [cells[i], (next) => (cells[i] = next)];
    },
    useRef: (initial) => cells[cell(() => ({ current: initial }))],
    useCallback: (fn, deps) => {
      const i = cell(() => ({ fn, deps }));
      if (!same(cells[i].deps, deps)) cells[i] = { fn, deps };
      return cells[i].fn;
    },
    useEffect: (fn, deps) => {
      const i = cell(() => null);
      if (cells[i] && same(cells[i], deps)) return;
      cells[i] = deps;
      effects.push(fn);
    },
  };
  const jsx = (type, props) => ({ type, props });
  const router = { push() {} };
  const exports = {};
  new Function("require", "exports", "localStorage", outputText)(
    (name) => {
      if (name === "react") return react;
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: "Fragment" };
      if (name === "next/navigation")
        return { useRouter: () => router, useSearchParams: () => new Map([["contestId", "c"]]) };
      if (name === "@/lib/proctor-api")
        return {
          ProctorApiError,
          SUBMISSION_HISTORY_LIMIT: 50,
          getMyContestSession: async () => ({ uid: "s" }),
          listMySubmissions: async () => [],
          getContest: async () => {
            if (server.fail) throw server.fail;
            return { title: "Contest", problems: [] };
          },
        };
      if (name === "./session-lookup") return { loadForSession, resultsErrorMessage };
      if (name === "./results-rows")
        return { resultRows: async () => [{ label: "A", title: "First", attempts: [] }] };
      return new Proxy({}, { get: (_, key) => key });
    },
    exports,
    { getItem: () => null, removeItem() {} }
  );
  const view = exports.default().props.children;
  const { type: ResultsView, props } = view.type();
  const find = (node, type) => {
    if (Array.isArray(node)) return node.flatMap((child) => find(child, type));
    if (!node || typeof node !== "object") return [];
    return [...(node.type === type ? [node.props] : []), ...find(node.props?.children, type)];
  };
  const render = () => {
    index = 0;
    const tree = ResultsView(props);
    const run = effects;
    effects = [];
    run.forEach((fn) => fn());
    return tree;
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return {
    open: async () => {
      render();
      await settle();
    },
    refresh: async () => {
      find(render(), "Button")
        .find((button) => button.label === "Refresh submissions")
        .onClick();
      await settle();
    },
    message: () => find(render(), "Banner")[0]?.description,
    showsResults: () => find(render(), "Heading").some((h) => /Latest/.test(h.children)),
  };
}

for (const [name, failure] of [
  ["the server refuses", new ProctorApiError(503)],
  ["the server is not reached", new TypeError("Load failed")],
]) {
  test(`a first load that fails promises no results below: ${name}`, async () => {
    const page = openPage({ fail: failure });
    await page.open();
    assert.equal(page.showsResults(), false);
    assert.equal(page.message(), resultsErrorMessage(failure, false));
    assert.ok(!page.message().includes("results below"));
    // Failing again changes nothing.
    await page.refresh();
    assert.ok(!page.message().includes("results below"));
  });

  test(`a refresh that fails explains the results still on screen: ${name}`, async () => {
    const server = { fail: null };
    const page = openPage(server);
    await page.open();
    assert.equal(page.message(), undefined);
    assert.equal(page.showsResults(), true);
    server.fail = failure;
    await page.refresh();
    assert.equal(page.showsResults(), true);
    assert.ok(page.message().endsWith(` ${KEPT}`), page.message());
  });
}
