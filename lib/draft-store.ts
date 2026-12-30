import type { UserMessage } from "./types";
import { prependChatDraft } from "./queued-messages";
import { mergeDraftReferences, prependSubmittedInput } from "./optimistic-input-submission";
import {
  MAX_ATTACHED_IMAGES,
  isBase64ImageWithinLimits,
} from "./image-attachments";
import { getBrowserStorage } from "./browser-storage";
import type { SessionReferenceTarget } from "./session-reference-target";

export interface ChatDraftImage {
  data: string;
  mimeType: string;
}

export interface ChatDraft {
  value: string;
  images: ChatDraftImage[];
  /** 输入框中以 TXT 条目展示的超长粘贴文本。 */
  textAttachment?: string;
  /** Quoted sessions, kept in memory only, like the images: a chip that comes
   *  back after a reload would name a token the stored text never went through. */
  references?: SessionReferenceTarget[];
}

const drafts = new Map<string, ChatDraft>();

const NEW_SESSION_PREFIX = "new:";

/** 新会话在侧栏出现前，输入框、草稿迁移和迟到的发送结果都按目录认领同一份草稿。 */
export function freshDraftKey(cwd: string): string {
  return `${NEW_SESSION_PREFIX}${cwd}`;
}

/**
 * 已从服务端取回、但聊天区还没重新读成功的那份草稿：切走再切回来（ChatWindow 重新挂载）时
 * 页面状态会重置，而这个标记留在模块里，错误页因此还能提示「不要刷新」并给应用内重试。
 */
const pendingRestores = new Set<string>();

const restoreListeners = new Map<string, Set<() => void>>();

export function markDraftRestorePending(key: string): void {
  pendingRestores.add(key);
  // 取回请求可能在切走再切回之后才返回：当前挂载的会话也要立刻进入「已取回」状态，
  // 否则错误页还停在「请刷新」，而刷新正好丢掉刚取回的正文。
  for (const listener of restoreListeners.get(key) ?? []) listener();
}

export function subscribeDraftRestore(key: string, listener: () => void): () => void {
  let listeners = restoreListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    restoreListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) restoreListeners.delete(key);
  };
}

export function clearDraftRestorePending(key: string): void {
  pendingRestores.delete(key);
}

export function hasPendingDraftRestore(key: string): boolean {
  return pendingRestores.has(key);
}

/**
 * 取回结果迟到时（请求还没返回，用户已经切走再切回）通知这个会话当前挂载的输入框。
 * 旧实例卸载后只把正文写进草稿存储，界面交给新实例，否则已取回的消息只能等到下次挂载。
 */
const recallListeners = new Map<string, Set<(draft: ChatDraft) => void>>();
// 取回投递的版本号：输入框用它判断「读完初始草稿之后」有没有过一次投递。不能用恢复标记，
// 那个标记会在上下文加载成功后清掉，而这时输入框可能还没订阅上。
const recallRevisions = new Map<string, number>();

export function recallRevision(key: string): number {
  return recallRevisions.get(key) ?? 0;
}

export function notifyRecalledDraft(key: string, draft: ChatDraft): void {
  recallRevisions.set(key, (recallRevisions.get(key) ?? 0) + 1);
  for (const listener of recallListeners.get(key) ?? []) listener(cloneDraft(draft));
}

export function subscribeRecalledDraft(key: string, listener: (draft: ChatDraft) => void): () => void {
  let listeners = recallListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    recallListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) recallListeners.delete(key);
  };
}

// A session's draft text outlives a reload (#1718). Memory stays the source of
// truth while the page lives; localStorage is a write-through copy, read once
// per key the first time this page asks for that key. Images are never stored.
// One storage key per draft, so a write rewrites only the draft that changed.
const STORAGE_PREFIX = "pi-web:draft:";
/** Stored drafts kept, the most recently written first. */
export const MAX_STORED_DRAFTS = 50;
/**
 * Longer text stays in memory only, and its older stored copy is removed: a cut
 * prompt would come back looking whole. 20,000 UTF-16 units is pages of typed
 * prompt; 50 such drafts stay near 1M units, about a fifth of the ~5M a browser
 * grants an origin, which pi-web's other stored preferences share.
 */
