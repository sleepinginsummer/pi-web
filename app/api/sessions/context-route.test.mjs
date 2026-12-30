// Static + behavior coverage for the context pagination API (the #555 transfer fix):
// ?tail bounds the returned chain, ?before rewinds the walk and excludes its own
// boundary so prepending the page never duplicates it. Data behavior is covered
// end-to-end in lib/session-reader.pagination.test.mjs; here we assert the route wires
// the params through to the shared history page reader.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const routeSrc = await readFileSync(new URL("./[id]/context/route.ts", import.meta.url), "utf8");
const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { buildSessionContext } = await jiti.import("@/lib/session-reader");

test("context route parses ?tail and ?before, excluding the boundary on paging", () => {
  assert.match(routeSrc, /const tail = Number\.isFinite\(rawTail\) && rawTail > 0 \? Math\.min\(rawTail, 1000\) : 50/);
  assert.match(routeSrc, /const before = url\.searchParams\.get\("before"\)/);
  assert.match(routeSrc, /readIndexedContextPage\(filePath, \{ leafId, before, tail, through \}, indexedFile \?\? undefined\)/);
  assert.doesNotMatch(routeSrc, /readIndexedSessionDetails\(/);
  assert.match(routeSrc, /const activeLeafId = leafId \?\? \(live \? live\.leafId : indexed!\.leafId\)/);
  assert.match(routeSrc, /buildSessionContext\(entries, contextLeafId, \{/);
  assert.match(routeSrc, /historyPageStart\(liveById, activeLeafId, before\)/);
  assert.match(routeSrc, /leafId: activeLeafId/);
  assert.match(routeSrc, /"Server-Timing"/);
  assert.match(routeSrc, /"X-Session-Version": version/);
});

test("through returns the same bounded target window from disk and a live session, respecting branches and freshness", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-target-context-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  const registry = globalThis.__piSessions;
  process.env.PI_CODING_AGENT_DIR = root;
  const id = "history-target-test";
  const { cacheSessionPath, invalidateSessionPathCache } = await jiti.import("@/lib/session-reader");
  t.after(async () => {
    invalidateSessionPathCache(id);
    globalThis.__piSessions = registry;
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  const { GET } = await jiti.import("./[id]/context/route.ts");
  const timestamp = "2026-01-01T00:00:00Z";
  const entries = Array.from({ length: 3000 }, (_, i) => ({ type: "message", id: `e${i}`, parentId: i ? `e${i - 1}` : null,
    timestamp, message: { role: "user", timestamp: i, content: `message ${i}` } }));
  entries.splice(30, 0, { ...entries[29], id: "sibling" });
  const file = join(root, "session.jsonl");
  await writeFile(file, [{ type: "session", version: 3, id, cwd: root, timestamp }, ...entries].map((row) => JSON.stringify(row)).join("\n") + "\n");
  cacheSessionPath(id, file);
  const read = (through, etag = "") => GET(new Request(`http://localhost/api/sessions/${id}/context?through=${through}&tail=5`, { headers: { "if-none-match": etag } }), { params: Promise.resolve({ id }) });
  const wrapper = { isAlive: () => true, diskFreshness: () => "current", cwd: root,
    inner: { sessionManager: { getEntries: () => entries, getLeafId: () => "e2999", getTree: () => assert.fail("jump built a tree") } } };
  for (const live of [false, true]) {
    globalThis.__piSessions = new Map(live ? [[id, wrapper]] : []);
    const response = await read("e12");
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body.error));
    assert.deepEqual(body.context.entryIds, ["e10", "e11", "e12", "e13", "e14"]);
    assert.equal(body.context.turnsBefore, 10);
    assert.equal(body.newerEntryId, "e15");
    assert.equal(body.leafId, "e2999");
    assert.equal((await (await read("sibling", response.headers.get("etag"))).json()).context, null);
    for (const through of ["e29", "e1"]) {
      const foreign = await (await read(`${through}&leafId=sibling&before=e31`)).json();
      assert.equal(foreign.leafId, "sibling");
      assert.equal(foreign.context, null);
    }
    const ordinary = async (before) => (await GET(new Request(`http://localhost/api/sessions/${id}/context?leafId=sibling&before=${before}&tail=2`), { params: Promise.resolve({ id }) })).json();
    assert.deepEqual((await ordinary("e31")).context.entryIds, []);
    assert.deepEqual((await ordinary("sibling")).context.entryIds, ["e27", "e28"]);
    const older = await (await read("e27&leafId=sibling&before=e28")).json();
    assert.deepEqual(older.context.entryIds, ["e23", "e24", "e25", "e26", "e27"]);
    assert.equal((await (await read("e28&leafId=sibling&before=e28")).json()).context, null);
  }
  wrapper.diskFreshness = () => "changed";
  wrapper.isRunning = () => true;
  assert.equal((await read("e12")).status, 409);
});

test("context pages stop at the same cycle edge on disk and live, including target windows", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-cycle-context-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  const registry = globalThis.__piSessions;
  process.env.PI_CODING_AGENT_DIR = root;
  const id = "history-cycle-test";
  const { cacheSessionPath, invalidateSessionPathCache } = await jiti.import("@/lib/session-reader");
  t.after(async () => {
    invalidateSessionPathCache(id);
    globalThis.__piSessions = registry;
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  const { GET } = await jiti.import("./[id]/context/route.ts");
  const timestamp = new Date(0).toISOString();
  const entries = ["a", "b", "c", "d"].map((id, i) => ({ id, parentId: "cabc"[i], type: "message",
    timestamp, message: { role: "user", content: id, timestamp: i } }));
  const file = join(root, "session.jsonl");
  await writeFile(file, [{ type: "session", version: 3, id, cwd: root, timestamp }, ...entries].map((row) => JSON.stringify(row)).join("\n") + "\n");
  cacheSessionPath(id, file);
  const wrapper = { isAlive: () => true, diskFreshness: () => "current", cwd: root, sessionFile: file,
    inner: { sessionManager: { getEntries: () => entries, getLeafId: () => "d", getTree: () => [] } } };
  const read = async (query) => {
    const response = await GET(new Request(`http://localhost/api/sessions/${id}/context?${query}`), { params: Promise.resolve({ id }) });
    assert.equal(response.status, 200);
    return response.json();
  };
  for (const live of [false, true]) {
    globalThis.__piSessions = new Map(live ? [[id, wrapper]] : []);
    for (const [leafId, path] of [["d", "abcd"], ["b", "cab"]]) {
      for (const tail of [1, 2, 4]) {
        let before = "";
        for (let end = path.length; end > 0; end -= tail) {
          const { context } = await read(`leafId=${leafId}&tail=${tail}${before}`);
          const start = Math.max(0, end - tail);
          assert.deepEqual(context.entryIds, [...path.slice(start, end)]);
          assert.equal(context.hasMore, start > 0);
          assert.equal(context.turnsBefore, start);
          before = `&before=${context.oldestEntryId}`;
        }
        assert.deepEqual((await read(`leafId=${leafId}&tail=${tail}${before}`)).context.entryIds, []);
      }
    }
    assert.equal((await read("before=b&through=c")).context, null);
    const hit = await read("through=a&tail=2");
    assert.deepEqual(hit.context.entryIds, ["a", "b"]);
    assert.equal(hit.context.hasMore, false);
    assert.equal(hit.newerEntryId, "c");
    assert.equal(entries[0].parentId, "c");
  }
});

test("存活会话的 304 判断发生在建树之前", () => {
  // 建树是这份快照里最贵的一步（每条记录一个节点）：版本没变就别建。
  const probeIndex = routeSrc.indexOf("liveSessionBrowseVersion(id)");
  const snapshotIndex = routeSrc.indexOf("await readSessionBrowseSnapshot(id)");
  assert.ok(probeIndex > 0, "先探版本");
  assert.ok(snapshotIndex > probeIndex, "304 之后才建快照");
  assert.match(routeSrc, /if \(ifNoneMatch === etag\) \{/);
  // 带 before 的分页请求不参与 304（要拿到下一页，不是复用上一页）。
  assert.match(routeSrc, /const ifNoneMatch = before \|\| through \? null : req\.headers\.get\("if-none-match"\);/);
});

test("context route: ?before pages upward without duplicating the boundary", () => {
  const entries = [];
  for (let i = 0; i < 100; i++) {
    entries.push({ id: `e${i}`, parentId: i === 0 ? null : `e${i - 1}`, type: "message", timestamp: new Date(1000 + i * 1000).toISOString(), message: { role: "user", content: `m${i}` } });
  }
  const page1 = buildSessionContext(entries, "e99", { tail: 5 }).entryIds;
  assert.deepEqual(page1, ["e95", "e96", "e97", "e98", "e99"]);
  const oldest = page1[0]; // e95
  const page2 = buildSessionContext(entries, oldest, { tail: 5, excludeLeaf: true }).entryIds;
  assert.equal(page2[page2.length - 1], "e94");
  assert.ok(!page2.includes(oldest), "boundary `before` must not be duplicated");
  assert.ok(page1.every((id) => !page2.includes(id)), "adjacent pages share no entry");
});

test("context route data reports when pagination reaches the root", () => {
  const entries = [
    { id: "e0", parentId: null, type: "message", timestamp: new Date(1000).toISOString(), message: { role: "user", content: "root" } },
  ];
  const page = buildSessionContext(entries, "e0", { tail: 50, excludeLeaf: true });
  assert.deepEqual(page.entryIds, []);
  assert.equal(page.hasMore, false);
});

test("分支尾页保留未投影成聊天的改名记录，并排除旁支", () => {
  const timestamp = new Date(1000).toISOString();
  const entries = [
    { id: "user", parentId: null, type: "message", timestamp, message: { role: "user", content: "问题" } },
    { id: "rename", parentId: "user", type: "session_info", timestamp, name: "新名称" },
    { id: "other", parentId: "user", type: "session_info", timestamp, name: "旁支" },
    { id: "answer", parentId: "rename", type: "message", timestamp, message: { role: "assistant", content: "答复" } },
  ];
  const page = buildSessionContext(entries, "answer", { tail: 10 });
  assert.deepEqual(page.entryIds, ["user", "answer"]);
  assert.deepEqual(page.branchTailEntryIds, ["user", "rename", "answer"]);
  assert.deepEqual(buildSessionContext(entries, "other", { tail: 10 }).branchTailEntryIds, ["user", "other"]);
  assert.equal(buildSessionContext(entries, "answer", { tail: 10, excludeLeaf: true }).branchTailEntryIds, undefined);
});

test("context 首屏先检查外部写入，运行中返回冲突而不是读取旧 wrapper", () => {
  assert.match(routeSrc, /liveRpc\.diskFreshness\(\)/);
  assert.match(routeSrc, /liveRpc\.isRunning\(\)/);
  assert.match(routeSrc, /liveRpc\.evictIfDiskAhead\(\)/);
  assert.ok(routeSrc.indexOf("liveRpc.diskFreshness()") < routeSrc.indexOf("readSessionBrowseSnapshot(id)"));
});
