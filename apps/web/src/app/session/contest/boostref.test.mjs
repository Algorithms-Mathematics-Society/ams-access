import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
const source = readFileSync(new URL("./boostref.ts", import.meta.url), "utf8").replace(
  /import \{ invoke \} from "@ams\/api-client";/,
  ""
);
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

test("Boost updates invalidate cached indexes and pin block reads to their release", async () => {
  let release = "v1";
  const encoder = new TextEncoder();
  const calls = [];
  const invoke = async (command, args) => {
    if (command === "boost_reference_local_status") return { release };
    calls.push(args);
    assert.equal(args.release, release, "reader must pin all assets to the selected release");
    const page = release === "v1" ? "old" : "new reference";
    return encoder.encode(
      args.name === "index.json"
        ? JSON.stringify({
            codec: "brotli",
            home: "boost/index.html",
            blocks: ["b0000.br"],
            files: { "boost/index.html": [0, 0, page.length] },
          })
        : page
    ).buffer;
  };
  const exports = {};
  new Function("exports", "invoke", code)(exports, invoke);
  assert.equal((await exports.readBoostPage("boost/index.html")).html, "old");
  release = "v2";
  exports.clearBoostCache();
  assert.equal((await exports.readBoostPage("boost/index.html")).html, "new reference");
  assert.deepEqual(
    calls.map((call) => call.release),
    ["v1", "v1", "v2", "v2"]
  );
});

test("the pack is split into the books it actually holds", async () => {
  const encoder = new TextEncoder();
  // The shape of the shipped pack: Boost libraries under libs/ and doc/html/,
  // nlohmann/json under its own prefix, and the pack's own index page.
  const files = {
    "boost/index.html": [0, 0, 1],
    "boost/libs/math/doc/html/dist.html": [0, 0, 1],
    "boost/libs/math/doc/html/index.html": [0, 0, 1],
    "boost/libs/multiprecision/doc/html/index.html": [0, 0, 1],
    "boost/libs/multiprecision/doc/html/cpp_int.html": [0, 0, 1],
    "boost/doc/html/container.html": [0, 0, 1],
    "boost/doc/html/container/vector.html": [0, 0, 1],
    "boost/nlohmann/index.html": [0, 0, 1],
    "boost/nlohmann/api/basic_json/at.html": [0, 0, 1],
  };
  const titles = Object.keys(files).map((path) => path.split("/").pop());
  const exports = {};
  new Function("exports", "invoke", code)(exports, async (command, args) => {
    if (command === "boost_reference_local_status") return { release: "v1" };
    assert.equal(args.name, "index.json");
    return encoder.encode(
      JSON.stringify({
        codec: "brotli",
        home: "boost/index.html",
        blocks: ["b0000.br"],
        files,
        titles,
      })
    );
  });

  const books = await exports.boostLibraries();
  assert.deepEqual(
    books.map((book) => `${book.name}:${book.pages}`),
    ["Boost.Container:2", "Boost.Math:2", "Boost.Multiprecision:2", "nlohmann/json:2"],
    "a one-page group is the pack index, not a book worth choosing"
  );
  // Each book opens at its own index where it has one, and at its shallowest
  // page where it does not.
  assert.equal(
    books.find((b) => b.name === "Boost.Math").home,
    "boost/libs/math/doc/html/index.html"
  );
  assert.equal(books.find((b) => b.name === "nlohmann/json").home, "boost/nlohmann/index.html");
  assert.equal(
    books.find((b) => b.name === "Boost.Container").home,
    "boost/doc/html/container.html"
  );

  // A search scoped to one book never returns another's pages.
  const scoped = await exports.searchBoost("index", 30, "nlohmann");
  assert.ok(scoped.length);
  assert.ok(scoped.every((hit) => hit.path.startsWith("boost/nlohmann/")));
  assert.deepEqual([...new Set(scoped.map((hit) => hit.category))], ["nlohmann/json"]);
  // Unscoped search still reaches every book, and says which one each hit is in.
  const all = await exports.searchBoost("index", 30);
  assert.ok(all.some((hit) => hit.category === "Boost.Math"));
  assert.ok(all.some((hit) => hit.category === "nlohmann/json"));
});
