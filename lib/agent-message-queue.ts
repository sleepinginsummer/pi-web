import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { QueuedMessage, QueuedMessages } from "./queued-messages";

/**
 * Pi SDK 1.10.0 的公开队列接口仍只返回文字，peekQueuedMessages 也只预览下一批。
 * 将内部结构依赖隔离在此处：只读真实的两条完整队列，不维护第二份队列，
 * 因而不会把已经 drain、但尚未广播 message_start 的消息错误地移回。
 * SDK 升级必须复核此边界（1.10.0 的 agent-core 队列实现与已复核版本逐字一致）；
 * 结构不兼容时在清空前报错，禁止静默丢附件。
 */
export function readAgentMessageQueue(
  agent: object,
  observe?: (source: object, group: keyof QueuedMessages, row: QueuedMessage) => void,
): QueuedMessages {
  const queues = agent as {
    steeringQueue?: { messages?: AgentMessage[] };
    followUpQueue?: { messages?: AgentMessage[] };
  };
  if (!Array.isArray(queues.steeringQueue?.messages) || !Array.isArray(queues.followUpQueue?.messages)) {
    throw new Error("Pi SDK 队列结构不兼容，无法安全读取或移回附件");
  }
  const project = (group: keyof QueuedMessages, messages: AgentMessage[]): QueuedMessage[] => messages.flatMap((message) => {
    if (message.role !== "user") return [];
    const content = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
    const row = {
      text: content.filter((block) => block.type === "text").map((block) => block.text).join("\n"),
      images: content.filter((block) => block.type === "image").map((block) => ({ data: block.data, mimeType: block.mimeType })),
    };
    // SDK 批量出队后沿用同一消息对象。保留引用供落盘确认，不能按文字或时间戳猜是哪一条。
    observe?.(message, group, row);
    return [row];
  });
  return {
    steering: project("steering", queues.steeringQueue.messages),
    followUp: project("followUp", queues.followUpQueue.messages),
  };
}

/** 同步读取再清空，中间不 await，确保移回的是清空时仍待处理的完整消息。 */
export function recallAgentMessageQueue(
  session: { agent: object; clearQueue(): unknown },
  onRecalled?: (source: object) => void,
): QueuedMessages {
  const recalled: object[] = [];
  const queue = readAgentMessageQueue(session.agent, (source) => recalled.push(source));
  session.clearQueue();
  // 只移除这次真正取回的对象，已经出队等待写入历史的消息不在其中。
  if (onRecalled) recalled.forEach(onRecalled);
  return queue;
}

export type QueuedCustomMessage = {
  customType: string;
  content: unknown;
  display?: boolean;
  details?: unknown;
};

/**
 * Custom messages of the given types waiting in the SDK's queues. The recall above projects
 * only user messages, so a wake message queued by pi-web (a scheduled task, a background
 * command's result) would otherwise vanish with clearQueue(): it is written to the session
 * file only when it is delivered. Read before clearing, without await in between.
 */
export function readQueuedCustomMessages(agent: object, customTypes: ReadonlySet<string>): QueuedCustomMessage[] {
  const queues = agent as {
    steeringQueue?: { messages?: AgentMessage[] };
    followUpQueue?: { messages?: AgentMessage[] };
  };
  const messages = [...(queues.steeringQueue?.messages ?? []), ...(queues.followUpQueue?.messages ?? [])];
  return messages.flatMap((message) => {
    const custom = message as unknown as { role?: string } & QueuedCustomMessage;
    if (custom.role !== "custom" || !customTypes.has(custom.customType)) return [];
    return [{ customType: custom.customType, content: custom.content, display: custom.display, details: custom.details }];
  });
}
