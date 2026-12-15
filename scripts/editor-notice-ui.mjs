// The editor's transient notice stays inside the window (V29, PR #537 pass 2).
//
// The notice that says a file is too deeply nested or too large to format (it
// also carries the paste notice) was centred with no width bound and no
// wrapping, so at 1024x640 its right edge sat outside the viewport.
import assert from "node:assert/strict";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const NESTED = "int main()\n" + "{\n".repeat(700) + "}\n".repeat(700);

export async function runEditorNoticeScenes({ openScene, contest, capture }) {
  const summary = [];
  for (const theme of ["dark", "light"]) {
    for (const viewport of [
      { width: 1024, height: 640 },
      { width: 1366, height: 768 },
    ]) {
      const scene = `EditorNotice/format-refused-${viewport.width}x${viewport.height}-${theme}`;
      const { page, context } = await openScene(scene, {
        team: null,
        theme,
        viewport,
        extra: {
          [`/contests/${contest}/team`]: (route, json) =>
            json({ detail: "this contest is not a team round" }, 404),
        },
      });
      await page.locator(".cm-content").first().waitFor({ timeout: 30_000 });
      await page.locator(".cm-content").first().click();
      await page.keyboard.press("Control+A");
      await page.keyboard.insertText(NESTED);
      await delay(300);
      await page.getByRole("button", { name: "Format code", exact: true }).click();
      await page.getByText("too deeply nested", { exact: false }).first().waitFor();
      await delay(200);
      const box = await page.evaluate(() => {
        const notice = [...document.querySelectorAll("[role=status]")].find((el) =>
          el.textContent.includes("too deeply nested")
        );
        const r = notice.getBoundingClientRect();
        const pane = notice.parentElement.getBoundingClientRect();
        return {
          left: r.left,
          right: r.right,
          viewport: innerWidth,
          paneLeft: pane.left,
          paneRight: pane.right,
        };
      });
      await capture(page, `editor-notice-${viewport.width}x${viewport.height}-${theme}`);
      const findings = [
        (box.right > box.viewport || box.left < 0) &&
          `notice outside the window: ${JSON.stringify(box)}`,
        (box.right > box.paneRight + 1 || box.left < box.paneLeft - 1) &&
          `notice wider than the editor pane: ${JSON.stringify(box)}`,
      ].filter(Boolean);
      console.log(`NOTICE ${findings.length ? "FAIL" : "OK  "} ${scene} ${JSON.stringify(box)}`);
      summary.push({ scene, findings });
      await context.close();
    }
  }
  const failed = summary.filter((s) => s.findings.length);
  assert.equal(
    failed.length,
    0,
    failed.map((s) => `${s.scene}: ${s.findings.join("; ")}`).join("\n")
  );
  return summary;
}
