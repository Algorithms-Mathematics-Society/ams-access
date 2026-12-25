// The password field itself, not only the function that shapes its text: a
// limit on the field cuts a paste before that function ever sees it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as format from "./slip-format.ts";

const { outputText } = ts.transpileModule(
  readFileSync(new URL("./SlipForm.tsx", import.meta.url), "utf8"),
  {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }
);

/** The real form, with a browser's rules for text that enters a field. */
function form() {
  const values = { loginId: "", password: "" };
  const jsx = (type, props) => ({ type, props });
  const exports = {};
  new Function("require", "exports", outputText)((name) => {
    if (name === "react") return { useState: (value) => [value, () => {}] };
    if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
    if (name === "./slip-format") return format;
    return new Proxy({}, { get: (_, key) => (key === "default" ? {} : key) });
  }, exports);
  const find = (node, id) => {
    if (Array.isArray(node)) return node.map((child) => find(child, id)).find(Boolean);
    if (!node || typeof node !== "object") return undefined;
    return node.props?.id === id ? node.props : find(node.props?.children, id);
  };
  const input = (id) =>
    find(
      exports.SlipForm({
        ...values,
        setLoginId: (value) => (values.loginId = value),
        setPassword: (value) => (values.password = value),
        loading: false,
        error: null,
        onSubmit() {},
      }),
      id
    );
  /** Put `text` over the selection `[start, end)`, as a browser does: the
   * field may refuse it first, then `maxLength` and the single line cut it.
   * True when the field refused, so nothing moved, the caret included. */
  const enter = (id, text, inputType, start, end, clipboardData = { getData: () => text }) => {
    const { value, maxLength = Infinity, onChange, onPaste, onBeforeInput } = input(id);
    let refused = false;
    const event = {
      currentTarget: { value, selectionStart: start, selectionEnd: end },
      preventDefault: () => (refused = true),
    };
    if (inputType === "insertFromPaste") onPaste?.({ ...event, clipboardData });
    if (!refused) onBeforeInput?.({ ...event, data: text });
    if (refused) return true;
    const kept = value.slice(0, start) + value.slice(end);
    const added = text.replace(/[\r\n]/g, "").slice(0, Math.max(0, maxLength - kept.length));
    if (!added && start === end) return false;
    onChange({
      target: { value: value.slice(0, start) + added + value.slice(end) },
      nativeEvent: { inputType },
    });
    return false;
  };
  const put = (inputType) => (id, text, start, end, clipboardData) => {
    const all = input(id).value.length;
    return enter(id, text, inputType, start ?? 0, end ?? start ?? all, clipboardData);
  };
  return {
    values,
    /** Over everything in the field, or at `start`, or over `[start, end)`. */
    paste: put("insertFromPaste"),
    /** All in one piece, as a password manager or dictation does. */
    insert: put("insertText"),
    type: (text, at) => {
      for (const letter of text) {
        const position = at ?? input("login-password").value.length;
        enter("login-password", letter, "insertText", position, position);
      }
    },
  };
}
const FULL = "ABCD-EFGH-JKMN";
function fullForm() {
  const field = form();
  field.type("ABCDEFGHJKMN");
  return field;
}

test("a whole password that arrives in one piece is taken", () => {
  for (const text of [FULL, `${FULL} `, ` ${FULL}`, "ABCD EFGH JKMN. "]) {
    const field = form();
    field.insert("login-password", text);
    assert.equal(field.values.password, FULL, JSON.stringify(text));
  }
  for (const text of ["WXYZ-WXYZ-WXYZ ", "WXYZ WXYZ WXYZ. "]) {
    const field = fullForm();
    field.insert("login-password", text);
    assert.equal(field.values.password, "WXYZ-WXYZ-WXYZ", `${text} over the old one`);
  }
});

test("a new password pasted anywhere into a full field replaces it", () => {
  for (const at of [0, 6, 14]) {
    const field = fullForm();
    field.paste("login-password", " WXYZ-WXYZ-WXYZ\n", at);
    assert.equal(field.values.password, "WXYZ-WXYZ-WXYZ", `at ${at}`);
  }
});