export const MAX_STORED_DRAFT_LENGTH = 20_000;
/** Changed drafts are written at most this often while typing goes on. */
const STORE_INTERVAL_MS = 300;

interface DraftStorage {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Keys whose stored copy this page has read or replaced. */
const seededKeys = new Set<string>();
const pendingStores = new Set<string>();
/** Keys kept out of storage, with how many holds each has. */
const storeHolds = new Map<string, number>();
let storeTimer: ReturnType<typeof setTimeout> | null = null;
let flushListenersAdded = false;

// freshDraftKey already identifies one composer per cwd, including after a reload.
function readStoredDraft(key: string): ChatDraft | null {
  if (seededKeys.has(key)) return null;
  seededKeys.add(key);
  const storage = getBrowserStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(STORAGE_PREFIX + key);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    const text = parsed && typeof parsed === "object" ? (parsed as { text?: unknown }).text : null;
    if (typeof text !== "string" || !text || text.length > MAX_STORED_DRAFT_LENGTH) return null;
    const draft: ChatDraft = { value: text, images: [] };
    drafts.set(key, draft);
    return draft;
  } catch {
    return null;
  }
}

function storedDraftTime(storage: DraftStorage, storageKey: string): number {
  try {
    const at = (JSON.parse(storage.getItem(storageKey) ?? "") as { at?: unknown } | null)?.at;
    return typeof at === "number" && Number.isFinite(at) ? at : 0;
  } catch {
    return 0;
  }
}

function storedDraftKeys(storage: DraftStorage): string[] {
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (key?.startsWith(STORAGE_PREFIX)) keys.push(key);
  }
  return keys;
}

// 首次写入从存储中的最大时间继续计数，刷新前后同毫秒的写入也能按顺序淘汰。
let lastStoredAt: number | undefined;
function nextStoredAt(storage: DraftStorage): number {
  lastStoredAt ??= storedDraftKeys(storage).reduce((latest, key) => Math.max(latest, storedDraftTime(storage, key)), 0);
  lastStoredAt = Math.max(Date.now(), lastStoredAt + 1);
  return lastStoredAt;
}

function evictOldStoredDrafts(storage: DraftStorage): void {
  const keys = storedDraftKeys(storage);
  if (keys.length <= MAX_STORED_DRAFTS) return;
  keys
    .map((key) => ({ key, at: storedDraftTime(storage, key) }))
    .sort((a, b) => b.at - a.at)
    .slice(MAX_STORED_DRAFTS)
    .forEach(({ key }) => storage.removeItem(key));
}

function writeStoredDraft(storage: DraftStorage, key: string): void {
  const storageKey = STORAGE_PREFIX + key;
  const text = drafts.get(key)?.value ?? "";
  try {
    if (!text || text.length > MAX_STORED_DRAFT_LENGTH) {
      storage.removeItem(storageKey);
      return;
    }
    const added = storage.getItem(storageKey) === null;
    storage.setItem(storageKey, JSON.stringify({ text, at: nextStoredAt(storage) }));
    if (added) evictOldStoredDrafts(storage);
  } catch {
    // Full or refused storage: an older copy must not come back instead.
    try {
      storage.removeItem(storageKey);
    } catch {
      // Storage is best-effort; memory still holds the draft.
    }
  }
}

/** Writes the drafts changed since the last write. Leaving or hiding the page flushes at once. */
export function flushStoredDrafts(): void {
  if (storeTimer !== null) clearTimeout(storeTimer);
  storeTimer = null;
  const keys = [...pendingStores];
  pendingStores.clear();
  const storage = getBrowserStorage();
  if (!storage) return;
  for (const key of keys) writeStoredDraft(storage, key);
}

function flushWhenHidden(): void {
  if (document.visibilityState === "hidden") flushStoredDrafts();
}

function scheduleStoredDraft(key: string): void {
  if (storeHolds.has(key) || !getBrowserStorage()) return;
  // Within a batch, A → B → A must write B before A.
  pendingStores.delete(key);
  pendingStores.add(key);
  if (!flushListenersAdded) {
    flushListenersAdded = true;
    window.addEventListener("pagehide", flushStoredDrafts);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", flushWhenHidden);
  }
  // Not reset by later changes: typing that goes on still gets written.
  if (storeTimer === null) storeTimer = setTimeout(flushStoredDrafts, STORE_INTERVAL_MS);
}

