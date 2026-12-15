import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./path-security.ts");
}

test("detects NTFS stream syntax in Windows paths while preserving colons in POSIX paths", async () => {
  const { hasWindowsStreamSegment } = await loadSubject();

  assert.equal(hasWindowsStreamSegment("C:\\repo\\src\\a.txt"), false);
  assert.equal(hasWindowsStreamSegment("C:/repo/src/a.txt"), false);
  assert.equal(hasWindowsStreamSegment("\\\\server\\share\\repo\\a.txt"), false);
  assert.equal(hasWindowsStreamSegment("\\\\?\\C:\\repo\\a.txt"), false);
  // NTFS 数据流与属性选择器写法必须识别出来。
  assert.equal(hasWindowsStreamSegment("C:\\repo\\.git::$INDEX_ALLOCATION"), true);
  assert.equal(hasWindowsStreamSegment("C:\\repo\\.git:$I30:$INDEX_ALLOCATION\\config"), true);
  assert.equal(hasWindowsStreamSegment("C:\\repo\\wt::$INDEX_ALLOCATION"), true);
  assert.equal(hasWindowsStreamSegment("C:\\repo\\file.txt::$DATA"), true);
  assert.equal(hasWindowsStreamSegment("C:\\repo\\file.txt:hidden"), true);
  assert.equal(hasWindowsStreamSegment("\\\\server\\share\\wt::$INDEX_ALLOCATION"), true);
  assert.equal(hasWindowsStreamSegment("\\\\?\\C:\\repo\\wt::$INDEX_ALLOCATION"), true);
  // POSIX 上冒号是普通文件名字符，只有 Windows 本身才视作流分隔符。
  assert.equal(hasWindowsStreamSegment("/tmp/12:30.log"), process.platform === "win32");
});
