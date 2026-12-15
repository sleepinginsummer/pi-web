import assert from "node:assert/strict";
import test from "node:test";

test("识别应按目录列出而不是查项目索引的 @ token", async () => {
  const { isOutsideCwdPathQuery } = await import("./at-path.ts");

  for (const query of ["/", "/etc/ng", "~", "~/Dev/", "./src", ".", "..", "../lib", "src/../lib", "\\\\host\\share", "C:\\Users", "C:/Users"]) {
    assert.equal(isOutsideCwdPathQuery(query), true, query);
  }
  for (const query of ["", "src", "src/comp", "chat.tsx", "..foo", "a/.hidden", "~someone", "C:", "...", "..\\x"]) {
    assert.equal(isOutsideCwdPathQuery(query), false, query);
  }
});

test("每个路径查询都能拆成前缀和已开始的一段，供服务端列目录", async () => {
  const { isOutsideCwdPathQuery, splitAtPath } = await import("./at-path.ts");

  const queries = ["~/Dev/ap", "~", ".", "..", "./src", "../other/", "/usr/lo", "/", "C:\\Users\\da", "C:/Users/da", "\\\\host\\share\\d", "a/./b", "x/../", "lib/../lib/x", "foo/.."];
  for (const query of queries) {
    assert.equal(isOutsideCwdPathQuery(query), true, query);
    assert.ok(splitAtPath(query), query);
  }
  // 反斜杠只在 Windows 风格路径里算分隔符；其他情况下它是文件名的一部分，由索引照常过滤。
  assert.equal(splitAtPath("..\\x"), null);
});

test("Windows 风格前缀保留反斜杠，POSIX 前缀忽略它", async () => {
  const { splitAtPath, lastPathSeparator } = await import("./at-path.ts");

  assert.deepEqual(splitAtPath("C:\\Users\\da"), { displayBase: "C:\\Users\\", namePrefix: "da" });
  assert.deepEqual(splitAtPath("C:/Users/da"), { displayBase: "C:/Users/", namePrefix: "da" });
  assert.equal(lastPathSeparator("..\\x"), -1);
  assert.equal(lastPathSeparator("src/app.ts"), 3);
});
