import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { brotliDecompressSync } from "node:zlib";
import { createHash } from "node:crypto";

const here = fileURLToPath(new URL(".", import.meta.url));
test("builds a verifiable two-page offline pack", async () => {
  const output = await mkdtemp(join(tmpdir(), "boost-pack-"));
  try {
    const built = spawnSync(
      process.execPath,
      [
        join(here, "build-boost-reference.mjs"),
        join(here, "fixtures/boost-reference"),
        output,
        "fixture-v1",
      ],
      { encoding: "utf8" }
    );
    assert.equal(built.status, 0, built.stderr);
    const manifest = JSON.parse(await readFile(join(output, "latest.json"), "utf8"));
    assert.equal(manifest.release, "fixture-v1");
    for (const file of [manifest.index, ...manifest.blocks]) {
      const bytes = await readFile(join(output, manifest.release, file.name));
      assert.equal(bytes.length, file.bytes);
      assert.equal(createHash("sha256").update(bytes).digest("hex"), file.sha256);
    }
    const index = JSON.parse(await readFile(join(output, manifest.release, "index.json")));
    const block = brotliDecompressSync(
      await readFile(join(output, manifest.release, index.blocks[0]))
    );
    for (const [path, [which, offset, length]] of Object.entries(index.files)) {
      assert.equal(which, 0);
      assert.match(block.subarray(offset, offset + length).toString(), /fixture/i, path);
    }
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});

test("indexes real library paths and inlines only referenced local raster images", async () => {
  const root = await mkdtemp(join(tmpdir(), "library-pack-"));
  const source = join(root, "source");
  const output = join(root, "output");
  const image = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/f3sAAAAASUVORK5CYII=",
    "base64"
  );
  try {
    await mkdir(join(source, "boost/doc/html/container"), { recursive: true });
    await mkdir(join(source, "boost/nlohmann/api/basic_json"), { recursive: true });
    await mkdir(join(source, "boost/nlohmann/images"), { recursive: true });
    await writeFile(
      join(source, "boost/index.html"),
      '<h1>Libraries</h1><a href="https://json.nlohmann.me/">JSON</a>'
    );
    await writeFile(
      join(source, "boost/doc/html/container/index.html"),
      "<title>Boost.Container</title>"
    );
    await writeFile(
      join(source, "boost/nlohmann/index.html"),
      '<h1>JSON</h1><img src="images/logo.png" alt="JSON logo">'
    );
    await writeFile(
      join(source, "boost/nlohmann/api/basic_json/index.html"),
      '<h1>basic_json</h1><img src="../../images/callback_events.png" alt="Callback events">'
    );
    await writeFile(join(source, "boost/nlohmann/images/logo.png"), image);
    await writeFile(join(source, "boost/nlohmann/images/callback_events.png"), image);
    await writeFile(join(source, "boost/nlohmann/images/unreferenced.png"), image);

    const built = spawnSync(
      process.execPath,
      [join(here, "build-boost-reference.mjs"), source, output, "library-fixture-v1"],
      { encoding: "utf8" }
    );
    assert.equal(built.status, 0, built.stderr);
    const index = JSON.parse(await readFile(join(output, "library-fixture-v1/index.json"), "utf8"));
    assert.deepEqual(Object.keys(index.files), [
      "boost/doc/html/container/index.html",
      "boost/index.html",
      "boost/nlohmann/api/basic_json/index.html",
      "boost/nlohmann/index.html",
    ]);
    const block = brotliDecompressSync(
      await readFile(join(output, "library-fixture-v1", index.blocks[0]))
    );
    const [which, offset, length] = index.files["boost/nlohmann/api/basic_json/index.html"];
    assert.equal(which, 0);
    const article = block.subarray(offset, offset + length).toString();
    assert.match(article, /alt="Callback events"/);
    assert.ok(article.includes(`src="data:image/png;base64,${image.toString("base64")}"`));
    assert.doesNotMatch(article, /callback_events\.png|unreferenced\.png/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
