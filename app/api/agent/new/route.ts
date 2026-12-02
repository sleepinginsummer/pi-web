import { NextResponse } from "next/server";
import type { NewSessionFirstPromptAccepted, NewSessionMaterializationResult, NewSessionRuntimeCreated } from "@/lib/new-session-protocol";
import type { AgentRuntimeState } from "@/lib/agent-state";
import { isThinkingLevel, type ThinkingLevel } from "@/lib/thinking-levels";
import { existsSync, realpathSync } from "fs";
import { randomUUID } from "crypto";
import { allowFileRoot, allowGitMutationRoot } from "@/lib/file-access";
import { invalidateSessionListCache, readSessionHeader, resolveSessionPath } from "@/lib/session-reader";
import { getRpcSession, startRpcSession } from "@/lib/rpc-manager";
import { getNewSessionOperationRegistry } from "@/lib/new-session-operation-registry";
import { cwdMissingBody } from "@/lib/missing-cwd";
import { errorMessage } from "@/lib/errors";

function parseThinkingLevel(value: unknown): ThinkingLevel | undefined {
  if (value === undefined) return undefined;
  if (isThinkingLevel(value)) return value;
  throw new Error(`Invalid thinking level: ${String(value)}`);
}

type MaterializationStartOptions = NonNullable<Parameters<typeof startRpcSession>[3]>;

async function resolveMaterializationSession(
  operation: "create" | "finalize-existing",
  requestedSessionId: string | undefined,
  cwd: string,
  options: MaterializationStartOptions,
): Promise<Awaited<ReturnType<typeof startRpcSession>>> {
  if (operation === "create") {
    return startRpcSession(`__new__${randomUUID()}`, "", cwd, options);
  }
  if (!requestedSessionId) throw new Error("sessionId is required for finalize-existing");
  let wrapper = getRpcSession(requestedSessionId);
  if (!wrapper?.isAlive()) {
    const filePath = await resolveSessionPath(requestedSessionId);
    if (!filePath) throw new Error("Session not found");
    const header = readSessionHeader(filePath);
    if (
      !header
      || header.id !== requestedSessionId
      || realpathSync(header.cwd) !== realpathSync(cwd)
    ) throw new Error("Session identity does not match cwd");
    ({ session: wrapper } = await startRpcSession(requestedSessionId, filePath, undefined));
  }
  if (wrapper.sessionId !== requestedSessionId || realpathSync(wrapper.cwd) !== realpathSync(cwd)) {
    throw new Error("Session identity does not match cwd");
  }
  return { session: wrapper, realSessionId: requestedSessionId };
}

function materializationFailed(sessionId: string, error: unknown): NewSessionMaterializationResult {
  return {
    success: false,
    kind: "materialization-failed",
    sessionId,
    error: error instanceof Error ? error.message : String(error),
  };
}

type MaterializationSession = Awaited<ReturnType<typeof startRpcSession>>["session"];

/**
 * 三个响应分支共用的运行时状态投影。新增字段只改这里，
 * 免得 initialization-failed / ensure_session / 首条命令三条返回路径状态不一致。
 */
function materializationRuntimeState(session: MaterializationSession, state: AgentRuntimeState) {
  return {
    model: state.model ? { provider: state.model.provider, modelId: state.model.id } : null,
    thinkingLevel: state.thinkingLevel,
    shadowMindEnabled: state.shadowMindEnabled,
    shadowMindAvailable: state.shadowMindAvailable,
    extensionsInitializing: session.extensionsInitializing,
    extensionsError: session.extensionsError,
  };
}

