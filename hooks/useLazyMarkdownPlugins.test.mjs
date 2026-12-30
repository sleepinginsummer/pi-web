import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { JSDOM } from "jsdom";
import { createJiti } from "jiti";

const { window } = new JSDOM("<!doctype html><body></body>");
Object.assign(globalThis, { window, document: window.document });
const { act, cleanup, renderHook } = await import("@testing-library/react");
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { rehypeMath, rehypeRawHtml } = await jiti.import("@/lib/markdown");
const { useLazyMarkdownPlugins } = await jiti.import("./useLazyMarkdownPlugins.ts");
afterEach(cleanup);

for (const batched of [true, false]) {
  test(`math and HTML callbacks from one render both commit (${batched ? "batched" : "separate"})`, () => {
    const untouched = () => {};
    const plugins = [rehypeMath, untouched, rehypeRawHtml];
    const { result, rerender } = renderHook(() => useLazyMarkdownPlugins(plugins));
    const mathReady = result.current[0][1].onLoaded;
    const htmlReady = result.current[2][1].onLoaded;
    if (batched) {
      act(() => { mathReady(); htmlReady(); });
    } else {
      act(htmlReady);
      assert.equal(result.current[2], rehypeRawHtml);
      assert.ok(Array.isArray(result.current[0]));
      act(mathReady);
    }
    assert.deepEqual(result.current, plugins);
    const completed = result.current;
    act(mathReady);
    rerender();
    assert.equal(result.current, completed);
  });
}
