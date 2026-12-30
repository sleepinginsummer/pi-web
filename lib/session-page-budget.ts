/**
 * 会话分页的原始记录预算。
 *
 * `tail` 只数可见消息（user / assistant / compaction），而会话文件里还夹着大量
 * 不占 tail 的记录：工具结果、`shadow-mind-event`、`plan-mode-state` 等。一条分支
 * 的尾部可能连续几百条都是这类记录，如果只用「原始记录条数」当上限，一页就会
 * 在还没碰到任何消息时就停下，首屏看起来是空的。
 *
 * 所以预算分三层：
 * - `softRecords`：正常页大小。凑到可见消息之前允许带上这些过程记录；只要页里
 *   已经有消息，到点就收尾，工具输出不会无限挤进来。
 * - `hardRecords` / `maxBytes`：软上限到点却一条可见消息都没有时（尾部连续的非
 *   消息记录），继续向前找，但最多走到这里，避免病态文件把整条分支读进响应。
 *   越过软上限后凑到 `minVisibleAfterOverflow` 条才算合格，否则又是一条两条的
 *   碎片页。
 *
 * 内存路径（运行中的 wrapper）与磁盘索引路径必须共用这一份规则，否则一边修好了
 * 另一边仍然截断。
 */
export interface SessionPageBudget {
  softRecords: number;
  hardRecords: number;
  maxBytes: number;
  minVisibleAfterOverflow: number;
}

const MIN_SOFT_RECORDS = 200;
const SOFT_RECORD_FACTOR = 6;
const HARD_RECORD_FACTOR = 40;
const MIN_HARD_RECORDS = 2000;
/** 单页最多读多少字节的原始记录（只有磁盘索引路径能按索引元数据算出，内存路径传 0）。 */
export const MAX_PAGE_BYTES = 8 * 1024 * 1024;
const MIN_VISIBLE_AFTER_OVERFLOW = 10;

export function sessionPageBudget(tail: number): SessionPageBudget {
  return {
    softRecords: Math.max(MIN_SOFT_RECORDS, tail * SOFT_RECORD_FACTOR),
    hardRecords: Math.max(MIN_HARD_RECORDS, tail * HARD_RECORD_FACTOR),
    maxBytes: MAX_PAGE_BYTES,
    minVisibleAfterOverflow: Math.min(tail, MIN_VISIBLE_AFTER_OVERFLOW),
  };
}

type HistoryNode = { id: string; parentId: string | null };

/** 父记录顺序异常或 ID 重复时，从固定叶子追查环，截断首次回访的边。 */
export function historyBranchMap<T extends HistoryNode>(entries: readonly T[], leafId: string | null, cursorOnly = false): Map<string, T> {
  const byId = new Map<string, T>();
  let unordered = false;
  for (const entry of entries) {
    if (entry.parentId && !byId.has(entry.parentId)) unordered = true;
    byId.set(entry.id, entry);
  }
  // 后写的同名 ID 可能覆盖早先的根（A:null、B:A、A:B），即使每个父 ID 都已出现。
  if (!leafId || (!unordered && byId.size === entries.length)) return byId;
  // 旧的 excludeLeaf 调用只给游标。优先沿默认叶子断环，避免每翻一页都换断点。
  const starts = cursorOnly ? [entries.at(-1)?.id, leafId] : [leafId];
  for (const start of starts) {
    if (!start) continue;
    const seen = new Set<string>();
    let current = byId.get(start);
    while (current?.parentId) {
      seen.add(current.id);
      if (seen.has(current.parentId)) {
        byId.set(current.id, { ...current, parentId: null });
        break;
      }
      current = byId.get(current.parentId);
    }
    if (seen.has(leafId)) break;
  }
  return byId;
}

