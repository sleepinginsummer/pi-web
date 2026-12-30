import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// The composer as a phone renders it, with useIsMobile aliased to a fixture, in
// a process of its own (SessionSidebar.tabs.test.mjs says why, and why the
// alias takes this form).
const mobileHook = fileURLToPath(new URL("../hooks/useIsMobile", import.meta.url))
  .replaceAll("\\", "/")
  .replace(/^[a-z]:/, (drive) => drive.toUpperCase());
const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
  alias: { [mobileHook]: fileURLToPath(new URL("./__fixtures__/phone-viewport.mjs", import.meta.url)) },
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nContext } = await jiti.import("@/hooks/useI18n");
const { createEnglishTestProvider } = await import("./__fixtures__/i18n-provider.mjs");
const I18nProvider = createEnglishTestProvider(I18nContext);
const { setDraft } = await jiti.import("@/lib/draft-store");
const { ChatInput } = await jiti.import("./ChatInput.tsx");

/** The names of the composer row's buttons in order, and the folded controls' markup. */
function render(props) {
  const html = renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(ChatInput, {
    onSend() {}, onAbort() {}, onQueuedSubmit() {}, onSideChat() {},
    modelState: { list: [], names: {}, scopeWarnings: [], dataDiagnostics: [] }, modelActions: {}, ...props,
  })));
  const [row, controls = ""] = html.split(/class="(?:chat-input-controls|composer-mobile-meta)"/);
  const buttons = row.slice(row.indexOf("<textarea")).matchAll(/<button\b[^>]*aria-label="([^"]+)"/g);
  return { row: [...buttons].map((match) => match[1]), controls };
}

test("the fixture stands in for the whole hook module", async () => {
  const hookSource = await readFile(new URL("../hooks/useIsMobile.ts", import.meta.url), "utf8");
  const fixture = await import("./__fixtures__/phone-viewport.mjs");
  const exported = [...hookSource.matchAll(/^export (?:const|function) (\w+)/gm)].map((match) => match[1]);
  assert.deepEqual(Object.keys(fixture).sort(), exported.sort());
});

test("on a phone a run's Stop starts the row under the draft, and the folded controls have none", () => {
  const { row, controls } = render({ isStreaming: true, mobileCollapsibleControls: true });
  assert.deepEqual(row, ["Stop agent", "Side chat", "Steer", "Follow-up"]);
  assert.doesNotMatch(controls, /title="Stop agent"/);
});

test("手机运行时底栏将完整模型名与思考强度分开，关闭思考时只留模型名", () => {
  const name = "Long-Model-Name-".repeat(6);
  for (const thinkingLevel of ["high", "off"]) {
    const { controls } = render({
      isStreaming: true, mobileCollapsibleControls: true,
      modelState: {
        model: { provider: "test", modelId: "model" }, names: { model: name },
        list: [], scopeWarnings: [], dataDiagnostics: [], thinkingLevel,
      },
    });
    const summary = controls.match(/<button[^>]*class="composer-mobile-meta-model"[^>]*>(.*?)<\/button>/)?.[1];
    assert.ok(summary);
    const rows = [...summary.matchAll(/<span[^>]*>([^<]*)<\/span>/g)].map((match) => match[1]);
    const label = `test/${name}`;
    assert.deepEqual(rows, thinkingLevel === "off" ? [label] : [label, thinkingLevel]);
  }
});

test("a phone's `!` draft during a run keeps Stop", () => {
  setDraft("phone-bash", { value: "!ls", images: [] });
  const { row, controls } = render({ isStreaming: true, draftKey: "phone-bash" });
  assert.deepEqual(row, ["Stop agent", "Send"]);
  assert.doesNotMatch(controls, /title="Stop agent"/);
});

test("an idle phone's row is the draft and Send", () => {
  const { row } = render({ isStreaming: false });
  assert.deepEqual(row, ["Send"]);
});
