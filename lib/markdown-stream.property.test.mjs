import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import remarkParse from "remark-parse";
import { unified } from "unified";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { splitStreamingMarkdown: split } = await jiti.import("./streaming-markdown-blocks.ts");
const { parseFenceBlock } = await jiti.import("./markdown-fence.ts");
const { normalizeDisplayMath: normalize, markdownRemarkPlugins } = await jiti.import("./markdown.ts");
const { hasMarkdownMath } = await jiti.import("./markdown-math.ts");
const { getMarkdownListContinuation: enter, getMarkdownListIndentEdit: tab } =
  await jiti.import("./markdown-list-continuation.ts");

// Compare trees, not a second copy of the line scanner. Only positions are block-relative.
const remark = unified().use(remarkParse).use(markdownRemarkPlugins);
function nodes(source) {
  const tree = remark.runSync(remark.parse(source), { value: source });
  return JSON.parse(JSON.stringify(tree.children, (key, value) => key === "position" ? undefined : value));
}

function* prefixes(source) {
  for (let i = 0; i <= source.length; i++) yield source.slice(0, i);
}

function checkPartition(source) {
  const { blocks, tail, openFence } = split(source);
  assert.equal(blocks.join("") + tail + (openFence?.raw ?? ""), source);
  for (const block of blocks) assert.match(block, /\n[ \t]*\r?\n$/);
  if (openFence) {
    const newline = openFence.raw.indexOf("\n");
    assert.equal(openFence.code, newline < 0 ? "" : openFence.raw.slice(newline + 1));
  }
}

function checkTrees(source) {
  const { blocks, tail, openFence } = split(source);
  assert.equal(openFence, null, source);
  assert.deepEqual([...blocks, tail].flatMap(nodes), nodes(source), source);
}

const endings = ["\n", "\r\n"];
const markers = ["```", "````", "~~~", "~~~~~"];

test("0792039f 每个 UTF-16 前缀在原文和数学预处理后都能无损拼回", () => {
  const fragments = ["中🌙", "\t", "1. 一\n\n   二", "<!--\n\nx\n-->", "<pre>\n\nx\n</pre>",
    "```js\nx\n\ny\n```", "~~~", "[x]: /url", "[^n]: foot", "\\[x\\]", "$$\nx\n\ny\n$$"];
  for (const eol of endings) for (const a of fragments) for (const b of fragments) {
    const doc = `头\n\n${a}\n\n${b}\n\n尾`.replaceAll("\n", eol);
    for (const prefix of prefixes(doc)) {
      checkPartition(prefix);
      checkPartition(normalize(prefix));
    }
  }
});

test("0792039f a952ed50 70976fbe 5afdb296 普通段落只增长尾段，开头横线不吞正文", () => {
  for (const eol of endings) {
    const paragraphs = ["---", ...Array.from({ length: 24 }, (_, i) => `段落 ${i} **甲**`)];
    const doc = paragraphs.join(eol + eol);
    let frozen = [];
    for (const prefix of prefixes(doc)) {
      const { blocks } = split(prefix);
      assert.deepEqual(blocks.slice(0, frozen.length), frozen, prefix);
      frozen = blocks;
    }
    assert.deepEqual(frozen, paragraphs.slice(0, -1).map(p => p + eol + eol));
    checkTrees(doc);
  }
});

test("0792039f 容器、缩进代码、原样 HTML、注释和展示数学内部不切块", () => {
  for (const eol of endings) for (const body of [
    ...["-", "+", "*", "1.", "12)"].map(m => `${m} a\n\n${" ".repeat(m.length + 1)}b\n\n${m} c`),
    "> a\n>\n> b", "    a\n\n    b", "<!--\na\n\nb\n-->", "$$\na\n\nb\n$$",
    ...["pre", "script", "style", "textarea"].map(tag => `<${tag}>\na\n\nb\n</${tag}>`),
  ]) {
    const inner = body.replaceAll("\n", eol);
    const source = ["甲", "乙", inner, "丙", "丁"].join(eol + eol);
    const { blocks, tail } = split(source);
    assert.ok(blocks.length && [...blocks, tail].some(part => part.includes(inner)), source);
    checkTrees(source);
  }
});

