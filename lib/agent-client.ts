// Client-side helper for POST /api/agent/[id].
//
// Every /api/agent/[id] route returns one of:
//   { success: true, data: <result> }
//   { error: string }              (non-2xx)
//
// Call sites previously repeated the same 5-line fetch block 13× in
// hooks/useAgentSession.ts. This helper collapses that down to one line.

import { MAX_CLIENT_REQUEST_BODY_BYTES } from "./request-limits";
import { missingCwdFromBody } from "./missing-cwd";

export class AgentCommandError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    public readonly accepted?: boolean,
    /** The session's folder, when the refusal is that it no longer exists (#1422). */
    public readonly missingCwd?: string,
  ) {
    super(message);
    this.name = "AgentCommandError";
  }
}

/**
 * 提交类命令（prompt/steer/follow_up）的响应上限。服务端通常毫秒级受理；
 * 只有扩展绑定未完成、连接排队等异常才会拖长，超时按“响应丢失”处理并由调用方对账。
 */
const SUBMIT_COMMAND_TIMEOUT_MS = 60_000;

/**
 * A command refused for an extension's error that pi's runner already reported as an
 * `extension_error` event (a `user_bash` handler that threw): the page shows that event's
 * notice, so the refusal adds none.
 */
export const EXTENSION_REPORTED_CODE = "extension_reported";
export function isPromptRejectedError(error: unknown): error is AgentCommandError {
  return error instanceof AgentCommandError
    && error.code === "prompt_rejected"
    && error.accepted === false;
}

function createRequestId(): string {
  const values = new Uint32Array(4);
  globalThis.crypto.getRandomValues(values);
  return Array.from(values, (value) => value.toString(16).padStart(8, "0")).join("");
}

/**
 * GET /api/agent/[id] without the system prompt, for status reads: the usage read after each
 * reply and on every stream connect, the settle and reconcile polls. None of them shows the
 * prompt, and it is nearly all of the reply (context files, skills, tool notes: hundreds of KB
 * in a large project), fetched again after every model call (#1302).
 */
export function agentStatusUrl(sessionId: string): string {
  return `/api/agent/${encodeURIComponent(sessionId)}?systemPrompt=0`;
}

export async function sendAgentCommand<T = unknown>(
  sessionId: string,
  command: Record<string, unknown>,
  options?: { signal?: AbortSignal },
): Promise<T> {
  const isSubmitCommand = command.type === "prompt"
    || command.type === "steer"
    || command.type === "follow_up";
  // 提交类命令携带调用方认定的会话身份，服务端据此拒绝路由与运行时不一致的请求。
  const requestCommand = isSubmitCommand
    ? {
        ...command,
        clientSessionId: sessionId,
        requestId: createRequestId(),
      }
    : command;
  const requestBody = JSON.stringify(requestCommand);
  // Proxy 限制针对序列化后的整个请求体；发送前拒绝才能可靠恢复文本和图片草稿。
  if (new TextEncoder().encode(requestBody).byteLength > MAX_CLIENT_REQUEST_BODY_BYTES) {
    const isPrompt = command.type === "prompt";
    throw new AgentCommandError(
      `消息和附件总大小超过 ${MAX_CLIENT_REQUEST_BODY_BYTES / (1024 * 1024)}MB 限制`,
      413,
      isPrompt ? "prompt_rejected" : "request_too_large",
      false,
    );
  }
  const res = await fetch(`/api/agent/${encodeURIComponent(sessionId)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // 只有提交类命令等得起：静默排队或扩展绑定变慢时不能永久占住输入框。
    signal: isSubmitCommand
      ? (options?.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(SUBMIT_COMMAND_TIMEOUT_MS)])
        : AbortSignal.timeout(SUBMIT_COMMAND_TIMEOUT_MS))
      : options?.signal,
    body: requestBody,
  });
  const body = (await res.json().catch(() => ({}))) as {
    success?: boolean;
    data?: T;
    error?: string;
    code?: string;
    accepted?: boolean;
  };
  if (!res.ok || body.error) {
    throw new AgentCommandError(
      body.error ?? `HTTP ${res.status}`,
      res.status,
      body.code,
      body.accepted,
      missingCwdFromBody(body) ?? undefined,
    );
  }
  return body.data as T;
}
