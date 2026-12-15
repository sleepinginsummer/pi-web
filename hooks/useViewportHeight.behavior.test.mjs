import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "jiti";

const shimPath = fileURLToPath(new URL("./__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { alias: { react: shimPath } });
const { renderHook } = await import(pathToFileURL(shimPath).href);
const { useViewportHeight } = await jiti.import("./useViewportHeight.ts");

function emitter(extra = {}) {
  const listeners = new Map();
  return {
    ...extra,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    emit(type) { for (const fn of listeners.get(type) ?? []) fn(); },
  };
}

test("键盘调整外壳高度；只有未缩放的页面会被拉回（#2006）", () => {
  const originals = { window: globalThis.window, document: globalThis.document, HTMLElement: globalThis.HTMLElement, getComputedStyle: globalThis.getComputedStyle };
  class Element { constructor(tagName) { this.tagName = tagName; this.isContentEditable = false; } }
  globalThis.HTMLElement = Element;
  const frames = new Map();
  const timers = new Map();
  let nextId = 0;
  const viewport = emitter({ height: 844, scale: 1 });
  const properties = new Map();
  const root = { dataset: {}, style: {
    setProperty: (key, value) => properties.set(key, value),
    removeProperty: (key) => properties.delete(key),
  } };
  const document = emitter({ documentElement: root, activeElement: new Element("TEXTAREA") });
  const scrolls = [];
  const window = emitter({
    visualViewport: viewport, innerHeight: 844, scrollX: 0, scrollY: 150,
    requestAnimationFrame: (fn) => { const id = ++nextId; frames.set(id, fn); return id; },
    cancelAnimationFrame: (id) => frames.delete(id),
    setTimeout: (fn) => { const id = ++nextId; timers.set(id, fn); return id; },
    clearTimeout: (id) => timers.delete(id),
    scrollTo: (x, y) => { scrolls.push([x, y]); window.scrollX = x; window.scrollY = y; },
  });
  globalThis.window = window;
  globalThis.document = document;
  const flush = (queue) => {
    while (queue.size) {
      const [id, fn] = queue.entries().next().value;
      queue.delete(id);
      fn();
    }
  };
  const hook = renderHook(useViewportHeight);
  try {
    flush(frames);
    flush(timers);
    assert.equal(window.scrollY, 0, "未缩放页面偏移后被拉回原位");
    assert.deepEqual(scrolls, [[0, 0]]);
    assert.equal(root.dataset.zoomed, undefined, "100% 时保留根节点滚动锁");

    viewport.height = 510;
    viewport.emit("resize");
    flush(frames);
    assert.equal(properties.get("--app-viewport-height"), "510px");
    assert.equal(root.dataset.keyboardOpen, "true");
    assert.equal(root.dataset.zoomed, undefined, "键盘打开不是缩放");
    assert.deepEqual(scrolls, [[0, 0]], "调整外壳高度不会移动页面");

    // WebKit 可能在键盘动画后留下偏移；settle 链的重读会把未缩放的偏移拉回。
    window.scrollY = 120;
    flush(timers);
    assert.equal(window.scrollY, 0, "settle 重读会拉回未缩放的偏移");
    const resetsAtFullSize = scrolls.length;

    viewport.scale = 2;
    viewport.height = 300;
    window.scrollY = 120;
    viewport.emit("resize");
    flush(frames);
    flush(timers);
    assert.equal(root.dataset.zoomed, "true", "放大后解开根节点滚动锁");
    assert.equal(root.dataset.keyboardOpen, "true", "放大时键盘仍可保持打开");
    assert.equal(window.scrollY, 120, "放大页面由浏览器负责平移");
    assert.equal(scrolls.length, resetsAtFullSize, "放大页面永不强制拉回");

    viewport.scale = 1;
    viewport.height = 844;
    viewport.emit("resize");
    flush(frames);
    assert.equal(root.dataset.zoomed, undefined, "回到 100% 重新加锁");
    assert.equal(window.scrollY, 0, "并把页面拉回原位");
    assert.equal(scrolls.length, resetsAtFullSize + 1);


    viewport.scale = 2;
    viewport.emit("resize");
    flush(frames);
    assert.equal(root.dataset.zoomed, "true");
  } finally {
    hook.unmount();
    assert.equal(root.dataset.zoomed, undefined, "卸载时清除缩放标记");
    for (const [key, value] of Object.entries(originals)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});