test("9268c566 b9f16056 前后置定义跨段生效，代码里的定义和普通 ]: 不阻止切分", () => {
  for (const [use, def] of [["[a][x]", "[x]: /url"], ["![a][x]", "[x]: /img"], ["a[^x]", "[^x]: note"]]) {
    for (const doc of [[use, "中", def], [def, "中", use]].map(parts => parts.join("\n\n"))) {
      for (const prefix of prefixes(doc)) checkTrees(prefix);
      assert.deepEqual(split(doc).blocks, []);
    }
    for (const m of markers) {
      const doc = `items[0]:\n\n${m}\n${def}\n${m}\n\n尾`;
      assert.equal(split(doc).blocks.length, 2);
      checkTrees(doc);
    }
  }
});

test("53c90497 42a7aac2 假闭栏不截断代码或改写公式，真闭栏后恢复转换", () => {
  for (const m of markers) for (const eol of endings) for (const fake of [
    m.slice(1), m + "text", "    " + m, (m[0] === "`" ? "~" : "`").repeat(m.length),
  ]) {
    const code = ["a", fake, "", "$$x$$", "\\(y\\)"].join(eol);
    const open = m + "Tex meta" + eol + code;
    assert.deepEqual(split(open).openFence, { raw: open, info: "Tex meta", code });
    const closed = open + eol + "  " + m + m[0] + "\t";
    const doc = closed + eol + eol + "\\(z\\)";
    assert.equal(normalize(doc), closed + eol + eol + "$z$");
    checkTrees(doc);
  }
});

test("1f5b6a83 2d212629 单围栏快路径的语言和正文与 remark 一致，闭合状态随末行变化", () => {
  for (const m of markers) for (const lang of ["JS", "mermaid", "svg"]) {
    const open = `${m}${lang} meta\na\n\n${m}text\nb\n\n`;
    for (const [suffix, closed] of [["", false], [m.slice(1), false], [m, true], [m + "x", false], [m + m[0] + "\n\n", true]]) {
      const source = open + suffix;
      const tree = nodes(source);
      assert.equal(tree.length, 1);
      assert.equal(tree[0].type, "code");
      assert.deepEqual(parseFenceBlock(source), { lang: lang.toLowerCase(), code: tree[0].value, closed }, source);
      assert.equal(split(source).openFence === null, closed, source);
    }
    for (const fallback of [" " + open, open + m + "\ntext", open.replaceAll("\n", "\r\n"), m + "math", m + "a&amp;b"]) {
      assert.equal(parseFenceBlock(fallback), null, fallback);
    }
  }
});

test("dc4c0ec4 e82cc13c 列表公式的粘连分隔符独占一行，下一项不被吞掉", () => {
  for (const eol of endings) for (const m of ["-", "1."]) {
    const pad = " ".repeat(m.length + 1);
    const next = m === "-" ? "-" : "2.";
    for (const left of ["", "\n"]) for (const right of ["", "\n" + pad]) {
      const doc = formula => `${m} a\n\n${formula}\n\n${next} b`.replaceAll("\n", eol);
      const input = doc(`${pad}$$${left}x\n${pad}y${right}$$`);
      const expected = doc(["$$", "x", "y", "$$"].map(s => pad + s).join("\n"));
      assert.equal(normalize(input), expected);
      assert.equal(normalize(expected), expected);
      const [list] = nodes(expected);
      assert.equal(list.children.length, 2);
      assert.equal(list.children[0].children.at(-1).type, "math");
      assert.equal(list.children[1].children[0].children[0].value, "b");
      checkTrees(expected);
    }
    const unmatched = `${m} a\n${pad}$$x\n${next} b\n${pad}$$`;
    assert.equal(normalize(unmatched), unmatched);
  }
});

test("65d59dc4 5f35d6fc 75c6616c 5afdb296 括号公式保留每层引用，普通方括号不转换", () => {
  for (const prefix of ["", "> ", "> > "]) for (const eol of endings) {
    const wrap = lines => lines.map(line => prefix + line).join(eol);
    const x = "\\sqrt{x}";
    const expected = wrap(["$$", x, "$$"]);
    for (const lines of [[`\\[${x}\\]`], [`[ ${x} ]`], ["\\[", x, "\\]"]]) {
      assert.equal(normalize(wrap(lines) + eol), expected + eol);
    }
    let [node] = nodes(expected);
    for (let level = 0; level < prefix.length / 2; level++) {
      assert.equal(node.type, "blockquote");
      node = node.children[0];
    }
    assert.equal(node.type, "math");
    assert.equal(node.value, x);
    for (const label of ["[说明]", "[C:\\path]", "[https://a/\\x]"]) assert.equal(normalize(prefix + label), prefix + label);
  }
});

