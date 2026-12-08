import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { hasMarkdownMath, loadMarkdownMath } = await jiti.import("./markdown-math.ts");
const { markdownRemarkPlugins, markdownRehypePlugins } = await jiti.import("./markdown.ts");
const render = (source) => renderToStaticMarkup(createElement(ReactMarkdown, {
  remarkPlugins: markdownRemarkPlugins, rehypePlugins: markdownRehypePlugins,
}, source));

test("普通正文不需要公式资源，数学围栏、行内公式和 HTML 数学节点会触发加载", () => {
  assert.equal(hasMarkdownMath("# 标题\n\n普通文字"), false);
  for (const source of ["$x$", "$$x$$", "```math\nx\n```", "~~~math\nx\n~~~", '<code class="math-inline">x</code>']) {
    assert.equal(hasMarkdownMath(source), true, source);
  }
});

test("加载完成后相同插件数组能将已有公式渲染成 KaTeX", async () => {
  assert.doesNotMatch(render("$x$"), /class="katex"/);
  const plugins = markdownRehypePlugins;
  await Promise.all([loadMarkdownMath(), loadMarkdownMath()]);
  assert.equal(markdownRehypePlugins, plugins);
  assert.match(render("$x$"), /class="katex"/);
  assert.match(render("```math\nx^2\n```"), /katex-display/);
});
