import { NextResponse } from "next/server";
import { buildSessionContext, openSessionManager, readSessionHeader, resolveSessionPath } from "@/lib/session-reader";
import { liveSessionBrowseVersion, readSessionBrowseSnapshot, sessionVersionEtag } from "@/lib/session-browse-snapshot";
import { computeSessionTotalActiveMs } from "@/lib/session-timing";
import { sinceCompactionThroughputFromEntries } from "@/lib/session-throughput";
import { getRpcSession } from "@/lib/rpc-manager";
import { getSessionContentIndex, readIndexedContextPage } from "@/lib/session-content-index";
import { sessionExternalWritePayload } from "@/lib/session-external-write";
import { attachTranscriptNotices, hasAnyNoticeEnabled, readSessionTranscriptNotices } from "@/lib/transcript-notices-server";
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
  const before = url.searchParams.get("before") ?? undefined;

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
    const ifNoneMatch = before ? null : req.headers.get("if-none-match");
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
    const live = liveRpc?.isAlive() ? await readSessionBrowseSnapshot(id) : null;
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
    if (!before && req.headers.get("if-none-match") === etag) {
      return new Response(null, {
        status: 304,
        headers: {
          ...baseHeaders,
          "Server-Timing": `resolve;dur=${resolveMs.toFixed(1)}, read;dur=${readMs.toFixed(1)}`,
        },
      });
    }

    const indexed = filePath
      ? await readIndexedContextPage(filePath, { leafId, before, tail }, indexedFile ?? undefined)
      : null;
    if (indexed) version = indexed.version;
    readMs = live?.readMs ?? performance.now() - readStartedAt;

    const activeLeafId = leafId ?? live?.leafId ?? indexed!.leafId;
    const contextStartedAt = performance.now();
    // `before` is the oldest entry already on the client; fetch its ancestors
    // only (excludeLeaf) so prepending the page does not duplicate `before`.
    const entries = live?.entries ?? indexed!.entries;
    const contextLeafId = live ? before ?? activeLeafId : entries.at(-1)?.id ?? null;
    let context = buildSessionContext(entries, contextLeafId, {
      deferThinking,
      deferToolResultImages,
      tail,
      excludeLeaf: Boolean(before && live),
      fullHistory: Boolean(before),
      sessionId: id,
      ...(indexed ? { effectiveSettings: indexed.settings } : {}),
    });
    // 索引路径只读到当前页，页内向上数不到更早的轮次；改用索引的完整祖先链（#791）。
    if (indexed && context.hasMore && context.oldestEntryId) context.turnsBefore = indexed.turnsBefore(context.oldestEntryId);
    // pi 的 showCacheMissNotices（默认关闭）开启时才附带缓存/费用通知（#1265）。它们要对比整条分支上的
    // 前后用量，索引路径只读了当前页，所以此时额外读取完整会话；关闭时索引路径不受影响。
    const noticesCwd = live ? liveRpc!.cwd : (filePath ? readSessionHeader(filePath)?.cwd ?? "" : "");
    if (noticesCwd && hasAnyNoticeEnabled(noticesCwd)) {
      const fullEntries = live?.entries ?? openSessionManager(filePath!).getEntries();
      context = attachTranscriptNotices(context, readSessionTranscriptNotices({
        entries: fullEntries as unknown as SessionEntry[],
        cwd: noticesCwd,
        leafId: activeLeafId,
        models: liveRpc?.inner.modelRuntime,
      }));
    }
    const contextMs = performance.now() - contextStartedAt;
    const payload = JSON.stringify({
      context,
      leafId: activeLeafId,
      // 翻旧页只扩展窗口，不更新累计值，也不必再遍历存活会话。
      stats: before ? undefined : live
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