test("c2b9423a f38ade53 6a97d0b1 e4c055ff 代码里的标签不屏蔽映射公式，路径和金额保持原意", () => {
  for (const tag of ["pre", "code", "style", "script"]) for (const tick of ["`", "``"]) {
    const before = `see ${tick}<${tag}>${tick}\n\n`;
    const expr = "F:\\Sigma\\to S";
    const result = normalize(`${before}$10 and $20 with \\(${expr}\\)`);
    assert.equal(result, `${before}$10 and $20 with $${expr}$`);
    assert.ok(hasMarkdownMath(result));
    const parts = nodes(result).at(-1).children;
    assert.deepEqual(parts.map(n => [n.type, n.value]), [["text", "$10 and $20 with "], ["inlineMath", expr]]);
    const raw = `<${tag}>\n\\(a\\)\n</${tag}>`;
    assert.equal(normalize(raw + "\n\\(b\\)"), raw + "\n$b$");
  }
  for (const drive of ["C", "z"]) {
    const path = `${drive}:\\(draft\\)\\x`;
    assert.equal(normalize(path), path);
  }
});

function apply(value, edit) {
  assert.ok(edit, value);
  return value.slice(0, edit.start) + edit.text + value.slice(edit.end);
}

test("fd037e47 d65caee2 清空新增项后连续编号复原并保留空行，跳号及子项不变", () => {
  for (const sep of [". ", ") ", "、"]) for (const n of [1, 8, 9, 12]) {
    const first = `${n}${sep}甲🌙`;
    const rest = number => `\n   - child\n${number}${sep}丙\n42${sep}尾`;
    const doc = `${first}\n${n + 1}${sep}乙${rest(n + 2)}`;
    const insert = enter(doc, first.length, first.length);
    const added = apply(doc, insert);
    const start = `${first}\n${n + 1}${sep}`;
    assert.equal(insert.caret, start.length);
    assert.equal(added, `${start}\n${n + 2}${sep}乙${rest(n + 3)}`);
    const remove = enter(added, insert.caret, insert.caret);
    assert.equal(apply(added, remove), first + "\n" + doc.slice(first.length));
    assert.equal(remove.caret, first.length + 1);
  }
});

test("535ca218 6c1cfdc9 选中子树缩进再反缩进恢复正文、编号和选区", () => {
  for (const sep of [".", ")"]) for (const child of ["1. 子🌙", "07) 子", "- 子\n     1. 孙"]) {
    const first = `1${sep} 甲\n`;
    const subtree = `2${sep} 乙\n   ${child}`;
    const doc = first + subtree + `\n3${sep} 丙`;
    const start = first.length;
    const end = start + subtree.length;
    const move = tab(doc, start, end, "indent");
    const nested = apply(doc, move);
    const selected = `1${sep} 乙\n      ${child.replaceAll("\n", "\n   ")}`;
    assert.equal(nested, first + "   " + selected + `\n2${sep} 丙`);
    assert.equal(nested.slice(move.selectionStart, move.selectionEnd), selected);
    const back = tab(nested, move.selectionStart, move.selectionEnd, "outdent");
    assert.equal(apply(nested, back), doc);
    assert.deepEqual([back.selectionStart, back.selectionEnd], [start, end]);
  }
});

test("fd037e47 535ca218 2d2752de 围栏内不续写或缩进列表，行首代码跨度后仍可编辑", () => {
  for (const m of markers) {
    const doc = `${m}txt\n${m}text\n- a`;
    assert.equal(enter(doc, doc.length, doc.length), null);
    assert.equal(tab(doc, doc.length, doc.length, "indent"), null);
  }
  const doc = "```cmd``` runs\n- a";
  assert.equal(apply(doc, enter(doc, doc.length, doc.length)), doc + "\n- ");
  assert.ok(tab(doc, doc.length, doc.length, "indent"));
});

