import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { MarkdownBody } = await jiti.import("./MarkdownBody.tsx");
const { normalizeDisplayMath, markdownPreviewRemarkPlugins, markdownPreviewRehypePlugins } = await jiti.import("../lib/markdown.ts");
// SSR 断言针对按需资源已就绪的最终渲染。
await (await jiti.import("../lib/markdown-math.ts")).loadMarkdownMath();
await (await jiti.import("../lib/markdown-raw.ts")).loadMarkdownHtml();
const { I18nContext } = await jiti.import("@/hooks/useI18n");
const { createEnglishTestProvider } = await import("./__fixtures__/i18n-provider.mjs");
const I18nProvider = createEnglishTestProvider(I18nContext);

function renderMarkdown(markdown, props = {}) {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(MarkdownBody, {
        cwd: "/home/me/project",
        onOpenFile() {},
        ...props,
      }, markdown),
    ),
  );
}

test("a document reader keeps local links in the page without an href", () => {
  const local = renderMarkdown("[relative](references/setup.md#config) [anchor](#config) [outside](../outside.md) [absolute](/etc/test.md) [attachment](image.png)", { onOpenFile: undefined, onNavigateLink() {} });
  assert.equal((local.match(/<a role="link" tabindex="0">/g) ?? []).length, 5);
  assert.doesNotMatch(local, /href=|target=|\snode=/);
  const external = renderMarkdown("[web](https://example.com) [mail](mailto:hello@example.com) [bad](javascript:alert%281%29)", { onOpenFile: undefined, onNavigateLink() {} });
  assert.equal((external.match(/target="_blank" rel="noopener noreferrer"/g) ?? []).length, 3);
  assert.doesNotMatch(external, /role="link"|javascript:|alert%28/);
  // Chat keeps its links as they were.
  assert.match(renderMarkdown("[relative](references/setup.md)", { onOpenFile: undefined }), /<a href="references\/setup.md" target="_blank"/);
});

test("a document reader keeps HTML anchor destinations and link labels", () => {
  const html = renderMarkdown('<a id="install"></a>\n\n<a href="guide.md" title="Read setup" aria-label="Setup guide">Next</a>\n\n[Jump](guide.md "Read the setup guide")', { onOpenFile: undefined, onNavigateLink() {} });
  assert.match(html, /<a id="user-content-install" target="_blank" rel="noopener noreferrer"><\/a>/);
  assert.match(html, /<a title="Read setup" aria-label="Setup guide" role="link" tabindex="0">Next<\/a>/);
  assert.match(html, /<a title="Read the setup guide" role="link" tabindex="0">Jump<\/a>/);
});

test("heading anchors are opt-in, scoped, formatted-text aware and generated before KaTeX", () => {
  const markdown = "# Setup **guide**!\n\n## Configuration\n\n## Configuration\n\n## Configuration-1\n\n## Configuration\n\n## 中文 标题\n\n## `code` & punctuation.\n\n## Compute $x$";
  assert.doesNotMatch(renderMarkdown(markdown), /data-heading-anchor/);
  const html = renderMarkdown(markdown, { onNavigateLink() {} });
  const anchors = [...html.matchAll(/data-heading-anchor="([^"]*)"/g)].map((match) => match[1]);
  assert.deepEqual(anchors, ["setup-guide", "configuration", "configuration-1", "configuration-1-1", "configuration-2", "中文-标题", "code--punctuation", "compute-x"]);
  assert.doesNotMatch(html, /\sid=/);
  assert.match(html, /class="katex"/);
  assert.equal(renderMarkdown(markdown, { onNavigateLink() {} }), html, "new renders restart the slug sequence");
});

test("renders CJK sentence emphasis without spaces after closing punctuation", () => {
  const sentence = "今天天气很好。";
  const markdown = `**${sentence}**我们去公园散步吧。`;
  for (const props of [{}, { keepLineBreaks: true }]) {
    const html = renderMarkdown(markdown, props);
    assert.ok(html.includes(`<strong>${sentence}</strong>我们`));
    assert.doesNotMatch(html, /\*\*/);
  }
  const preview = renderToStaticMarkup(React.createElement(ReactMarkdown, {
    remarkPlugins: markdownPreviewRemarkPlugins,
    rehypePlugins: markdownPreviewRehypePlugins,
  }, markdown));
  assert.ok(preview.includes(`<strong>${sentence}</strong>我们`));
});

