import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { buildOffline, offlineName } from "./build-offline-installer.mjs";

const NORMAL = "AMS Access_6.3.2_x64-setup.exe";
const OFFLINE = "AMS Access_6.3.2_x64-offline-setup.exe";
const MICROSOFT =
  "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US";

/** A finished build, and stand-ins for Tauri, 7-Zip and the signature check of Windows. */
function build(
  t,
  { mark = "NSS", webview = 200_000_000, signer = MICROSOFT, makes = [NORMAL] } = {}
) {
  const dir = mkdtempSync(path.join(tmpdir(), "ams-offline-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "nsis"));
  writeFileSync(path.join(dir, "nsis", NORMAL), "normal");
  const tools = {
    bundle: () => {
      mkdirSync(path.join(dir, "nsis"));
      for (const name of makes) writeFileSync(path.join(dir, "nsis", name), "offline");
    },
    unpack: (_command, args) => {
      const target = args.find((arg) => arg.startsWith("-o")).slice(2);
      writeFileSync(path.join(target, "ams-access.exe"), `MZ __TAURI_BUNDLE_TYPE_VAR_${mark}`);
      if (webview === null) return;
      mkdirSync(path.join(target, "$TEMP"));
      const file = path.join(target, "$TEMP", "MicrosoftEdgeWebView2RuntimeInstaller.exe");
      writeFileSync(file, "");
      truncateSync(file, webview);
    },
    signer: () => signer,
  };
  const normalIsBack = () => {
    assert.deepEqual(readdirSync(path.join(dir, "nsis")), [NORMAL]);
    assert.equal(readFileSync(path.join(dir, "nsis", NORMAL), "utf8"), "normal");
    assert.equal(existsSync(path.join(dir, "nsis-normal")), false);
  };
  return { dir, tools, normalIsBack };
}

test("the offline installer gets its own name and place, and the normal one stays", (t) => {
  const { dir, tools, normalIsBack } = build(t);
  const file = buildOffline(dir, [], tools);
  assert.equal(file, path.join(dir, "nsis-offline", OFFLINE));
  assert.equal(readFileSync(file, "utf8"), "offline");
  normalIsBack();
  // A second run on the same folder replaces it.
  assert.equal(buildOffline(dir, [], tools), file);
  assert.deepEqual(readdirSync(path.join(dir, "nsis-offline")), [OFFLINE]);
});

const REFUSED = {
  "the program is not marked": [{ mark: "UNK" }, /never marked/],
  "the WebView2 is missing": [{ webview: null }, /expected one WebView2 installer inside, found 0/],
  "only the small downloader is inside": [{ webview: 1_800_000 }, /only 1800000 bytes/],
  "nobody signed the WebView2": [
    { signer: null },
    /not signed by Microsoft \(no valid signature\)/,
  ],
  "somebody else signed it": [
    { signer: "CN=Microsoft Corporation Ltd, O=Somebody, C=US" },
    /not signed by Microsoft/,
  ],
  "a name that only begins like Microsoft's": [
    { signer: "CN=x, O=Microsoft Corporations, C=US" },
    /not signed by Microsoft/,
  ],
  "Tauri makes nothing": [{ makes: [] }, /expected AMS Access_6\.3\.2_x64-setup\.exe, made/],
};
for (const [what, [change, message]] of Object.entries(REFUSED))
  test(`refused: ${what}`, (t) => {
    const { dir, tools, normalIsBack } = build(t, change);
    assert.throws(() => buildOffline(dir, [], tools), message);
    normalIsBack();
  });

test("a bundler that fails leaves the normal installer where it was", (t) => {
  const { dir, tools, normalIsBack } = build(t);
  const bundle = () => {
    throw new Error("no network");
  };
  assert.throws(() => buildOffline(dir, [], { ...tools, bundle }), /no network/);
  normalIsBack();
});

test("only the normal installer's name is turned into an offline one", () => {
  assert.equal(offlineName(NORMAL), OFFLINE);
  assert.throws(() => offlineName(OFFLINE), /not the normal installer/);
});

test("the offline configuration changes the WebView2 and nothing else", () => {
  const folder = path.join(import.meta.dirname, "../apps/desktop/src-tauri");
  const read = (name) => JSON.parse(readFileSync(path.join(folder, name), "utf8"));
  const { $schema: _, ...offline } = read("tauri.offline.conf.json");
  assert.deepEqual(offline, {
    bundle: { windows: { webviewInstallMode: { type: "offlineInstaller", silent: true } } },
  });
  // The normal installer stays small: it downloads WebView2 when it is missing.
  assert.equal(read("tauri.conf.json").bundle.windows.webviewInstallMode, undefined);
});
