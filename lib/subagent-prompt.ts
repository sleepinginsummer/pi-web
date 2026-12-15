import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { convertToLlm } from "@earendil-works/pi-coding-agent";

export interface SubagentPromptPlan {
  chatOnly: boolean;
  appendSystemPrompt: string[];
  delegatedTask: string;
  exactSystemPrompt?: string;
}

export function buildSubagentPromptPlan(options: {
  profileSystemPrompt: string;
  tools: readonly string[];
  loadSkills?: boolean;
  loadExtensions?: boolean;
  promptMode?: "replace" | "append";
  task: string;
  inheritedParentContext?: string;
}): SubagentPromptPlan {
  const chatOnly = options.tools.length === 0 && !options.loadSkills && !options.loadExtensions;
  const exactPrompt = chatOnly || options.promptMode === "replace";
  const appendSystemPrompt = [options.profileSystemPrompt];
  // 精确提示词只发送 profile 正文，不使用 appendSystemPrompt，因此继承的上下文随任务一起传递（#2005）。
  if (options.inheritedParentContext && !exactPrompt) {
    appendSystemPrompt.push(options.inheritedParentContext);
  }
  return {
    chatOnly,
    appendSystemPrompt,
    delegatedTask: options.inheritedParentContext && exactPrompt
      ? `${options.task}\n\n${options.inheritedParentContext}`
      : options.task,
    ...(exactPrompt ? { exactSystemPrompt: options.profileSystemPrompt } : {}),
  };
}

type ParentMessages = Parameters<typeof convertToLlm>[0];
type VisibleBlock = { type: "text"; text: string } | { type: "toolCall"; id: string; name: string; arguments: unknown };

/**
 * 工具结果文本（读到的文件、写入内容、命令输出）只保留开头和结尾：子代理可以重新读取文件，
 * 而单个结果否则可能占满整个预算，把触发它的请求挤出去（#2005）。
 */
export const PARENT_TOOL_TEXT_LIMIT = 4_000;

/** 将 `text` 截断到 `PARENT_TOOL_TEXT_LIMIT` 并保留中间省略说明，不拆开任何代理对。 */
function clipToolText(text: string): string {
  if (text.length <= PARENT_TOOL_TEXT_LIMIT) return text;
  const keep = PARENT_TOOL_TEXT_LIMIT / 2;
  let head = keep;
  let tail = text.length - keep;
  const code = (index: number) => text.charCodeAt(index);
  if (code(head - 1) >= 0xd800 && code(head - 1) <= 0xdbff) head -= 1;
  if (code(tail) >= 0xdc00 && code(tail) <= 0xdfff) tail += 1;
  return `${text.slice(0, head)}[… ${tail - head} characters omitted …]${text.slice(tail)}`;
}

/** 工具调用参数中的长字符串逐一按 `clipToolText()` 截断。 */
function clipToolArguments(value: unknown): unknown {
  if (typeof value === "string") return clipToolText(value);
  if (Array.isArray(value)) return value.map(clipToolArguments);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, clipToolArguments(field)]));
  }
  return value;
}

function visibleContent(
  content: string | readonly (TextContent | ImageContent)[],
  clip: (text: string) => string = (text) => text,
): string | VisibleBlock[] {
  if (typeof content === "string") return clip(content);
  return content.flatMap((block): VisibleBlock[] => {
    if (block.type === "text") return [{ type: "text", text: clip(block.text) }];
    if (block.type === "image") return [{ type: "text", text: `[${block.mimeType} image omitted]` }];
    return [];
  });
}

/**
 * 父会话模型实际看到的对话，按 pi 的 `convertToLlm()` 渲染（`!` 输出、自定义消息和摘要变为
 * 用户文本，`!!` 输出略去），只保留子代理需要读取的内容：文本、工具调用和工具结果文本。
 * 系统消息（父提示词、上下文文件和工具 schema）、thinking、签名、`details`、用量和模型字段
 * 全部丢弃，图片变成占位说明，工具长文本保留首尾（`clipToolText()`），避免挤掉最近的对话。
 */
export function parentContextMessages(messages: ParentMessages): object[] {
  return convertToLlm(messages).flatMap((message): object[] => {
    switch (message.role) {
      case "user":
        return [{ role: "user", content: visibleContent(message.content) }];
      case "assistant": {
        const content = message.content.flatMap((block): VisibleBlock[] => {
          if (block.type === "text") return [{ type: "text", text: block.text }];
          if (block.type === "toolCall") {
            return [{ type: "toolCall", id: block.id, name: block.name, arguments: clipToolArguments(block.arguments) }];
          }
          return [];
        });
        return content.length > 0 ? [{ role: "assistant", content }] : [];
      }
      case "toolResult":
        return [{
          role: "toolResult",
          toolCallId: message.toolCallId,
          toolName: message.toolName,
          ...(message.isError ? { isError: true } : {}),
          content: visibleContent(message.content, clipToolText),
        }];
      default:
        return [];
    }
  });
}

/**
 * 将父会话可见对话（`parentContextMessages()`）序列化为不超过 `limit` 字符的 JSON。
 * 超限时保留最新的完整消息并注明截掉了多少条旧消息：最新的几轮才是委派任务的上下文（#2005）。
 * 单条最新消息本身就超限时保留其结尾。
 */
export function serializeParentContext(parentMessages: ParentMessages, limit: number): string {
  const messages = parentContextMessages(parentMessages);
  const whole = JSON.stringify(messages);
  if (whole.length <= limit) return whole;
  const kept: string[] = [];
  let size = 2;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const item = JSON.stringify(messages[index]) ?? "null";
    const next = size + item.length + (kept.length > 0 ? 1 : 0);
    if (next > limit) break;
    kept.push(item);
    size = next;
  }
  const older = (count: number) => `${count} older ${count === 1 ? "message" : "messages"}`;
  if (kept.length > 0) {
    return `[Parent context truncated: ${older(messages.length - kept.length)} omitted]\n[${kept.reverse().join(",")}]`;
  }
  const newest = JSON.stringify(messages[messages.length - 1]) ?? "null";
  // 不从代理对的后半段开始截断，避免把 emoji 切成非法字符。
  let start = newest.length - limit;
  if (/[\uDC00-\uDFFF]/.test(newest[start] ?? "")) start += 1;
  return `[Parent context truncated: ${older(messages.length - 1)} omitted, and the start of the latest one]\n…${newest.slice(start)}`;
}

/**
 * 子代理提示词资源加载选项，创建与重开共用。追加模式子代理由 Pi 拼装提示词并从自己的 cwd
 * 发现上下文文件；仅聊天与 `prompt_mode: replace` 子代理携带精确提示词且不加载任何上下文文件。
 */
export function subagentPromptLoaderOptions(options: {
  appendSystemPrompt: readonly string[];
  exactSystemPrompt?: string;
}) {
  const exact = options.exactSystemPrompt !== undefined;
  return {
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: exact,
    ...(exact
      ? {
          systemPrompt: " ",
          systemPromptOverride: () => undefined,
        }
      : {}),
    appendSystemPrompt: [...options.appendSystemPrompt],
  };
}
