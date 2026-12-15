import assert from "node:assert/strict";
import fs from "node:fs";
import os, { homedir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false,
});
const { parseAtPath, listAtPath, PATH_LISTING_LIMIT } = await jiti.import("./path-listing.ts");

const cwd = path.resolve("/home/me/project");

test("把输入的前缀拆成待列目录和已开始的最后一段", () => {
  assert.deepEqual(parseAtPath(cwd, "~/Dev/ap"), {
    displayBase: "~/Dev/",
    directory: path.resolve(homedir(), "Dev"),
    namePrefix: "ap",
  });
  assert.deepEqual(parseAtPath(cwd, "../other/"), {
    displayBase: "../other/",
    directory: path.resolve("/home/me/other"),
    namePrefix: "",
  });
  assert.deepEqual(parseAtPath(cwd, "./src"), {
    displayBase: "./",
    directory: cwd,
    namePrefix: "src",
  });
  assert.deepEqual(parseAtPath(cwd, "/usr/lo"), {
    displayBase: "/usr/",
    directory: path.resolve("/usr"),
    namePrefix: "lo",
  });
});

test("~、.、.. 本身各自指向一个目录", () => {
  assert.deepEqual(parseAtPath(cwd, "~"), {
    displayBase: "~/",
    directory: homedir(),
    namePrefix: "",
  });
  assert.deepEqual(parseAtPath(cwd, "."), {
    displayBase: "./",
    directory: cwd,
    namePrefix: "",
  });
  assert.deepEqual(parseAtPath(cwd, ".."), {
    displayBase: "../",
    directory: path.resolve("/home/me"),
    namePrefix: "",
  });
});

test("Windows 路径按反斜杠拆分并原样保留分隔符", () => {
  assert.deepEqual(
    { displayBase: parseAtPath(cwd, "C:\\Users\\da").displayBase, namePrefix: parseAtPath(cwd, "C:\\Users\\da").namePrefix },
    { displayBase: "C:\\Users\\", namePrefix: "da" },
  );
  assert.equal(parseAtPath(cwd, "C:/Users/da").displayBase, "C:/Users/");
});

test("Windows 风格前缀只在 Windows 上是绝对路径，其他平台上是 cwd 的子目录名", () => {
  // Windows 上 path.resolve 得到 C:\Users；POSIX 上这段文字是合法文件名，
  // 列出 cwd 下一个没人输入过的子目录没有危害，菜单不会显示条目。
  const expected = process.platform === "win32" ? path.resolve("C:\\Users") : path.resolve(cwd, "C:\\Users\\");
  assert.equal(parseAtPath(cwd, "C:\\Users\\da").directory, expected);
});

test("没有目录部分的项目路径不走目录列表", async () => {
  assert.equal(parseAtPath(cwd, "src"), null);
  assert.equal(parseAtPath(cwd, "~someone"), null);
  assert.deepEqual(await listAtPath(cwd, "src"), { entries: [], truncated: false });
});

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-path-listing-")));
const target = path.join(base, "target");
fs.mkdirSync(path.join(target, "sub"), { recursive: true });
fs.writeFileSync(path.join(target, "sub", "inner.ts"), "");
fs.writeFileSync(path.join(target, "z.txt"), "");
fs.symlinkSync(path.join(target, "sub"), path.join(target, "link"), "dir");
fs.symlinkSync(path.join(target, "nowhere"), path.join(target, "broken"), "file");
test.after(() => fs.rmSync(base, { recursive: true, force: true }));

test("列出输入前缀下的文件和文件夹，文件夹优先，指向目录的符号链接按目录列", async () => {
  assert.deepEqual(await listAtPath(cwd, `${target}${path.sep}`), {
    entries: [
      { path: `${target}${path.sep}link`, isDir: true },
      { path: `${target}${path.sep}sub`, isDir: true },
      { path: `${target}${path.sep}z.txt`, isDir: false },
    ],
    truncated: false,
  });
  assert.deepEqual(await listAtPath(cwd, `${target}/z`), {
    entries: [{ path: `${target}/z.txt`, isDir: false }],
    truncated: false,
  });
});

const fuzzy = path.join(base, "fuzzy");
fs.mkdirSync(path.join(fuzzy, "nested"), { recursive: true });
fs.mkdirSync(path.join(fuzzy, "nest"), { recursive: true });
fs.writeFileSync(path.join(fuzzy, "nest.txt"), "");
fs.writeFileSync(path.join(fuzzy, "ChatInput.tsx"), "");
fs.writeFileSync(path.join(fuzzy, "notes.md"), "");

test("按前缀、子串或字母按序匹配名称，文件夹排在文件前面", async () => {
  const listed = `${fuzzy}${path.sep}`;
  // 前缀匹配，且即使 `nest` 与 `nested` 前缀关系不同，文件夹仍排在前面。
  assert.deepEqual((await listAtPath(cwd, `${listed}nest`)).entries.map((entry) => entry.path), [
    `${listed}nest`,
    `${listed}nested`,
    `${listed}nest.txt`,
  ]);
  // 名称子串匹配，和 TUI 的 fd 搜索一致。
  assert.deepEqual((await listAtPath(cwd, `${listed}put`)).entries, [
    { path: `${listed}ChatInput.tsx`, isDir: false },
  ]);
  // 字母按序，沿用项目索引的低权重模糊兜底。
  assert.deepEqual((await listAtPath(cwd, `${listed}chinput`)).entries, [
    { path: `${listed}ChatInput.tsx`, isDir: false },
  ]);
  assert.deepEqual((await listAtPath(cwd, `${listed}zzz`)).entries, []);
});

test("超过上限的目录截断并标记；已输入的一段会在服务端继续缩窄", async () => {
  for (let i = 0; i < PATH_LISTING_LIMIT + 1; i++) fs.writeFileSync(path.join(target, `f-${String(i).padStart(4, "0")}`), "");

  const capped = await listAtPath(cwd, `${target}${path.sep}`);
  assert.equal(capped.entries.length, PATH_LISTING_LIMIT);
  assert.equal(capped.truncated, true);
  assert.deepEqual(await listAtPath(cwd, `${target}/f-0200`), {
    entries: [{ path: `${target}/f-0200`, isDir: false }],
    truncated: false,
  });
});