test("2d2752de 行首反引号代码跨度不阻断后续行内和展示公式转换", () => {
  for (const eol of endings) for (const tick of ["```", "````"]) {
    const span = `${tick}cmd${tick} runs`;
    const doc = [span, "", "\\(x\\)", "", "\\[y\\]"].join(eol);
    const result = normalize(doc);
    assert.equal(result, [span, "", "$x$", "", "$$", "y", "$$"].join(eol));
    assert.equal(parseFenceBlock(result), null);
    assert.equal(split(result).openFence, null);
    const [first, inline, display] = nodes(result);
    assert.equal(first.children[0].type, "inlineCode");
    assert.equal(inline.children[0].type, "inlineMath");
    assert.equal(display.type, "math");
  }
});

test("2d2752de 列表标记同行开栏保护代码，闭栏或离开列表后恢复公式转换", () => {
  for (const item of ["- ", "1. ", "10. ", "- 1. ", "  * "]) for (const m of markers) {
    const pad = " ".repeat(item.length);
    const open = `${item}${m}tex\n\n${pad}\\(a\\)\n\n${pad}\\[c\\]`;
    for (const code of [open, `${open}\n${pad}${m}`]) {
      const doc = `${code}\n\n\\(b\\)`;
      const result = normalize(doc);
      assert.equal(result, `${code}\n\n$b$`, doc);
      assert.equal(split(result).openFence, null, doc);
      const [list, after] = nodes(result);
      let block = list;
      while (block.type === "list") block = block.children[0].children[0];
      assert.equal(block.type, "code", doc);
      assert.equal(after.children[0].type, "inlineMath", doc);
    }
  }
});

test("9268c566 b9f16056 引用与列表中的定义跨块生效，分块树与整篇一致", () => {
  const doc = "[a][x]\n\n中\n\n> [x]: /url";
  assert.equal(nodes(doc)[0].children[0].type, "linkReference");
  checkTrees(doc);
  checkTrees("[a][x]\n\n中\n\n- ```\n  code\n> [x]: /url");
  for (const container of ["> ", ">>", "  > > ", "- ", "1) ", "> - ", "- > ", "10. 项\n\n    ", "  - 项\n\n    "]) {
    for (const [use, def] of [["[a][x]", "[x]: /url"], ["![a][x]", "[x]: /img"], ["a[^x]", "[^x]: note"]]) {
      for (const parts of [[use, "中", container + def], [container + def, "中", use]]) {
        for (const prefix of prefixes(parts.join("\n\n"))) checkTrees(prefix);
      }
    }
  }
});

test("0792039f 末行数字补成列表时保留已冻结块，消除歧义后立即冻结", () => {
  assert.deepEqual(split("甲\n\n1").blocks, split("甲\n\n1. ").blocks);
  for (const eol of endings) {
    const first = "前" + eol + eol;
    const second = "甲" + eol + eol;
    for (const digits of ["1", "12", "123456789"]) {
      for (const marker of [". ", ")\t"]) {
        const source = first + second + digits + marker + "项";
        for (const prefix of prefixes(digits + marker + "项")) {
          assert.deepEqual(split(first + second + prefix).blocks, [first]);
        }
        checkTrees(source);
      }
      for (const suffix of [eol, "元", ".5", ")a", " "]) {
        assert.deepEqual(split(first + second + digits + suffix).blocks, [first, second]);
      }
    }
    assert.deepEqual(split(first + "1234567890").blocks, [first]);
  }
});

test("0792039f 长文中的普通容器、围栏内定义和已换行数字保留切点", () => {
  const body = "正文\n\n123\n\n> items[0]: value\n\n尾\n\n".repeat(1000);
  for (const code of ["```\n> [x]: /url\n```", "- ~~~\n  > [x]: /url\n  ~~~", "    [x]: /url"]) {
    const { blocks, tail } = split(body + code + "\n\n末段\n\n1");
    assert.ok(blocks.length >= 1999);
    assert.ok(tail.length < 100);
  }
});

test("5f5bfbaa 保护链接目标，同时转换同一行目标外的公式", () => {
  const formula = "\\(x\\)";
  assert.equal(normalize(formula), "$x$");
  for (const dest of ["a.md", "foo\\(bar\\)", "https://example.org"]) {
    const doc = `[a](${dest}) ${formula}`;
    const result = normalize(doc);
    assert.equal(result, `[a](${dest}) $x$`);
    assert.deepEqual(nodes(result)[0].children.map(n => n.type), ["link", "text", "inlineMath"]);
  }
});