// POST /api/agent/new  body: { cwd: string; type: string; message?: string; ... }
// ensure_session 的 create 阶段仅交付 runtime 身份，供前端接通审批事件；
// finalize-existing 完成初始化后返回模型/思考状态。其它调用继续派发首条命令。
export async function POST(req: Request) {
  let commandType: string | undefined;
  let promptAccepted = false;
  try {
    const body = await req.json() as { cwd?: string; [key: string]: unknown };
    const { cwd, ...command } = body;
    commandType = typeof command.type === "string" ? command.type : undefined;

    if (!cwd || typeof cwd !== "string") {
      return NextResponse.json({
        error: "cwd is required",
        ...(commandType === "prompt"
          ? { code: "prompt_rejected", accepted: false }
          : {}),
      }, { status: 400 });
    }
    if (!existsSync(cwd)) {
      return NextResponse.json({
        ...cwdMissingBody(cwd),
        ...(commandType === "prompt"
          ? { code: "prompt_rejected", accepted: false }
          : {}),
      }, { status: 400 });
    }

    // Use a one-time key so startRpcSession's lock doesn't conflict with real session ids
    const { operation = "create", sessionId, operationId, provider, modelId, toolNames, thinkingLevel, thinkingLevelExplicit, thinkingLevelModel, fastEnabled, shadowMindEnabled, observerEnabled, ...promptCommand } = command as { operation?: unknown; sessionId?: unknown; operationId?: unknown; provider?: string; modelId?: string; toolNames?: string[]; thinkingLevel?: unknown; thinkingLevelExplicit?: unknown; thinkingLevelModel?: unknown; fastEnabled?: unknown; shadowMindEnabled?: unknown; [key: string]: unknown };
    if (operation !== "create" && operation !== "finalize-existing" && operation !== "submit-first-prompt") {
      throw new Error(`Invalid new-session operation: ${String(operation)}`);
    }
    if (operation === "finalize-existing" && typeof sessionId !== "string") {
      throw new Error("sessionId is required for finalize-existing");
    }
    if ((provider && !modelId) || (!provider && modelId)) {
      throw new Error("provider and modelId must be provided together");
    }
    const explicitThinkingLevel = parseThinkingLevel(thinkingLevel);
    let recommendationModel: { provider: string; modelId: string } | undefined;
    if (thinkingLevelModel !== undefined) {
      if (!thinkingLevelModel || typeof thinkingLevelModel !== "object"
        || !("provider" in thinkingLevelModel) || typeof thinkingLevelModel.provider !== "string" || !thinkingLevelModel.provider
        || !("modelId" in thinkingLevelModel) || typeof thinkingLevelModel.modelId !== "string" || !thinkingLevelModel.modelId) {
        throw new Error("thinkingLevelModel must contain provider and modelId");
      }
      recommendationModel = { provider: thinkingLevelModel.provider, modelId: thinkingLevelModel.modelId };
    }
    if (thinkingLevelExplicit !== undefined && typeof thinkingLevelExplicit !== "boolean") {
      throw new Error("thinkingLevelExplicit must be a boolean");
    }
    if (fastEnabled !== undefined && typeof fastEnabled !== "boolean") {
      throw new Error("fastEnabled must be a boolean");
    }
    if (shadowMindEnabled !== undefined && typeof shadowMindEnabled !== "boolean") {
      throw new Error("shadowMindEnabled must be a boolean");
    }
    if (observerEnabled !== undefined && typeof observerEnabled !== "boolean") {
      throw new Error("observerEnabled must be a boolean");
    }

    const startOptions: MaterializationStartOptions = {
      ...(toolNames ? { toolNames } : {}),
      ...(provider && modelId ? { initialModel: { provider, modelId } } : {}),
      ...(explicitThinkingLevel ? { thinkingLevel: explicitThinkingLevel } : {}),
      // 自动推荐只作用于这个会话：不能当成新的全局默认档位落盘。
      ...(thinkingLevelExplicit === false ? { thinkingLevelExplicit: false } : {}),
      ...(recommendationModel ? { thinkingLevelModel: recommendationModel } : {}),
      ...(typeof fastEnabled === "boolean" ? { fastEnabled } : {}),
      ...(operation === "create" && observerEnabled === true ? { observerEnabled: true } : {}),
    };
    const requestedSessionId = typeof sessionId === "string" ? sessionId : undefined;

    // 首条消息由服务端接管：立即落盘并答复，初始化慢也不占住请求，切走页面不影响发送。
    if (operation === "submit-first-prompt") {
      const { message, images } = promptCommand as { message?: unknown; images?: unknown };
      if (!requestedSessionId) throw new Error("sessionId is required for submit-first-prompt");
      if (typeof message !== "string") throw new Error("message is required for submit-first-prompt");
      const { session } = await resolveMaterializationSession("finalize-existing", requestedSessionId, cwd, startOptions);
      allowFileRoot(cwd);
      allowGitMutationRoot(cwd);
      session.submitFirstPrompt({
        message,
        ...(Array.isArray(images) && images.length > 0
          ? { images: images as Array<{ type: "image"; data: string; mimeType: string }> }
          : {}),
        prepare: async () => {
          await session.waitForStartupModelSwitch({ retry: true });
          if (shadowMindEnabled === true) await session.enableShadowAtStartup();
        },
      });
      promptAccepted = true;
      return NextResponse.json({
        success: true,
        kind: "first-prompt-accepted",
        sessionId: requestedSessionId,
      } satisfies NewSessionFirstPromptAccepted);
    }
    const requestedOperationId = typeof operationId === "string" && operationId !== "" ? operationId : undefined;

    // 创建幂等：响应可能因超时/断连丢失，客户端用同一个 operationId 重试时必须拿回同一 runtime。
    // 在途创建也由注册表拥有，并发请求不会并行建出两个 runtime。
    const createsNewSession = operation === "create" && promptCommand.type === "ensure_session";
    if (createsNewSession && requestedOperationId) {
      const registry = getNewSessionOperationRegistry();
      const delivered = registry.peekDelivered(requestedOperationId, cwd);
      if (delivered && getRpcSession(delivered)?.isAlive()) {
        console.info("[pi-web] 复用同一创建意图已交付的 runtime", { sessionId: delivered, cwd });
        return NextResponse.json({
          success: true,
          kind: "runtime-created",
          sessionId: delivered,
        } satisfies NewSessionRuntimeCreated);
      }
      // 已交付但 wrapper 已死（例如被空闲回收）时先清条目，否则重试会拿回失效身份。
      registry.forgetIfUnusable(requestedOperationId, cwd, (sessionId) => getRpcSession(sessionId)?.isAlive() === true);
      const sessionId = await registry.getOrCreate(requestedOperationId, cwd, async () => {
        const created = await resolveMaterializationSession(operation, requestedSessionId, cwd, startOptions);
        allowFileRoot(cwd);
      allowGitMutationRoot(cwd);
        invalidateSessionListCache();
        console.info("[pi-web] 新会话 runtime 已创建，等待前端接管初始化", { sessionId: created.realSessionId, cwd });
        return created.realSessionId;
      });
      return NextResponse.json({
        success: true,
        kind: "runtime-created",
        sessionId,
      } satisfies NewSessionRuntimeCreated);
    }

    let materialization: Awaited<ReturnType<typeof startRpcSession>>;
    try {
      materialization = await resolveMaterializationSession(operation, requestedSessionId, cwd, startOptions);
    } catch (error) {
      if (operation === "finalize-existing" && requestedSessionId) {
        return NextResponse.json(materializationFailed(requestedSessionId, error), { status: 500 });
      }
      throw error;
    }
    const { session, realSessionId } = materialization;

    // 扩展 session_start 可以等待审批；先交付身份，让前端连接 SSE 并响应，
    // 再通过 finalize-existing 应用 Shadow 预设和等待完整状态，避免循环等待。
    if (operation === "create" && promptCommand.type === "ensure_session") {
      allowFileRoot(cwd);
      allowGitMutationRoot(cwd);
      invalidateSessionListCache();
      console.info("[pi-web] 新会话 runtime 已创建，等待前端接管初始化", { sessionId: realSessionId, cwd });
      return NextResponse.json({
        success: true,
        kind: "runtime-created",
        sessionId: realSessionId,
      } satisfies NewSessionRuntimeCreated);
    }

    try {
      // create 已交付真实身份，审批通过后必须完成目标模型切换，才可声明 ready。
      await session.waitForStartupModelSwitch({ retry: operation === "finalize-existing" });
      if (operation === "finalize-existing" && toolNames) {
        await session.send({ type: "set_tools", toolNames });
      }
      // Keep the files-route allowed-roots cache (see app/api/files/[...path]/route.ts)
    // in sync so the new cwd is immediately readable via /api/files. Without this,
    // a file request under a brand-new cwd would 403 for up to the cache TTL.
    allowFileRoot(cwd);
      allowGitMutationRoot(cwd);
    invalidateSessionListCache();

    // 会话默认关闭 Shadow，由 wrapper 绑定后恢复，这里无需等待；只有显式打开才下发。
    // 失败时保留并返回同一个 real session，供客户端接管重试。
    let initializationError: string | undefined;
    if (shadowMindEnabled === true) {
      try {
        await session.enableShadowAtStartup();
      } catch (error) {
        initializationError = error instanceof Error ? error.message : String(error);
      }
    }
    const state = await session.send({ type: "get_state" }) as AgentRuntimeState;

    const runtimeState = materializationRuntimeState(session, state);

    if (initializationError) {
      const response = {
        success: false,
        kind: "initialization-failed",
        sessionId: realSessionId,
        error: initializationError,
        ...runtimeState,
      } satisfies NewSessionMaterializationResult;
      return NextResponse.json(response, { status: 409 });
    }
    if (promptCommand.type === "ensure_session") {
      const response = {
        success: true,
        kind: "ready",
        sessionId: realSessionId,
        data: null,
        ...runtimeState,
      } satisfies NewSessionMaterializationResult;
      return NextResponse.json(response);
    }

    const result = await session.send(promptCommand);
    promptAccepted = promptCommand.type === "prompt";

    const response = {
      success: true,
      kind: "ready",
      sessionId: realSessionId,
      data: result,
      ...runtimeState,
    } satisfies NewSessionMaterializationResult;
    return NextResponse.json(response);
    } catch (error) {
      const response = {
        success: false,
        kind: "materialization-failed",
        sessionId: realSessionId,
        error: error instanceof Error ? error.message : String(error),
      } satisfies NewSessionMaterializationResult;
      return NextResponse.json(response, { status: 500 });
    }
  } catch (error) {
    return NextResponse.json({
      error: errorMessage(error),
      ...((commandType === "prompt" || commandType === "submit_first_prompt") && !promptAccepted
        ? { code: "prompt_rejected", accepted: false }
        : {}),
    }, { status: 500 });
  }
}
