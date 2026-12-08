import type { SessionThroughput } from "./pi-types";
import type { AgentMessage, SessionEntry } from "./types";

/**
 * 展示窗口内的输出速度：只累计传进来的这些消息。
 *
 * 界面不要用它——展示列表会分页（默认最近 50 条可见消息，向上翻页还会前插），
 * 同一会话翻页前后会算出不同的平均值。展示走快照与实时状态里的分支口径
 * （`sinceCompactionThroughputFromEntries`）；这个函数只用于窗口内的校准与测试。
 */
export function sinceCompactionThroughput(messages: readonly AgentMessage[]): SessionThroughput | undefined {
  let from = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === "custom" && message.customType === "compaction") {
      from = index + 1;
      break;
    }
  }

  let outputTokens = 0;
  let generationMs = 0;
  for (let index = from; index < messages.length; index++) {
    const message = messages[index];
    if (message.role !== "assistant") continue;
    const output = message.usage?.output ?? 0;
    const durationMs = message.durationMs;
    if (output <= 0 || typeof durationMs !== "number" || durationMs <= 0) continue;
    outputTokens += output;
    generationMs += durationMs;
  }

  return generationMs > 0 ? { outputTokens, generationMs } : undefined;
}

/**
 * 与 `sinceCompactionThroughput` 同口径，但输入是活动分支上的原始记录（含未展示的历史）。
 * 统计因此与展示分页无关：翻页只改展示窗口，改不了这个数。
 */
export function sinceCompactionThroughputFromEntries(
  entries: readonly SessionEntry[],
  leafId: string | null | undefined,
): SessionThroughput | undefined {
  if (!leafId) return undefined;
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  let outputTokens = 0;
  let generationMs = 0;
  let cursor: SessionEntry | undefined = byId.get(leafId);
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    // 从叶子往根回溯：第一条压缩记录之后就是要统计的那一段。
    if (cursor.type === "compaction") break;
    if (cursor.type === "message" && cursor.message.role === "assistant") {
      const output = cursor.message.usage?.output ?? 0;
      const durationMs = cursor.message.durationMs;
      if (output > 0 && typeof durationMs === "number" && durationMs > 0) {
        outputTokens += output;
        generationMs += durationMs;
      }
    }
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  return generationMs > 0 ? { outputTokens, generationMs } : undefined;
}
