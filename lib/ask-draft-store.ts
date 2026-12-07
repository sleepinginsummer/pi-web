import type { AskQuestionnaireAnswer } from "@/hooks/useAgentSession";

/**
 * ask 卡片（问卷 / 选择弹窗）里用户已经敲进去的东西：当前题号、每题答案、自定义答案正文。
 *
 * 只落在浏览器里，不写后端：切走再切回来、刷新页面、关掉标签页再打开，都还能接着填。
 * 内存是唯一真相，localStorage 是写穿副本（与 `draft-store.ts` 同一套约定），读一次就缓存，
 * 之后只写内存 + 定期落盘。
 */
export interface StoredAskDraft {
  /** 问卷当前题号（含末尾复核页）。 */
  page?: number;
  /** 问卷每题答案，长度与题目数一致时才采用。 */
  answers?: Array<AskQuestionnaireAnswer | null>;
  /** 选择弹窗里「Type something.」是否开着。 */
  customOpen?: boolean;
  /** 选择弹窗的自定义答案正文。 */
  customText?: string;
  /** 最近一次修改时间，用来做过期与数量淘汰。 */
  updatedAt: number;
}

const STORAGE_PREFIX = "pi-web:ask-draft:";
/** 留最近几条：ask id 不会复用，旧的只会占地方。 */
export const MAX_STORED_ASK_DRAFTS = 20;
/** 超过三天的草稿按过期处理：那时窗口早就重新打开过了。 */
export const ASK_DRAFT_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
/** 单条自定义正文的上限：整段粘进来的长文本不落盘，免得把配额吃满。 */
export const MAX_STORED_ASK_TEXT = 4_000;
/** 连续输入时最多这么久落一次盘。 */
const STORE_INTERVAL_MS = 300;

interface DraftStorage {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * 页面里的 localStorage。这里不 import `browser-storage`：单测直接 import 本模块（Node 的类型
 * 擦除要求相对 import 带扩展名，而项目源码按打包器解析不带扩展名），模块自洽才能被测到。
 */
function browserStorage(): DraftStorage | null {
  if (typeof window === "undefined") return null;
  try {
    return (window.localStorage as DraftStorage | undefined) ?? null;
  } catch {
    return null;
  }
}

const drafts = new Map<string, StoredAskDraft>();
/**
 * 同一毫秒里连写多份草稿时 `Date.now()` 会撞在一起，淘汰时就分不清谁更新。
 * 这里保证时间戳严格递增（本页内），淘汰永远留下更晚写的那份。
 */
let lastStamp = 0;
function nextStamp(): number {
  lastStamp = Math.max(Date.now(), lastStamp + 1);
  return lastStamp;
}
/** 本页已经从存储里读过（或删过）的 key：之后以内存为准。 */
const seededKeys = new Set<string>();
const pendingWrites = new Set<string>();
let storeTimer: ReturnType<typeof setTimeout> | null = null;
let flushListenersAdded = false;

function isAnswer(value: unknown): value is AskQuestionnaireAnswer {
  if (!value || typeof value !== "object") return false;
  const answer = value as { kind?: unknown; optionIndexes?: unknown; text?: unknown };
  if (answer.kind === "options") {
    return Array.isArray(answer.optionIndexes)
      && answer.optionIndexes.every((index) => typeof index === "number" && Number.isInteger(index) && index >= 0);
  }
  return answer.kind === "custom" && typeof answer.text === "string";
}

/** 存储里可能留着旧版本或被别的东西改坏的内容：逐字段校验，认不出来就当没有。 */
function parseDraft(raw: string): StoredAskDraft | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const source = parsed as Record<string, unknown>;
  const draft: StoredAskDraft = { updatedAt: typeof source.updatedAt === "number" ? source.updatedAt : 0 };
  if (typeof source.page === "number" && Number.isInteger(source.page) && source.page >= 0) draft.page = source.page;
  if (Array.isArray(source.answers) && source.answers.every((answer) => answer === null || isAnswer(answer))) {
    draft.answers = source.answers as Array<AskQuestionnaireAnswer | null>;
  }
  if (typeof source.customOpen === "boolean") draft.customOpen = source.customOpen;
  if (typeof source.customText === "string" && source.customText.length <= MAX_STORED_ASK_TEXT) {
    draft.customText = source.customText;
  }
  const hasSomething = draft.page !== undefined || draft.answers !== undefined
    || draft.customOpen !== undefined || draft.customText !== undefined;
  return hasSomething ? draft : null;
}

function storedKeys(storage: DraftStorage): string[] {
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key && key.startsWith(STORAGE_PREFIX)) keys.push(key);
  }
  return keys;
}

/**
 * 过期与超量的存储条目一次性清掉：清理只发生在这里，读和写都不用再管历史。
 * `protectIds`（正在读的那条）一定保留，其余按最近修改时间裁到上限以内。
 */
