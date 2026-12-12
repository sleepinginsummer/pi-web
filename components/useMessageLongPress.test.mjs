import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("./useMessageLongPress.ts", import.meta.url), "utf8");
const view = await readFile(new URL("./MessageView.tsx", import.meta.url), "utf8");
const css = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");

test("长按只认触摸、移动或抬起即取消、系统选字优先", () => {
  assert.match(source, /event\.pointerType !== "touch"/);
  assert.match(source, /MOVE_TOLERANCE_PX = 10/);
  assert.match(source, /document\.addEventListener\("pointerup", onEnd\)/);
  // 监听在按下时挂、手势结束时摘，不随每条回答常驻。
  assert.doesNotMatch(source, /useEffect\(\(\) => \{\s*const onMove/);
  assert.match(source, /detachRef\.current = \(\) => \{/);
  assert.match(source, /if \(selection && !selection\.isCollapsed\) return;/);
  // 按钮、链接上按住交给它们自己。
  assert.match(source, /closest\("button, a, input, textarea, select, \[role='button'\]"\)/);
});

test("回答长按保留系统选字，点按仍可显示复制和新会话动作栏", () => {
  assert.doesNotMatch(view, /useMessageLongPress|onContextMenu|actionSheetOpen|<SidebarMenu/);
  assert.match(view, /onPointerDown={reveal\.onPointerDown}/);
  assert.match(view, /<MessageActions actions={actions} visible={hovered \|\| !!forking}/);
  assert.match(css, /@media \(hover: none\) \{\s*(?:\/\*[^*]*\*\/\s*)?\.assistant-message \.usage-numbers,\s*\.assistant-message \.model-name \{\s*display: none !important;/);
});
