import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { prefetchSessionView, snapshotMayBeStale } = await jiti.import("./session-view-prefetch.ts");
const { fetchSessionContext, resetSessionContextCacheForTests } = await jiti.import("./session-load-client.ts");
const { peekSessionViewSnapshot, setSessionViewSnapshot, resetSessionViewCacheForTests } = await jiti.import("./session-view-cache.ts");

test("the sidebar clock ignores tool results and accepts an equal user or assistant time", () => {
  const snapshot = { messages: [{ role: "assistant", timestamp: 50 }, { role: "user", timestamp: 40 }, { role: "toolResult", timestamp: 100 }] };
  assert.equal(snapshotMayBeStale(snapshot, 50), false);
  assert.equal(snapshotMayBeStale(snapshot, 51), true);
  assert.equal(snapshotMayBeStale(snapshot, NaN), false);
  assert.equal(snapshotMayBeStale({ messages: [] }, 50), true);
});

test("a newer sidebar time refreshes both stale windows through one shared context read", async (t) => {
  t.after(() => { resetSessionContextCacheForTests(); resetSessionViewCacheForTests(); });
  const sid = "test-session";
  let clock = 1;
  const request = t.mock.method(globalThis, "fetch", async (url) => {
    assert.match(url, /\/test-session\/context\?/);
    return Response.json({ version: String(clock), leafId: "entry", context: {
      messages: [{ role: "user", timestamp: clock }], entryIds: ["entry"], oldestEntryId: "entry", hasMore: false,
    } });
  });
  const read = () => fetchSessionContext(sid, new AbortController().signal, { tail: 50 });
  const first = await read();
  setSessionViewSnapshot({ sessionId: sid, ...first.snapshot, revision: "1", loadedEntryIds: [] });
  prefetchSessionView(sid, 1);
  assert.ok(peekSessionViewSnapshot(sid));
  assert.equal(request.mock.callCount(), 1);
  clock = 2;
  prefetchSessionView(sid, 2);
  prefetchSessionView(sid, 2);
  assert.equal(peekSessionViewSnapshot(sid), null);
  assert.equal((await read()).snapshot.version, "2");
  assert.equal(request.mock.callCount(), 2);
});
