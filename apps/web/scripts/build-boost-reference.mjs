#!/usr/bin/env node
/** Build an optional offline Boost pack from a directory of HTML pages.
 * Usage: node build-boost-reference.mjs SOURCE_DIR OUTPUT_DIR RELEASE [TITLE]
 * SOURCE_DIR contains boost/: either a full extracted release (for example
 * boost_1_92_0 renamed to boost, whose home is boost/libs/libraries.htm) or a
 * curated set with boost/index.html. Copy OUTPUT_DIR into
 * AMS_BOOST_REFERENCE_PACK_DIR, then atomically publish latest.json last.
 * No upstream content is fetched by this tool.
 */
import { readdir, readFile, mkdir, writeFile, lstat } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";
import { brotliCompressSync, constants } from "node:zlib";
import { createHash } from "node:crypto";

const [sourceArg, outputArg, release, title = "Boost reference"] = process.argv.slice(2);
if (
  !sourceArg ||
  !outputArg ||
  !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(release ?? "") ||
  !title ||
  title.length > 120
) {
  throw new Error("Usage: build-boost-reference.mjs SOURCE_DIR OUTPUT_DIR RELEASE [TITLE]");
}
const source = resolve(sourceArg),
  output = resolve(outputArg);
if (output === source || output.startsWith(`${source}${sep}`))
  throw new Error("Output cannot be inside the source tree");
const pages = [];
const IMAGE_TYPES = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
]);
const MAX_INLINE_IMAGE_BYTES = 1024 * 1024;

function localImagePath(src, from) {
  const raw = src.trim();
  if (!raw || raw.startsWith("//") || /[\\\u0000-\u001f\u007f?#]/.test(raw)) return null;
  let url;
  try {
    url = new URL(raw, `https://offline.invalid/${from}`);
  } catch {
    return null;
  }
  if (url.origin !== "https://offline.invalid") return null;
  let path;
  try {
    path = decodeURIComponent(url.pathname.slice(1));
  } catch {
    return null;
  }
  if (
    !path.startsWith("boost/") ||
    path.split("/").some((part) => !part || part === "." || part === ".." || part.includes("\\")) ||
    !IMAGE_TYPES.has(extname(path).toLowerCase())
  )
    return null;
  return path;
}

function isRaster(bytes, type) {
  if (type === "image/png")
    return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (type === "image/jpeg") return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (type === "image/gif") return /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString("ascii"));
  return (
    type === "image/webp" &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  );
}

async function inlineImages(page) {
  const html = page.bytes.toString("utf8");
  const tags = [...html.matchAll(/<img\b[^>]*>/gi)];
  if (!tags.length) return page;
  const output = [];
  let offset = 0;
  for (const match of tags) {
    output.push(html.slice(offset, match.index));
    let tag = match[0];
    const srcMatch = /(^|\s)src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(tag);
    if (srcMatch) {
      const src = srcMatch[2] ?? srcMatch[3] ?? srcMatch[4];
      const name = localImagePath(src, page.name);
      if (name) {
        const file = join(source, ...name.split("/"));
        const stat = await lstat(file);
        const type = IMAGE_TYPES.get(extname(name).toLowerCase());
        if (stat.isSymbolicLink() || !stat.isFile())
          throw new Error(`Invalid image asset: ${name}`);
        if (stat.size > MAX_INLINE_IMAGE_BYTES) throw new Error(`Image asset too large: ${name}`);
        const bytes = await readFile(file);
        if (!isRaster(bytes, type)) throw new Error(`Invalid raster image: ${name}`);
        tag = tag.replace(
          srcMatch[0],
          `${srcMatch[1]}src="data:${type};base64,${bytes.toString("base64")}"`
        );
      }
    }
    output.push(tag);
    offset = match.index + match[0].length;
  }
  output.push(html.slice(offset));
  const bytes = Buffer.from(output.join(""));
  if (bytes.length > 8 * 1024 * 1024)
    throw new Error(`Article too large after images are packed: ${page.name}`);
  return { ...page, bytes };
}

async function collect(dir) {
  for (const dirent of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, dirent.name);
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) throw new Error(`Symlink not allowed: ${path}`);
    if (stat.isDirectory()) await collect(path);
    else if (stat.isFile() && /\.html?$/.test(path)) {
      const name = relative(source, path).split(sep).join("/");
      if (!name.startsWith("boost/") || name.includes(".."))
        throw new Error(`Invalid article path: ${name}`);
      const bytes = await readFile(path);
      if (!bytes.length) continue;
      if (bytes.length > 8 * 1024 * 1024) throw new Error(`Invalid article size: ${name}`);
      pages.push({ name, bytes });
    }
  }
}
await collect(source);
for (let at = 0; at < pages.length; at++) pages[at] = await inlineImages(pages[at]);
pages.sort((a, b) => a.name.localeCompare(b.name));
const home = ["boost/libs/libraries.htm", "boost/index.html"].find((name) =>
  pages.some((page) => page.name === name)
);
if (!home) throw new Error("Source needs boost/libs/libraries.htm or boost/index.html");
if (pages.length > 100_000) throw new Error("Too many articles");
const releaseDir = join(output, release);
await mkdir(releaseDir, { recursive: true });
const files = {},
  titles = [],
  blocks = [],
  blockFiles = [];
