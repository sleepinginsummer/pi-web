import type { ToolResultMessage } from "./types";

/**
 * 已经结束的活动工具结果子集（不含 `isPartial` 的流式中间态）。
 *
 * 长命令流式输出时 `activeToolResults` 每 150ms 换一次引用，而产物列表、
 * 写入计数只关心已经结束的结果。内容没变时返回上一次的 Map，让这些
 * 全会话扫描的依赖保持稳定，工具输出期间一次都不重算。
 */
export function stabilizeCompletedToolResults(
  active: ReadonlyMap<string, ToolResultMessage>,
  previous?: Map<string, ToolResultMessage>,
): Map<string, ToolResultMessage> {
  const next = new Map<string, ToolResultMessage>();
  for (const [callId, result] of active) {
    if (!result.isPartial) next.set(callId, result);
  }
  if (!previous || previous.size !== next.size) return next;
  for (const [callId, result] of next) {
    if (previous.get(callId) !== result) return next;
  }
  return previous;
}
