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
  /** Put `text` over the selection `[start, end)`, as typing or pasting does. */
  const enter = (id, text, inputType, start, end) => {
    const { value, maxLength = Infinity, onChange } = input(id);
    const kept = value.slice(0, start) + value.slice(end);
    // One line only, and nothing beyond `maxLength`.
    const added = text.replace(/[\r\n]/g, "").slice(0, Math.max(0, maxLength - kept.length));
    if (!added && start === end) return;
    onChange({
      target: { value: value.slice(0, start) + added + value.slice(end) },
      nativeEvent: { inputType },
    });
  };
  return {
    values,
    paste: (id, text) => enter(id, text, "insertFromPaste", 0, input(id).value.length),
    type: (text, at) => {
      for (const letter of text) {
        const position = at ?? input("login-password").value.length;
        enter("login-password", letter, "insertText", position, position);
      }
    },
  };
}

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
  ]) {
    const field = form();
    field.paste("login-password", text);
    assert.equal(field.values.password, "ABCD-EFGH-JKMN", name);
    // And again over the password already there.
    field.paste("login-password", text);
    assert.equal(field.values.password, "ABCD-EFGH-JKMN", `${name}, pasted over`);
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
