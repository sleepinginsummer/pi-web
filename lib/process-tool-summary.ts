/**
 * 过程折叠行（`ProcessDetailsGroup`）上的工具分布：不展开就能看出这一段调用了哪些工具、
 * 各几次、有没有失败，以及按耗时比例画的一条时间条。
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

/** 没有完整时间坐标时只展示步骤顺序，不能用中位数伪造缺失耗时。 */
export function processToolWeights(steps: readonly ProcessToolStep[]): number[] {
  return steps.map(() => 1);
}

export interface ProcessTimelineLayout {
  steps: ProcessToolStep[];
  positions?: Array<{ left: number; width: number; lane: number }>;
  durationMs?: number;
  lanes: number;
}

/**
 * 每段过程独立使用真实起止时刻；空档显式保留，并行步骤共用时间轴、分行显示。
 * 只要有一个步骤缺少坐标，就退回顺序条，避免已知步骤被放大或未知步骤被编造。
 */
export function buildProcessTimeline(steps: readonly ProcessToolStep[]): ProcessTimelineLayout {
  const sequence: ProcessTimelineLayout = { steps: [...steps], lanes: 1 };
  if (steps.length === 0 || steps.some((step) => recordedMs(step.startedAt) === undefined || recordedMs(step.durationMs) === undefined)) return sequence;
  const ordered = steps.map((step, index) => ({ index, start: step.startedAt!, end: step.startedAt! + step.durationMs! }))
    .sort((a, b) => a.start - b.start || a.index - b.index);
  const start = ordered[0].start;
  const end = ordered.reduce((latest, item) => Math.max(latest, item.end), start);
  const durationMs = end - start;
  if (!Number.isFinite(end) || durationMs <= 0) return sequence;
  const positions: NonNullable<ProcessTimelineLayout["positions"]> = new Array(steps.length);
  const laneEnds: number[] = [];
  const timelineSteps = [...steps];
  let coveredUntil = start;
  for (const item of ordered) {
    // 只补所有并行区间之外的空档，不把并行调用累计成更长的墙钟时间。
    if (item.start > coveredUntil) {
      timelineSteps.push({ name: "other", kind: "other", failed: false, startedAt: coveredUntil, durationMs: item.start - coveredUntil });
      positions.push({ left: (coveredUntil - start) / durationMs * 100, width: (item.start - coveredUntil) / durationMs * 100, lane: 0 });
    }
    coveredUntil = Math.max(coveredUntil, item.end);
    let lane = laneEnds.findIndex((until) => until <= item.start);
    if (lane === -1) lane = laneEnds.length;
    laneEnds[lane] = item.end;
    positions[item.index] = { left: (item.start - start) / durationMs * 100, width: (item.end - item.start) / durationMs * 100, lane };
  }
  return { steps: timelineSteps, positions, durationMs, lanes: laneEnds.length };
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
