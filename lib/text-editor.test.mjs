import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { detectIndentUnit, editableText, indentEdit } = await jiti.import("./text-editor.ts");

function apply(value, edit) {
  return value.slice(0, edit.start) + edit.text + value.slice(edit.end);
}

test("编辑器起始文本去掉 BOM 并统一为 LF", () => {
  assert.equal(editableText("\uFEFFa\r\nb\r\n"), "a\nb\n");
  assert.equal(editableText("a\nb"), "a\nb");
});

test("缩进单位跟随文件自身风格", () => {
  assert.equal(detectIndentUnit("a:\n  b: 1\n    c: 2\n"), "  ");
  assert.equal(detectIndentUnit("def f():\n    return 1\n"), "    ");
  assert.equal(detectIndentUnit("all:\n\tmake x\n\tmake y\n"), "\t");
  // 单个空格通常是注释对齐，不作为缩进单位。
  assert.equal(detectIndentUnit("/**\n * doc\n */\nfunction f() {\n    return 1;\n}\n"), "    ");
  assert.equal(detectIndentUnit("plain\ntext\n"), "  ");
});

test("单行内 Tab 用缩进单位替换选区", () => {
  const edit = indentEdit("ab", 1, 1, "  ", false);
  assert.equal(apply("ab", edit), "a  b");
  assert.deepEqual([edit.selectionStart, edit.selectionEnd], [3, 3]);
  assert.equal(apply("abc", indentEdit("abc", 1, 2, "\t", false)), "a\tc");
});

test("跨行 Tab 为每一行缩进并跳过空行", () => {
  const value = "a\n\nb\nc";
  const edit = indentEdit(value, 0, 4, "  ", false);
  assert.equal(apply(value, edit), "  a\n\n  b\nc");
  assert.deepEqual([edit.selectionStart, edit.selectionEnd], [2, 8]);
});

test("选区结束在下一行行首时不包含该行", () => {
  const value = "a\nb\nc";
  assert.equal(apply(value, indentEdit(value, 0, 4, "  ", false)), "  a\n  b\nc");
});

test("Shift+Tab 为光标所在行或选中行取消一级缩进", () => {
  const value = "    a\n  b\nc";
  const one = indentEdit(value, 5, 5, "  ", true);
  assert.equal(apply(value, one), "  a\n  b\nc");
  assert.deepEqual([one.selectionStart, one.selectionEnd], [3, 3]);
  assert.equal(apply(value, indentEdit(value, 0, value.length, "  ", true)), "  a\nb\nc");
  assert.equal(apply("\tx", indentEdit("\tx", 1, 1, "  ", true)), "x");
  assert.equal(indentEdit("x\ny", 0, 3, "  ", true), null);
});
