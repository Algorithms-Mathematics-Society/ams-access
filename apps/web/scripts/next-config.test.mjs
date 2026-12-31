import test from "node:test";
import assert from "node:assert/strict";
import config from "../next.config.mjs";
import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD } from "next/constants.js";

test("development skips persistent cache buffers while production keeps caching and chunk splitting", () => {
  for (const dev of [true, false]) {
    const cache = { type: "filesystem" };
    const webpack = { cache, optimization: { splitChunks: { cacheGroups: {} } } };
    const next = config(dev ? PHASE_DEVELOPMENT_SERVER : PHASE_PRODUCTION_BUILD);
    assert.equal(next.webpack(webpack, { dev, isServer: false }), webpack);
    assert.equal(webpack.cache, dev ? false : cache);
    assert(webpack.optimization.splitChunks.cacheGroups.editorParsers);
    assert(webpack.optimization.splitChunks.cacheGroups.katex);
  }
});

test("a build knows its own day, which cannot lie after the moment it is used", () => {
  const { NEXT_PUBLIC_BUILD_DATE: day } = config(PHASE_PRODUCTION_BUILD).env;
  assert.match(day, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(Date.parse(day) <= Date.now());
});
