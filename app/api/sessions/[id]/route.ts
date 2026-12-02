import { NextResponse } from "next/server";
import { existsSync, statSync } from "fs";
import {
  attachSessionProjectInfo,
  openSessionManager,
  resolveSessionPath,
  resolveSessionIdByPath,
  invalidateSessionListCache,
  invalidateSessionManagerCache,
  buildSessionContext,
  readSessionHeader,
} from "@/lib/session-reader";
import { getLiveRpcSession, renameRpcSession, subagentDisplayStatus } from "@/lib/rpc-manager";
import { projectTreeForResponse, toSummaryTree } from "@/lib/project-tree";
import { computeSessionTotalActiveMs } from "@/lib/session-timing";
import { computeSessionStats } from "@/lib/session-stats";
import { startServerPerf } from "@/lib/perf";
import { computeSessionRevision } from "@/lib/session-revision";
import type { SessionEntry } from "@/lib/types";
import { readSubagentRun, readSubagentSessionResources } from "@/lib/subagents";
import { readSideRelation, sideOwnEntries } from "@/lib/side-session";
import { readSessionToolSelection } from "@/lib/session-tool-selection";
import { jsonResponse } from "@/lib/json-response";
import { attachTranscriptNotices, hasAnyNoticeEnabled, readSessionTranscriptNotices } from "@/lib/transcript-notices-server";
import { readIndexedSessionFullView } from "@/lib/session-content-index";
import { sessionExternalWritePayload } from "@/lib/session-external-write";
import { writeSessionInfoThroughLiveSession } from "@/lib/session-info-writer";
import { deleteOrArchiveSession } from "@/lib/session-delete";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const perf = startServerPerf("GET /api/sessions/[id]");
  try {
    perf?.span("resolve");
    const searchParams = new URL(req.url).searchParams;
    const force = searchParams.get("force") === "1";

    // 完整详情路由仅在显式 force 时检查；首屏 /context、/details 和命令入口
    // 会分别校验文件新鲜度。运行中或写入不完整时不能返回旧 leaf。
    let liveWrapper = getLiveRpcSession(id);
    let wrapperRebuilt = false;
    if (force && liveWrapper && liveWrapper.diskFreshness() !== "current") {
      if (liveWrapper.isRunning() || !liveWrapper.evictIfDiskAhead()) {
        return NextResponse.json(
          sessionExternalWritePayload("会话文件正在被外部修改，请等待写入完成后刷新"),
          { status: 409 },
        );
      }
      wrapperRebuilt = true;
      liveWrapper = undefined;
    }
    const liveRpc = liveWrapper;
    const resolvedPath = liveRpc ? null : await resolveSessionPath(id);
    if (!liveRpc && !resolvedPath) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    const deferThinking = searchParams.has("deferThinking");
    const deferToolResultImages = searchParams.has("deferMedia");
    const rawTail = Number(searchParams.get("tail"));
    const tail = Number.isFinite(rawTail) && rawTail > 0 ? Math.min(rawTail, 1000) : 50;
    const summaryTree = searchParams.get("tree") === "summary";

    const liveSm = liveRpc?.inner.sessionManager;
    const indexed = liveSm ? null : await readIndexedSessionFullView(resolvedPath!, { tail });
    perf?.span("open");

    const filePath = liveRpc?.sessionFile || liveSm?.getSessionFile() || resolvedPath || "";
    const header = liveSm ? liveSm.getHeader() : readSessionHeader(resolvedPath!);
    const leafId = liveSm ? liveSm.getLeafId() : indexed!.leafId;
    const projectedTree = liveSm ? projectTreeForResponse(liveSm.getTree()) : indexed!.tree;
    const tree = summaryTree ? toSummaryTree(projectedTree) : projectedTree;
    perf?.span("tree");

    const liveEntries = liveSm ? liveSm.getEntries() : null;
    const noticesCwd = header?.cwd ?? "";
    // 仅在开启 showCacheMissNotices（默认关闭）时才按需全量读取计算缓存/费用通知；
    // 关闭时非存活会话全程走内容索引，避免大文件全量解析。
    const transcriptNotices = noticesCwd && hasAnyNoticeEnabled(noticesCwd)
      ? readSessionTranscriptNotices({
          entries: (liveEntries ?? openSessionManager(resolvedPath!).getEntries()) as unknown as SessionEntry[],
          cwd: noticesCwd,
          leafId,
          models: liveRpc?.inner.modelRuntime,
        })
      : undefined;

    const contextEntries = (liveEntries ?? indexed!.entries) as unknown as SessionEntry[];
    const contextLeafId = liveSm ? leafId : contextEntries.at(-1)?.id ?? null;
    const context = attachTranscriptNotices(buildSessionContext(contextEntries, contextLeafId, {
      deferThinking,
      deferToolResultImages,
      tail,
      sessionId: id, // local: lazy URLs for historical tool-result images
      ...(indexed ? { effectiveSettings: indexed.settings } : {}),
    }), transcriptNotices);
    // 索引路径只读到尾页，页内向上数不到更早的轮次；改用索引的完整祖先链（#791）。
    if (indexed && context.hasMore && context.oldestEntryId) context.turnsBefore = indexed.turnsBefore(context.oldestEntryId);
    perf?.span("context");

    const ownLiveEntries = liveEntries ? sideOwnEntries(liveEntries as unknown as SessionEntry[]) : null;
    const totalActiveMs = ownLiveEntries ? computeSessionTotalActiveMs(ownLiveEntries) : indexed!.totalActiveMs;
    // Cumulative usage over ALL entries, including history compacted away —
    // the same aggregation the SDK's getSessionStats() uses. Lets the client
    // keep monotonic token/cost counters across compaction and page reloads.
    const stats = ownLiveEntries ? computeSessionStats(ownLiveEntries) : indexed!.stats;
    perf?.span("stats");

    // Opaque freshness token for the session view cache. Derived from the
    // disk fingerprint and the actual read source; null tells the client the
    // snapshot is unstable and must not be cached as fresh.
    const entryCount = liveEntries ? liveEntries.length : indexed!.entryCount;
    const latestEntryId = liveEntries
      ? (typeof (liveEntries[liveEntries.length - 1] as { id?: string } | undefined)?.id === "string"
          ? (liveEntries[liveEntries.length - 1] as { id: string }).id
          : null)
      : indexed!.latestEntryId;
    const snapshotRevision = computeSessionRevision({
      filePath,
      // The notices switch changes the messages without touching the file.
      sourceId: `${liveRpc ? `runtime:${String(liveRpc.inner.sessionId)}` : "disk"}${transcriptNotices ? "+notices" : ""}`,
      entryCount,
      latestEntryId,
      leafId: leafId ?? null,
    });
    const sessionName = liveSm ? liveSm.getSessionName() : indexed!.sessionName;
    let firstMessage = "(no messages)";
    if (liveEntries) {
      const firstUserEntry = liveEntries.find((entry) => entry.type === "message" && entry.message.role === "user");
      const firstUserMessage = firstUserEntry?.type === "message" ? firstUserEntry.message : undefined;
      if (firstUserMessage) {
        const c = (firstUserMessage as { content: unknown }).content;
        firstMessage = (typeof c === "string" ? c : (Array.isArray(c) ? (c.find((b: { type: string }) => b.type === "text") as { text: string } | undefined)?.text ?? "" : "")) || "(no messages)";
      }
    } else if (indexed!.firstUserMessage) {
      firstMessage = indexed!.firstUserMessage;
    }

    let modified = header?.timestamp ?? new Date().toISOString();
    try { modified = statSync(filePath).mtime.toISOString(); } catch { /* use header timestamp */ }
    const parentSessionId = header?.parentSession
      ? await resolveSessionIdByPath(header.parentSession)
      : undefined;
    const metaEntries = (liveEntries ?? indexed!.metaEntries) as unknown as SessionEntry[];
    const subagent = header
      ? readSubagentRun(metaEntries, header.id, filePath)
      : null;
    const side = !subagent && header ? readSideRelation(metaEntries) : null;
    const toolNames = readSubagentSessionResources(metaEntries)?.tools
      ?? readSessionToolSelection(metaEntries);
    const info = header ? (await attachSessionProjectInfo([{
      path: filePath,
      id: header.id,
      cwd: header.cwd ?? "",
      name: sessionName,
      created: header.timestamp,
      modified,
      messageCount: stats.totalMessages,
      firstMessage,
      parentSessionId,
      ...(subagent
        ? { relation: { kind: "subagent" as const, parentSessionId: subagent.parentSessionId, profile: subagent.profile, description: subagent.description, status: subagentDisplayStatus(header.id, subagent.status) } }
        : side
          ? { relation: { kind: "side" as const, ...side } }
          : header.parentSession
            ? { relation: { kind: "fork" as const, ...(parentSessionId ? { originSessionId: parentSessionId } : {}) } }
            : {}),
      transient: !filePath || !existsSync(filePath),
    }]))[0] : null;

    return perf?.attach(NextResponse.json(
      {
        sessionId: id,
        filePath,
        info,
        leafId,
        tree,
        ...(summaryTree ? { treeFormat: "summary" as const } : {}),
        snapshotRevision,
        context,
        stats,
        totalActiveMs,
        ...(toolNames !== undefined ? { toolNames } : {}),
        ...(wrapperRebuilt ? { wrapperRebuilt: true } : {}),
      },
    )) ?? NextResponse.json(
      {
        sessionId: id,
        filePath,
        info,
        leafId,
        tree,
        ...(summaryTree ? { treeFormat: "summary" as const } : {}),
        snapshotRevision,
        context,
        stats,
        totalActiveMs,
        ...(toolNames !== undefined ? { toolNames } : {}),
        ...(wrapperRebuilt ? { wrapperRebuilt: true } : {}),
      },
    );
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

// PATCH /api/sessions/[id]  body: { name: string }
export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const { name } = await req.json() as { name?: string };
    if (typeof name !== "string") {
      return NextResponse.json({ error: "name is required" }, { status: 400 });
    }
    const filePath = await resolveSessionPath(id);
    const trimmed = name.trim();
    // 等待正在启动或关闭的 wrapper 落定后再写。显式重命名总是生效：存活 wrapper 且内存与磁盘
    // 一致时用它的 SessionManager 追加，保证内存 entries 与文件同步；没有 wrapper 或它已经落后于
    // 磁盘时退回文件级写入（落后的 wrapper 会在下一次读取时被淘汰重建）。
    const renamed = await renameRpcSession(id, trimmed, () => {
      if (!filePath) return false;
      if (writeSessionInfoThroughLiveSession(filePath, trimmed, { sessionId: id }) !== "written") {
        openSessionManager(filePath, { mutable: true }).appendSessionInfo(trimmed);
      }
      invalidateSessionManagerCache(filePath);
      invalidateSessionListCache();
      return true;
    });
    if (!renamed) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

// DELETE /api/sessions/[id]
export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  // 默认归档（移入回收站，可恢复）；mode=permanent 直接删除文件，不经过回收站。
  const mode = new URL(req.url).searchParams.get("mode") ?? "archive";
  if (mode !== "archive" && mode !== "permanent") {
    return NextResponse.json({ error: `Unknown delete mode: ${mode}` }, { status: 400 });
  }
  try {
    const result = await deleteOrArchiveSession(id, mode);
    if (!result.found) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
