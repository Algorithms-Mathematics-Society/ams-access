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
  // The text cursor of the last field that changed.
  const caret = { at: 0 };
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
    change(id, onChange, value.slice(0, start) + added + value.slice(end), start + added.length, {
      inputType,
    });
    return false;
  };
  /** The browser has changed the field and put the cursor at `at`. Text that a script
   * writes afterwards moves it to the end, and only another call moves it back. */
  function change(id, onChange, text, at, nativeEvent) {
    caret.at = at;
    let value = text;
    const target = {
      get value() {
        return value;
      },
      set value(next) {
        if (next !== value) caret.at = next.length;
        value = next;
      },
      get selectionStart() {
        return caret.at;
      },
      setSelectionRange: (start) => {
        caret.at = Math.min(start, value.length);
      },
    };
    onChange({ target, currentTarget: target, nativeEvent });
    // React writes the new state into the field when it is not there already.
    target.value = id === "login-id" ? values.loginId : values.password;
  }
  const put = (inputType) => (id, text, start, end, clipboardData) => {
    const all = input(id).value.length;
    return enter(id, text, inputType, start ?? 0, end ?? start ?? all, clipboardData);
  };
  /** One key at the cursor, as somebody corrects a text. */
  const press = (id, key) => {
    const { value, onChange } = input(id);
    const at = caret.at;
    if (key === "Backspace" && at > 0)
      change(id, onChange, value.slice(0, at - 1) + value.slice(at), at - 1, {
        inputType: "deleteContentBackward",
      });
    else if (key === "Delete" && at < value.length)
      change(id, onChange, value.slice(0, at) + value.slice(at + 1), at, {
        inputType: "deleteContentForward",
      });
    else if (key.length === 1) enter(id, key, "insertText", at, at);
  };
  return {
    values,
    /** Puts the cursor behind `at` characters, then presses the keys one by one. */
    correct: (id, at, ...keys) => {
      caret.at = at;
      for (const key of keys) press(id, key);
      return values[id === "login-id" ? "loginId" : "password"];
    },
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

test("a character corrected inside the password goes where the wrong one was", () => {
  for (const [at, keys, want] of [
    [7, ["Backspace", "x"], "ABCD-EXGH-JKMN"],
    [3, ["Delete", "z"], "ABCZ-EFGH-JKMN"],
    // The first and the last of a group, from both sides of its hyphen.
    [6, ["Backspace", "q"], "ABCD-QFGH-JKMN"],
    [5, ["Backspace", "Backspace", "q"], "ABCQ-EFGH-JKMN"],
    [4, ["Backspace", "q"], "ABCQ-EFGH-JKMN"],
    [4, ["Delete", "Delete", "q"], "ABCD-QFGH-JKMN"],
    [14, ["Backspace", "q"], "ABCD-EFGH-JKMQ"],
    [0, ["Delete", "Delete", "q", "r"], "QRCD-EFGH-JKMN"],
    // Two in a row, over a hyphen.
    [7, ["Backspace", "Backspace", "Backspace", "x", "y", "z"], "ABCX-YZGH-JKMN"],
  ])
    assert.equal(
      fullForm().correct("login-password", at, ...keys),
      want,
      `at ${at}: ${keys.join(" ")}`
    );
});

test("a sign that no password has does not move the cursor", () => {
  const field = form();
  field.type("ABCDEFGH");
  assert.equal(field.correct("login-password", 2, ".", "x"), "ABXC-DEFG-H");
});

test("a capital inside the login ID stays where it was typed", () => {
  const field = form();
  field.paste("login-id", "ayush.s-kwd");
  assert.equal(field.correct("login-id", 9, "Q", "M"), "ayush.s-kqmwd");
  const spaced = form();
  spaced.paste("login-id", "ayush.s-kwd");
  assert.equal(spaced.correct("login-id", 0, " ", "X"), "xayush.s-kwd");
});

test("a pasted login ID of the longest kind is not cut", () => {
  const field = form();
  const id = "a".repeat(64);
  field.paste("login-id", `  ${id}@access.amsaccess.com \n`);
  assert.equal(field.values.loginId, id);
});
