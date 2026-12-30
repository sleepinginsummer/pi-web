import { NextResponse } from "next/server";
import { buildSessionContext, countsTowardTail, getSessionSettings, readSessionHeader, resolveSessionPath } from "@/lib/session-reader";
import { historyBranchMap, historyPageStart, historyTail, historyWindowAround } from "@/lib/session-page-budget";
import { countTurnsBefore, turnAnchorShape } from "@/lib/session-turns";
import { liveSessionBrowseVersion, readSessionBrowseSnapshot, sessionVersionEtag } from "@/lib/session-browse-snapshot";
import { computeSessionTotalActiveMs } from "@/lib/session-timing";
import { sinceCompactionThroughputFromEntries } from "@/lib/session-throughput";
import { getRpcSession } from "@/lib/rpc-manager";
import { getSessionContentIndex, readIndexedContextPage, readIndexedTranscriptNotices } from "@/lib/session-content-index";
import { sessionExternalWritePayload } from "@/lib/session-external-write";
import { attachTranscriptNotices, readSessionTranscriptNotices } from "@/lib/transcript-notices-server";
import type { SessionEntry } from "@/lib/types";
import { readSessionShadowMindEnabled } from "@/lib/shadow-session-protocol";
import { computeSessionStats } from "@/lib/session-stats";
import { sideOwnEntries } from "@/lib/side-session";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const url = new URL(req.url);
  const leafId = url.searchParams.get("leafId") ?? undefined;
  const deferThinking = url.searchParams.has("deferThinking");
  const deferToolResultImages = url.searchParams.has("deferMedia");
  // `tail` 按可见消息计数，同时限制原始记录数；`before` 不重复边界记录。
  const rawTail = Number(url.searchParams.get("tail"));
  const tail = Number.isFinite(rawTail) && rawTail > 0 ? Math.min(rawTail, 1000) : 50;
  const before = url.searchParams.get("before") || undefined;
  const through = url.searchParams.get("through") || undefined;

  try {
    const requestStartedAt = performance.now();
    const liveRpc = getRpcSession(id);
    // 浏览与发送使用同一新鲜度边界；运行中的 wrapper 不允许被淘汰。
    if (liveRpc?.isAlive() && liveRpc.diskFreshness() !== "current") {
      if (liveRpc.isRunning() || !liveRpc.evictIfDiskAhead()) {
        // 客户端按可恢复冲突处理：重试一次并保留已有消息，不做整窗替换。
        return NextResponse.json(
          sessionExternalWritePayload("会话文件正在被外部修改，请等待写入完成后刷新"),
          { status: 409 },
        );
      }
    }
    // 304 前置判断：存活会话只要版本没变就直接回，不必先建整棵树。
    const ifNoneMatch = before || through ? null : req.headers.get("if-none-match");
    if (ifNoneMatch) {
      const liveVersion = liveSessionBrowseVersion(id);
      if (liveVersion) {
        const etag = sessionVersionEtag(liveVersion);
        if (ifNoneMatch === etag) {
          return new Response(null, {
            status: 304,
            headers: {
              "Cache-Control": "no-store",
              ETag: etag,
              "X-Session-Cache": "live",
              "X-Session-Version": liveVersion,
              "Server-Timing": `resolve;dur=${(performance.now() - requestStartedAt).toFixed(1)}, read;dur=0`,
            },
          });
        }
      }
    }
    // 定位只需要已有记录及叶子，不构造整棵浏览树，也不重新打开会话文件。
    const targetManager = (through || before) && liveRpc?.isAlive() ? liveRpc.inner.sessionManager : null;
    const live = targetManager ? {
      entries: targetManager.getEntries() as unknown as SessionEntry[],
      leafId: targetManager.getLeafId(),
      version: liveSessionBrowseVersion(id)!,
      cacheStatus: "live", resolveMs: 0, readMs: performance.now() - requestStartedAt,
    } : liveRpc?.isAlive() ? await readSessionBrowseSnapshot(id) : null;
    const filePath = live ? null : await resolveSessionPath(id);
    if (!live && !filePath) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    const readStartedAt = performance.now();
    // 同一请求里只取一次内容索引，ETag 304 校验和后续尾页读取共用，避免重复 stat。
    const indexedFile = filePath ? await getSessionContentIndex(filePath) : null;
    let version = live?.version ?? indexedFile!.version;
    const cacheStatus = live?.cacheStatus ?? "index";
    const resolveMs = live?.resolveMs ?? readStartedAt - requestStartedAt;
    let readMs = live?.readMs ?? performance.now() - readStartedAt;
    const etag = sessionVersionEtag(version);
    const baseHeaders = {
      "Cache-Control": "no-store",
      ETag: etag,
      "X-Session-Cache": cacheStatus,
      "X-Session-Version": version,
    };
    if (ifNoneMatch === etag) {
      return new Response(null, {
        status: 304,
        headers: {
          ...baseHeaders,
          "Server-Timing": `resolve;dur=${resolveMs.toFixed(1)}, read;dur=${readMs.toFixed(1)}`,
        },
      });
    }

    const indexed = filePath
      ? await readIndexedContextPage(filePath, { leafId, before, tail, through }, indexedFile ?? undefined)
      : null;
    if (indexed) version = indexed.version;
    readMs = live?.readMs ?? performance.now() - readStartedAt;

    const activeLeafId = leafId ?? (live ? live.leafId : indexed!.leafId);
    const contextStartedAt = performance.now();
    const liveById = live && (through || before) ? historyBranchMap(live.entries, activeLeafId) : null;
    const start = liveById ? historyPageStart(liveById, activeLeafId, before) : undefined;
    const window = !liveById ? undefined : through
      ? historyWindowAround(liveById, start?.id ?? null, through, tail, countsTowardTail)
      : { entries: historyTail(liveById, start, tail, countsTowardTail), newerEntryId: undefined };
    if (indexed?.targetMissing || window === null) {
      return NextResponse.json({ context: null, leafId: activeLeafId, version }, { headers: baseHeaders });
    }
    const entries = window?.entries ?? live?.entries ?? indexed!.entries;
    const contextLeafId = live && !window ? activeLeafId : entries.at(-1)?.id ?? null;
    let context = buildSessionContext(entries, contextLeafId, {
      deferThinking,
      deferToolResultImages,
      tail: through ? Math.max(1, entries.length) : tail,
      fullHistory: Boolean(before || through),
      sessionId: id,
      ...(indexed ? { effectiveSettings: indexed.settings } : live && window ? { effectiveSettings: getSessionSettings(live.entries, before && start ? before : activeLeafId) } : {}),
    });
    if (window && liveById && context.hasMore) context.turnsBefore = countTurnsBefore(liveById, window.entries, turnAnchorShape);
    // 索引路径只读到当前页，页内向上数不到更早的轮次；改用索引的完整祖先链（#791）。
    if (indexed && context.hasMore && context.oldestEntryId) context.turnsBefore = indexed.turnsBefore(context.oldestEntryId);
    const notices = live
      ? readSessionTranscriptNotices({ entries: live.entries, cwd: liveRpc!.cwd, leafId: activeLeafId, models: liveRpc?.inner.modelRuntime })
      : readIndexedTranscriptNotices(indexedFile!, readSessionHeader(filePath!)?.cwd ?? "", activeLeafId);
    context = attachTranscriptNotices(context, notices);
    const contextMs = performance.now() - contextStartedAt;
    const payload = JSON.stringify({
      context,
      leafId: activeLeafId,
      // 翻旧页只扩展窗口，不更新累计值，也不必再遍历存活会话。
      stats: before || through ? undefined : live
        ? computeSessionStats(sideOwnEntries(live.entries as unknown as SessionEntry[]))
        : indexed!.stats,
      totalActiveMs: live ? computeSessionTotalActiveMs(live.entries) : indexed!.totalActiveMs,
      // 平均吐字速度按整条活动分支算，与这一页取多少条无关：翻页改不了它。
      throughput: live
        ? sinceCompactionThroughputFromEntries(live.entries, activeLeafId)
        : indexed!.throughput,
      shadowMindEnabled: live ? readSessionShadowMindEnabled(live.entries) : indexed!.shadowMindEnabled,
      version,
      tail,
      newerEntryId: window?.newerEntryId ?? indexed?.newerEntryId,
      before: before ?? null,
    });

    return new Response(payload, {
      headers: {
        ...baseHeaders,
        ETag: sessionVersionEtag(version),
        "X-Session-Version": version,
        "Content-Type": "application/json; charset=utf-8",
        "Server-Timing": [
          `resolve;dur=${resolveMs.toFixed(1)}`,
          `read;dur=${readMs.toFixed(1)}`,
          `context;dur=${contextMs.toFixed(1)}`,
          `total;dur=${(performance.now() - requestStartedAt).toFixed(1)}`,
        ].join(", "),
        "X-Response-Bytes": String(Buffer.byteLength(payload)),
      },
    });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
