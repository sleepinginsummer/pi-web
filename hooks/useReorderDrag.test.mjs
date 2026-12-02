import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { createJiti } from "jiti";

test("useReorderDrag：拖到展开项目的标题上松手即提交排序，并保留整块排挤位移", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost" });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevNavigator = globalThis.navigator;
  Object.defineProperties(globalThis, {
    window: { configurable: true, value: dom.window },
    document: { configurable: true, value: dom.window.document },
    navigator: { configurable: true, value: dom.window.navigator },
  });
  try {
    const { act, cleanup, renderHook } = await import("@testing-library/react");
    const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
    const { useReorderDrag } = await jiti.import("./useReorderDrag.ts");

    const commits = [];
    const reorder = renderHook(() => useReorderDrag({
      dragType: "application/x-pi-project",
      itemIds: ["a", "b"],
      onCommit: (...args) => commits.push(args),
    }));

    reorder.result.current.containerRef.current = { getBoundingClientRect: () => ({ top: 0 }) };
    reorder.result.current.registerItem("a")({ getBoundingClientRect: () => ({ top: 0, height: 100 }) });
    reorder.result.current.registerHitArea("a")({ getBoundingClientRect: () => ({ top: 0, height: 34 }) });
    reorder.result.current.registerItem("b")({ getBoundingClientRect: () => ({ top: 100, height: 1000 }) });
    reorder.result.current.registerHitArea("b")({ getBoundingClientRect: () => ({ top: 100, height: 34 }) });

    const event = (clientY) => ({
      clientY,
      preventDefault() {},
      stopPropagation() {},
      dataTransfer: { setData() {}, effectAllowed: "", dropEffect: "" },
    });

    act(() => reorder.result.current.startDrag("a", event(17)));
    act(() => reorder.result.current.handleContainerDragOver(event(117)));

    // 排挤动画仍按整个项目块高度计算（b 上移 100px，a 下移 1000px）。
    assert.equal(reorder.result.current.getItemStyle("a")?.transform, "translate3d(0, 1000px, 0)");
    assert.equal(reorder.result.current.getItemStyle("b")?.transform, "translate3d(0, -100px, 0)");

    act(() => reorder.result.current.handleContainerDrop(event(117)));
    assert.deepEqual(commits, [["a", "b"]]);
    cleanup();
  } finally {
    Object.defineProperties(globalThis, {
      window: { configurable: true, value: prevWindow },
      document: { configurable: true, value: prevDocument },
      navigator: { configurable: true, value: prevNavigator },
    });
  }
});
