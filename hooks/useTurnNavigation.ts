"use client";

import { useCallback, useRef, type RefObject } from "react";
import { hasTurnRef } from "@/lib/message-display";
import type { AgentMessage, CustomMessage, TextContent, UserMessage } from "@/lib/types";

export function getUserPreview(message: UserMessage | CustomMessage): string {
  if (typeof message.content === "string") return message.content.trim();
  return message.content.filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text).join("\n").trim();
}

export function countToolCalls(message: AgentMessage | Partial<AgentMessage>): number {
  if (message.role !== "assistant" || !Array.isArray(message.content)) return 0;
  return message.content.reduce((total, block) => total + (block.type === "toolCall" ? 1 : 0), 0);
}

interface TurnNavigationOptions {
  messages: AgentMessage[];
  entryIds: readonly string[];
  messageKeys?: readonly string[];
  turnAnchors: readonly boolean[];
  messageRefs: RefObject<(HTMLDivElement | null)[]>;
  getStreamingMessage: () => Partial<AgentMessage> | null;
}

/** 在迷你地图的节流测量时读取最新窗口和流式回复。隐藏锚点不占 DOM ref。 */
export function useTurnNavigation(options: TurnNavigationOptions) {
  const latest = useRef(options);
  latest.current = options;
  return useCallback(function* navigationRows() {
    const { messages, entryIds, messageKeys, turnAnchors, messageRefs, getStreamingMessage } = latest.current;
    const streaming = getStreamingMessage();
    let refIndex = 0;
    for (let index = 0; index < messages.length + (streaming ? 1 : 0); index++) {
      const message = messages[index] ?? streaming;
      const isAnchor = turnAnchors[index] ?? false;
      if (!message || (!isAnchor && message.role !== "assistant")) continue;
      const element = hasTurnRef(message, isAnchor) ? messageRefs.current[refIndex++] ?? null : null;
      yield { message, isAnchor, element, entryId: entryIds[index], messageKey: messageKeys?.[index], streaming: index === messages.length };
    }
  }, []);
}