/** Written at once: a reload right after a send must not bring the text back. */
function removeStoredDraft(key: string): void {
  pendingStores.delete(key);
  const storage = getBrowserStorage();
  if (!storage) return;
  try {
    storage.removeItem(STORAGE_PREFIX + key);
  } catch {
    // Storage is best-effort.
  }
}

/**
 * Keeps a key's draft out of storage, its stored copy removed at once, until
 * the returned release runs: for text whose meaning a reload would lose (a
 * history edit's target, a command already running). Memory keeps the draft,
 * and the release stores it again.
 */
export function holdStoredDraft(key: string): () => void {
  storeHolds.set(key, (storeHolds.get(key) ?? 0) + 1);
  removeStoredDraft(key);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const holds = (storeHolds.get(key) ?? 1) - 1;
    if (holds > 0) {
      storeHolds.set(key, holds);
      return;
    }
    storeHolds.delete(key);
    if (drafts.get(key)?.value) scheduleStoredDraft(key);
  };
}

/** Removes every stored draft (signing out); drafts in this page's memory stay. */
export function clearStoredDrafts(): void {
  pendingStores.clear();
  const storage = getBrowserStorage();
  if (!storage) return;
  try {
    storedDraftKeys(storage).forEach((key) => storage.removeItem(key));
  } catch {
    // Storage is best-effort.
  }
}

function cloneDraft(draft: ChatDraft): ChatDraft {
  const copy: ChatDraft = {
    value: draft.value,
    images: draft.images.map((image) => ({ ...image })),
  };
  if (draft.textAttachment !== undefined) copy.textAttachment = draft.textAttachment;
  // Only when there are references: a draft's shape stays what callers wrote.
  if (draft.references?.length) copy.references = draft.references.map((reference) => ({ ...reference }));
  return copy;
}

function sameReferences(
  a: readonly SessionReferenceTarget[] | undefined,
  b: readonly SessionReferenceTarget[] | undefined,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((item, index) => (
    item.id === right[index].id
    && item.title === right[index].title
    && item.cwd === right[index].cwd
    && item.modified === right[index].modified
  ));
}

function isEmptyDraft(draft: ChatDraft): boolean {
  return !draft.value && draft.images.length === 0 && !draft.textAttachment && !draft.references?.length;
}

export function getDraft(key: string): ChatDraft | null {
  const draft = drafts.get(key) ?? readStoredDraft(key);
  return draft ? cloneDraft(draft) : null;
}

export function setDraft(key: string, draft: ChatDraft): void {
  if (isEmptyDraft(draft)) {
    clearDraft(key);
    return;
  }
  seededKeys.add(key);
  const previous = drafts.get(key);
  // 重挂载会把未编辑的内容再写一遍：保持记录身份，迁移不能把它误判为新输入。
  if (previous && previous.value === draft.value
    && (previous.textAttachment ?? "") === (draft.textAttachment ?? "")
    && previous.images.length === draft.images.length
    && previous.images.every((image, index) => image.data === draft.images[index].data && image.mimeType === draft.images[index].mimeType)
    && sameReferences(previous.references, draft.references)) return;
  drafts.set(key, cloneDraft(draft));
  if (!draft.value) removeStoredDraft(key);
  else if (previous?.value !== draft.value) scheduleStoredDraft(key);
}

export function clearDraft(key: string): void {
  seededKeys.add(key);
  drafts.delete(key);
  pendingRestores.delete(key);
  removeStoredDraft(key);
}

export function mergeRestoredSubmissionText(submitted: string, current: string): string {
  if (!submitted.trim()) return current;
  if (!current.trim()) return submitted;
  return `${submitted}\n\n${current}`;
}

export function mergeRestoredSubmissionDraft(
  submittedText: string,
  submittedImages: ChatDraftImage[] | undefined,
  currentText: string,
  currentImages: ChatDraftImage[],
  submittedReferences?: SessionReferenceTarget[],
  currentReferences?: SessionReferenceTarget[],
): ChatDraft {
  const references = mergeDraftReferences(submittedReferences, currentReferences);
  const images = [...(submittedImages ?? []), ...currentImages]
    .filter(isBase64ImageWithinLimits)
    .slice(0, MAX_ATTACHED_IMAGES)
    .map(({ data, mimeType }) => ({ data, mimeType }));

  return {
    value: mergeRestoredSubmissionText(submittedText, currentText),
    images,
    ...(references && { references }),
  };
}

