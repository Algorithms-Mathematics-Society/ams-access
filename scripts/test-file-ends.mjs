/**
 * Loaded into every test file with `node --test --import`: a file that leaves a timer
 * or a connection open ends by itself, fails, and says so.
 *
 * Alone, `node --test` waits for such a file for ever. Its `--test-force-exit` ends
 * every file as soon as the last test is done, and then the last results of a file can
 * get lost: they are missing in the count, and a failed one has no name.
 */
import path from "node:path";
import process from "node:process";
import { after } from "node:test";

const WAIT_MS = 5_000;
// Taken now: a test may put its own clock in place of this one.
const { setTimeout } = globalThis;

// Only in a file, not in the process that starts the files.
if (process.env.NODE_TEST_CONTEXT)
  after(() => {
    // Does not keep the file open itself, so it only comes when something else does.
    setTimeout(() => {
      const open = [...new Set(process.getActiveResourcesInfo())].join(", ");
      const file = path.basename(process.argv[1] ?? "");
      console.error(`${file}: every test is done, but something is still open: ${open}`);
      process.exit(1);
    }, WAIT_MS).unref();
  });
