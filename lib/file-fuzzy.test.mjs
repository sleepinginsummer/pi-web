import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { isOutsideCwdPathQuery } = await jiti.import("./at-path.ts");
async function loadSubject() {
  return jiti.import("./file-fuzzy.ts");
}

test("builds closed file mentions and quotes paths containing spaces", async () => {
  const { buildAtMentionText, buildAtMentionsText } = await loadSubject();

  assert.equal(buildAtMentionText("notes/todo.md", false), "@notes/todo.md ");
  assert.equal(buildAtMentionText("project files/design brief.md", false), "@\"project files/design brief.md\" ");
  assert.equal(
    buildAtMentionsText([
      { path: "notes/todo.md", isDir: false },
      { path: "project files/design brief.md", isDir: false },
      { path: "data", isDir: true },
    ]),
    "@notes/todo.md @\"project files/design brief.md\" @data/ ",
  );
});

test("builds line-scoped file mentions", async () => {
  const { buildFileLineMentionText } = await loadSubject();

  assert.equal(buildFileLineMentionText("src/app.ts", 12, 12), "@src/app.ts:12 ");
  assert.equal(buildFileLineMentionText("src/app.ts", 18, 12), "@src/app.ts:12-18 ");
  assert.equal(
    buildFileLineMentionText("project files/app.ts", 3, 9),
    "@\"project files/app.ts\":3-9 ",
  );
  assert.equal(buildFileLineMentionText("src/app.ts", 0, 0), "@src/app.ts:1 ");
});

test("路径查询优先前缀匹配，同时保留字母按序兜底", async () => {
  const { buildEntriesFromFiles, filterFileEntries } = await loadSubject();
  const entries = buildEntriesFromFiles([
    "app/api/files/[...path]/route.ts",
    "src/app.ts",
    "src/deep/file.ts",
  ]);

  assert.deepEqual(
    filterFileEntries(entries, "src/").map((entry) => entry.path),
    ["src/deep", "src/app.ts", "src/deep/file.ts"],
  );
  // 跳过一段或缩写一段的查询仍按字母顺序找到文件，和路径列表出现之前一样
  // （"../" 这类 token 会去列目录，不会走到项目索引）。子串匹配排在模糊匹配前面。
  assert.deepEqual(filterFileEntries(entries, "api/files/route").map((entry) => entry.path), ["app/api/files/[...path]/route.ts"]);
  assert.deepEqual(filterFileEntries(entries, "src/dfile").map((entry) => entry.path), ["src/deep/file.ts"]);
  assert.deepEqual(filterFileEntries(entries, "files/[...path]/rou").map((entry) => entry.path), ["app/api/files/[...path]/route.ts"]);
  assert.deepEqual(filterFileEntries(entries, "sdt").map((entry) => entry.path), ["src/deep/file.ts"]);
});