/** before 只缩短指定分支，不能把另一条分支当作分页起点。 */
export function historyPageStart<T extends HistoryNode>(byId: ReadonlyMap<string, T>, leafId: string | null, before?: string) {
  let current = leafId ? byId.get(leafId) : undefined;
  if (!before) return current;
  // 即使调用方传入未经断环的 Map，查找不存在的游标也必须终止。
  let remaining = byId.size;
  while (current && remaining-- > 0) {
    if (current.id === before) return current.parentId ? byId.get(current.parentId) : undefined;
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return undefined;
}

export function historyTail<T extends HistoryNode>(
  byId: ReadonlyMap<string, T>, current: T | undefined, tail: number,
  visible: (entry: T) => boolean, bytes: (entry: T) => number = () => 0,
): T[] {
  const entries: T[] = [];
  const walker = createPageWalker(tail);
  const seen = new Set<string>();
  while (current && !seen.has(current.id) && walker.canFit(bytes(current))) {
    seen.add(current.id);
    entries.push(current);
    if (walker.accept(visible(current), bytes(current))) break;
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return entries.reverse();
}

/** 只沿父指针找目标，再从目标向两侧取一页。索引路径在窗口确定前不读正文。 */
export function historyWindowAround<T extends { id: string; parentId: string | null }>(
  byId: ReadonlyMap<string, T>, from: string | null, target: string, tail: number,
  visible: (entry: T) => boolean, bytes: (entry: T) => number = () => 0,
): { entries: T[]; newerEntryId?: string } | null {
  const newer: T[] = [];
  let cursor = from ? byId.get(from) : undefined;
  while (cursor && cursor.id !== target && newer.length < byId.size) {
    newer.push(cursor);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  if (!cursor || cursor.id !== target) return null;
  const entries = [cursor];
  const walker = createPageWalker(tail);
  let done = walker.accept(visible(cursor), bytes(cursor));
  const canAdd = (entry: T) => !done && walker.canFit(bytes(entry));
  // 留出目标之前的上下文。越过超大工具输出时下一次直接以它之后的可见消息定位。
  let remaining = Math.floor(tail / 2);
  while (newer.length && remaining > 0 && canAdd(newer[newer.length - 1])) {
    const entry = newer.pop()!;
    entries.push(entry);
    if (visible(entry)) remaining--;
    done = walker.accept(visible(entry), bytes(entry));
  }
  const newerEntryId = newer.findLast(visible)?.id;
  const seen = new Set(entries.map((entry) => entry.id));
  const older: T[] = [];
  while (cursor.parentId) {
    const entry = byId.get(cursor.parentId);
    if (!entry || seen.has(entry.id) || !canAdd(entry)) break;
    seen.add(entry.id);
    older.push(entry);
    done = walker.accept(visible(entry), bytes(entry));
    cursor = entry;
  }
  return { entries: older.reverse().concat(entries), newerEntryId };
}

export interface PageWalkerCounts {
  records: number;
  visible: number;
  bytes: number;
  /** 软上限到点却还没有可见消息，已经切到「向前补齐」模式。 */
  overflowed: boolean;
}

/**
 * 沿分支遍历时逐条调用：`accept()` 返回 `true` 表示这一页到此为止。
 * 计数与判定放在同一处，两条读取路径不会各写一份规则。
 */
export function createPageWalker(tail: number): {
  canFit: (recordBytes: number) => boolean;
  accept: (countsAsVisible: boolean, recordBytes?: number) => boolean;
  counts: () => PageWalkerCounts;
} {
  const budget = sessionPageBudget(tail);
  const state: PageWalkerCounts = { records: 0, visible: 0, bytes: 0, overflowed: false };
  return {
    // 首条即使超限也必须单独返回，否则无可见消息的页无法推进游标。
    canFit: (recordBytes) => state.records === 0 || state.bytes + recordBytes <= budget.maxBytes,
    accept(countsAsVisible: boolean, recordBytes = 0): boolean {
      state.records += 1;
      if (countsAsVisible) state.visible += 1;
      if (recordBytes > 0) state.bytes += recordBytes;
      if (state.visible >= tail) return true;
      if (state.records >= budget.hardRecords || state.bytes >= budget.maxBytes) return true;
      if (!state.overflowed) {
        if (state.records >= budget.softRecords) {
          // 页里已经凑到消息：按预算收尾。一条都没有：尾部是连续的过程记录，继续向前。
          if (state.visible > 0) return true;
          state.overflowed = true;
        }
        return false;
      }
      return state.visible >= budget.minVisibleAfterOverflow;
    },
    counts: () => ({ ...state }),
  };
}
