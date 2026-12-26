import { existsSync, readdirSync, readFileSync } from "node:fs";
/** The source of the contest room for tests that read it: client.tsx, then the files it was split into, by name. */
export function roomSource() {
  const folder = new URL("./room/", import.meta.url);
  const parts = existsSync(folder)
    ? readdirSync(folder)
        .filter((name) => /\.tsx?$/.test(name))
        .sort()
    : [];
  return [new URL("./client.tsx", import.meta.url), ...parts.map((name) => new URL(name, folder))]
    .map((url) => readFileSync(url, "utf8").replaceAll("\r\n", "\n"))
    .join("\n");
}
