import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { tagHtmlSourceLines, HTML_PREVIEW_PICK_SCRIPT } = await jiti.import("./html-preview-pick.ts");
const { parsePickedLines, pickedMentionPath } = await jiti.import("./html-preview-pick-client.ts");

function tags(html) {
  return [...tagHtmlSourceLines(html).matchAll(/<([a-zA-Z][\w-]*) data-pi-l="([\d-]+)"/g)].map((m) => `${m[1]} ${m[2]}`);
}

test("each start tag carries the lines its element spans, up to its end tag", () => {
  const html = [
    "<!doctype html>",
    "<html>",
    "<head><title>Report</title></head>",
    "<body>",
    "  <div class=\"card\">",
    "    <p>First</p>",
    "  </div>",
    "</body>",
    "</html>",
  ].join("\n");
  assert.deepEqual(tags(html), ["html 2-9", "head 3", "title 3", "body 4-8", "div 5-7", "p 6"]);
  assert.match(tagHtmlSourceLines(html), /^<!doctype html>\n<html data-pi-l="2-9">\n<head data-pi-l="3"><title data-pi-l="3">Report<\/title>/);
});

test("an implied end tag ends the element on its own last line", () => {
  assert.deepEqual(tags("<body>\n<p>one\n<p>two\n<ul><li>a\n<li>b</ul>\n</body>"), [
    "body 1-6", "p 2", "p 3", "ul 4-5", "li 4", "li 5",
  ]);
});

test("a tag parse5 renames keeps its name, and the last element before </body> ends on its own line", () => {
  assert.equal(
    tagHtmlSourceLines("<body>\n<image src=a.png>\n<IMAGE src=b.png/>\n</body>"),
    '<body data-pi-l="1-4">\n<image data-pi-l="2" src=a.png>\n<IMAGE data-pi-l="3" src=b.png/>\n</body>',
  );
  assert.deepEqual(tags("<body>\n<p>one\n<p>two\n</body>\n</html>"), ["body 1-4", "p 2", "p 3"]);
});

test("comments, raw text and attribute values are not taken for tags", () => {
  const html = [
    "<body>",
    "<!-- <div>commented</div> -->",
    "<script>const s = \"<div>\";</script>",
    "<a title=\"a>b\" href=x>link</a>",
    "<textarea><b>not bold</b></textarea>",
    "</body>",
  ].join("\n");
  assert.deepEqual(tags(html), ["body 1-6", "script 3", "a 4", "textarea 5"]);
  assert.match(tagHtmlSourceLines(html), /<a data-pi-l="4" title="a>b" href=x>/);
  assert.match(tagHtmlSourceLines(html), /<!-- <div>commented<\/div> -->/);
});

test("lines count CRLF once, template content is tagged and a reopened tag gets one attribute", () => {
  assert.deepEqual(tags("<body>\r\n<p>a\r\n</p>\r\n</body>"), ["body 1-4", "p 2-3"]);
  assert.deepEqual(tags("<template>\n<li>row</li>\n</template>"), ["template 1-3", "li 2"]);
  const reopened = tagHtmlSourceLines("<b>bold<p>para</b>more</p>");
  assert.equal(reopened.match(/data-pi-l/g).length, 2);
  assert.match(reopened, /^<b data-pi-l="1">bold<p data-pi-l="1">para<\/b>/);
});

test("a fostered element is tagged where its tag stands in the source", () => {
  const html = "<table>\n<div>fostered</div>\n<tr><td>1</td></tr>\n</table>";
  assert.equal(
    tagHtmlSourceLines(html),
    "<table data-pi-l=\"1-4\">\n<div data-pi-l=\"2\">fostered</div>\n<tr data-pi-l=\"3\"><td data-pi-l=\"3\">1</td></tr>\n</table>",
  );
});

test("thousands of tags left open neither stall the server nor overflow the stack", () => {
  const count = 20_000;
  const html = `<body>\n${Array.from({ length: count }, (_, index) => `<span>line ${index}`).join("\n")}\n</body>\n</html>\n`;
  const started = performance.now();
  const tagged = tags(html);
  assert.ok(performance.now() - started < 5000);
  assert.equal(tagged.length, count + 1);
  // Each span runs to the last line of text, not to `</html>`.
  assert.equal(tagged[1], `span 2-${count + 1}`);
  assert.equal(tagged[count], `span ${count + 1}`);
});

