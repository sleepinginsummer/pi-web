import assert from "node:assert/strict";
import test, { after, afterEach } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { JSDOM } from "jsdom";
import { createJiti } from "jiti";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost" });
// jsdom 没有 matchMedia，代码块高亮会通过 useTheme 读系统配色。
dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
Object.defineProperties(globalThis, {
  window: { configurable: true, value: dom.window },
  document: { configurable: true, value: dom.window.document },
  navigator: { configurable: true, value: dom.window.navigator },
  HTMLElement: { configurable: true, value: dom.window.HTMLElement },
  Node: { configurable: true, value: dom.window.Node },
});

// 用一层 spy 包住 react-markdown，统计每次提交真正重新解析了多少个块。
// 计数器挂在 globalThis 上，避免 jiti 与测试各自加载模块时拿到两个实例。
// spy 文件必须放在仓库内，才能按正常规则解析 react 依赖。
const reactMarkdownEntry = new URL("../node_modules/react-markdown/index.js", import.meta.url).href;
const spyCacheRoot = join(process.cwd(), "node_modules", ".cache");
mkdirSync(spyCacheRoot, { recursive: true });
const spyDirectory = mkdtempSync(join(spyCacheRoot, "pi-web-markdown-spy-"));
const spyPath = join(spyDirectory, "react-markdown-spy.mjs");
writeFileSync(
  spyPath,
  [
    'import React from "react";',
    `export * from ${JSON.stringify(reactMarkdownEntry)};`,
    `import ReactMarkdown from ${JSON.stringify(reactMarkdownEntry)};`,
    "",
    "export default function ReactMarkdownSpy(props) {",
    "  globalThis.__reactMarkdownParseCount = (globalThis.__reactMarkdownParseCount ?? 0) + 1;",
    "  globalThis.__parsedChars = (globalThis.__parsedChars ?? 0) + props.children.length;",
    "  return React.createElement(ReactMarkdown, props);",
    "}",
    "",
  ].join("\n"),
);

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
  alias: { "react-markdown": spyPath },
});
const { cleanup, render, waitFor } = await import("@testing-library/react");
const { MarkdownBody } = await jiti.import("./MarkdownBody.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { splitStreamingMarkdown, createStreamingMarkdownSplitter } = await jiti.import("@/lib/streaming-markdown-blocks");

test("追加、回删、换文档与各类半行结构的增量切分等同从头扫描", () => {
  const split = createStreamingMarkdownSplitter();
  const parts = ["前文", "1. 列表\n   ```ts\n   x\n   ```", "```js\nx\n\n```", "<pre>\na\n\n</pre>",
    "<!--\nx\n\n-->", "$$\nx\n\ny\n$$", "[a][x]", "> [x]: /url", "[^n]: note", "尾🌙"];
  for (const eol of ["\n", "\r\n"]) {
    const doc = parts.join("\n\n").replaceAll("\n", eol);
    for (const step of [1, 7, 31]) {
      const previous = [];
      for (let end = 0; end < doc.length; end += step) {
        const source = doc.slice(0, end);
        const result = split(source);
        assert.deepEqual(result, splitStreamingMarkdown(source));
        previous.push([source, result]);
      }
      for (const [source, result] of previous.reverse()) {
        assert.deepEqual(split(source), result);
        assert.deepEqual(result, splitStreamingMarkdown(source));
      }
    }
  }
});

test("普通长文复用已扫描前缀，定义到达后撤销，回删恢复", () => {
  const split = createStreamingMarkdownSplitter();
  const prefix = "普通段落。\n\n".repeat(500);
  const frozen = split(prefix + "尾").blocks;
  assert.equal(frozen.length, 500);
  assert.equal(split(prefix + "尾巴").blocks, frozen);
  assert.equal(split(prefix + "尾巴\n\n").blocks, frozen);
  assert.deepEqual(split(prefix + "尾巴\n\n[x]: /url").blocks, []);
  assert.deepEqual(split(prefix + "尾巴").blocks, frozen);
});

test("长尾大量追加时不等定时器就更新格式，替换同长度文档不沿用旧解析", () => {
  const source = "甲".repeat(5000);
  const { container, rerender } = render(element(source));
  rerender(element(source + "**可见**"));
  assert.ok(container.textContent.endsWith("**可见**"));
  rerender(element(source + "**可见**" + "乙".repeat(2048)));
  assert.equal(container.querySelector("strong")?.textContent, "可见");
  rerender(element(source.replaceAll("甲", "丙") + "**替换**" + "丁".repeat(2048)));
  assert.equal(container.querySelector("strong")?.textContent, "替换");
  assert.ok(!container.textContent.includes("甲"));
});

test("前置简单定义由每块的真实解析器解析，追加不重新解析旧段", () => {
  const definitions = "[ref]: https://example.org\r\n\r\n";
  const text = definitions + "[链接][ref]\r\n\r\n".repeat(30);
  const { container, rerender } = render(element(text));
  globalThis.__parsedChars = 0;
  rerender(element(text + "[ref]"));
  assert.equal(container.querySelectorAll("a").length, 31);
  assert.ok(globalThis.__parsedChars < 100, `解析了 ${globalThis.__parsedChars} 字符`);
  const mixed = text + "[第二个][other]\n\n[other]: /other\n\n[ref]: /duplicate";
  rerender(element(mixed));
  assert.equal(container.querySelector("a").href, "https://example.org/");
  assert.equal(container.querySelectorAll("a").length, 31);
  assert.equal(container.querySelectorAll("a")[30]?.textContent, "第二个");
});

for (const prefix of ["", "[链接][x]\n\n[x]: https://example.org\n\n"]) {
  test(`长尾每帧可见，暂停后解析，改写和结束立即同步 ${prefix ? "跨段引用" : "单段"}`, async () => {
    let text = prefix + "正文".repeat(3000);
    const { container, rerender } = render(element(text));
    globalThis.__parsedChars = 0;
    for (let frame = 0; frame < 20; frame++) {
      text += `第${frame}帧 `;
      rerender(element(text));
      assert.ok(container.textContent.endsWith(`第${frame}帧 `) || container.textContent.endsWith(`第${frame}帧`));
      if (prefix) assert.equal(container.querySelector("a")?.href, "https://example.org/");
    }
    assert.ok(globalThis.__parsedChars < text.length * 3, `解析了 ${globalThis.__parsedChars} 字符`);
    rerender(element(text + "**暂停**"));
    await waitFor(() => assert.equal(container.querySelector("strong")?.textContent, "暂停"));
    rerender(element("**改写**"));
    assert.equal(container.textContent, "改写");
    rerender(element(text));
    rerender(element(text + "**结束**"));
    rerender(element(text + "**结束**", false));
    const full = render(element(text + "**结束**", false));
    assert.equal(container.innerHTML, full.container.innerHTML);
  });
}

afterEach(() => {
  cleanup();
  globalThis.__reactMarkdownParseCount = 0;
});
after(() => {
  rmSync(spyDirectory, { recursive: true, force: true });
});

function blockDocument(tail) {
  const lines = [];
  for (let index = 1; index <= 6; index++) {
    lines.push(`## 小节 ${index}`, "", `第 ${index} 段说明文字。`, "");
  }
  lines.push("```ts", "const a = 1;", "```", "");
  lines.push("| 列 A | 列 B |", "| --- | --- |", "| a | b |", "");
  lines.push("## 尾部小节", "", tail);
  return lines.join("\n");
}

function element(text, isStreaming = true) {
  // 每次渲染都传新的回调实例：块级 memo 不应该因为上游回调换身份而失效。
  return React.createElement(
    I18nProvider,
    null,
    React.createElement(MarkdownBody, { isStreaming, cwd: "/tmp", onOpenFile() {} }, text),
  );
}

if (process.env.MARKDOWN_BENCH) {
  const prose = "普通段落包含 **重点**、`code` 和一些用于测试的正文。".repeat(6);
  for (const [name, sample] of [
    ["paragraphs", `${prose}\n\n`],
    ["single", prose],
    ["references", `[ref]: https://example.org\n\n${(`[链接][ref] ${prose}\n\n`).repeat(160)}`],
  ]) test(`benchmark ${name}`, () => {
    const text = sample.repeat(Math.ceil(30000 / sample.length)).slice(0, 30000);
    const { rerender } = render(element("warmup"));
    globalThis.__parsedChars = globalThis.__reactMarkdownParseCount = 0;
    const times = [];
    for (let end = 250; end <= text.length; end += 250) {
      const start = performance.now();
      rerender(element(text.slice(0, end)));
      times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    console.log(name, { calls: globalThis.__reactMarkdownParseCount, chars: globalThis.__parsedChars,
      totalMs: Math.round(times.reduce((a, b) => a + b)), p95Ms: times[113].toFixed(2), maxMs: times.at(-1).toFixed(2) });
  });
}

test("首次渲染按块解析全文", () => {
  const text = blockDocument("尾部段落。");
  render(element(text));

  const { blocks } = splitStreamingMarkdown(text);
  assert.ok(blocks.length >= 10, `块数量过少：${blocks.length}`);
  // 每个冻结块一次，加上尾部块。
  assert.equal(globalThis.__reactMarkdownParseCount, blocks.length + 1);
});

test("流式增长时只重新解析尾部块", () => {
  const { rerender } = render(element(blockDocument("尾部段落第一版。")));
  assert.ok(globalThis.__reactMarkdownParseCount > 10, `首次渲染解析块数异常：${globalThis.__reactMarkdownParseCount}`);

  globalThis.__reactMarkdownParseCount = 0;
  rerender(element(blockDocument("尾部段落第二版，多写了几个字。")));

  assert.equal(globalThis.__reactMarkdownParseCount, 1, "只有尾部块应该被重新解析");
});

test("尾部冻成新块时只解析新尾块", () => {
  const { rerender } = render(element(blockDocument("尾部段落。")));
  const frozenBlocks = globalThis.__reactMarkdownParseCount;

  globalThis.__reactMarkdownParseCount = 0;
  rerender(element(blockDocument("尾部段落。\n\n新增的一段说明文字。")));

  // 尾部段落连同它后面的空行冻结成新块，再加上新的尾部块，共两次。
  assert.equal(globalThis.__reactMarkdownParseCount, 2, "旧块不应重新解析");
  assert.ok(frozenBlocks > 10, `首次渲染解析块数异常：${frozenBlocks}`);
});
