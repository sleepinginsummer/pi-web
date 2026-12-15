"use client";

import { useEffect, useMemo, useRef, type KeyboardEvent } from "react";
import { setFileDraftText, type FileDraft } from "@/lib/file-drafts";
import { detectIndentUnit, indentEdit, type TextareaEdit } from "@/lib/text-editor";

interface Props {
  filePath: string;
  draft: FileDraft;
  label: string;
  wrapLines: boolean;
  /** 挂载后聚焦 textarea：用户刚点击“编辑”时为 true。 */
  focusOnMount: boolean;
  onSave: () => void;
}

/**
 * 通过浏览器编辑命令插入一次替换，让 textarea 自带的撤销可以撤回；
 * 命令被拒绝时回退到 `setRangeText`。
 */
function applyTextareaEdit(textarea: HTMLTextAreaElement, filePath: string, edit: TextareaEdit): void {
  textarea.setSelectionRange(edit.start, edit.end);
  const inserted = edit.text === ""
    ? document.execCommand("delete")
    : document.execCommand("insertText", false, edit.text);
  if (!inserted) {
    textarea.setRangeText(edit.text, edit.start, edit.end, "end");
    setFileDraftText(filePath, textarea.value);
  }
  textarea.setSelectionRange(edit.selectionStart, edit.selectionEnd);
}

/**
 * 文件查看器的编辑器（ADR 0009）：覆盖在草稿之上的普通 textarea。
 * 非受控组件，输入不会触发重新渲染；草稿的 `revision` 作为 key 在草稿被替换时重建。
 * Tab 按文件自身缩进单位缩进，Esc 释放 Tab 以便键盘用户继续移动焦点。
 */
export function FileTextEditor({ filePath, draft, label, wrapLines, focusOnMount, onSave }: Props) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const tabReleasedRef = useRef(false);
  const indentUnit = useMemo(() => detectIndentUnit(draft.original), [draft.original]);

  useEffect(() => {
    if (!focusOnMount) return;
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(0, 0);
  }, [focusOnMount]);

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    const textarea = event.currentTarget;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "s") {
      event.preventDefault();
      onSave();
      return;
    }
    if (event.key === "Escape") {
      // 不丢弃草稿；textarea 内的 Esc 也不会停止 agent。
      tabReleasedRef.current = true;
      event.preventDefault();
      return;
    }
    if (event.key !== "Tab" || event.metaKey || event.ctrlKey || event.altKey || tabReleasedRef.current) return;
    event.preventDefault();
    const edit = indentEdit(textarea.value, textarea.selectionStart, textarea.selectionEnd, indentUnit, event.shiftKey);
    if (edit) applyTextareaEdit(textarea, filePath, edit);
  };

  return (
    <textarea
      key={draft.revision}
      ref={textareaRef}
      className={wrapLines ? "file-text-editor is-wrapped" : "file-text-editor"}
      aria-label={label}
      defaultValue={draft.text}
      wrap={wrapLines ? "soft" : "off"}
      spellCheck={false}
      autoCapitalize="off"
      autoCorrect="off"
      autoComplete="off"
      onFocus={() => { tabReleasedRef.current = false; }}
      onInput={(event) => setFileDraftText(filePath, event.currentTarget.value)}
      onKeyDown={handleKeyDown}
    />
  );
}
