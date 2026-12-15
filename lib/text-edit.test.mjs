import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { encodeEditedText, sha256Hex, textEditBlock, textEditInfo } = await jiti.import("./text-edit.ts");

const bytes = (value) => Buffer.from(value, "utf8");

test("UTF-8 且换行风格一致的文本可编辑", () => {
  assert.equal(textEditBlock(bytes("")), null);
  assert.equal(textEditBlock(bytes("a\nb\n")), null);
  assert.equal(textEditBlock(bytes("a\r\nb\r\n")), null);
  assert.equal(textEditBlock(bytes("\uFEFFkey: 值\n")), null);
  const info = textEditInfo(bytes("a\n"));
  assert.deepEqual(info, { editable: true, sha256: sha256Hex(bytes("a\n")) });
});

test("无法经编辑原样往返的文本不可编辑", () => {
  assert.equal(textEditBlock(Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])), "encoding");
  assert.equal(textEditBlock(Buffer.from([0xff, 0xfe, 0x61, 0x00])), "encoding");
  assert.equal(textEditBlock(bytes("a\r\nb\n")), "lineEndings");
  assert.equal(textEditBlock(bytes("a\rb")), "lineEndings");
  assert.deepEqual(textEditInfo(bytes("a\rb")), { editable: false, reason: "lineEndings" });
});

test("保存保留文件原有 BOM 与换行风格", () => {
  assert.equal(encodeEditedText("x\ny\n", bytes("a\nb\n")).toString("utf8"), "x\ny\n");
  assert.equal(encodeEditedText("x\ny", bytes("a\r\nb")).toString("utf8"), "x\r\ny");
  assert.equal(encodeEditedText("x\n", bytes("\uFEFFa\n")).toString("utf8"), "\uFEFFx\n");
  // 文件原本没有换行符时没有既有风格：使用 LF。
  assert.equal(encodeEditedText("x\ny", bytes("a")).toString("utf8"), "x\ny");
});

test("保存拒绝 CR 文本与已不可编辑的文件", () => {
  assert.throws(() => encodeEditedText("x\r\n", bytes("a\n")), (error) => error.status === 400);
  assert.throws(() => encodeEditedText("x\n", bytes("a\r\nb\n")), (error) => error.status === 409);
});
