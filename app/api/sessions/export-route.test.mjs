import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./[id]/export/route.ts", import.meta.url), "utf8");

test("session export uses a private per-request temp directory", () => {
  assert.match(source, /mkdtemp\(join\(tmpdir\(\), "pi-web-export-"\)\)/);
  assert.doesNotMatch(source, /join\(tmpdir\(\), "pi-web-export"\)/);
  assert.match(source, /rm\(tempDir, \{ recursive: true, force: true \}\)/);
});

test("a failed export removes its temp directory before any stream exists", async () => {
  // exportSession 抛错时临时目录已经建好，必须在流建立之前就清掉；
  // 失败路径与流事件共用同一个幂等清理，close/error 先后触发也只删一次。
  const failureGuard = /try \{\s*await exportSession\(filePath, outputPath\);\s*\} catch \(error\) \{\s*removeTempDir\(\);\s*throw error;/;
  assert.match(source, failureGuard);
  assert.match(source, /let tempDirRemoved = false;/);
  assert.match(source, /if \(tempDirRemoved\) return;/);
  assert.match(source, /rm\(tempDir, \{ recursive: true, force: true \}\)/);
});

test("the exported HTML is streamed, not read into memory", async () => {
  // 一份大会话的导出可能有几十 MB：整份 readFile 会同时占住堆内存与事件循环。
  assert.doesNotMatch(source, /readFileSync\(outputPath/);
  assert.match(source, /createReadStream\(outputPath\)/);
  assert.match(source, /Readable\.toWeb\(fileStream\)/);
  // 临时目录要等流结束（含客户端取消的 close）再删。
  assert.match(source, /fileStream\.once\("close", removeTempDir\)/);
  assert.match(source, /fileStream\.once\("error", removeTempDir\)/);
});