let chunks = [],
  length = 0;
async function flush() {
  if (!chunks.length) return;
  const name = `b${String(blocks.length).padStart(4, "0")}.br`;
  const compressed = brotliCompressSync(Buffer.concat(chunks), {
    params: { [constants.BROTLI_PARAM_QUALITY]: 5 },
  });
  if (compressed.length > 8 * 1024 * 1024) throw new Error(`Block ${name} too large`);
  await writeFile(join(releaseDir, name), compressed);
  blocks.push(name);
  blockFiles.push({
    name,
    bytes: compressed.length,
    sha256: createHash("sha256").update(compressed).digest("hex"),
  });
  chunks = [];
  length = 0;
}
const entities = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function titleOf(bytes) {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(bytes.subarray(0, 16 * 1024).toString());
  const text = (match?.[1] ?? "")
    .replace(/&(#\d+|#x[\da-f]+|[a-z]+);/gi, (all, code) =>
      code[0] !== "#"
        ? (entities[code.toLowerCase()] ?? all)
        : String.fromCodePoint(
            parseInt(code.slice(code[1] === "x" ? 2 : 1), code[1] === "x" ? 16 : 10)
          )
    )
    .replace(/\s+/g, " ")
    .trim();
  return text.slice(0, 160);
}
// Decoded blocks stay under the reader's 16 MiB limit while a full release
// still fits the 32-block pack format.
for (const page of pages) {
  if (length && length + page.bytes.length > 14 * 1024 * 1024) await flush();
  files[page.name] = [blocks.length, length, page.bytes.length];
  // Titles follow the insertion order of `files`, so paths are not repeated.
  titles.push(titleOf(page.bytes));
  chunks.push(page.bytes);
  length += page.bytes.length;
}
await flush();
if (blocks.length > 32) throw new Error("Too many blocks");
const indexBytes = Buffer.from(JSON.stringify({ codec: "brotli", home, blocks, files, titles }));
if (indexBytes.length > 8 * 1024 * 1024) throw new Error("Index too large");
await writeFile(join(releaseDir, "index.json"), indexBytes);
const manifest = {
  schema: 1,
  release,
  title,
  index: {
    name: "index.json",
    bytes: indexBytes.length,
    sha256: createHash("sha256").update(indexBytes).digest("hex"),
  },
  blocks: blockFiles,
};
if ([manifest.index, ...blockFiles].reduce((sum, file) => sum + file.bytes, 0) > 128 * 1024 * 1024)
  throw new Error("Pack too large");
await writeFile(join(output, "latest.json"), JSON.stringify(manifest, null, 2) + "\n");
process.stdout.write(
  `Built ${pages.length} Boost pages in ${blocks.length} blocks (${release}).\n`
);
