"use client";

import { useI18n } from "@/hooks/useI18n";
import { getAssistantErrorMessage, hasAssistantAnswer, isAssistantAborted, isAssistantTruncated } from "@/lib/message-display";
import type { AssistantMessage } from "@/lib/types";

/** 结束状态属于整条回复，单独成卡放在内容之前，不能混进用量数字。 */
export function AssistantMessageStatus({ message, isStreaming, onCompact, isCompacting, compactError }: {
  message: AssistantMessage;
  isStreaming?: boolean;
  onCompact?: () => void;
  isCompacting?: boolean;
  compactError?: string | null;
}) {
  const { t } = useI18n();
  const options = { isStreaming };
  const aborted = isAssistantAborted(message, options);
  const error = getAssistantErrorMessage(message, options);
  const truncated = isAssistantTruncated(message, options);
  const unanswered = truncated && !hasAssistantAnswer(message);
  if (!aborted && !error && !truncated) return null;
  const kind = aborted ? "aborted" : error ? "error" : "truncated";
  return (
    <div className={`assistant-status-card is-${kind}`} data-assistant-status={kind} role={aborted ? "status" : "alert"}>
      <svg className="assistant-status-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
        {aborted ? <><circle cx="8" cy="8" r="6" /><rect x="5.5" y="5.5" width="5" height="5" rx=".5" fill="currentColor" stroke="none" /></>
          : <><path d="M8 1.7 15 14H1Z" strokeLinejoin="round" /><path d="M8 6v3.5m0 1.5v1" /></>}
      </svg>
      <div style={{ minWidth: 0 }}>
        <span>{aborted ? t("chat.operationAborted") : error ? `Error: ${error}` : t(unanswered ? "chat.truncatedWithoutAnswer" : "chat.truncatedByOutputLimit")}</span>
        {unanswered && onCompact && <button type="button" className="assistant-status-action" onClick={() => onCompact()} disabled={isCompacting}>
          {t(isCompacting ? "chat.compacting" : "chat.compactContext")}
        </button>}
        {unanswered && compactError && <div className="assistant-status-error">{compactError}</div>}
      </div>
    </div>
  );
}