/**
 * 发送请求迟到失败时把整份提交并回草稿，并通知这个会话当前挂载的输入框。
 * 不能只写存储：A→B→A 时旧请求返回前新输入框已读过草稿，只写存储会被它的下一次
 * 编辑覆盖；通知只带这次失败的提交，输入框再把它并到当前文字、附件与引用之前。
 */
export function restoreLateDraftSubmission(key: string, submitted: ChatDraft): void {
  const current = getDraft(key) ?? { value: "", images: [] };
  const merged = prependSubmittedInput(
    { ...submitted, draftKey: key, textAttachment: submitted.textAttachment ?? null },
    { ...current, draftKey: key, textAttachment: current.textAttachment ?? null },
  );
  setDraft(key, {
    value: merged.value,
    images: merged.images,
    textAttachment: merged.textAttachment ?? undefined,
    references: merged.references,
  });
  notifyRecalledDraft(key, submitted);
}

export function restoreDraftSubmission(
  key: string,
  text: string,
  images?: ChatDraftImage[],
): ChatDraft {
  const current = getDraft(key) ?? { value: "", images: [] };
  const restored = mergeRestoredSubmissionDraft(
    text,
    images,
    current.value,
    current.images,
    undefined,
    current.references,
  );
  if (current.textAttachment) restored.textAttachment = current.textAttachment;
  setDraft(key, restored);
  return restored;
}

export function rekeyDraft(
  previousKey: string,
  nextKey: string,
  currentDraft?: ChatDraft,
): ChatDraft | null {
  if (previousKey === nextKey) return currentDraft ? cloneDraft(currentDraft) : getDraft(nextKey);

  const storedPrevious = getDraft(previousKey);
  const previous = currentDraft && !isEmptyDraft(currentDraft)
    ? cloneDraft(currentDraft)
    : storedPrevious;
  const next = getDraft(nextKey);
  clearDraft(previousKey);
  if (!previous) return next;

  const merged = next
    ? mergeRestoredSubmissionDraft(next.value, next.images, previous.value, previous.images, next.references, previous.references)
    : previous;
  if (next?.textAttachment || previous.textAttachment) {
    merged.textAttachment = [next?.textAttachment, previous.textAttachment].filter(Boolean).join("\n\n");
  }
  setDraft(nextKey, merged);
  return cloneDraft(merged);
}

export type DraftTransfer = (targetKey: string) => void;

/**
 * 捕获一次草稿迁移。请求等待期间源草稿可能被另一输入框更新：迁移捕获的内容，
 * 只有源记录仍是同一份时才删除；后写入的正文和附件必须留在源键。闭包只能提交一次。
 */
export function captureDraftTransfer(sourceKey: string): DraftTransfer | null {
  const source = drafts.get(sourceKey) ?? readStoredDraft(sourceKey);
  if (!source) return null;
  const captured = cloneDraft(source);
  let committed = false;
  return (targetKey) => {
    if (committed || targetKey === sourceKey) return;
    committed = true;
    const current = getDraft(targetKey) ?? { value: "", images: [] };
    setDraft(targetKey, {
      ...prependChatDraft(captured, current),
      references: mergeDraftReferences(captured.references, current.references),
      textAttachment: [captured.textAttachment, current.textAttachment].filter(Boolean).join("\n\n") || undefined,
    });
    if (drafts.get(sourceKey) === source) clearDraft(sourceKey);
  };
}

/** 将用户消息转换为新会话输入草稿；仅保留输入框支持的文本与 base64 图片。 */
export function createDraftFromUserMessage(message: UserMessage): ChatDraft {
  if (typeof message.content === "string") return { value: message.content, images: [] };

  return {
    value: message.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n"),
    images: message.content.flatMap((block) => (
      block.type === "image"
      && block.source.type === "base64"
      && block.source.data
      && block.source.media_type
        ? [{ data: block.source.data, mimeType: block.source.media_type }]
        : []
    )),
  };
}
