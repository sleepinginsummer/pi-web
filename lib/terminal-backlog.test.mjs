import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
const { TerminalBacklog } = await createJiti(import.meta.url).import("./terminal-backlog.ts");

test("分块终端回放与旧字符串截尾在跨块、多字节和大块输入下逐次一致", () => {
  for (const limit of [0, 1, 17, 128 * 1024]) {
    const buffer = new TerminalBacklog(limit);
    let expected = "";
    for (let index = 0; index < 6000; index++) {
      const data = index % 199 === 0 ? "中😀\u001b[31m".repeat(20000) : ["", "a", "😀", "\r\n", "中文"][index % 5];
      expected = limit > 0 ? (expected + data).slice(-limit) : "";
      buffer.append(data);
      assert.equal(buffer.length, expected.length);
      assert.equal(String(buffer), expected);
    }
  }
});
