"use client";

import { useI18n } from "@/hooks/useI18n";
import type { TaskReturnInfo, TaskReturnKind } from "@/lib/task-return";
import { formatTurnDuration } from "@/lib/turn-duration";
import { formatMessageTime } from "./MessageContentPrimitives";

const KIND_LABEL_KEYS: Record<TaskReturnKind, string> = {
  scheduled: "chat.taskReturn.scheduled",
  command: "chat.taskReturn.command",
  review: "chat.taskReturn.review",
  subagent: "chat.taskReturn.subagent",
};

const DEFAULT_NAME_KEYS: Record<TaskReturnKind, string> = {
  scheduled: "chat.taskReturn.defaultName.scheduled",
  command: "chat.taskReturn.defaultName.command",
  review: "chat.taskReturn.defaultName.review",
  subagent: "chat.taskReturn.defaultName.subagent",
};

/** 任务回报的卡片外观跟着状态走：成功绿框、失败红框、进行中/已停止/已中断用中性框（与工具卡一致）。 */
const CARD_TONES = {
  ok: { border: "1px solid rgba(34,197,94,0.25)", background: "rgba(34,197,94,0.04)", dot: "#16a34a" },
  failed: { border: "1px solid rgba(248,113,113,0.45)", background: "rgba(248,113,113,0.05)", dot: "#f87171" },
  neutral: { border: "1px solid var(--border)", background: undefined, dot: "var(--text-dim)" },
} as const;

/**
 * 任务返回的消息在信息流里是一张和工具卡一样的卡片：状态点、任务类型、名称，右边是结果
 * （状态、退出码、耗时、结束时间）。成功不画勾，只有失败画红色 ✗；点这一行展开正文
 * （任务触发的回合还展开整轮，见 ChatWindow）。
 */
export function TaskReturnRow({ info, expanded, onToggle }: {
  info: TaskReturnInfo;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useI18n();
  const kindLabel = t(KIND_LABEL_KEYS[info.kind]);
  const name = info.name ?? t(DEFAULT_NAME_KEYS[info.kind]);
  const failed = info.state === "failed";
  // 只有「跑完了且没出错」才算成功；停止、中断、还在跑都用中性框，和工具卡的 running 一致。
  const neutral = info.state !== "failed" && (info.state === "running" || info.state === "stopped" || info.state === "interrupted");
  const tone = failed ? CARD_TONES.failed : neutral ? CARD_TONES.neutral : CARD_TONES.ok;
  const mark = failed ? "✗" : info.state === "stopped" ? "⏹" : info.state === "interrupted" ? "⚠" : null;
  const stateWord = info.state === "running"
    ? t("chat.taskReturn.running")
    : info.state === "failed"
      ? t("chat.taskReturn.failed")
      : info.state === "stopped"
        ? t("chat.taskReturn.stopped")
        : info.state === "interrupted"
          ? t("chat.taskReturn.interrupted")
          : info.kind === "scheduled"
            ? t("chat.taskReturn.fired")
            : info.kind === "command"
              ? t("chat.taskReturn.finished")
              : t("chat.taskReturn.returned");
  const exitCode = info.kind === "command" && info.exitCode !== undefined
    ? (info.exitCode === null ? t("chat.taskReturn.exitCodeUnknown") : t("chat.taskReturn.exitCode", { code: info.exitCode }))
    : null;
  const duration = info.durationMs !== undefined ? formatTurnDuration(info.durationMs) : null;
  const endedAt = formatMessageTime(info.endedAt);
  const outcome = [stateWord, exitCode, duration, endedAt].filter((part): part is string => part !== null).join(" · ");

  return (
    // 和工具卡同一套外观：状态点 + 名称 + 预览 + 右侧耗时，成功绿框、失败红框、进行中中性框。
    // 任务回报不是工具调用，但它在信息流里的位置和一张工具卡一样，用同一种卡片更好认。
    <button
      type="button"
      className="task-return-row"
      data-task-return-state={info.state}
      onClick={onToggle}
      aria-expanded={expanded}
      title={expanded ? t("i18n.collapse") : t("i18n.expand")}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 7,
        width: "100%",
        margin: "0 0 12px",
        padding: "4px 8px",
        borderRadius: 7,
        border: tone.border,
        background: tone.background,
        color: "var(--text-muted)",
        cursor: "pointer",
        fontSize: 12,
        textAlign: "left",
      }}
    >
      <span
        className="task-return-icon"
        aria-hidden
        style={{ flexShrink: 0, width: 7, height: 7, borderRadius: "50%", background: tone.dot }}
      />
      <span
        className="task-return-kind"
        title={`${kindLabel}${name ? ` · ${name}` : ""}`}
        style={{ flexShrink: 0, fontFamily: "var(--font-mono)", fontWeight: 600, fontSize: 11, color: failed ? "#f87171" : "var(--text-muted)", whiteSpace: "nowrap" }}
      >
        {kindLabel}
      </span>
      <span className="task-return-name" title={name} style={{ flex: 1, minWidth: 0, fontFamily: "var(--font-mono)", fontSize: 11, color: failed ? "#f87171" : "var(--text-dim)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
        {name}
      </span>
      <span className="task-return-outcome" style={{ flexShrink: 0, whiteSpace: "nowrap", color: "var(--text-dim)", fontSize: 11, fontVariantNumeric: "tabular-nums" }}>
        {mark && <span style={{ color: failed ? "#ef4444" : "var(--text-dim)", marginRight: 6 }}>{mark}</span>}
        {outcome}
      </span>
      <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--text-dim)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden style={{ flexShrink: 0, transform: expanded ? "rotate(180deg)" : "none", transition: "transform 0.15s" }}>
        <polyline points="2 3.5 5 6.5 8 3.5" />
      </svg>
    </button>
  );
}
