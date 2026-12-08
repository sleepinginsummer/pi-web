import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { hasMarkdownHtml, loadMarkdownHtml } = await jiti.import("./markdown-raw.ts");
const { markdownRemarkPlugins, markdownRehypePlugins, remarkAnswerHeadingMarkers } = await jiti.import("./markdown.ts");
const render = (source) => renderToStaticMarkup(createElement(ReactMarkdown, {
  remarkPlugins: markdownRemarkPlugins, rehypePlugins: markdownRehypePlugins,
}, source));

test("普通正文与实体不需要原样 HTML 解析器", () => {
  assert.equal(hasMarkdownHtml("普通正文 &amp; entity"), false);
  assert.match(render("a &amp; b"), /a &amp; b/);
  for (const source of ["<kbd>Enter</kbd>", "<br/>", "<!-- note -->", "<https://example.com>"]) assert.equal(hasMarkdownHtml(source), true);
});

test("普通标题的大纲标记不依赖 HTML 解析器是否已加载", () => {
  const html = renderToStaticMarkup(createElement(ReactMarkdown, {
    remarkPlugins: [...markdownRemarkPlugins, remarkAnswerHeadingMarkers], rehypePlugins: markdownRehypePlugins,
  }, "## 最终回答"));
  assert.match(html, /data-answer-heading="1"/);
});

test("原样节点按需解析后仍经过消毒，加载前后普通 Markdown 一致", async () => {
  const plain = render("**safe** &amp; text");
  assert.doesNotMatch(render('<iframe src="https://example.com"></iframe>'), /<iframe/);
  await Promise.all([loadMarkdownHtml(), loadMarkdownHtml()]);
  assert.equal(render("**safe** &amp; text"), plain);
  assert.match(render("<kbd>Enter</kbd><br/>next"), /<kbd>Enter<\/kbd><br\/>next/);
  assert.doesNotMatch(render('<script>alert(1)</script><iframe src="https://example.com"></iframe><a href="javascript:alert(1)">bad</a>'), /<script|<iframe|href="javascript:/);
});
