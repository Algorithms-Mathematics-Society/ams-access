/** Hooks that only run on some renders.
 *
 * React identifies a hook by its call order, so a component that calls one
 * number of hooks on one render and a different number on the next throws
 * "rendered more hooks than during the previous render" -- a crash, not a
 * warning, and in a production build its message is a numeric code. This
 * repository has no ESLint, so `react-hooks/rules-of-hooks` never ran, and a
 * single `useEffect` placed below an early return shipped in 5.2.0 and took
 * down the team lobby on every machine for a whole live round.
 *
 * Two shapes are reported, which together are that rule's substance:
 *   - a hook call nested inside a condition, loop, `&&`/`||`/`?:`, or a
 *     try/catch inside the component;
 *   - a hook call in a component's top-level statements after an earlier
 *     top-level statement that can return.
 *
 * Hooks inside a nested function are that function's business, not the
 * component's, so they are skipped unless the nested function is itself a
 * component or a custom hook.
 */
import ts from "typescript";
import { readFileSync } from "node:fs";

const HOOK = /^use[A-Z0-9]/;
const isHookName = (name) => HOOK.test(name);
/** `useThing(...)` or `React.useThing(...)`. */
function hookCallName(node) {
  if (!ts.isCallExpression(node)) return null;
  const callee = node.expression;
  if (ts.isIdentifier(callee) && isHookName(callee.text)) return callee.text;
  if (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.name) &&
    isHookName(callee.name.text)
  )
    return callee.name.text;
  return null;
}
/** A component (`Thing`) or a custom hook (`useThing`); hooks may run in both. */
function hookScopeName(node) {
  const named = (name) => (name && (/^[A-Z]/.test(name) || isHookName(name)) ? name : null);
  if (ts.isFunctionDeclaration(node)) return named(node.name?.text);
  if (ts.isFunctionExpression(node)) return named(node.name?.text);
  if (
    (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
    ts.isVariableDeclaration(node.parent) &&
    ts.isIdentifier(node.parent.name)
  )
    return named(node.parent.name.text);
  return null;
}
/** Every statement that could hand control back before the statements after it. */
function canReturn(statement) {
  let found = false;
  const walk = (node) => {
    if (found) return;
    // A return inside a nested function belongs to that function.
    if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node))
      return;
    if (ts.isReturnStatement(node) || ts.isThrowStatement(node)) {
      found = true;
      return;
    }
    ts.forEachChild(node, walk);
  };
  walk(statement);
  return found;
}

export function conditionalHooks(fileName, source) {
  const file = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  const findings = [];
  const at = (node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;

  function scanScope(fn, scopeName) {
    const body = fn.body;
    if (!body || !ts.isBlock(body)) return;
    // Statements after one that can return are not reached on every render.
    let afterReturn = false;
    for (const statement of body.statements) {
      scanStatement(statement, scopeName, afterReturn, false);
      if (!afterReturn && canReturn(statement)) afterReturn = true;
    }
  }

  function scanStatement(node, scopeName, afterReturn, branched) {
    const walk = (current, inBranch) => {
      // A nested component or custom hook owns its own hook order.
      const nested = hookScopeName(current);
      if (
        nested &&
        (ts.isFunctionDeclaration(current) ||
          ts.isFunctionExpression(current) ||
          ts.isArrowFunction(current))
      ) {
        scanScope(current, nested);
        return;
      }
      // An ordinary nested function's hooks are reported by the rules of its
      // own scope, which is not a component; React never runs them in order.
      if (
        ts.isFunctionDeclaration(current) ||
        ts.isFunctionExpression(current) ||
        ts.isArrowFunction(current)
      )
        return;

      const name = hookCallName(current);
      if (name && (inBranch || afterReturn))
        findings.push({
          line: at(current),
          scope: scopeName,
          hook: name,
          why: inBranch ? "inside a condition" : "after an early return",
        });

      const branches =
        ts.isIfStatement(current) ||
        ts.isConditionalExpression(current) ||
        ts.isSwitchStatement(current) ||
        ts.isForStatement(current) ||
        ts.isForOfStatement(current) ||
        ts.isForInStatement(current) ||
        ts.isWhileStatement(current) ||
        ts.isDoStatement(current) ||
        ts.isTryStatement(current) ||
        (ts.isBinaryExpression(current) &&
          [
            ts.SyntaxKind.AmpersandAmpersandToken,
            ts.SyntaxKind.BarBarToken,
            ts.SyntaxKind.QuestionQuestionToken,
          ].includes(current.operatorToken.kind));
      // One child of each of these runs every time the statement is reached:
      // the test itself. `a ?? use()` is conditional; `use() ?? a` is not.
      const always = ts.isIfStatement(current)
        ? current.expression
        : ts.isConditionalExpression(current)
          ? current.condition
          : ts.isBinaryExpression(current)
            ? current.left
            : ts.isSwitchStatement(current)
              ? current.expression
              : ts.isWhileStatement(current)
                ? current.expression
                : ts.isForOfStatement(current) || ts.isForInStatement(current)
                  ? current.expression
                  : ts.isForStatement(current)
                    ? current.initializer
                    : null;
      ts.forEachChild(current, (child) => walk(child, inBranch || (branches && child !== always)));
    };
    walk(node, branched);
  }

  const visit = (node) => {
    const scope = hookScopeName(node);
    if (
      scope &&
      (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node))
    ) {
      scanScope(node, scope);
      return;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(file, visit);
  return findings;
}

export function scanFile(path) {
  return conditionalHooks(path, readFileSync(path, "utf8"));
}
