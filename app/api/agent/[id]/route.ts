import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { invalidateSessionListCache, resolveSessionPath } from "@/lib/session-reader";
import { readIndexedObserverEnabled, readIndexedObserverEntries } from "@/lib/session-content-index";
import { sessionExternalWritePayload } from "@/lib/session-external-write";
import { canRunWithExternalSessionChange } from "@/lib/session-write-policy";
import {
  getRpcSession,
  SessionFileConflictError,
  getRpcSessionSnapshot,
  isShadowSettingCommandResult,
  setRpcSessionTools,
  startRpcSession,
} from "@/lib/rpc-manager";
import { cwdMissingBody, missingCwdFromBody } from "@/lib/missing-cwd";
import { readObserverEnabled, readObserverHistory, readObserverState } from "@/lib/session-observer-protocol";
import { EXTENSION_REPORTED_CODE } from "@/lib/agent-client";
import { readSessionMcpSnapshot } from "@/lib/session-mcp";
import { errorMessage } from "@/lib/errors";

/**
 * 会话列表只依赖会话文件中的持久化数据。查询类命令不需要淘汰缓存，
 * 其余命令可能追加消息、修改名称或改变分支，应在命令完成后立即刷新列表。
 */
function shouldInvalidateSessionList(commandType: string): boolean {
  return !new Set([
    "get_state",
    "get_tools",
    "get_tool_selection",
    "get_commands",
    "get_session_stats",
    "save_session_observer_settings",
    "set_session_observer_enabled",
    "edit_session_observer_checklist",
  ]).has(commandType);
}


type SubmitMode = "prompt" | "steer" | "followUp";

function getSubmitMode(commandType: string): SubmitMode | null {
  if (commandType === "prompt") return "prompt";
  if (commandType === "steer") return "steer";
  if (commandType === "follow_up") return "followUp";
  return null;
}

function submitFingerprint(body: Record<string, unknown>): { messageHash: string; messageLength: number } {
  const message = typeof body.message === "string" ? body.message : "";
  return {
    messageHash: createHash("sha256").update(message).digest("hex").slice(0, 16),
    messageLength: message.length,
  };
}