test("a full field refuses anything else, so the caret stays where it is", () => {
  for (const at of [0, 3, 6, 14])
    for (const [how, text] of [
      ["insert", "x"],
      ["insert", " "],
      ["paste", "x"],
      ["paste", "WXYZ"],
      ["paste", "WXYZ WXYZ WXYZ"],
    ]) {
      const field = fullForm();
      assert.equal(field[how]("login-password", text, at), true, `${how} ${text} at ${at}`);
      assert.equal(field.values.password, FULL, `${how} ${text} at ${at}`);
    }
  // Over a selection it is a correction.
  const field = fullForm();
  assert.equal(field.insert("login-password", "x", 1, 2), false);
  assert.equal(field.values.password, "AXCD-EFGH-JKMN");
});

test("a paste event without clipboard data does not break the field", () => {
  const field = form();
  field.paste("login-password", ` ${FULL}`, 0, 0, null);
  assert.equal(field.values.password, FULL);
});

test("Enter in a full field is left to the form", () => {
  for (const text of ["\n", "\r"])
    assert.equal(fullForm().insert("login-password", text, 14), false);
});

test("a pasted password keeps all twelve characters", () => {
  for (const [name, text] of [
    ["as issued", "ABCD-EFGH-JKMN"],
    ["a space in front", " ABCD-EFGH-JKMN"],
    ["several spaces in front", "    ABCD-EFGH-JKMN"],
    ["a space behind", "ABCD-EFGH-JKMN "],
    ["a line break at the end", "ABCD-EFGH-JKMN\r\n"],
    ["a line break and a space in front", "\n ABCD-EFGH-JKMN"],
    ["no hyphens", "ABCDEFGHJKMN"],
    ["spaces for hyphens, and one in front", " ABCD EFGH JKMN"],
    ["lower case", " abcd-efgh-jkmn"],
    ["more than twelve characters", " ABCD-EFGH-JKMN-PQRS"],
    ["a label in front", "Password: ABCD-EFGH-JKMN"],
    ["a label in front, lower case", "password abcd-efgh-jkmn\n"],
    ["a label, no hyphens", "Password: ABCDEFGHJKMN"],
    ["a label on its own line", "Login ID: test-student\nPassword : abcdefghjkmn\n"],
    ...[0x2010, 0x2011, 0x2012, 0x2013, 0x2014, 0x2015, 0x2212].map((code) => [
      `a label, and U+${code.toString(16)} for hyphens`,
      `Password: ${["ABCD", "EFGH", "JKMN"].join(String.fromCodePoint(code))}`,
    ]),
  ]) {
    const field = form();
    field.paste("login-password", text);
    assert.equal(field.values.password, "ABCD-EFGH-JKMN", name);
    // And over another password already there.
    const old = form();
    old.type("WXYZWXYZWXYZ");
    old.paste("login-password", text);
    assert.equal(old.values.password, "ABCD-EFGH-JKMN", `${name}, pasted over`);
  }
});

test("a typed password is the same as before", () => {
  for (const text of ["ABCDEFGHJKMN", "abcd-efgh-jkmn", "ABCD-EFGH-JKMNPQ"]) {
    const field = form();
    field.type(text);
    assert.equal(field.values.password, "ABCD-EFGH-JKMN", text);
  }
});

test("a key pressed inside a full password does not push its last letter out", () => {
  const field = form();
  field.type("ABCDEFGHJKMN");
  for (const at of [0, 6, 14]) {
    field.type("X", at);
    assert.equal(field.values.password, "ABCD-EFGH-JKMN", `at ${at}`);
  }
});

test("a pasted login ID of the longest kind is not cut", () => {
  const field = form();
  const id = "a".repeat(64);
  field.paste("login-id", `  ${id}@access.amsaccess.com \n`);
  assert.equal(field.values.loginId, id);
});
