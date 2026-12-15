import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const viewer = await readFile(new URL("./FileViewer.tsx", import.meta.url), "utf8");
const editor = await readFile(new URL("./FileTextEditor.tsx", import.meta.url), "utf8");
const css = await readFile(new URL("./FileViewer.editor.css", import.meta.url), "utf8");
const panelHook = await readFile(new URL("../hooks/useFilePanel.ts", import.meta.url), "utf8");

test("文件查看器接入原地编辑且保留原有查看/提及/路径复制能力", () => {
  assert.match(viewer, /import \{ FileTextEditor \} from "\.\/FileTextEditor";/);
  assert.match(viewer, /import "\.\/FileViewer\.editor\.css";/);
  assert.match(viewer, /import \{ saveTextFile \} from "@\/lib\/file-manage-client";/);
  assert.match(viewer, /const draft = useFileDraft\(filePath\);/);
  // 编辑时隐藏提及按钮，但完成编辑后恢复；路径复制与下载/在文件夹中显示始终保留。
  assert.match(viewer, /\{\(onAtMention \|\| onMentionLines\) && !editing && \(/);
  assert.match(viewer, /<CopyPathButton filePath=\{filePath\} \/>/);
  assert.match(viewer, /<FileViewerFileActions filePath=\{filePath\} sourceSessionId=\{sourceSessionId\} \/>/);
  // 编辑键、不可编辑原因、保存/取消、磁盘变化提示与重新载入/复制文本。
  assert.match(viewer, /aria-disabled=\{!data\.edit\.editable\}/);
  assert.match(viewer, /title=\{data\.edit\.editable \? t\("files\.edit"\) : t\(NOT_EDITABLE_KEYS\[data\.edit\.reason\]\)\}/);
  assert.match(viewer, /t\("files\.changedOnDisk"\)/);
  assert.match(viewer, /t\("files\.reloadFromDisk"\)/);
  assert.match(viewer, /t\("files\.copyText"\)/);
  // 编辑时保留换行开关，渲染编辑器和提示条。
  assert.match(viewer, /\(editing \|\| effectiveDisplayMode === "source"/);
  assert.match(viewer, /<div className="file-editor-notice" role="status">/);
  assert.match(viewer, /<FileTextEditor[\s\S]{0,300}draft=\{draft\}[\s\S]{0,300}onSave=\{/);
});

test("原地编辑不破坏 HTML 沙盒、表格、文件监听与查看状态恢复", () => {
  const iframeBlock = viewer.match(/<iframe\b[^>]*src=\{htmlPreviewSrc\}[^>]*\/>/)?.[0] ?? "";
  assert.match(iframeBlock, /src=\{htmlPreviewSrc\}/);
  assert.match(iframeBlock, /sandbox="allow-scripts"/);
  assert.doesNotMatch(iframeBlock, /allow-same-origin/);
  assert.match(viewer, /<DelimitedTable[\s\S]{0,120}content=\{content\}/);
  assert.match(viewer, /const \{ watching, bust \} = useFileWatch\(\{ filePath, sourceSessionId, enabled: watchEnabled \}\);/);
  assert.match(viewer, /onStateChangeRef\.current\?\.\(\{ \.\.\.viewerStateRef\.current \}\);/);
  assert.match(viewer, /viewerStateRef\.current\.displayMode = nextDisplayMode/);
  assert.match(viewer, /viewerStateRef\.current\.scrollTop = event\.currentTarget\.scrollTop/);
  // 保存/重新载入只作用于对应 revision 的草稿，并支持重命名后的结算。
  assert.match(viewer, /const after = fileDraftAfterSave\(revision, text\);/);
  assert.match(viewer, /if \(after\.kind === "typed"\) rebaseFileDraft\(revision, text, result\.sha256\);/);
  assert.match(viewer, /getFileDraftRevision\(filePath, revision\)/);
});

test("FileTextEditor 提供 Tab 缩进、Esc 释放 Tab、快捷键保存与草稿同步", () => {
  assert.match(editor, /onInput=\{\(event\) => setFileDraftText\(filePath, event\.currentTarget\.value\)\}/);
  assert.match(editor, /indentEdit\(textarea\.value, textarea\.selectionStart, textarea\.selectionEnd, indentUnit, event\.shiftKey\)/);
  assert.match(editor, /event\.key === "Escape"/);
  assert.match(editor, /tabReleasedRef\.current = true/);
  assert.match(editor, /event\.key\.toLowerCase\(\) === "s"/);
  assert.match(editor, /event\.preventDefault\(\);\s+onSave\(\);/);
  assert.match(editor, /key=\{draft\.revision\}/);
});

test("编辑器样式独立文件并覆盖 aria-disabled 图标按钮态", () => {
  assert.match(css, /\.file-text-editor\b/);
  assert.match(css, /\.file-text-editor\.is-wrapped/);
  assert.match(css, /\.file-editor-notice\b/);
  assert.match(css, /\.file-viewer-icon-button\[aria-disabled="true"\]/);
});

test("文件标签移动/删除时草稿跟随或丢弃", () => {
  assert.match(panelHook, /import \{ dropFileDrafts, moveFileDrafts \} from "@\/lib\/file-drafts";/);
  assert.match(panelHook, /moveFileDrafts\(\(filePath\) => movedFilePath\(filePath, from, to\)\);/);
  assert.match(panelHook, /dropFileDrafts\(\(filePath\) => movedFilePath\(filePath, deleted, deleted\) !== null\);/);
});
