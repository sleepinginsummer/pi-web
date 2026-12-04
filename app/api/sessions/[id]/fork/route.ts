import { NextResponse } from "next/server";
import { isAbsolute } from "path";
import { allowFileRoot } from "@/lib/file-access";
import { getRpcSession } from "@/lib/rpc-manager";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { sideChatNameFromText } from "@/lib/session-family";
import { createSideSession, forkSessionIntoCwd, SessionForkError, type ForkSourceContext } from "@/lib/session-fork";
import { forkPlanFor } from "@/lib/session-fork-truncate";
import {
  cacheSessionPath,
  invalidateSessionListCache,
  invalidateSessionPathCache,
  readLatestSessionEntryId,
  readSessionInfo,
  resolveSessionPath,
} from "@/lib/session-reader";
import type { SessionInfo } from "@/lib/types";
import { errorMessage } from "@/lib/errors";

export const dynamic = "force-dynamic";

// 侧聊（ADR 0007）：把会话当前分支复制成隐藏的新会话文件。文件级操作，不启动、不提示也不关闭
// AgentSession，运行中的来源会话不受影响。fork 的普通分叉走 AgentSessionWrapper 的 fork 命令，
// 这里只接受 side 请求。

const NO_STORE = { "Cache-Control": "no-store" };

function refusal(status: number, code: string, error: string) {
  return NextResponse.json({ error, code }, { status, headers: NO_STORE });
}

// POST /api/sessions/[id]/fork - body {}, { side: true, name? } for a side
// chat (`/side`, ADR 0007), or { cwd } for pi's Fork of a session whose folder
// is gone (pi 1.5.2): the whole file copied into a new session of `cwd`.
// Answers with the new session.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!isApiRequestAllowed(req)) return refusal(403, "request-denied", "Untrusted API request");
  if (!hasJsonContentType(req)) return refusal(415, "request-denied", "Content-Type must be application/json");
  const { id } = await params;

  try {
    const body = await req.json().catch(() => null) as { side?: unknown; name?: unknown; cwd?: unknown } | null;
    const side = body?.side === true;
    const hasTargetCwd = body !== null && typeof body === "object" && Object.hasOwn(body, "cwd");
    const targetCwd = typeof body?.cwd === "string" ? body.cwd.trim() : undefined;
    if (hasTargetCwd && (side || !targetCwd || !isAbsolute(targetCwd))) {
      return refusal(400, "cwd-invalid", "cwd must be an absolute path");
    }
    const sideName = typeof body?.name === "string" ? sideChatNameFromText(body.name) ?? undefined : undefined;
    const opened = getRpcSession(id);
    const sourcePath = (opened?.isAlive() ? opened.sessionFile : "") || await resolveSessionPath(id);
    if (!sourcePath) {
      invalidateSessionListCache();
      return refusal(404, "not_found", "Session not found");
    }
    if (targetCwd !== undefined) return await forkIntoCwd(id, sourcePath, targetCwd);
    if (!side) {
      return refusal(400, "side-required", "Only side chat or missing-cwd fork is supported");
    }

    // No await from here until the copy exists: pi appends finished entries
    // synchronously in this process, so the leaf read here and the file read
    // by createSideSession() see the same entries. The leaf is the one
    // GET /api/sessions/[id] shows: the open wrapper's, else the file's.
    const wrapper = getRpcSession(id);
    let liveLeafId = wrapper?.isAlive() ? wrapper.inner.sessionManager.getLeafId() : undefined;
    if (wrapper && liveLeafId !== undefined && !wrapper.isRunning()) {
      // Another pi process appended to the file of an idle wrapper: a page
      // load (GET ?force=1) would drop the wrapper and show the file instead.
      const diskLatest = readLatestSessionEntryId(wrapper.sessionFile);
      if (diskLatest && !wrapper.inner.sessionManager.getEntry(diskLatest)) liveLeafId = undefined;
    }
    // 存活会话的条目与截断点直接取自内存：超大会话只复制最后一次压缩之后的历史，
    // 也省掉 createSideSession() 再解析一遍源文件。
    let context: ForkSourceContext = {};
    if (wrapper?.isAlive() && typeof liveLeafId === "string") {
      const sessionManager = wrapper.inner.sessionManager;
      context = { entries: sessionManager.getEntries(), ...forkPlanFor(sessionManager.getBranch(liveLeafId)) };
    }
    const fork = createSideSession(sourcePath, liveLeafId, sideName, context);
    cacheSessionPath(fork.sessionId, fork.path);
    invalidateSessionListCache();

    const info = await readSessionInfo(fork.path);
    if (!info) throw new Error("The side chat could not be read");
    const session: SessionInfo = {
      ...info,
      parentSessionId: id,
      relation: { kind: "side", parentSessionId: id },
    };
    return NextResponse.json({ sessionId: fork.sessionId, session }, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof SessionForkError) {
      if (error.code === "not_found") {
        invalidateSessionPathCache(id);
        invalidateSessionListCache();
        return refusal(404, error.code, error.message);
      }
      if (error.code === "cwd-invalid") return refusal(400, error.code, error.message);
      return refusal(409, error.code, error.message);
    }
    return refusal(500, "failed", errorMessage(error));
  }
}

/**
 * pi's Fork into another folder (`forkSessionIntoCwd()`): the copy keeps the
 * source's name and history, so it needs no name of its own.
 */
async function forkIntoCwd(id: string, sourcePath: string, cwd: string) {
  const fork = forkSessionIntoCwd(sourcePath, cwd);
  cacheSessionPath(fork.sessionId, fork.path);
  invalidateSessionListCache();
  // The copy's folder is a project the file routes may serve, as a new
  // session's is (POST /api/agent/new).
  allowFileRoot(cwd);
  const info = await readSessionInfo(fork.path);
  if (!info) throw new Error("The forked session could not be read");
  const session: SessionInfo = { ...info, parentSessionId: id, relation: { kind: "fork", originSessionId: id } };
  return NextResponse.json({ sessionId: fork.sessionId, session }, { headers: NO_STORE });
}
