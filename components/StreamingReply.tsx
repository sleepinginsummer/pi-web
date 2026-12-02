"use client";

import { memo, type RefObject } from "react";
import { MessageView } from "./MessageView";
import type { ToolClocks } from "@/lib/tool-clock";
import { selectStreamingMessage, useStreamingSelector } from "@/hooks/useStreamingSelector";
import type { StreamingStore } from "@/lib/streaming-message";
import type { ToolResultMessage } from "@/lib/types";
import type { FileLinkTarget } from "@/lib/file-links";

/** 只让当前回复订阅正文；滚动跟随仍由 fork 的 useChatScrollFollow 管理。 */
export const StreamingReply = memo(function StreamingReply({
  store, messageRef, toolResults, toolClocks, modelNames, cwd, sessionId, onOpenFile, onOpenSubagent, hiddenProcessBlockCount = 0,
}: {
  store: StreamingStore;
  messageRef: RefObject<HTMLDivElement | null>;
  toolResults: Map<string, ToolResultMessage>;
  toolClocks?: ToolClocks;
  modelNames: Record<string, string>;
  cwd?: string;
  sessionId?: string;
  onOpenFile?: (filePath: string, target?: FileLinkTarget | number) => void;
  onOpenSubagent?: (sessionId: string, label: string) => void;
  hiddenProcessBlockCount?: number;
}) {
  const message = useStreamingSelector(store, selectStreamingMessage);
  if (!message) return null;
  return (
    <div ref={messageRef}>
      <MessageView
        message={message}
        isStreaming
        toolResults={toolResults}
        toolClocks={toolClocks}
        modelNames={modelNames}
        cwd={cwd}
        sessionId={sessionId}
        onOpenFile={onOpenFile}
        onOpenSubagent={onOpenSubagent}
        hiddenProcessBlockCount={hiddenProcessBlockCount}
      />
    </div>
  );
});
