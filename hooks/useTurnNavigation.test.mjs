import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "jiti";

const shimPath = fileURLToPath(new URL("./__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, alias: { react: shimPath } });
const { renderHook } = await import(pathToFileURL(shimPath).href);
const { useTurnNavigation, countToolCalls, getUserPreview } = await jiti.import("./useTurnNavigation.ts");

test("hidden anchors and tool results leave the next answer's DOM ref aligned", () => {
  const messages = [
    { role: "custom", display: false }, { role: "assistant", content: [{ type: "toolCall" }] },
    { role: "toolResult" }, { role: "user", content: [{ type: "text", text: " question " }] },
  ];
  const hook = renderHook(useTurnNavigation, {
    messages, entryIds: ["hidden", "call", "tool", "user"], turnAnchors: [true, false, false, true],
    messageRefs: { current: ["answer element", "user element"] }, getStreamingMessage: () => null,
  });
  const rows = [...hook.result()];
  assert.deepEqual(rows.map(({ entryId, element }) => [entryId, element]), [["hidden", null], ["call", "answer element"], ["user", "user element"]]);
  assert.equal(countToolCalls(rows[1].message), 1);
  assert.equal(getUserPreview(rows[2].message), "question");
  hook.unmount();
});

test("a scheduled measurement reads the new history window and streaming tail at measurement time", () => {
  let streaming = null;
  const props = { messages: [{ role: "user", content: "q" }], turnAnchors: [true], entryIds: ["old"], messageRefs: { current: [] }, getStreamingMessage: () => streaming };
  const hook = renderHook(useTurnNavigation, props);
  const measure = hook.result;
  assert.equal([...measure()].length, 1);
  hook.rerender({ ...props, entryIds: ["new"], messageKeys: ["alias"] });
  streaming = { role: "assistant", content: [] };
  assert.equal(hook.result, measure);
  assert.deepEqual([...measure()].map(({ entryId, messageKey, streaming }) => [entryId, messageKey, streaming]), [["new", "alias", false], [undefined, undefined, true]]);
  hook.unmount();
});
