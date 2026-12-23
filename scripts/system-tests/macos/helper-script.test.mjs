import assert from "node:assert/strict";
import test from "node:test";
import { helperScript } from "./helper-script.mjs";

const PATHS = {
  helper_binary: '/Applications/A "B".app/helper',
  plist_source: "/Applications/AMS Access.app/helper.plist",
  client_binary: "/Applications/AMS Access.app/Contents/MacOS/ams-access",
};

test("takes the real install script, with paths filled in and without the password prompt", () => {
  const script = helperScript("install_network_helper", PATHS);
  assert.match(script, /set helperBinary to "\/Applications\/A \\"B\\"\.app\/helper"/);
  assert.match(script, /set helperSocket to "\/private\/var\/run\/ams-proctor\.sock"/);
  assert.match(script, /launchctl bootstrap system " & quoted form of plistDest$/);
  assert.doesNotMatch(script, /administrator|prompt|\{\w+\}/);
});

test("takes the real uninstall script", () => {
  const script = helperScript("uninstall_network_helper");
  assert.match(
    script,
    /bootout system '\/Library\/LaunchDaemons\/com\.ams\.access\.networkhelper\.plist'/
  );
  assert.match(script, /rm -f '\/Library\/PrivilegedHelperTools\//);
  assert.doesNotMatch(script, /administrator|\{\w+\}/);
});

test("fails when the app's source no longer has the expected shape", () => {
  assert.throws(() => helperScript("install_network_helper", {}, "fn other() {}"), /no script/);
  const twice =
    'pub fn f(\nr#"x with administrator privileges y with administrator privileges"#\n}\n';
  assert.throws(() => helperScript("f", {}, twice), /exactly one/);
  assert.throws(
    () => helperScript("f", {}, 'pub fn f(\nr#"{NAME} with administrator privileges"#\n}\n'),
    /no text constant NAME/
  );
});