test("a document with no elements in the source comes back unchanged", () => {
  assert.equal(tagHtmlSourceLines(""), "");
  assert.equal(tagHtmlSourceLines("just text"), "just text");
});

test("the picker script is ASCII and closes its own script element only once", () => {
  assert.equal(/^[\x00-\x7f]*$/.test(HTML_PREVIEW_PICK_SCRIPT), true);
  assert.equal(HTML_PREVIEW_PICK_SCRIPT.match(/<\/script>/gi).length, 1);
});

test("the pick label names an element by its id attribute, not a form field called id", () => {
  const source = /function name\(el\) \{[\s\S]*?\n  \}/.exec(HTML_PREVIEW_PICK_SCRIPT)?.[0];
  assert.ok(source, "the script has the label's function");
  const name = new Function(`return (${source})`)();
  const element = (localName, attributes, properties = {}) => ({
    localName,
    className: attributes.class ?? "",
    id: attributes.id ?? "",
    getAttribute: (key) => attributes[key] ?? null,
    ...properties,
  });
  assert.equal(name(element("div", { id: "main", class: "card wide" })), "div#main.card");
  assert.equal(name(element("p", {})), "p");
  // <form id="edit"><input name="id"></form>: form.id is the input.
  const field = { toString: () => "[object HTMLInputElement]" };
  assert.equal(name(element("form", { id: "edit" }, { id: field })), "form#edit");
  assert.equal(name(element("form", {}, { id: field })), "form");
});

test("a live picker suppresses the page click and maps dynamic content to its source ancestor", async (t) => {
  const { injectSandboxedHtmlPolyfill } = await jiti.import("./html-sandbox-polyfill.ts");
  const source = "<!doctype html>\n<body>\n<button>\ntext\n</button>\n</body>";
  const dom = new JSDOM(injectSandboxedHtmlPolyfill(tagHtmlSourceLines(source), HTML_PREVIEW_PICK_SCRIPT), {
    runScripts: "dangerously", url: "https://example.test/api/files/raw/~preview-grant.signature/p/a.html",
  });
  const { window } = dom;
  t.after(() => window.close());
  const sent = [];
  const parent = { postMessage: (message) => sent.push(message) };
  Object.defineProperty(window, "parent", { value: parent });
  const command = (data) => window.dispatchEvent(new window.MessageEvent("message", { data, source: parent }));
  await new Promise((resolve) => window.addEventListener("load", resolve, { once: true }));
  const button = window.document.querySelector("button");
  assert.equal(button.hasAttribute("data-pi-l"), false);
  const child = button.appendChild(window.document.createElement("span"));
  let clicks = 0;
  button.onclick = () => clicks++;
  command({ type: "pi-web/pick-hello" });
  command({ type: "pi-web/pick", on: true });
  child.dispatchEvent(new window.MouseEvent("click", { bubbles: true, shiftKey: true }));
  assert.equal(clicks, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [
    { type: "pi-web/pick-ready" },
    { type: "pi-web/picked", lines: "3-5", keep: true, page: "/api/files/raw/p/a.html" },
  ]);
  command({ type: "pi-web/pick", on: false });
  child.click();
  assert.equal(clicks, 1);
});

test("picked lines are positive line numbers in order", () => {
  assert.deepEqual(parsePickedLines("12"), { startLine: 12, endLine: 12 });
  assert.deepEqual(parsePickedLines("12-30"), { startLine: 12, endLine: 30 });
  for (const bad of [null, 12, "", "0", "30-12", "1-", "a", "1-2-3", "1;2"]) assert.equal(parsePickedLines(bad), null, String(bad));
});

test("a pick names only the active raw document, with or without a directory credential", () => {
  const file = "/p/site/a b.html";
  for (const token of ["", "~preview-grant_1.signature-2/"]) {
    const url = `/api/files/raw/${token}p/site/a%20b.html`;
    assert.equal(pickedMentionPath(file, url, "/p"), "site/a b.html");
  }
  assert.equal(pickedMentionPath("C:\\p\\site\\index.html", "/api/files/raw/C%3A/p/site/index.html", "C:\\p"), "site/index.html");
  for (const invalid of [undefined, "/p/site/a%20b.html", "/api/files/raw/p/site/.env", "/api/files/raw/p/site/other.html", "/api/files/raw/p/site/../a%20b.html", "/api/files/raw/p/site/%0A.html"]) {
    assert.equal(pickedMentionPath(file, invalid), null);
  }
});
