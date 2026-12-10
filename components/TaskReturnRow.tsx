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

/** 每种任务一个图标：定时任务是时钟，后台命令是终端，review 和子代理是「返回」。 */
function KindIcon({ kind }: { kind: TaskReturnKind }) {
  const common = { width: 15, height: 15, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true } as const;
  if (kind === "scheduled") {
    return <svg {...common}><circle cx="8" cy="8" r="6" /><path d="M8 4.5V8l2.5 1.5" /></svg>;
  }
  if (kind === "command") {
    return <svg {...common}><rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" /><path d="M4.5 6.25l2 1.75-2 1.75M8.5 10.25h3" /></svg>;
  }
  return <svg {...common}><path d="M13 3v4.5a3 3 0 0 1-3 3H4" /><path d="M6.5 8 4 10.5 6.5 13" /></svg>;
}

/**
 * 任务返回的消息在信息流里的一行：图标、任务类型、名称，右边是结果（状态、退出码、耗时、结束时间）。
 * 成功不画勾，只有失败画红色 ✗；点这一行展开正文（任务触发的回合还展开整轮，见 ChatWindow）。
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
    <button
      type="button"
      className="task-return-row"
      onClick={onToggle}
      aria-expanded={expanded}
      title={expanded ? t("i18n.collapse") : t("i18n.expand")}
      style={{
        display: "flex",
        alignItems: "baseline",
        gap: 8,
        width: "100%",
        margin: "0 0 12px -6px",
        padding: "2px 6px",
        border: "none",
        borderRadius: 6,
        color: "var(--text-muted)",
        cursor: "pointer",
        fontSize: 13,
        textAlign: "left",
      }}
    >
      <span className="task-return-icon" style={{ flexShrink: 0, display: "inline-flex", width: 15, height: 15, transform: "translateY(2px)" }}>
        <KindIcon kind={info.kind} />
      </span>
      <span
        title={kindLabel}
        style={{ flexShrink: 0, width: 62, fontSize: 12.5, color: "var(--text-dim)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
      >
        {kindLabel}
      </span>
      <span className="task-return-name" title={name} style={{ flex: 1, minWidth: 0, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", color: failed ? "#ef4444" : "var(--text)" }}>
        {name}
      </span>
      <span className="task-return-outcome" style={{ flexShrink: 0, whiteSpace: "nowrap", color: "var(--text-dim)", fontVariantNumeric: "tabular-nums" }}>
        {mark && <span style={{ color: failed ? "#ef4444" : "var(--text-dim)", marginRight: 6 }}>{mark}</span>}
        {outcome}
      </span>
    </button>
  );
}
