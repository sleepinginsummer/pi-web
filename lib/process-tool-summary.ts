/**
 * 过程折叠行（`ProcessDetailsGroup`）上的工具分布：不展开就能看出这一段调用了哪些工具、
 * 各几次、有没有失败，以及按执行顺序画的一条等宽彩条。
 *
 * 只读调用块和已到达的结果，不读消息正文，折叠态的计算量与工具调用数成正比。
 */

import type { AssistantContentBlock, ToolCallContent, ToolResultMessage } from "./types";
import { applyPatchResultHasFailures } from "./apply-patch";
import { isApplyPatchToolName } from "./tool-names";
import { recordedMs } from "./turn-duration";

export interface ProcessToolStep {
  /** 折叠行上显示的短名：MCP 工具只留工具名（`mcp__server__tool` → `tool`）。 */
  name: string;
  failed: boolean;
  /** pi 记录的执行耗时；还在运行或旧结果没有计时时为 undefined。 */
  durationMs?: number;
  /** 与 durationMs 使用同一计时口径的开始时刻。 */
  startedAt?: number;
  /** 思考步骤不参与工具调用次数统计。 */
  kind?: "thinking" | "other";
  targetId?: string;
  estimated?: boolean;
}

export interface ProcessToolChip {
  name: string;
  count: number;
}

export interface ProcessToolCounts {
  /** 按次数从多到少、同次数按首次出现顺序，最多 `limit` 个。 */
  chips: ProcessToolChip[];
  /** 没进 chips 的工具种类数。 */
  otherKinds: number;
  failed: number;
}

export function toolChipName(toolName: string): string {
  if (toolName.startsWith("mcp__")) {
    const parts = toolName.split("__").filter(Boolean);
    return parts[parts.length - 1] ?? toolName;
  }
  return toolName;
}

export function collectProcessToolSteps(blocks: readonly AssistantContentBlock[], toolResults: ReadonlyMap<string, ToolResultMessage> | undefined): ProcessToolStep[] {
  const steps: ProcessToolStep[] = [];
  for (const block of blocks) {
    if (block.type !== "toolCall") continue;
    const call = block as ToolCallContent;
    const result = toolResults?.get(call.toolCallId);
    const duration = result?.toolTiming?.durationMs ?? result?.durationMs;
    steps.push({
      name: toolChipName(call.toolName),
      targetId: `tool:${call.toolCallId}`,
      // 与工具卡片（MessageView 的 ToolCallBlock）同一判定：apply_patch 的逐文件失败
      // 写在 details.result.failures 里，不设 isError。
      failed: result?.isError === true || (isApplyPatchToolName(call.toolName) && applyPatchResultHasFailures(result?.details)),
      durationMs: typeof duration === "number" && Number.isFinite(duration) && duration >= 0 ? duration : undefined,
      startedAt: recordedMs(result?.toolTiming?.startedAt)
        ?? (recordedMs(result?.timestamp) !== undefined && recordedMs(duration) !== undefined ? result!.timestamp! - duration! : undefined),
    });
  }
  return steps;
}
/** 思考和工具共用时间条；历史只有整次生成耗时，单个思考块只能作估算。 */
export function collectProcessTimelineSteps(blocks: readonly AssistantContentBlock[], toolResults: ReadonlyMap<string, ToolResultMessage> | undefined, message: { content: AssistantContentBlock[]; durationMs?: number; timestamp?: number }, entryId?: string): ProcessToolStep[] {
  const thinkingCount = message.content.filter((block) => block.type === "thinking").length;
  return blocks.flatMap((block): ProcessToolStep[] => {
    if (block.type !== "thinking") return collectProcessToolSteps([block], toolResults);
    if (!block.deferred && !block.thinking.trim()) return [];
    const duration = message.durationMs;
    const durationMs = thinkingCount === 1 && typeof duration === "number" && Number.isFinite(duration) && duration >= 0 ? duration : undefined;
    return [{ name: "thinking", kind: "thinking", failed: false, durationMs, startedAt: recordedMs(message.timestamp), estimated: durationMs !== undefined,
      targetId: entryId ? `thinking:${entryId}:${message.content.indexOf(block)}` : undefined }];
  });
}

export function countProcessTools(steps: readonly ProcessToolStep[], limit = 5): ProcessToolCounts {
  const counts = new Map<string, number>();
  let failed = 0;
  for (const step of steps) {
    if (step.kind === "thinking" || step.kind === "other") continue;
    counts.set(step.name, (counts.get(step.name) ?? 0) + 1);
    if (step.failed) failed += 1;
  }
  // Map 保留首次出现顺序；sort 是稳定的，所以同次数按出现先后。
  const all = [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
  return { chips: all.slice(0, limit), otherKinds: Math.max(0, all.length - limit), failed };
}

/** 步骤固定等宽；耗时只用于摘要与提示，不改变彩条比例。 */
export function processToolWeights(steps: readonly ProcessToolStep[]): number[] {
  return steps.map(() => 1);
}

export interface ProcessTimelineLayout {
  steps: ProcessToolStep[];
  durationMs?: number;
}

/**
 * 彩条固定按输入顺序等宽排列，不因计时补齐而切换布局。
 * 完整计时仅用于摘要的本段耗时，按起止范围计算，避免重复累计并行调用。
 */
export function buildProcessTimeline(steps: readonly ProcessToolStep[]): ProcessTimelineLayout {
  const sequence: ProcessTimelineLayout = { steps: [...steps] };
  if (steps.length === 0) return sequence;
  let start = Infinity;
  let end = -Infinity;
  for (const step of steps) {
    if (recordedMs(step.startedAt) === undefined || recordedMs(step.durationMs) === undefined) return sequence;
    start = Math.min(start, step.startedAt!);
    end = Math.max(end, step.startedAt! + step.durationMs!);
  }
  const durationMs = end - start;
  if (Number.isFinite(end) && durationMs > 0) sequence.durationMs = durationMs;
  return sequence;
}

const TOOL_COLORS: Record<string, string> = {
  thinking: "#a078db",
  bash: "#16a34a",
  powershell: "#16a34a",
  bash_background: "#16a34a",
  read: "#2563eb",
  ls: "#2563eb",
  grep: "#7c3aed",
  find: "#7c3aed",
  edit: "#d97706",
  write: "#d97706",
  apply_patch: "#d97706",
  codemode: "#0891b2",
};

/** 时间条和 chip 名称的颜色：常见工具固定配色，其余灰色，失败一律红色。 */
export function processToolColor(name: string, failed = false): string {
  if (failed) return "#ef4444";
  return TOOL_COLORS[name] ?? "#94a3b8";
}