function prune(storage: DraftStorage, protectIds: Set<string>): void {
  const now = Date.now();
  const entries: Array<{ id: string; updatedAt: number }> = [];
  for (const key of storedKeys(storage)) {
    const id = key.slice(STORAGE_PREFIX.length);
    const raw = storage.getItem(key);
    const draft = raw ? parseDraft(raw) : null;
    const updatedAt = draft?.updatedAt ?? 0;
    if (!draft || now - updatedAt > ASK_DRAFT_MAX_AGE_MS) {
      storage.removeItem(key);
      continue;
    }
    entries.push({ id, updatedAt });
  }
  entries.sort((a, b) => b.updatedAt - a.updatedAt);
  let kept = 0;
  for (const entry of entries) {
    if (kept < MAX_STORED_ASK_DRAFTS || protectIds.has(entry.id)) {
      kept += 1;
      continue;
    }
    storage.removeItem(STORAGE_PREFIX + entry.id);
  }
}

function writeDraft(storage: DraftStorage, id: string): void {
  const draft = drafts.get(id);
  const key = STORAGE_PREFIX + id;
  if (!draft) {
    storage.removeItem(key);
    return;
  }
  // 超长的正文只留内存：截断着存回来会变成另一段话。
  const value = draft.customText !== undefined && draft.customText.length > MAX_STORED_ASK_TEXT
    ? { ...draft, customText: undefined }
    : draft;
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    // 配额满或被禁用：草稿留在内存里，功能照常。
  }
}

/** 把排队中的写真正落到 localStorage（页面隐藏、卸载时立即调用）。 */
export function flushAskDrafts(): void {
  if (storeTimer !== null) clearTimeout(storeTimer);
  storeTimer = null;
  if (pendingWrites.size === 0) return;
  const storage = browserStorage();
  const ids = [...pendingWrites];
  pendingWrites.clear();
  if (!storage) return;
  for (const id of ids) writeDraft(storage, id);
  // 写入路径也要收敛：只删就行，读一次就触发清理的话，一直写不读的页面会无限增长。
  prune(storage, new Set());
}

function flushWhenHidden(): void {
  if (document.visibilityState === "hidden") flushAskDrafts();
}

function scheduleWrite(id: string): void {
  pendingWrites.add(id);
  if (!flushListenersAdded) {
    flushListenersAdded = true;
    window.addEventListener("pagehide", flushAskDrafts);
    document.addEventListener("visibilitychange", flushWhenHidden);
  }
  // 不重置：一直打字也会按间隔落盘。
  if (storeTimer === null) storeTimer = setTimeout(flushAskDrafts, STORE_INTERVAL_MS);
}

/** 读这份草稿（本页第一次读时从存储里取，之后以内存为准）。 */
export function readAskDraft(id: string): StoredAskDraft | null {
  if (!id) return null;
  if (drafts.has(id)) return drafts.get(id) ?? null;
  if (seededKeys.has(id)) return null;
  seededKeys.add(id);
  const storage = browserStorage();
  if (!storage) return null;
  let raw: string | null = null;
  try {
    raw = storage.getItem(STORAGE_PREFIX + id);
  } catch {
    return null;
  }
  if (!raw) return null;
  const draft = parseDraft(raw);
  if (!draft || Date.now() - draft.updatedAt > ASK_DRAFT_MAX_AGE_MS) {
    try {
      storage.removeItem(STORAGE_PREFIX + id);
    } catch {
      // 清不掉（或已被占住）的条目下次再试。
    }
    return null;
  }
  drafts.set(id, draft);
  lastStamp = Math.max(lastStamp, draft.updatedAt);
  prune(storage, new Set([id]));
  return draft;
}

/** 记下这次改动；真正落盘按间隔合并。 */
export function writeAskDraft(id: string, patch: Omit<StoredAskDraft, "updatedAt">): void {
  if (!id) return;
  seededKeys.add(id);
  const current = drafts.get(id);
  const next: StoredAskDraft = { ...current, ...patch, updatedAt: nextStamp() };
  // 只留真的有用过的字段：空答案数组不该被当成「填过」。
  if (next.answers && next.answers.every((answer) => answer === null)) delete next.answers;
  if (next.answers && next.answers.length === 0) delete next.answers;
  drafts.set(id, next);
  scheduleWrite(id);
}

/**
 * 立刻清掉这份草稿（提交、取消、选了答案之后就没人再看它了）。
 * 与写盘不同，删除是同步的：提交后马上刷新不能把内容带回来。
 */
export function dropAskDraft(id: string): void {
  if (!id) return;
  seededKeys.add(id);
  drafts.delete(id);
  pendingWrites.delete(id);
  const storage = browserStorage();
  if (!storage) return;
  try {
    storage.removeItem(STORAGE_PREFIX + id);
  } catch {
    // 存储不可用时没有需要清理的东西。
  }
}

/** 清掉所有本地 ask 草稿（退出登录、切换不同用户时）。 */
export function clearStoredAskDrafts(): void {
  pendingWrites.clear();
  drafts.clear();
  const storage = browserStorage();
  if (!storage) return;
  try {
    for (const key of storedKeys(storage)) storage.removeItem(key);
  } catch {
    // 与其它本地偏好一样按尽力而为处理。
  }
}
