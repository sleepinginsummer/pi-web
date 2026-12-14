import { NextResponse } from "next/server";
import { jsonResponse } from "@/lib/json-response";
import {
  attachSessionProjectInfo,
  getSessionListVersion,
  listAllSessions,
  listSessionSummaries,
  mergeSessionLists,
  readSessionInfo,
  resolveSessionPath,
} from "@/lib/session-reader";
import {
  getAwaitingInputRpcSessionIds,
  getCompletionNotificationSuppressedRpcSessionIds,
  getRpcSessionInfos,
  getRunningRpcSessionIds,
  withSubagentDisplayStatus,
} from "@/lib/rpc-manager";
import type { SessionInfo } from "@/lib/types";
import { startServerPerf } from "@/lib/perf";

export const dynamic = "force-dynamic";

interface DirectoryRevision {
  version: number;
  sessions: SessionInfo[];
  /** 兼容热更新前的记录；同一版本的指纹只计算一次。 */
  fingerprints?: string[];
}

declare global {
  var __piSessionDirectoryRevisions: DirectoryRevision[] | undefined;
  var __piSessionDirectoryVersion: number | undefined;
}

function sessionFingerprint(session: SessionInfo | undefined): string {
  return JSON.stringify(session);
}

function publishDirectoryRevision(sessions: SessionInfo[]): DirectoryRevision {
  const revisions = globalThis.__piSessionDirectoryRevisions ??= [];
  const latest = revisions.at(-1);
  const fingerprints = sessions.map(sessionFingerprint);
  const unchanged = latest
    && latest.sessions.length === sessions.length
    && latest.sessions.every((session, index) => (latest.fingerprints?.[index] ?? sessionFingerprint(session)) === fingerprints[index]);
  if (unchanged) return latest;
  // 旧标签页可能跨过服务重启。若每次从 1 开始，旧 since 会恰好命中新进程
  // 的同号快照，客户端就收不到停机前后移除或新增的会话。
  const version = Math.max(Date.now(), (globalThis.__piSessionDirectoryVersion ?? 0) + 1);
  const revision = { version, sessions, fingerprints };
  globalThis.__piSessionDirectoryVersion = revision.version;
  revisions.push(revision);
  if (revisions.length > 4) revisions.splice(0, revisions.length - 4);
  return revision;
}

export async function GET(req: Request) {
  const perf = startServerPerf("GET /api/sessions");
  try {
    const searchParams = new URL(req.url).searchParams;
    const force = searchParams.get("force") === "1";
    // 跳转只需要一个完整目录行，不扫描所有会话，也不发布残缺的列表版本。
    const id = searchParams.get("id");
    if (id !== null) {
      const filePath = await resolveSessionPath(id);
      const persisted = filePath ? await readSessionInfo(filePath) : null;
      const runtime = await attachSessionProjectInfo(getRpcSessionInfos().filter((session) => session.id === id));
      const sessions = withSubagentDisplayStatus(mergeSessionLists(persisted ? [persisted] : [], runtime));
      return jsonResponse(req, { sessions }, { headers: { "Cache-Control": "no-store" } });
    }
    // `summary=1` serves header/stat metadata so the sidebar can paint without
    // waiting for every session transcript to be parsed.
    const summary = searchParams.get("summary") === "1";
    perf?.span("start");
    const persistedSessionsPromise = summary
      ? listSessionSummaries()
      : listAllSessions({ force });
    // Capture before awaiting: mutations during the scan still require a later refresh.
    const sessionListVersion = getSessionListVersion();
    const [persistedSessions, runtimeSessions] = await Promise.all([
      persistedSessionsPromise,
      attachSessionProjectInfo(getRpcSessionInfos()),
    ]);
    perf?.span("scan+projects");
    const sessions = withSubagentDisplayStatus(mergeSessionLists(persistedSessions, runtimeSessions));
    const revision = publishDirectoryRevision(sessions);
    const rawSince = searchParams.get("since");
    const since = rawSince === null ? null : Number(rawSince);
    const previous = Number.isSafeInteger(since)
      ? globalThis.__piSessionDirectoryRevisions?.find((candidate) => candidate.version === since)
      : undefined;
    const basePayload = {
      sessionDirectoryVersion: revision.version,
      sessionListVersion,
      runningSessionIds: getRunningRpcSessionIds(),
      awaitingInputSessionIds: getAwaitingInputRpcSessionIds(),
      completionNotificationSuppressedSessionIds: getCompletionNotificationSuppressedRpcSessionIds(),
    };
    // 摘要与完整列表不能共享增量版本：同一个 id 的摘要会被完整详情补齐。
    if (previous && !summary) {
      const previousById = new Map(previous.sessions.map((session, index) => [session.id, previous.fingerprints?.[index] ?? sessionFingerprint(session)]));
      const currentById = new Map(sessions.map((session) => [session.id, session]));
      const upserts = sessions.filter((session, index) => previousById.get(session.id) !== (revision.fingerprints?.[index] ?? sessionFingerprint(session)));
      const removed = previous.sessions.filter((session) => !currentById.has(session.id)).map((session) => session.id);
      const response = jsonResponse(req, { upserts, removed, ...basePayload }, { headers: { "Cache-Control": "no-store" } });
      return perf?.attach(response) ?? response;
    }
    const response = jsonResponse(req, { sessions, ...basePayload }, { headers: { "Cache-Control": "no-store" } });
    return perf?.attach(response) ?? response;
  } catch (error) {
    return NextResponse.json(
      { error: String(error) },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
