import type { SessionStatsInfo } from "./pi-types";
import { formatTokensPerSecond } from "./session-stats-format";
import type { SessionInfo } from "./types";

export type SessionContextUsage = { percent: number | null; contextWindow: number; tokens: number | null } | null;
export type SessionCopyField = "file" | "id" | "projectDir" | "gitBranch" | "gitWorktree";
export type SessionInfoRow = { label: string; value: string };
export type SessionDetailRow = SessionInfoRow & { copyField: SessionCopyField | null; onOpen?: () => void };

export interface SessionInfoModel {
  sessionRows: SessionDetailRow[];
  projectRows: SessionDetailRow[];
  messageRows: SessionInfoRow[];
  tokenRows: SessionInfoRow[];
}

type Translate = (key: string) => string;

export function formatCompact(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(0)}k`;
  return String(value);
}

export function formatDuration(milliseconds: number): string {
  const totalSeconds = Math.floor(milliseconds / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

export function buildSessionInfoModel(
  sessionStats: SessionStatsInfo,
  contextUsage: SessionContextUsage,
  locale: string,
  translate: Translate,
  session?: SessionInfo | null,
): SessionInfoModel {
  const context = contextUsage ?? sessionStats.contextUsage;
  // 运行中详情可能因版本变化被丢弃，缺少路径不能说明会话只存在内存中。
  const filePath = sessionStats.sessionFile || (session && session.id === sessionStats.sessionId ? session.path : "");
  const throughputLabel = formatTokensPerSecond(sessionStats.throughput);
  return {
    sessionRows: [
      ...(sessionStats.sessionName ? [{ label: translate("session.name"), value: sessionStats.sessionName, copyField: null }] : []),
      { label: translate("session.file"), value: filePath || translate("session.fileUnavailable"), copyField: filePath ? "file" : null },
      { label: translate("session.id"), value: sessionStats.sessionId, copyField: "id" },
      ...(sessionStats.totalActiveMs && sessionStats.totalActiveMs > 0
        ? [{ label: translate("session.totalActive"), value: formatDuration(sessionStats.totalActiveMs), copyField: null }]
        : []),
    ],
    projectRows: [
      ...(session ? [{ label: translate("session.projectDir"), value: session.projectRoot ?? session.cwd, copyField: "projectDir" as const }] : []),
      ...(session?.currentBranch || session?.branch
        ? [{ label: translate("session.gitBranch"), value: session.currentBranch ?? session.branch!, copyField: "gitBranch" as const }]
        : []),
      ...(session?.isWorktree ? [{ label: translate("session.gitWorktree"), value: session.cwd, copyField: "gitWorktree" as const }] : []),
    ],
    messageRows: [
      { label: translate("session.user"), value: sessionStats.userMessages.toLocaleString(locale) },
      { label: translate("session.assistant"), value: sessionStats.assistantMessages.toLocaleString(locale) },
      { label: translate("session.toolCalls"), value: sessionStats.toolCalls.toLocaleString(locale) },
      { label: translate("session.toolResults"), value: sessionStats.toolResults.toLocaleString(locale) },
      { label: translate("session.total"), value: sessionStats.totalMessages.toLocaleString(locale) },
    ],
    tokenRows: [
      { label: translate("session.input"), value: sessionStats.tokens.input.toLocaleString(locale) },
      { label: translate("session.output"), value: sessionStats.tokens.output.toLocaleString(locale) },
      ...(throughputLabel ? [{ label: translate("session.avgOutputSpeed"), value: throughputLabel }] : []),
      ...(sessionStats.tokens.cacheRead > 0 ? [{ label: translate("session.cacheRead"), value: sessionStats.tokens.cacheRead.toLocaleString(locale) }] : []),
      ...(sessionStats.tokens.cacheWrite > 0 ? [{ label: translate("session.cacheWrite"), value: sessionStats.tokens.cacheWrite.toLocaleString(locale) }] : []),
      ...(
        sessionStats.tokens.cacheRead + sessionStats.tokens.cacheWrite > 0
        && sessionStats.tokens.cacheRead + sessionStats.tokens.cacheWrite + sessionStats.tokens.input > 0
          ? [{
              label: translate("session.cacheHitRate"),
              value: `${(
                sessionStats.tokens.cacheRead
                / (
                  sessionStats.tokens.cacheRead
                  + sessionStats.tokens.cacheWrite
                  + sessionStats.tokens.input
                )
                * 100
              ).toFixed(1)}%`,
            }]
          : []
      ),
      { label: translate("session.total"), value: sessionStats.tokens.total.toLocaleString(locale) },
      ...(sessionStats.cost > 0 ? [{ label: translate("session.cost"), value: `$${sessionStats.cost.toFixed(4)}` }] : []),
      ...(context?.contextWindow ? [{ label: translate("session.context"), value: `${context.percent !== null ? `${context.percent.toFixed(1)}%` : "?"} / ${formatCompact(context.contextWindow)}` }] : []),
    ],
  };
}
