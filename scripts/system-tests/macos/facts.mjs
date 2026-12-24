import { writeFileSync } from "node:fs";

/**
 * What a real Mac does where nobody knows it yet. A fact is written down and
 * never fails the test: `record` keeps the answer, or the error in its place.
 */
export function factBook(file) {
  const facts = {};
  return async function record(name, find) {
    try {
      facts[name] = (await find()) ?? null;
    } catch (error) {
      facts[name] = { error: error.message };
    }
    writeFileSync(file, `${JSON.stringify(facts, null, 2)}\n`);
    console.log(`fact ${name}: ${JSON.stringify(facts[name])}`);
    return facts[name];
  };
}

/** Each call notes the milliseconds since the one before it, and returns all of them. */
export function stopwatch(now = () => performance.now()) {
  const parts = {};
  let last = now();
  return (part) => {
    const at = now();
    parts[part] = Math.round(at - last);
    last = at;
    return { ...parts };
  };
}
