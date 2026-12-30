"use client";

import { useLayoutEffect, useState, type ReactNode } from "react";
import { useFoldInPlace } from "@/hooks/useFoldInPlace";
import { scrollParent } from "@/lib/scroll-parent";
import { formatTurnDuration } from "@/lib/turn-duration";
import { formatToolDuration } from "@/lib/tool-timing";
import { buildProcessTimeline, countProcessTools, processToolColor, type ProcessToolStep } from "@/lib/process-tool-summary";
import { ProcessTimeline } from "./ProcessTimeline";
import { ProcessStepNavigation, type ProcessStepRequest } from "./ProcessStepNavigation";
export { PROCESS_TIMELINE_DENSE_STEPS } from "./ProcessTimeline";
import type { CacheMissSummary } from "@/lib/transcript-notices";
import { cacheMissSummaryText, TRANSCRIPT_NOTICE_WARNING_COLOR } from "./TranscriptNotices";

// 主会话与回收站共用过程折叠样式和交互。

// `toolSteps`：这一段的工具调用（按发生顺序），折叠行据此列出工具分布和耗时条；不传时只有文字摘要（回收站）。
export function ProcessDetailsGroup({ messageCount, toolCallCount, durationMs, cacheMisses, toolSteps, defaultExpanded = false, reveal = false, renderRecent, renderChildren, t }: { messageCount: number; toolCallCount: number; durationMs?: number; cacheMisses?: CacheMissSummary; toolSteps?: ProcessToolStep[]; defaultExpanded?: boolean; reveal?: boolean; renderRecent?: () => ReactNode; renderChildren: () => ReactNode; t: (key: string, params?: Record<string, string | number>) => string }) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [stepRequest, setStepRequest] = useState<ProcessStepRequest | null>(null);
  const selectStep = (id: string) => {
    setExpanded(true);
    setStepRequest((previous) => ({ id, revision: (previous?.revision ?? 0) + 1 }));
  };
  // Keep the search target mounted after ChatWindow clears its one-shot reveal.
  useLayoutEffect(() => {
    if (reveal) setExpanded(true);
  }, [reveal]);
  const contentVisible = expanded || reveal;
  const { ref: headerRef, holdPlace } = useFoldInPlace<HTMLButtonElement>(contentVisible);
  const collapse = (fromRail: boolean) => {
    const header = headerRef.current;
    // ChatWindow captures summary clicks and compensates its own scroller.
    // A rail click bypasses that selector, and standalone groups have no capture.
    if (header && (fromRail || !header.closest("[data-process-details]"))) {
      if (scrollParent(header)) holdPlace();
      else if (typeof header.scrollIntoView === "function") {
        requestAnimationFrame(() => headerRef.current?.scrollIntoView({ block: "nearest" }));
      }
    }
    setExpanded(false);
    setStepRequest(null);
  };
  // 折叠箭头已表达可展开，「过程详情」文字只保留在无障碍名称中。
  const parts = [`${messageCount} ${t(messageCount === 1 ? "chat.message" : "chat.messages")}`];
  if (toolCallCount > 0) parts.push(`${toolCallCount} ${t(toolCallCount === 1 ? "chat.toolCall" : "chat.toolCalls")}`);
  const timeline = toolSteps ? buildProcessTimeline(toolSteps) : undefined;
  const processDurationMs = timeline?.durationMs;
  if (processDurationMs !== undefined) parts.push(t("chat.processDuration", { time: formatTurnDuration(processDurationMs) }));
  else if (!toolSteps && durationMs !== undefined) parts.push(t("chat.turnDuration", { time: formatTurnDuration(durationMs) }));
  if (toolSteps && toolSteps.length > 1) parts.push(t("chat.processSequenceShort"));
  // Folded, the cache misses inside are added up here (#1265); open, each shows under its step.
  const cacheMissText = cacheMisses && !(expanded || reveal) ? cacheMissSummaryText(t, cacheMisses) : undefined;
  const toolCounts = toolSteps && toolSteps.length > 0 ? countProcessTools(toolSteps) : null;
  const toolCountText = toolCounts
    ? [
      ...toolCounts.chips.map((chip) => `${chip.name} ×${chip.count}`),
      ...(toolCounts.otherKinds > 0 ? [`+${toolCounts.otherKinds}`] : []),
      ...(toolCounts.failed > 0 ? [t("chat.processToolsFailed", { count: toolCounts.failed })] : []),
    ]
    : [];
  const thinkingSteps = toolSteps?.filter((step) => step.kind === "thinking") ?? [];
  const thinkingDuration = thinkingSteps.length > 0 && thinkingSteps.every((step) => step.durationMs !== undefined)
    ? thinkingSteps.reduce((sum, step) => sum + step.durationMs!, 0) : undefined;

  return (
    <ProcessStepNavigation.Provider value={stepRequest}>
    <div style={{ marginBottom: 14 }}>
      <button
        ref={headerRef}
        type="button"
        aria-expanded={contentVisible}
        className="process-details-summary"
        aria-label={[t("chat.processDetails"), ...parts, ...toolCountText, ...(cacheMissText ? [cacheMissText] : [])].join(" · ")}
        onClick={() => contentVisible ? collapse(false) : setExpanded(true)}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          width: contentVisible ? "100%" : "auto",
          maxWidth: "100%",
          minHeight: 24,
          padding: "2px 0",
          border: "none",
          background: contentVisible ? "var(--bg)" : "transparent",
          color: "var(--text-muted)",
          cursor: "pointer",
          fontSize: 12,
          textAlign: "left",
        }}
        title={contentVisible ? t("chat.collapseProcess") : t("chat.expandProcess")}
      >
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, transform: contentVisible ? "rotate(90deg)" : "none", transition: "transform 0.15s" }}>
          <polyline points="4 2.5 7.5 6 4 9.5" />
        </svg>
        <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {parts.join(" · ")}
          {cacheMissText && <span style={{ color: TRANSCRIPT_NOTICE_WARNING_COLOR }}>{` · ${cacheMissText}`}</span>}
        </span>
        {toolCounts && (
          <span className="process-tool-chips" aria-hidden="true">
            {thinkingSteps.length > 0 && <span className="process-tool-chip"><b style={{ color: processToolColor("thinking") }}>{t(thinkingDuration === undefined ? "i18n.thinking" : "chat.processGeneration")}</b>{thinkingDuration === undefined ? `×${thinkingSteps.length}` : ` ${t("chat.processDurationEstimate")}${formatToolDuration(thinkingDuration)}`}</span>}
            {toolCounts.chips.map((chip) => (
              <span key={chip.name} className="process-tool-chip">
                <b style={{ color: processToolColor(chip.name) }}>{chip.name}</b>×{chip.count}
              </span>
            ))}
            {toolCounts.otherKinds > 0 && <span className="process-tool-chip">+{toolCounts.otherKinds}</span>}
            {toolCounts.failed > 0 && <span className="process-tool-chip is-failed">{t("chat.processToolsFailed", { count: toolCounts.failed })}</span>}
          </span>
        )}
      </button>
      {timeline && timeline.steps.length > 1 && <ProcessTimeline timeline={timeline} onSelect={selectStep} t={t} />}
      {/* 折叠时也可以先亮出最新几条（当前轮用），点开才是全部。 */}
      {contentVisible ? (
        <div className={expanded ? "collapse-rail-layout" : undefined} style={{ marginTop: 8 }}>
          {expanded && (
            <button
              type="button"
              className="collapse-rail-btn"
              onClick={() => collapse(true)}
              title={t("chat.collapseProcess")}
              aria-label={t("chat.collapseProcess")}
            />
          )}
          <div className={expanded ? "collapse-rail-content" : undefined}>
            {renderChildren()}
          </div>
        </div>
      ) : renderRecent ? (
        <div style={{ marginTop: 8 }}>
          {renderRecent()}
        </div>
      ) : null}
    </div>
    </ProcessStepNavigation.Provider>
  );
}
