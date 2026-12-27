/**
 * Only the part "program" of side-buttons.mjs, again and again, on two test programs in
 * turn: does the page see the side buttons, and does it
 * still answer after them?
 *
 *   node side-buttons-repeated.mjs <times each> <name>=<test program> <name>=<test program>
 *
 * Every round is one line of rounds.jsonl, written at once.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { openProbeChannel } from "./lib/probe-channel.mjs";
import { sleep } from "./lib/process.mjs";

const [times, ...programs] = process.argv.slice(2);
const system = await import(
  process.platform === "win32" ? "./windows/side-buttons.mjs" : "./macos/side-buttons.mjs"
);
const folder = path.resolve(process.env.SYSTEM_TEST_ARTEFACTS ?? "side-buttons-repeated");
mkdirSync(folder, { recursive: true });
await system.prepare();

const said = (work) => work.catch(({ message }) => ({ error: message.slice(0, 1_500) }));

/** What the system says about a program whose page does not answer. */
async function lookAround(app, channel) {
  const seen = { running: app.exitCode === undefined ? "yes" : `ended: ${app.exitCode}` };
  seen.window = await said(system.windowOf(app));
  seen.page = await said(system.look(app));
  seen.later = await said(channel.lastPress(20_000));
  seen.pageLater = await said(system.look(app));
  seen.lock = await said(system.lockState(app));
  return seen;
}

async function round(name, program, number) {
  const result = { name, number, began: new Date().toISOString(), answers: {} };
  let app;
  let step = "stop the last one";
  await system.stopAll();
  const channel = await openProbeChannel();
  try {
    step = "start";
    app = await system.startTest(program);
    await channel.nextPage(0);
    step = "lock";
    if (!(await channel.invoke("lock_desktop"))) throw new Error("no lockdown");
    await sleep(3_000);
    const { x, y, width, height } = await system.windowOf(app);
    const place = { x: Math.round(x + width * 0.3), y: Math.round(y + height * 0.8) };
    for (const button of ["back", "forward"]) {
      step = button;
      await system.pointer(button, place);
      const pressed = Date.now();
      const { button: seen } = (await channel.lastPress()) ?? {};
      result.answers[button] = { seen, ms: Date.now() - pressed };
    }
    result.seen = result.answers.back.seen === 3 && result.answers.forward.seen === 4;
    // Then as often as side-buttons.mjs asks when it does not get the button it waits for.
    step = "ask on";
    result.asked = 0;
    for (const end = Date.now() + 15_000; Date.now() < end; await sleep(250)) {
      await channel.lastPress();
      result.asked += 1;
    }
    step = "an ordinary click";
    await system.pointer("click", place);
    result.click = (await channel.lastPress())?.button;
    result.ok = result.click === 0;
  } catch (error) {
    result.ok = false;
    result.step = step;
    result.error = error.message;
    if (app) result.around = await lookAround(app, channel);
  }
  result.pages = channel.pageCount();
  const notes = channel.notes();
  result.cut = notes.filter(({ closed, answered }) => closed && !answered).length;
  writeFileSync(path.join(folder, `notes-${name}-${number}.json`), JSON.stringify(notes));
  await channel.close();
  return result;
}

let failed = 0;
for (let number = 1; number <= Number(times); number += 1) {
  // Each goes first as often as the other.
  for (const one of number % 2 ? programs : programs.toReversed()) {
    const [name, program] = one.split("=");
    const result = await round(name, program, number).catch((error) => ({
      ...{ name, number, ok: false, step: "around the round", error: error.message },
    }));
    if (!result.ok) failed += 1;
    appendFileSync(path.join(folder, "rounds.jsonl"), `${JSON.stringify(result)}\n`);
    console.log(JSON.stringify(result).slice(0, 2_000));
  }
}
await system.stopAll();
console.log(`${failed} rounds without an answer`);
process.exit(0);
