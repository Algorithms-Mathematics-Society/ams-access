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

test("JSON and Boost articles resolve into separate sections of the verified pack", async () => {
  const encoder = new TextEncoder();
  const index = {
    release: "v1",
    codec: "brotli",
    home: "boost/index.html",
    blocks: [],
    files: {
      "boost/index.html": [0, 0, 0],
      "boost/algorithm.html": [0, 0, 0],
      "boost/doc/html/container.html": [0, 0, 0],
      "boost/doc/html/container/index.html": [0, 0, 0],
      "boost/nlohmann/index.html": [0, 0, 0],
      "boost/nlohmann/api/basic_json/index.html": [0, 0, 0],
      "boost/nlohmann/api/serializer/index.html": [0, 0, 0],
      "boost/nlohmann/api/basic_json.html": [0, 0, 0],
      "boost/nlohmann/features/parsing.html": [0, 0, 0],
      "boost/nlohmann/features/exceptions.html": [0, 0, 0],
      "boost/nlohmann/features/arbitrary_types.html": [0, 0, 0],
      "boost/nlohmann/features/binary_formats/index.html": [0, 0, 0],
      "boost/nlohmann/home/index.html": [0, 0, 0],
      "boost/nlohmann/home/architecture.html": [0, 0, 0],
      "boost/nlohmann/integration/json_lines.html": [0, 0, 0],
      "boost/nlohmann/readme.html": [0, 0, 0],
    },
    titles: [
      "Mixed pack index",
      "Algorithm fixture",
      "Chapter 8. Boost.Container",
      "Indexes",
      "JSON stub",
      "basic_json",
      "serializer",
      "basic_json API",
      "Parsing",
      "Exceptions",
      "arbitrary_types",
      "Binary formats",
      "Home",
      "Architecture",
      "JSON Lines",
      "JSON guide",
    ],
  };
  const source = readFileSync(new URL("./boostref.ts", import.meta.url), "utf8").replace(
    /import \{ invoke \} from "@ams\/api-client";/,
    ""
  );
  const packed = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function("exports", "invoke", packed)(exports, async (command) => {
    if (command === "boost_reference_local_status") return { release: "v1" };
    return encoder.encode(JSON.stringify(index)).buffer;
  });

  assert.deepEqual(
    exports.LIBRARY_REGISTRY.map(({ id, label }) => ({ id, label })),
    [
      { id: "boost", label: "Boost" },
      { id: "json", label: "JSON" },
    ]
  );
  assert.deepEqual(
    exports.availableLibraries(index).map(({ id, label, home }) => ({ id, label, home })),
    [
      { id: "boost", label: "Boost", home: "boost/index.html" },
      { id: "json", label: "JSON", home: "boost/nlohmann/index.html" },
    ]
  );
  assert.deepEqual(exports.librarySections(index, "boost"), [
    { label: "algorithm", path: "boost/algorithm.html" },
    { label: "container", path: "boost/doc/html/container.html" },
  ]);
  assert.deepEqual(exports.librarySections(index, "json"), [
    { label: "api/basic_json", path: "boost/nlohmann/api/basic_json/index.html" },
    { label: "api/serializer", path: "boost/nlohmann/api/serializer/index.html" },
    { label: "Features · Parsing", path: "boost/nlohmann/features/parsing.html" },
    { label: "Features · Exceptions", path: "boost/nlohmann/features/exceptions.html" },
    {
      label: "Features · Arbitrary types",
      path: "boost/nlohmann/features/arbitrary_types.html",
    },
    {
      label: "Features · Binary formats",
      path: "boost/nlohmann/features/binary_formats/index.html",
    },
    { label: "Home", path: "boost/nlohmann/home/index.html" },
    { label: "Home · Architecture", path: "boost/nlohmann/home/architecture.html" },
    { label: "Integration · Json lines", path: "boost/nlohmann/integration/json_lines.html" },
    { label: "readme", path: "boost/nlohmann/readme.html" },
  ]);
  const containerHits = await exports.searchBoost("container", "boost");
  assert.equal(containerHits[0].path, "boost/doc/html/container.html");
  assert.equal(containerHits[0].label, "Chapter 8. Boost.Container");
  assert.deepEqual(await exports.searchBoost("algorithm", "boost"), [
    { path: "boost/algorithm.html", label: "Algorithm fixture", category: "algorithm" },
  ]);
  const basicJsonHits = await exports.searchBoost("basic_json", "json");
  assert.ok(basicJsonHits.some((hit) => hit.path === "boost/nlohmann/api/basic_json/index.html"));
  assert.ok(basicJsonHits.some((hit) => hit.path === "boost/nlohmann/api/basic_json.html"));
  for (const query of ["parsing", "exceptions", "arbitrary_types", "JSON Lines"]) {
    assert.ok(
      (await exports.searchBoost(query, "json")).length > 0,
      `JSON search should find ${query}`
    );
  }
  const sectionPaths = exports.librarySections(index, "json").map((section) => section.path);
  assert.ok(sectionPaths.includes("boost/nlohmann/features/binary_formats/index.html"));
  assert.ok(sectionPaths.includes("boost/nlohmann/home/architecture.html"));
  assert.equal(
    exports.resolveBoostHref(
      "https://json.nlohmann.me/api/basic_json/",
      "boost/nlohmann/index.html",
      "json"
    ),
    "boost/nlohmann/api/basic_json/index.html"
  );
  assert.equal(
    exports.resolveBoostHref(
      "https://www.boost.org/doc/html/container/index.html",
      "boost/doc/html/container/index.html",
      "boost"
    ),
    "boost/doc/html/container/index.html"
  );
  assert.equal(
    exports.resolveBoostHref(
      "https://json.nlohmann.me/api/basic_json/",
      "boost/doc/html/container/index.html",
      "boost"
    ),
    null
  );
  assert.equal(
    exports.resolveBoostHref(
      "https://www.boost.org/doc/html/container/index.html",
      "boost/nlohmann/api/basic_json/index.html",
      "json"
    ),
    null
  );
  assert.equal(
    exports.resolveBoostHref(
      "https://json.nlohmann.me:8443/api/basic_json/",
      "boost/nlohmann/index.html",
      "json"
    ),
    null
  );
});

