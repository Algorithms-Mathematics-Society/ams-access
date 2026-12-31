// Runs the Rust tests that are marked `#[ignore]` because they change the computer
// they run on, or need a desktop of their own. Each gets a container with nothing in
// it but the test program, and only the rights that this test needs.
//
//   node scripts/system-tests/linux/ignored-tests.mjs [part of a test's name]
//
// Needs Docker and the Rust setup. UBUNTU: where the test programs are built, 22.04 as
// in CI. On a newer computer say so, the programs do not start in an older container.
// The guard beside this file makes sure that every ignored test has its place here.

import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));

const OWN_DESKTOP = {
  flags: ["--network", "none", "--user", "candidate", "--env", "DISPLAY=:99"],
  // XSERVER: the process that one of the tests stops for a while. Another one knows how
  // much of a screen of this size its window covers.
  shell: `Xvfb :99 -screen 0 1600x900x24 -nolisten tcp >/dev/null 2>&1 & export XSERVER=$!
    until xdpyinfo >/dev/null 2>&1; do sleep 0.1; done
    openbox >/dev/null 2>&1 &
    until xprop -root _NET_SUPPORTING_WM_CHECK | grep -q '#'; do sleep 0.1; done
    exec "$@"`,
};
const OWN_SETTINGS = {
  flags: ["--network", "none", "--user", "candidate", "--env", "XDG_CURRENT_DESKTOP=GNOME"],
  shell: 'exec dbus-run-session -- "$@"',
};
// The firewall belongs to the container's own network.
const OWN_FIREWALL = {
  flags: ["--user", "root", "--cap-add", "NET_ADMIN", "--cap-add", "NET_RAW"],
};
const SMALL_DISK = {
  flags: [
    ...["--network", "none", "--user", "candidate", "--env", "AMS_SMALL_DISK=/small"],
    ...["--tmpfs", "/small:size=256k,mode=1777"],
  ],
};

const desktop = "linux::overlay_scan::tests";
export const TESTS = [
  [
    "network-helper",
    "helper::bounded_firewall_tests::real_rules_leave_no_gap_and_survive_a_failed_change",
    OWN_FIREWALL,
  ],
  ["platform-rs", "linux::tests::real_settings_are_locked_in_time_and_come_back", OWN_SETTINGS],
  [
    "platform-rs",
    "linux::tests::real_settings_stay_recorded_while_their_service_hangs",
    OWN_SETTINGS,
  ],
  ["platform-rs", `${desktop}::real_windows_are_seen_where_they_are`, OWN_DESKTOP],
  [
    "platform-rs",
    `${desktop}::a_desktop_that_hangs_is_a_failed_look_and_the_next_one_works`,
    OWN_DESKTOP,
  ],
  ["platform-rs", `${desktop}::the_topmost_window_is_seen_however_many_there_are`, OWN_DESKTOP],
  ["platform-rs", `${desktop}::the_window_a_desktop_draws_through_is_nothing`, OWN_DESKTOP],
  ["platform-rs", `${desktop}::an_exam_looks_at_the_desktop_and_tells_what_it_closed`, OWN_DESKTOP],
  [
    "platform-rs",
    `${desktop}::leaving_the_exam_for_a_program_is_one_entry_and_told_soon`,
    OWN_DESKTOP,
  ],
  ["ams-access", "event_store::tests::a_disk_without_a_free_byte", SMALL_DISK],
];

/** Ignored tests that run somewhere else (`file` has to say `calls`), or nowhere, and why. */
export const NOT_HERE = {
  an_exam_without_administrator_rights: {
    why: "a new Windows user; a_normal_user_gets_every_setting_that_is_the_users_own starts it",
    file: ".github/workflows/ci.yml",
    calls: 'AMS_TEST_NORMAL_USER: "1"',
  },
  closes_the_overview_of_the_running_shell: {
    why: "needs a GNOME Shell",
    file: ".github/workflows/linux-lab.yml",
    calls: "scripts/system-tests/gnome-overview/lab.sh",
  },
  an_exam_window_for_the_system_test: {
    why: "needs a GNOME Shell; the exam that another program covers there",
    file: ".github/workflows/linux-lab.yml",
    calls: "scripts/system-tests/gnome-overview/lab.sh",
  },
  the_running_desktop_agrees: {
    why: "needs a desktop with its services; the tests beside it ask a made-up one",
  },
  show_a_window: { why: "no test: the other programs that the tests on a desktop start" },
  the_cost_of_a_look: { why: "measures and prints, there is nothing it could fail on" },
  follows_the_rules_of_the_real_helper: { why: "runs until it is stopped, for a look by hand" },
};

/** `package -> its test program`, built if need be with what `cargo test --workspace` uses. */
function testPrograms() {
  const out = execFileSync(
    "cargo",
    ["test", "--workspace", "--locked", "--no-run", "--message-format=json"],
    { cwd: root, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "inherit"] }
  );
  const programs = new Map();
  for (const line of out.split("\n").filter((it) => it.startsWith("{"))) {
    const built = JSON.parse(line);
    if (!built.executable || !built.profile?.test) continue;
    const name = path.basename(path.dirname(built.manifest_path));
    const main =
      built.target.kind.some((kind) => kind.endsWith("lib")) || name === "network-helper";
    if (main) programs.set(name === "src-tauri" ? "ams-access" : name, built.executable);
  }
  return programs;
}

/** Whether the test was really run and has passed. A name that matches nothing is no success. */
export const hasPassed = ({ status, stdout }) =>
  status === 0 && /^test result: ok\. 1 passed; 0 failed;/m.test(stdout);

function run(image, program, test, { flags, shell = 'exec "$@"' }) {
  const words = [test, "--ignored", "--exact", "--nocapture", "--test-threads=1"];
  return spawnSync(
    "docker",
    [
      ...["run", "--rm", "--init", "--cap-drop", "ALL", "--security-opt", "no-new-privileges"],
      ...["--memory", "2g", "--pids-limit", "500", "--ulimit", "core=0"],
      ...["--volume", `${program}:/test-program:ro`, ...flags, image],
      ...["timeout", "120", "bash", "-c", shell, "test", "/test-program", ...words],
    ],
    { encoding: "utf8" }
  );
}

function main([part = ""]) {
  const wanted = TESTS.filter(([, test]) => test.includes(part));
  const ubuntu = process.env.UBUNTU ?? "22.04";
  const programs = testPrograms();
  execFileSync(path.join(root, "tests/linux-e2e/docker/image.sh"), ["desktop", ubuntu], {
    stdio: "inherit",
  });
  const failed = wanted.filter(([name, test, place]) => {
    const began = Date.now();
    const program = programs.get(name);
    if (!program) throw new Error(`cargo built no test program for ${name}`);
    const result = run(`ams-linux-e2e-desktop:${ubuntu}`, program, test, place);
    const passed = hasPassed(result);
    const seconds = Math.round((Date.now() - began) / 1000);
    console.log(`${passed ? "passed" : "FAILED"}  ${name} ${test} (${seconds} s)`);
    if (!passed) console.log(`${result.stdout}\n${result.stderr}`);
    return !passed;
  });
  console.log(`${wanted.length - failed.length} of ${wanted.length} passed`);
  return failed.length > 0 || wanted.length === 0 ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
