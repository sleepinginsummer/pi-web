import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createMermaidRenderer } = await jiti.import("./mermaid-runtime.ts");

/** 一个记录调用顺序的假 mermaid：initialize 改全局主题，render 排队观察是否重叠。 */
function fakeMermaid({ failFor = [] } = {}) {
  const calls = [];
  let theme = null;
  let active = 0;
  let maxActive = 0;
  const api = {
    calls,
    get theme() { return theme; },
    get maxActive() { return maxActive; },
    initialize(config) { theme = config.theme; calls.push(`init:${config.theme}`); },
    async parse(code) { return !code.startsWith("bad"); },
    async render(id, code) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      calls.push(`render:${code}`);
      // 让出事件循环，制造真实渲染里的异步间隙。
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      if (failFor.includes(code)) throw new Error("boom");
      return { svg: `<svg data-id="${id}" data-theme="${theme}">${code}</svg>` };
    },
  };
  return api;
}

test("mermaid 渲染串行执行，不重叠", async () => {
  const fake = fakeMermaid();
  const render = createMermaidRenderer(async () => fake);

  const svgs = await Promise.all(["a", "b", "c", "d", "e"].map((code) => render(code, false)));

  assert.equal(fake.maxActive, 1, "同一时刻只能有一次渲染");
  assert.equal(svgs.length, 5);
  for (const [index, code] of ["a", "b", "c", "d", "e"].entries()) {
    assert.match(svgs[index], new RegExp(`>${code}<`));
  }
  assert.match(svgs[0], /data-theme="default"/);
});

test("mermaid 模块只加载一次，且只有主题变化时才重新 initialize", async () => {
  const fake = fakeMermaid();
  let loads = 0;
  const render = createMermaidRenderer(async () => {
    loads += 1;
    return fake;
  });

  await render("a", false);
  await render("b", false);
  await render("c", true);
  await render("d", true);

  assert.equal(loads, 1);
  assert.deepEqual(fake.calls.filter((call) => call.startsWith("init:")), ["init:default", "init:dark"]);
});

test("一张图失败不影响后面的图，且无效源码直接报错", async () => {
  const fake = fakeMermaid({ failFor: ["broken"] });
  const render = createMermaidRenderer(async () => fake);

  await assert.rejects(render("broken", false), /boom/);
  assert.match(await render("fine", false), />fine</);
  await assert.rejects(render("bad-syntax", false), /Invalid Mermaid diagram/);
  assert.match(await render("after", false), />after</);
});
