"use client";

import React, { useId, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { usePolledJson } from "@/hooks/usePolledJson";
import type { SessionMcpServer, SessionMcpSnapshot } from "@/lib/session-mcp";
import {
  loadWorkspaceHudMcpExpandedServers,
  loadWorkspaceHudMcpOpen,
  saveWorkspaceHudMcpExpandedServers,
  saveWorkspaceHudMcpOpen,
} from "@/lib/workspace-hud-preference";

const STATE_KEYS: Record<SessionMcpServer["state"], string> = {
  "not-connected": "workspaceHud.mcpNotConnected",
  cached: "workspaceHud.mcpCached",
  ready: "mcp.session.state.connected",
  connecting: "mcp.session.state.connecting",
  failed: "mcp.session.state.failed",
  "needs-auth": "mcp.session.state.needs-auth",
  disconnected: "mcp.session.state.disconnected",
  disabled: "workspaceHud.mcpDisabled",
  blocked: "mcp.session.state.not-trusted",
  "not-registered": "workspaceHud.mcpNotRegistered",
  "not-trusted": "mcp.session.state.not-trusted",
};

function mcpDotTone(state: SessionMcpServer["state"]): "ok" | "warn" | "err" | "idle" {
  if (state === "ready") return "ok";
  if (state === "connecting" || state === "needs-auth") return "warn";
  if (state === "failed" || state === "disconnected") return "err";
  return "idle";
}

/** 与工作区其它栏目共用折叠样式；组件仅在整卡展开时挂载，隐藏标签页暂停轮询。 */
export function WorkspaceMcpSection({ sessionId, autoPoll = true }: { sessionId?: string | null; autoPoll?: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(() => loadWorkspaceHudMcpOpen());
  const [expandedServers, setExpandedServers] = useState<Record<string, boolean>>(() => loadWorkspaceHudMcpExpandedServers());
  const id = useId();
  const { data, error, refresh } = usePolledJson<SessionMcpSnapshot>(
    sessionId ? `/api/agent/${encodeURIComponent(sessionId)}?view=mcp` : null,
    4000,
    autoPoll,
  );
  // 请求切换后的首帧可能仍持有上一份数据，身份不符时不展示。
  const snapshot = data?.sessionId === sessionId ? data : null;
  const servers = snapshot?.servers ?? [];
  const loading = Boolean(sessionId && !snapshot && !error);
  const enabledServers = servers.filter((server) => server.enabled !== false && server.state !== "disabled" && server.state !== "blocked");
  // 兼容升级前的只含列表的响应；适配器明确报告未知时保留未知状态。
  const counts = snapshot?.counts === null ? null : snapshot?.counts ?? {
    connected: enabledServers.filter((server) => server.state === "ready").length,
    total: enabledServers.length,
  };
  const countLabel = counts ? t("workspaceHud.mcpCounts", { connected: counts.connected, total: counts.total }) : t("workspaceHud.mcpStatusUnavailable");
  const countText = loading ? "…" : (!counts || (!snapshot && error)) ? "—" : `${counts.connected}/${counts.total}`;

  const toggleOpen = () => {
    const next = !open;
    setOpen(next);
    saveWorkspaceHudMcpOpen(next);
  };

  const toggleServer = (key: string) => {
    const next = { ...expandedServers, [key]: !expandedServers[key] };
    setExpandedServers(next);
    saveWorkspaceHudMcpExpandedServers(next);
  };

  return (
    <div data-workspace-mcp className="workspace-hud-section">
      <button
        type="button"
        className="workspace-hud-sec-header"
        aria-label={`MCP ${countText}`}
        title={countLabel}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={toggleOpen}
      >
        <span className="workspace-hud-sec-left">
          <span aria-hidden="true">{open ? "▾" : "▸"}</span>
          <span>MCP</span>
          <span className="workspace-hud-count">{countText}</span>
        </span>
      </button>
      {open && (
        <div id={id} className="workspace-hud-sec-list">
          {error ? (
            <div className="workspace-hud-row">
              <span className="workspace-hud-row-sub" role="alert" title={error}>{t("workspaceHud.mcpReadFailed")}</span>
              <button type="button" className="workspace-hud-mini-btn" onClick={() => void refresh()}>{t("workspaceHud.mcpRetry")}</button>
            </div>
          ) : loading ? (
            <div className="workspace-hud-row-sub" style={{ padding: "8px" }}>{t("workspaceHud.mcpLoading")}</div>
          ) : servers.length === 0 ? (
            <div className="workspace-hud-row-sub" style={{ padding: "8px", whiteSpace: "normal" }}>
              {!counts || counts.total > 0 ? countLabel : t(snapshot && !snapshot.live ? "workspaceHud.mcpInactive" : "workspaceHud.mcpEmpty")}
            </div>
          ) : servers.map((server) => {
            const key = `${server.scope}:${server.name}`;
            const expanded = Boolean(expandedServers[key]);
            const stateLabel = t(STATE_KEYS[server.state] ?? "workspaceHud.mcpNotConnected");
            const showEnabledSuffix = server.enabled === true
              && server.state !== "disabled"
              && server.state !== "blocked"
              && server.state !== "not-registered"
              && server.state !== "not-trusted";
            const statusText = showEnabledSuffix ? `${stateLabel} · ${t("workspaceHud.mcpEnabled")}` : stateLabel;
            const tools = server.tools ?? [];
            return (
              <div key={key} className="workspace-hud-mcp-item">
                <div
                  className="workspace-hud-row"
                  role="button"
                  tabIndex={0}
                  aria-expanded={expanded}
                  onClick={() => toggleServer(key)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      toggleServer(key);
                    }
                  }}
                  title={`${server.name} (${statusText})`}
                >
                  <span className="workspace-hud-row-main">
                    <span className="workspace-hud-mcp-caret" aria-hidden="true">{expanded ? "▾" : "▸"}</span>
                    <span className={`workspace-hud-mcp-dot is-${mcpDotTone(server.state)}`} aria-hidden="true" />
                    <span className="workspace-hud-row-title" title={server.name}>{server.name}</span>
                  </span>
                  <span className="workspace-hud-row-sub">{statusText}</span>
                </div>
                {expanded && (
                  <div className="workspace-hud-mcp-tools">
                    {tools.length > 0 ? tools.map((toolName) => (
                      <div key={toolName} className="workspace-hud-mcp-tool" title={toolName}>
                        {toolName}
                      </div>
                    )) : (
                      <div className="workspace-hud-mcp-tool-empty">
                        {server.toolCount && server.toolCount > 0
                          ? t("workspaceHud.mcpToolsCount", { count: server.toolCount })
                          : t("workspaceHud.mcpNoTools")}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