test("ranks an index exactly as scoring and sorting every match does", async () => {
  const { buildEntriesFromFiles, filterFileEntries } = await loadSubject();
  let seed = 9;
  const next = (count) => (seed = (seed * 48271) % 2147483647) % count;
  const names = ["src", "lib", "Src", "app", "\u00e9cole", "e", "file-2.ts", "file-10.ts", "File-2.ts", "a_b", "a-b", "index.ts", "README.md", "\u4e2d\u6587.md", ".env"];
  const files = [...new Set(Array.from({ length: 3_000 }, () => Array.from({ length: 1 + next(5) }, () => names[next(names.length)]).join("/")))];
  const depth = (path) => path.split("/").length;
  const byPath = (a, b) => depth(a.path) - depth(b.path) || a.path.localeCompare(b.path);

  const entries = buildEntriesFromFiles(files);
  assert.deepEqual(entries, [...entries].sort(byPath));
  assert.equal(entries.filter((entry) => !entry.isDir).length, files.length);

  for (const query of ["s", "src", "SRC/", "src/lib", "file-", "fl2", "ts", "e", "\u00e9", "\u4e2d", "index.ts", "src/idx", "zzz", "a/b"]) {
    const lower = query.toLowerCase();
    const letters = (text) => { let at = 0; for (const unit of text) if (unit === lower[at]) at += 1; return at === lower.length; };
    const score = ({ path, isDir }) => {
      const whole = path.toLowerCase();
      const name = lower.includes("/") ? whole : whole.slice(whole.lastIndexOf("/") + 1);
      const rung = name === lower ? 100 : name.startsWith(lower) ? 80 : name.includes(lower) ? 50
        : whole.includes(lower) ? 30 : letters(whole) ? 10 : 0;
      return rung && isDir ? rung + 10 : rung;
    };
    const ranked = entries.filter(score).sort((a, b) => score(b) - score(a) || byPath(a, b));
    for (const limit of [1, 20, 500]) assert.deepEqual(filterFileEntries(entries, query, limit), ranked.slice(0, limit), `${query} ${limit}`);
  }
  assert.deepEqual(filterFileEntries(entries, ""), entries.slice(0, 20));
});
test("目录列表按前缀、子串或字母按序匹配名称，文件夹优先", async () => {
  const { filterPathEntries } = await loadSubject();
  const entries = [
    { path: "./ChatInput.tsx", isDir: false },
    { path: "./nested.txt", isDir: false },
    { path: "./nested", isDir: true },
  ];

  assert.deepEqual(filterPathEntries(entries, "./", "nest").map((entry) => entry.path), [
    "./nested",
    "./nested.txt",
  ]);
  assert.deepEqual(filterPathEntries(entries, "./", "put").map((entry) => entry.path), ["./ChatInput.tsx"]);
  assert.deepEqual(filterPathEntries(entries, "./", "chinput").map((entry) => entry.path), ["./ChatInput.tsx"]);
  assert.deepEqual(filterPathEntries(entries, "./", "zzz"), []);
  // 空段列出整个目录：文件夹在前，其余按字母序。
  assert.deepEqual(filterPathEntries(entries, "./", "").map((entry) => entry.path), [
    "./nested",
    "./ChatInput.tsx",
    "./nested.txt",
  ]);
});

test("补全目录时在输入前缀下插入末尾斜杠并保持菜单打开", async () => {
  const { buildAtInsertText, extractAtQuery } = await loadSubject();

  const dir = buildAtInsertText("../shared", true);
  assert.deepEqual(dir, { text: "@../shared/", cursorOffset: 11 });
  // 插入后的 token 仍命名一个路径，所以菜单会列出新目录。
  const next = extractAtQuery(dir.text);
  assert.equal(next?.query, "../shared/");
  assert.equal(isOutsideCwdPathQuery(next.query), true);

  // 补全文件时与索引条目一样关闭提及。
  assert.deepEqual(buildAtInsertText("../shared/app.ts", false), {
    text: "@../shared/app.ts ",
    cursorOffset: 18,
  });

  // 含空格的路径沿用现有引号形式；光标停在结束引号前，便于继续输入和下一次补全。
  const quotedDir = buildAtInsertText("~/My Docs", true);
  assert.deepEqual(quotedDir, { text: '@"~/My Docs/"', cursorOffset: 12 });
  const quotedNext = extractAtQuery(quotedDir.text.slice(0, quotedDir.cursorOffset));
  assert.equal(quotedNext?.query, "~/My Docs/");
  assert.equal(isOutsideCwdPathQuery(quotedNext.query), true);
  assert.equal(buildAtInsertText("~/My Docs/read me.md", false).text, '@"~/My Docs/read me.md" ');
});

test("下一次列表加载期间用已输入的一段缩窄上一份列表，只在同一目录内生效", async () => {
  const { narrowPathListing } = await loadSubject();
  const last = {
    query: "../sib",
    data: {
      entries: [
        { path: "../sibling", isDir: true },
        { path: "../sib.md", isDir: false },
      ],
      truncated: false,
    },
  };

  assert.deepEqual(narrowPathListing("../sibl", last), [{ path: "../sibling", isDir: true }]);
  assert.deepEqual(narrowPathListing("../sib.md", last), [{ path: "../sib.md", isDir: false }]);
  // 与服务端一致：子串和字母按序也能匹配。
  assert.deepEqual(narrowPathListing("../bling", last), [{ path: "../sibling", isDir: true }]);
  assert.deepEqual(narrowPathListing("../sbli", last), [{ path: "../sibling", isDir: true }]);
  // 与服务端一致忽略大小写。
  assert.deepEqual(narrowPathListing("../SIB.MD", last), [{ path: "../sib.md", isDir: false }]);
  // 没匹配、换目录、没有上一份列表时什么都不显示。
  assert.deepEqual(narrowPathListing("../zzz", last), []);
  assert.deepEqual(narrowPathListing("../sibling/su", last), []);
  assert.deepEqual(narrowPathListing("../sibling/su", null), []);
});