function loadRef() {
  const src = readFileSync(new URL("./boostref.ts", import.meta.url), "utf8").replace(
    /import \{ invoke \} from "@ams\/api-client";/,
    ""
  );
  const out = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function("exports", "invoke", out)(exports, async () => {
    throw new Error("unused");
  });
  return exports;
}

test("the owning library is derived from the registry's path roots", () => {
  const ref = loadRef();
  assert.equal(ref.libraryForPath("boost/libs/graph/doc/index.html"), "boost");
  assert.equal(ref.libraryForPath("boost/doc/html/container.html"), "boost");
  assert.equal(ref.libraryForPath("boost/index.html"), "boost");
  // The more specific root wins over the Boost catch-all.
  assert.equal(ref.libraryForPath("boost/nlohmann/api/basic_json/index.html"), "json");
  assert.equal(ref.libraryForPath("reference/en/cpp.html"), null);
  assert.equal(ref.libraryForPath("other/page.html"), null);
});

test("module-scoped search only returns pages of that module and stays bounded", () => {
  const ref = loadRef();
  const boost = ref.getLibraryDescriptor("boost");
  const page = (path, label) => ({ path, label, text: `${label} ${path}`.toLowerCase() });
  const pages = [
    page("boost/libs/graph/doc/index.html", "Graph overview"),
    page("boost/libs/graph/doc/dijkstra.html", "Dijkstra shortest paths"),
    page("boost/libs/asio/doc/overview.html", "Asio overview"),
    page("boost/libs/graphics/doc/x.html", "Graphics overview"),
  ];
  assert.deepEqual(ref.moduleOfPath("boost/libs/graph/doc/dijkstra.html", "boost"), {
    key: "graph",
    label: "graph",
  });
  assert.equal(ref.moduleOfPath("boost/index.html", "boost"), null);
  const all = ref.rankPages(pages, boost, "overview");
  assert.equal(all.length, 3);
  const scoped = ref.rankPages(pages, boost, "overview", 30, "graph");
  assert.deepEqual(
    scoped.map((hit) => hit.path),
    ["boost/libs/graph/doc/index.html"]
  );
  assert.equal(ref.rankPages(pages, boost, "overview", 2).length, 2);
  assert.deepEqual(ref.rankPages(pages, boost, "  ", 30, "graph"), []);
});

test("the search scope control is rendered only inside a module", () => {
  const panel = readFileSync(new URL("./components/ReferencePanel.tsx", import.meta.url), "utf8");
  assert.match(panel, /aria-label="Search scope"/);
  assert.match(panel, /\{moduleScope \? \(/);
  assert.match(panel, /label=\{`All of \$\{selectedLibrary\?\.label/);
  assert.match(panel, /searchBoost\(query, book, 30, searchModule\)/);
});