function submitIdentityError(
  routeSessionId: string,
  body: Record<string, unknown>,
  runtimeSessionId?: string,
): Response | null {
  const clientSessionId = typeof body.clientSessionId === "string" ? body.clientSessionId : null;
  const requestId = typeof body.requestId === "string" ? body.requestId : undefined;
  if (clientSessionId === routeSessionId && (!runtimeSessionId || runtimeSessionId === routeSessionId)) return null;

  console.error("[pi-web] 拒绝会话身份不一致的消息提交", {
    requestId,
    clientSessionId,
    routeSessionId,
    runtimeSessionId,
    ...submitFingerprint(body),
  });
  return NextResponse.json({
    error: "会话已切换，消息未发送",
    code: "session_identity_mismatch",
    accepted: false,
  }, { status: 409 });
}
// POST /api/agent/[id] - Send a command to an existing session
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  let commandType: string | undefined;
  let promptAccepted = false;

  try {
    const body = await req.json() as { type: string; [key: string]: unknown };
    commandType = body.type;

    const identityMode = getSubmitMode(body.type);
    if (identityMode) {
      const identityError = submitIdentityError(id, body);
      if (identityError) return identityError;
    }

    // 运行中仍允许 Stop 和只读状态命令；不可确认完整性的文件禁止再写入。
    const current = getRpcSession(id);
    const currentFreshness = current?.isAlive() ? current.diskFreshness() : null;
    if (current?.isAlive() && currentFreshness !== "current") {
      if (!current.isRunning() && current.evictIfDiskAhead()) {
        // 空闲 wrapper 已淘汰，后续从最新磁盘状态启动。
      } else if (!canRunWithExternalSessionChange(body.type)) {
        console.warn("[pi-web] 会话文件外部修改，拒绝写入命令", { sessionId: id, commandType: body.type });
        return NextResponse.json(
          { ...sessionExternalWritePayload("会话文件已被外部修改，请等待写入完成后刷新"), accepted: false },
          { status: 409 },
        );
      }
    }

    if (body.type === "get_session_observer") {
      const history = body.history === true;
      const before = body.before;
      if (history && before !== undefined && typeof before !== "string") {
        return NextResponse.json({ error: "Invalid observer history cursor" }, { status: 400 });
      }
      const cursor = typeof before === "string" ? before : undefined;
      if (current?.isAlive() && currentFreshness === "current") {
        const entries = current.inner.sessionManager.getEntries();
        const data = history ? readObserverHistory(id, entries, cursor)
          : body.enabledOnly === true ? { enabled: readObserverEnabled(entries, id) }
          : current.sessionObserver.snapshot();
        return NextResponse.json({ success: true, data });
      }
      const filePath = await resolveSessionPath(id);
      if (!filePath) return NextResponse.json({ error: "Session not found" }, { status: 404 });
      if (body.enabledOnly === true) {
        const enabled = await readIndexedObserverEnabled(filePath, id);
        return NextResponse.json({ success: true, data: { enabled } });
      }
      const { entries, branch } = await readIndexedObserverEntries(filePath);
      const data = history
        ? readObserverHistory(id, entries, cursor)
        : readObserverState(id, entries, branch);
      return NextResponse.json({ success: true, data });
    }
    if (body.type === "set_tools") {
      const existing = getRpcSession(id);
      const filePath = existing?.sessionFile || await resolveSessionPath(id) || undefined;
      if (!existing?.isAlive() && !filePath) {
        return NextResponse.json({ error: "Session not found" }, { status: 404 });
      }
      const changed = await setRpcSessionTools(id, filePath, body.toolNames);
      return NextResponse.json({
        success: true,
        data: { sessionId: changed.sessionId, recreated: changed.recreated },
      });
    }

    let session = getRpcSession(id);
    if (!session?.isAlive()) {
      const filePath = await resolveSessionPath(id);
      if (!filePath) {
        return NextResponse.json({ error: "Session not found" }, { status: 404 });
      }
      ({ session } = await startRpcSession(id, filePath, undefined));
    }

    if (identityMode) {
      const identityError = submitIdentityError(id, body, session.sessionId);
      if (identityError) return identityError;
    }

    const result = await session.send(body);
    promptAccepted = body.type === "prompt";
    if (shouldInvalidateSessionList(body.type)) invalidateSessionListCache();
    if (isShadowSettingCommandResult(result)) {
      return NextResponse.json({ success: true, data: { enabled: result.enabled } });
    }
    const mode = getSubmitMode(body.type);
    if (mode) {
      console.info("[pi-web] 会话消息提交已接受", {
        requestId: typeof body.requestId === "string" ? body.requestId : undefined,
        clientSessionId: body.clientSessionId,
        routeSessionId: id,
        runtimeSessionId: session.sessionId,
        mode,
        ...submitFingerprint(body),
      });
      return NextResponse.json({ success: true, data: { accepted: true, mode, ...((result as { queued?: boolean } | null)?.queued ? { queued: true } : {}) } });
    }

    return NextResponse.json({ success: true, data: result });
  } catch (error) {
    if (error instanceof SessionFileConflictError) {
      return NextResponse.json(
        { ...sessionExternalWritePayload(error.message), accepted: false },
        { status: 409 },
      );
    }
    // Read by its fields: the wrapper that threw may come from another route's bundle.
    const missingCwd = missingCwdFromBody(error);
    const status = (error as { status?: number })?.status;
    return NextResponse.json({
      error: errorMessage(error),
      ...(missingCwd ? cwdMissingBody(missingCwd) : {}),
      ...((error as { code?: unknown } | null)?.code === EXTENSION_REPORTED_CODE ? { code: EXTENSION_REPORTED_CODE } : {}),
      // 提示形态的提交（含 steer / follow_up）没被接收时都要明确「没有发出」，客户端据此保留草稿。
      ...(commandType && getSubmitMode(commandType) && !promptAccepted
        ? { code: "prompt_rejected", accepted: false }
        : {}),
    }, { status: status === 404 ? status : 500 });
  }
}

// GET /api/agent/[id] - Get current agent state
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  try {
    // 菜单轮询只读取已存在的连接，不运行完整状态投影，也不重启已回收的会话。
    if (new URL(req.url).searchParams.get("view") === "mcp") {
      return NextResponse.json(readSessionMcpSnapshot(id, getRpcSession(id)), {
        headers: { "Cache-Control": "no-store" },
      });
    }
    // Status reads leave out the system prompt, most of the reply (agentStatusUrl()).
    const includeSystemPrompt = new URL(req.url).searchParams.get("systemPrompt") !== "0";
    const snapshot = await getRpcSessionSnapshot(id, { includeSystemPrompt });
    if (snapshot.state && !includeSystemPrompt) {
      const { systemPrompt: _omitted, ...state } = snapshot.state;
      return NextResponse.json({ ...snapshot, state });
    }
    return NextResponse.json(snapshot);
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
