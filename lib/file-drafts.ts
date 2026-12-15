import { useCallback, useSyncExternalStore } from "react";
import type { FileViewerDisplayMode } from "./file-viewer-state";

/**
 * 文件查看器的未保存草稿（ADR 0009），按文件路径在页面生命周期内保存。
 * 草稿放在查看器之外，因此组件重新挂载后仍能找到它：切换标签、切换工作区
 * 后切回、通过链接重新打开同一文件。草稿不持久化：页面刷新前若有未保存修改
 * 会先询问，随后丢弃。
 */
export interface FileDraft {
  /**
   * textarea 中的文本。每次输入原地更新，不创建新对象也不通知订阅者，
   * 所以打字不会触发重新渲染。
   */
  text: string;
  /** 编辑器起始文本，用于判断是否有修改。 */
  original: string;
  /** 编辑器起始文件字节的 SHA-256，保存时作为 `base` 发送。 */
  base: string;
  /** 结束编辑后返回的查看模式。 */
  returnMode: FileViewerDisplayMode;
  /** 草稿被替换时递增，让非受控 textarea 重新挂载。 */
  revision: number;
  /** 最近一次保存发现磁盘上的文件已变化。 */
  conflict: boolean;
}

const drafts = new Map<string, FileDraft>();
const listeners = new Set<() => void>();
let revision = 0;

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isFileDraftDirty(draft: FileDraft | undefined): boolean {
  return draft !== undefined && draft.text !== draft.original;
}

export function getFileDraft(filePath: string): FileDraft | undefined {
  return drafts.get(filePath);
}

export function hasUnsavedFileDraft(filePath: string): boolean {
  return isFileDraftDirty(drafts.get(filePath));
}

/** 开始（或依据当前文件重新开始）编辑 `filePath`。 */
export function startFileDraft(
  filePath: string,
  draft: Pick<FileDraft, "text" | "base" | "returnMode">,
): void {
  drafts.set(filePath, { ...draft, original: draft.text, revision: ++revision, conflict: false });
  notify();
}

export function endFileDraft(filePath: string): void {
  if (drafts.delete(filePath)) notify();
}

/** textarea 的新文本：仅当草稿在“有修改/无修改”之间变化时才通知监听者。 */
export function setFileDraftText(filePath: string, text: string): void {
  const draft = drafts.get(filePath);
  if (!draft || draft.text === text) return;
  const wasDirty = isFileDraftDirty(draft);
  draft.text = text;
  if (wasDirty !== isFileDraftDirty(draft)) {
    // 创建新对象，确保快照比较能观察到脏状态变化。
    drafts.set(filePath, { ...draft });
    notify();
  }
}

/**
 * 仅当 `filePath` 当前草稿仍是 `revision` 对应的草稿时返回它。
 * 保存或重新载入的响应只作用于发起它的草稿：期间草稿可能已被取消并重新开始，
 * 旧响应不得触碰新草稿。输入与 rebase 保持 revision，只有新草稿才递增。
 */
export function getFileDraftRevision(filePath: string, revision: number): FileDraft | undefined {
  const draft = drafts.get(filePath);
  return draft?.revision === revision ? draft : undefined;
}

/**
 * 按 revision（页面内唯一，重命名时 moveFileDrafts 保留 revision）查找草稿及其当前路径。
 * 保存响应通过它定位草稿：保存期间文件可能在资源管理器中被重命名，
 * 草稿和标签都已移动到新路径。
 */
export function findFileDraft(revision: number): { filePath: string; draft: FileDraft } | undefined {
  for (const [filePath, draft] of drafts) {
    if (draft.revision === revision) return { filePath, draft };
  }
  return undefined;
}

/**
 * 一次成功的保存对发起它的草稿（`revision`，发送的文本为 `text`）意味着什么，
 * 无论该草稿现在位于哪个路径：`gone`（已取消或被新草稿替换）、
 * `done`（期间没有继续输入，结束编辑）、`typed`（保存期间继续输入，
 * 在保存结果基础上继续编辑，由 rebaseFileDraft 处理）。`filePath` 是草稿当前路径，
 * 保存期间若发生重命名，它会不同于保存写入的路径。
 */
export function fileDraftAfterSave(
  revision: number,
  text: string,
): { kind: "gone" } | { kind: "done" | "typed"; filePath: string } {
  const sent = findFileDraft(revision);
  if (!sent) return { kind: "gone" };
  return { kind: sent.draft.text === text ? "done" : "typed", filePath: sent.filePath };
}

/**
 * 保存写入了 `original`，磁盘文件现在哈希为 `base`，而草稿已继续输入：
 * 从已保存文本继续编辑，textarea 保持不动。仅作用于发起保存的那个草稿，
 * 无论它现在位于哪个路径。
 */
export function rebaseFileDraft(revision: number, original: string, base: string): void {
  const sent = findFileDraft(revision);
  if (!sent) return;
  drafts.set(sent.filePath, { ...sent.draft, original, base, conflict: false });
  notify();
}

/** 发起保存的草稿（无论现在位于哪个路径）发现文件在磁盘上已变化。 */
export function markFileDraftConflict(revision: number): void {
  const sent = findFileDraft(revision);
  if (!sent || sent.draft.conflict) return;
  drafts.set(sent.filePath, { ...sent.draft, conflict: true });
  notify();
}

/** 资源管理器移动或重命名条目：草稿随路径迁移（`target` 返回新路径，未受影响返回 null）。 */
export function moveFileDrafts(target: (filePath: string) => string | null): void {
  let changed = false;
  for (const [filePath, draft] of [...drafts]) {
    const next = target(filePath);
    if (next === null || next === filePath) continue;
    drafts.delete(filePath);
    drafts.set(next, draft);
    changed = true;
  }
  if (changed) notify();
}

/** 资源管理器删除条目：对应草稿一并丢弃。 */
export function dropFileDrafts(matches: (filePath: string) => boolean): void {
  let changed = false;
  for (const filePath of [...drafts.keys()]) {
    if (!matches(filePath)) continue;
    drafts.delete(filePath);
    changed = true;
  }
  if (changed) notify();
}

/** `filePath` 的草稿；开始、结束、变脏/变干净或冲突时触发重新渲染。 */
export function useFileDraft(filePath: string): FileDraft | undefined {
  const read = useCallback(() => drafts.get(filePath), [filePath]);
  return useSyncExternalStore(subscribe, read, () => undefined);
}

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", (event) => {
    for (const draft of drafts.values()) {
      if (!isFileDraftDirty(draft)) continue;
      event.preventDefault();
      // 较旧的 Safari 与 Chrome 只有在设置 returnValue 时才会提示。
      event.returnValue = "";
      return;
    }
  });
}