test("renders CJK brackets next to prose while preserving nested emphasis", () => {
  assert.match(renderMarkdown("这是**「重要」**内容。"), /这是<strong>「重要」<\/strong>内容。/);
  assert.match(renderMarkdown("これは**テスト。**テスト"), /これは<strong>テスト。<\/strong>テスト/);
  assert.match(renderMarkdown("**outer *inner* text**"), /<strong>outer <em>inner<\/em> text<\/strong>/);
});

test("keeps CJK emphasis markers literal in code and escaped text", () => {
  const literal = "**需要。**即使";
  for (const markdown of [`\`${literal}\``, `\`\`\`\n${literal}\n\`\`\``, "\\*\\*需要。\\*\\*即使"]) {
    const html = renderMarkdown(markdown);
    assert.doesNotMatch(html, /<strong>/);
    assert.ok(html.includes(literal));
  }
});

test("opens non-file markdown links in a safe new tab", () => {
  const html = renderMarkdown("[docs](https://example.com/docs)");

  assert.match(
    html,
    /<a (?=[^>]*href="https:\/\/example\.com\/docs")(?=[^>]*target="_blank")(?=[^>]*rel="noopener noreferrer")[^>]*>docs<\/a>/,
  );
  assert.doesNotMatch(html, /\snode=/);
});

test("opens desktop app links like other external links (#1108)", () => {
  for (const props of [{}, { onOpenFile: undefined }]) {
    const html = renderMarkdown("[note](obsidian://open?vault=notes)", props);

    assert.match(
      html,
      /<a (?=[^>]*href="obsidian:\/\/open\?vault=notes")(?=[^>]*target="_blank")(?=[^>]*rel="noopener noreferrer")[^>]*>note<\/a>/,
    );
  }
});

test("keeps local file markdown links in the app", () => {
  const relativeHtml = renderMarkdown("[file](components/MarkdownBody.tsx)");
  const fileUrlHtml = renderMarkdown("[report](file:///home/me/project/report.html)");

  assert.match(relativeHtml, /<a href="components\/MarkdownBody\.tsx">file<\/a>/);
  assert.doesNotMatch(relativeHtml, /target=|rel=|\snode=/);
  assert.match(fileUrlHtml, /<a href="file:\/\/\/home\/me\/project\/report\.html">report<\/a>/);
  assert.doesNotMatch(fileUrlHtml, /target=|rel=|\snode=/);
});

test("keeps Windows drive report links in chat and user messages", () => {
  for (const keepLineBreaks of [false, true]) {
    for (const url of ["C:/reports/REPORT.md", "/C:/reports/REPORT.md", "d:/报告 one%20%2520.md:12:3#片段"]) {
      const normalized = `file:///${url.replace(/^\//, "")}`;
      const expected = renderMarkdown(`[report](<${normalized}>)`, { keepLineBreaks });
      assert.equal(renderMarkdown(`[report](<${url}>)`, { keepLineBreaks }), expected);
      assert.equal(renderMarkdown(`[report][ref]\n\n[ref]: <${url}>`, { keepLineBreaks }), expected);
      assert.match(expected, /href="file:\/\/\//);
      assert.doesNotMatch(expected, /target=|rel=/);
      const inert = renderMarkdown(`[report](<${url}>)`, { keepLineBreaks, onOpenFile: undefined });
      assert.match(inert, /<a target="_blank" rel="noopener noreferrer">report<\/a>/);
    }
  }
});

test("opens a bare file name with a line suffix in the app", () => {
  const html = renderMarkdown("[app.ts:42](app.ts:42) <a href=\"README.md:10\">readme</a>");
  assert.match(html, /<a href="app\.ts:42">app\.ts:42<\/a>/);
  assert.match(html, /<a href="README\.md:10">readme<\/a>/);
  assert.doesNotMatch(html, /target=/);
  for (const props of [{ onOpenFile: undefined }, { onOpenFile: undefined, onNavigateLink() {} }]) {
    assert.doesNotMatch(renderMarkdown("[app.ts:42](app.ts:42)", props), /href=/);
  }
});

test("keeps file URLs inert without an in-app file handler", () => {
  const html = renderMarkdown("[report](file:///home/me/project/report.html)", { onOpenFile: undefined });

  assert.match(html, /<a target="_blank" rel="noopener noreferrer">report<\/a>/);
});

test("keeps single-tilde CJK numeric ranges literal instead of striking them", () => {
  const html = renderMarkdown("5~7U 保证金 × 100~200倍杠杆");

  assert.doesNotMatch(html, /<del>/);
  assert.match(html, /5~7U/);
  assert.match(html, /100~200倍/);
});

test("renders list markers as selectable text so copied lists keep their formatting", () => {
  const html = renderMarkdown("3. first\n4. second\n   - nested");

  assert.match(html, /<ol start="3" style="--ol-marker-digits:2">/);
  assert.match(html, /<span class="markdown-list-marker" aria-hidden="true">3\. <\/span>/);
  assert.match(html, /<span class="markdown-list-marker" aria-hidden="true">4\. <\/span>/);
  assert.match(html, /<span class="markdown-list-marker" aria-hidden="true">• <\/span>/);
  assert.doesNotMatch(html, /markdown-list-marker[^>]*>1\. /);
});

test("still renders double-tilde strikethrough", () => {
  const html = renderMarkdown("~~gone~~");

  assert.match(html, /<del>gone<\/del>/);
});

test("renders backslash-escaped backticks inside inline code", () => {
  const html = renderMarkdown("`AudioManager\\`1.cs`");

  assert.match(html, /<code[^>]*>AudioManager`1\.cs<\/code>/);
  assert.doesNotMatch(html, /<\/code>1\.cs`/);
});

test("renders LaTeX parenthesis delimiters as inline math", () => {
  const html = renderMarkdown(String.raw`射线为 \(r_c = K^{-1}p\)。`);

  assert.match(html, /class="katex"/);
  assert.match(html, /r_c/);
});

test("keeps prices and bold headings intact across a paragraph line break", () => {
  const html = renderMarkdown("**3. Membership — $20/mo (+tax)**\nOne free hour monthly. Waives the $6 activation fee.\n→ https://example.com/pricing");

  assert.match(html, /<strong>3\. Membership — \$20\/mo \(\+tax\)<\/strong>/);
  assert.match(html, /One free hour monthly\. Waives the \$6 activation fee\./);
  assert.match(html, /href="https:\/\/example\.com\/pricing"/);
  assert.doesNotMatch(html, /class="katex|\*\*/);
});

test("keeps adjacent amounts, ranges and decimals as currency", () => {
  for (const prices of ["$15+$15", "$20–$30", "$1,200.50 or $900.00", "**$20** and *$6*", "US$20 / CA$30"]) {
    const html = renderMarkdown(prices);
    assert.doesNotMatch(html, /class="katex/, prices);
    assert.equal((html.match(/\$/g) ?? []).length, 2, prices);
  }
});

test("does not let a price consume later math in the same paragraph", () => {
  const html = renderMarkdown("Pay $20 for the $x + 1$ option, or $30 for $2x + 3$.");

  assert.match(html, /Pay \$20 for the/);
  assert.match(html, /or \$30 for/);
  assert.equal((html.match(/class="katex"/g) ?? []).length, 2);
  assert.match(html, /<annotation encoding="application\/x-tex">x \+ 1<\/annotation>/);
  assert.match(html, /<annotation encoding="application\/x-tex">2x \+ 3<\/annotation>/);
});

test("retains single-dollar equations, numeric math, balanced padding and multiline math", () => {
  for (const math of ["$x + y$", "$2 + 2 = 4$", "$20$", "$ x + y $", "$x $", "$ x$", "$x$2", "$x +\ny$", "$$x + y$$"]) {
    const html = renderMarkdown(math);
    assert.match(html, /class="katex"/, math);
    assert.doesNotMatch(html, /katex-error/, math);
  }
});

test("file previews and minimap Markdown use the same currency-safe math rules", () => {
  const html = renderToStaticMarkup(React.createElement(ReactMarkdown, {
    remarkPlugins: markdownPreviewRemarkPlugins,
    rehypePlugins: markdownPreviewRehypePlugins,
  }, "**Price: $20/month**\nPlus a $6 fee. Formula: $2 + 2 = 4$."));
  assert.match(html, /<strong>Price: \$20\/month<\/strong>/);
  assert.match(html, /Plus a \$6 fee/);
  assert.equal((html.match(/class="katex"/g) ?? []).length, 1);
});

test("leaves escaped currency, code and link destinations intact", () => {
  const html = renderMarkdown("Prices: \\$20 and \\$6. Code: `$20 + $6`. [Price](https://example.com/$20/$6)");
  assert.doesNotMatch(html, /class="katex/);
  assert.match(html, /Prices: \$20 and \$6\./);
  assert.match(html, /<code[^>]*>\$20 \+ \$6<\/code>/);
  assert.match(html, /href="https:\/\/example\.com\/\$20\/\$6"/);
  const fenced = renderMarkdown("```text\n$20 + $6\n```");
  assert.doesNotMatch(fenced, /class="katex/);
});

test("currency text still passes through HTML and URL sanitization", () => {
  const html = renderMarkdown('$20 <img src="x" onerror="alert(1)"> $6 [click](javascript:alert(1))');
  assert.doesNotMatch(html, /onerror|javascript:|class="katex/);
  assert.match(html, /\$20/);
  assert.match(html, /\$6/);
});

test("renders paired LaTeX bracket delimiters as display math", () => {
  const html = renderMarkdown(String.raw`\[
P(\lambda)=o_b+\lambda r_b
\]`);
  const oneLineHtml = renderMarkdown(String.raw`\[P(\lambda)=o_b+\lambda r_b\]`);

  assert.match(html, /class="katex-display"/);
  assert.match(html, /lambda/);
  assert.match(oneLineHtml, /class="katex-display"/);
});

test("renders model-emitted bracket-only formula lines as display math", () => {
  const html = renderMarkdown(String.raw`平均一致性：

[ C(x) = \frac{2}{T(T-1)} \sum_{i<j} S(\hat{y}^{(i)}, \hat{y}^{(j)}) ]`);

  assert.match(html, /class="katex-display"/);
  assert.match(html, /\\sum/);
});

test("leaves an unmatched LaTeX bracket delimiter unchanged", () => {
  const markdown = String.raw`before
\[
x + y
after`;

  assert.equal(normalizeDisplayMath(markdown), markdown);
});

test("does not normalize LaTeX delimiters inside Markdown code", () => {
  const markdown = "    \\(indented\\)\n\n`code\n\\(inline\\)`\n\n```text\n\\[\nfenced\n\\]\n```";

  assert.equal(normalizeDisplayMath(markdown), markdown);
});

test("does not normalize LaTeX delimiters inside raw HTML code", () => {
  const markdown = "<code>\\(inline\\)</code>\n\n<pre>\n\\(block\\)\n</pre>";

  assert.equal(normalizeDisplayMath(markdown), markdown);
});

test("does not normalize escaped delimiters or link destinations", () => {
  const escaped = String.raw`Literal: \\(x+y\\).`;
  const link = String.raw`[docs](https://example.com/\(manual\))`;

  assert.equal(normalizeDisplayMath(escaped), escaped);
  assert.equal(normalizeDisplayMath(link), link);
});

test("previews completed Mermaid diagrams by default", () => {
  const html = renderMarkdown("```mermaid\ngraph TD\n  A --> B\n```");

  assert.match(html, /mermaid-block-loading/);
  assert.match(html, />Source</);
  assert.doesNotMatch(html, /A --&gt; B/);
});

test("previews a standalone closed Mermaid fence while streaming", () => {
  const html = renderMarkdown("```mermaid\ngraph TD\n  A --> B\n```", { isStreaming: true });
  assert.match(html, /mermaid-block-loading/);
  assert.match(html, />Source</);
});

test("keeps Mermaid source visible while its fence is open", () => {
  const html = renderMarkdown("```mermaid\ngraph TD\n  A --> B", { isStreaming: true });

  assert.doesNotMatch(html, /mermaid-block-loading/);
  assert.match(html, />Preview</);
  assert.match(html, /A --&gt; B/);
});

test("opens markdown images in the shared image preview", () => {
  const localHtml = renderMarkdown("![chart](docs/tmp/chart.png)");
  const remoteHtml = renderMarkdown("![logo](https://example.com/logo.png)");

  assert.match(localHtml, /<button[^>]+aria-label="Preview image: chart"[^>]*>/);
  assert.match(localHtml, /<img[^>]+src="\/api\/files\/home\/me\/project\/docs\/tmp\/chart\.png\?type=read"/);
  assert.match(localHtml, /<img[^>]+alt="chart"/);
  assert.match(remoteHtml, /<button[^>]+aria-label="Preview image: logo"[^>]*>/);
  assert.match(remoteHtml, /<img[^>]+src="https:\/\/example\.com\/logo\.png"/);
});

test("本地图片携带会话授权，远程图片不附带会话 ID", () => {
  const sessionId = "01a1d7e2-ba81-70dd-bc02-ce2a84d02a3b";
  const markdown = "![二维码](/tmp/tencent-location-login-qr.png)\n\n![远程](https://example.com/logo.png)\n\n尾部";
  for (const isStreaming of [false, true]) {
    const html = renderMarkdown(markdown, { sessionId, isStreaming });
    assert.ok(html.includes('src="/api/files/tmp/tencent-location-login-qr.png?type=read&amp;sessionId=' + sessionId + '"'));
    assert.ok(html.includes('src="https://example.com/logo.png"'));
    assert.doesNotMatch(html, /sessionId="/);
  }
});

test("keeps linked markdown images as links instead of nested preview buttons", () => {
  const html = renderMarkdown("[![diagram](docs/tmp/diagram.png)](https://example.com/docs)");

  assert.match(
    html,
    /<a (?=[^>]*href="https:\/\/example\.com\/docs")(?=[^>]*target="_blank")[^>]*>/,
  );
  assert.match(html, /<img[^>]+alt="diagram"/);
  assert.doesNotMatch(html, /<a[^>]*>[\s\S]*<button/);
  assert.doesNotMatch(html, /<button[^>]*>[\s\S]*<\/a>/);
});

test("uses a generic preview label when a markdown image has no alt text", () => {
  const html = renderMarkdown("![](https://example.com/shot.png)");

  assert.match(html, /<button[^>]+aria-label="Preview image"[^>]*>/);
  assert.doesNotMatch(html, /Preview image:/);
});

test("keeps CJK prose out of an autolinked URL", () => {
  const html = renderMarkdown("开 http://localhost:4321，或直接开 library/x.png。");

  assert.match(html, /<a (?=[^>]*href="http:\/\/localhost:4321")[^>]*>http:\/\/localhost:4321<\/a>/);
  assert.match(html, /<\/a>，或直接开 library\/x\.png。/);
  assert.doesNotMatch(html, /%EF%BC%8C/);
});

test("stops a bare autolink at trailing CJK punctuation", () => {
  const html = renderMarkdown("见 https://example.com/docs。");

  assert.match(html, /<a (?=[^>]*href="https:\/\/example\.com\/docs")[^>]*>https:\/\/example\.com\/docs<\/a>/);
  assert.match(html, /<\/a>。/);
});

test("leaves explicit markdown links, CJK paths and query strings intact", () => {
  const explicit = renderMarkdown("[文档](https://example.com/docs)，说明");
  assert.match(explicit, /<a (?=[^>]*href="https:\/\/example\.com\/docs")[^>]*>文档<\/a>/);
  assert.match(explicit, /<\/a>，说明/);

  const cjkPath = renderMarkdown("https://zh.wikipedia.org/wiki/中文条目");
  assert.match(cjkPath, /href="https:\/\/zh\.wikipedia\.org\/wiki\/%E4%B8%AD%E6%96%87%E6%9D%A1%E7%9B%AE"/);

  const query = renderMarkdown("https://a.com/p?a=1&b=2，后面");
  assert.match(query, /href="https:\/\/a\.com\/p\?a=1&amp;b=2"/);
  assert.match(query, /<\/a>，后面/);
});

test("turns line endings into <br> only when asked to keep line breaks", () => {
  assert.match(renderMarkdown("one\ntwo"), /<p>one\ntwo<\/p>/);
  assert.doesNotMatch(renderMarkdown("one\ntwo"), /<br/);

  for (const markdown of ["one\ntwo", "one\r\ntwo", "one\rtwo", "one   \t\n   two"]) {
    assert.match(renderMarkdown(markdown, { keepLineBreaks: true }), /<p>one<br\/>two<\/p>/);
  }
});

const withoutListMarkers = (html) => html.replace(/<span class="markdown-list-marker" aria-hidden="true">[^<]*<\/span>/g, "");

test("keeps typed line breaks in tight list items and headings", () => {
  const ordered = renderMarkdown("1. 看门狗的原理是（ ）\nA. 监控温度\nB. 计数器\n2. 下一题", { keepLineBreaks: true });
  const nested = renderMarkdown("- outer\n  more\n  - inner\n- next", { keepLineBreaks: true });
  const heading = renderMarkdown("Heading one\nheading two\n===", { keepLineBreaks: true });

  assert.match(withoutListMarkers(ordered), /<li>看门狗的原理是（ ）<br\/>A\. 监控温度<br\/>B\. 计数器<\/li>/);
  assert.match(withoutListMarkers(ordered), /<li>下一题<\/li>/);
  // The newline before a nested list separates blocks, so it must not become a <br>.
  assert.match(withoutListMarkers(nested), /<li>outer<br\/>more\n<ul>\n<li>inner<\/li>/);
  assert.match(heading, /<h1>Heading one<br\/>heading two<\/h1>/);
  assert.doesNotMatch(renderMarkdown("- alpha\n\n- beta", { keepLineBreaks: true }), /<br/);
});

test.skip("keeps a custom message's text layout as pi's TUI does", () => {
  const layout = (markdown) => renderMarkdown(markdown, { keepTextLayout: true });

  assert.match(layout("╭──╮\n│  ACP  │\n╰──╯\nnext"), /<p>╭──╮<br\/>│  ACP  │<br\/>╰──╯<br\/>next<\/p>/);
  assert.match(layout("Breakdown:\n  Tool   ██  46%\n  Code   █   15%"), /<p>Breakdown:<br\/> {2}Tool {3}██ {2}46%<br\/> {2}Code {3}█ {3}15%<\/p>/);
  // The first line's indent, and each line's own: more than a code block's four.
  assert.match(layout("  one\n      two\nthree"), /<p> {2}one<br\/> {6}two<br\/>three<\/p>/);
  // Past inline nodes, which split the text and leave its pieces without a position.
  assert.match(layout("via http://a.test/x\n  next **b**\n  **c**"), /<\/a><br\/> {2}next <strong>b<\/strong><br\/> {2}<strong>c<\/strong><\/p>/);
  assert.match(layout("*one\n  two*\n  three"), /<em>one<br\/> {2}two<\/em><br\/> {2}three<\/p>/);
  // A code span across lines moves on by a line with no break to count.
  assert.match(layout("`a\nb`\n    c\n  d"), />a b<\/code><br\/> {4}c<br\/> {2}d<\/p>/);
  assert.match(layout("one\r\n  two\r\n    three"), /<p>one<br\/> {2}two<br\/> {4}three<\/p>/);
  assert.match(layout("a  \n  b\\\n  c"), /<p>a<br\/> {2}b<br\/> {2}c<\/p>/);

  // Markdown still renders, and each paragraph counts its own lines.
  assert.match(layout("# Title\n\ntext\n\n\n  more\n    lines"), /<h1>Title<\/h1>\n<p>text<\/p>\n<p> {2}more<br\/> {4}lines<\/p>/);
  assert.match(layout("    code\n      block"), /markdown-code-block[\s\S]*> {2}block</);
  assert.match(layout("<b>hi</b>\nnext"), /&lt;b&gt;hi&lt;\/b&gt;<br\/>next/);
  // A list's or a quote's own prefix is not an indent.
  assert.match(layout("- a\n  b\n- c"), /<li>a<br\/>b<\/li>/);
  assert.match(layout("> a\n>   b"), /<p>a<br\/>b<\/p>/);

  // Other messages stay as they were.
  assert.match(renderMarkdown("one\n  two", { keepLineBreaks: true }), /<p>one<br\/>two<\/p>/);
  assert.match(renderMarkdown("one\n  two"), /<p>one\ntwo<\/p>/);
});

test("renders a hard break once when keeping line breaks", () => {
  // remark-rehype writes an mdast break as <br> plus "\n", which the user
  // bubble's pre-wrap paragraphs would show as a blank line.
  const html = renderMarkdown("trailing spaces  \nbackslash\\\nend", { keepLineBreaks: true });

  assert.match(html, /<p>trailing spaces<br\/>backslash<br\/>end<\/p>/);
});

test("leaves code and math line endings alone when keeping line breaks", () => {
  const code = renderMarkdown("```\nfirst\nsecond\n```", { keepLineBreaks: true });
  const math = renderMarkdown("$$\nx = 1\ny = 2\n$$", { keepLineBreaks: true });
  const emphasis = renderMarkdown("*one\ntwo* `a b`", { keepLineBreaks: true });

  assert.doesNotMatch(code, /<br/);
  assert.match(code, /first[\s\S]*\n[\s\S]*second/);
  assert.doesNotMatch(math, /<br/);
  assert.match(math, /<annotation encoding="application\/x-tex">x = 1\ny = 2<\/annotation>/);
  assert.match(emphasis, /<em>one<br\/>two<\/em>/);
});

test.skip("keeps a block that opens a raw-text tag as it renders without line breaks", () => {
  // A <br> after an unclosed <textarea> or <script> ends rehype-raw's raw-text
  // state, which glued the lines together or dropped the rest of the block.
  for (const markdown of [
    "Use a <textarea> here\nand a button\nplease",
    "Set <title>My\nPage</title> first\nthen deploy",
    "add <script>a()\nb()</script> to the page\nthen reload",
    "some *<style>x\ny</style>* then\nnext",
  ]) {
    assert.equal(renderMarkdown(markdown, { keepLineBreaks: true }), renderMarkdown(markdown));
  }

  assert.match(renderMarkdown("normal <kbd>Ctrl</kbd>\nline two", { keepLineBreaks: true }), /<\/kbd><br\/>line two/);
  const list = renderMarkdown("- item <textarea>\n  more\n- two\n  lines", { keepLineBreaks: true });
  assert.match(withoutListMarkers(list), /<li>two<br\/>lines<\/li>/);
});

test("ordered list padding grows with its widest number so two-digit markers are not clipped", () => {
  const html = renderMarkdown(Array.from({ length: 12 }, (_, index) => `${index + 1}. item`).join("\n"));
  assert.match(html, /<ol style="--ol-marker-digits:2">/);
  const wide = renderMarkdown("98. a\n99. b\n100. c");
  assert.match(wide, /<ol start="98" style="--ol-marker-digits:3">/);
});

test("markAnswerHeadings 只给最终回答的顶层标题加标记", () => {
  const marked = renderMarkdown("# 标题\n\n正文\n\n> ## 引用里的标题", { markAnswerHeadings: true });
  assert.match(marked, /<h1 data-answer-heading="1">标题<\/h1>/);
  assert.match(marked, /<blockquote>\s*<h2>引用里的标题<\/h2>/);

  const plain = renderMarkdown("# 标题");
  assert.doesNotMatch(plain, /data-answer-heading/, "普通正文不标记");
});

test("renders map notation as inline math in completed and streamed replies (#2009)", () => {
  const markdown = String.raw`Let \(F:\Sigma\to S^3\) be a minimal immersion, with \(x\in\Sigma\).`;
  for (const isStreaming of [false, true]) {
    const html = renderMarkdown(markdown, { isStreaming });
    assert.equal((html.match(/class="katex"/g) ?? []).length, 2, html);
    assert.doesNotMatch(html, /katex-error|katex-display/);
    assert.match(html, /<annotation encoding="application\/x-tex">F:\\Sigma\\to S\^3<\/annotation>/);
  }
});

test("renders bracket display math inside a blockquote (#2059)", () => {
  const html = renderMarkdown("> \\[\n> x^2\n> \\]");

  assert.match(html, /<blockquote[ >]/);
  assert.match(html, /class="katex-display"/);
  assert.doesNotMatch(html, /katex-error/);
});

test("a reply opening with --- keeps its text as a rule (#2011)", () => {
  const reply = "---\n\n## Hidden\n\ntext\n\n---\n\nrest";
  for (const isStreaming of [false, true]) {
    const html = renderMarkdown(reply, { isStreaming });
    assert.match(html, /^<div class="markdown-body"><hr\/>/, isStreaming ? "streamed" : "completed");
    assert.match(html, /<h2[^>]*>Hidden<\/h2>/);
    assert.match(html, /<p>text<\/p>/);
    assert.match(html, /<p>rest<\/p>/);
  }
});
