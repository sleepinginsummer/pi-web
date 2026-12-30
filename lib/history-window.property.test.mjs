import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { branchHolds, buildSessionContext, sliceActiveBranch } = await jiti.import("./session-reader.ts");
const { getSessionContentIndex, readIndexedContextPage, readIndexedSessionFullView, resetSessionContentIndexesForTests } =
  await jiti.import("./session-content-index.ts");
const { historyBranchMap, historyPageStart, historyTail, historyWindowAround, createPageWalker } = await jiti.import("./session-page-budget.ts");
const { backfillFirstPage, mergeOlderPage, sameSessionView } = await jiti.import("./first-page-backfill.ts");

const ids = (entries) => entries.map((entry) => entry.id);
const timestamp = new Date(0).toISOString();
const bytesLimit = 8 * 1024 * 1024;

async function indexed(t, entries) {
  const root = await mkdtemp(join(tmpdir(), "pi-history-window-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(async () => {
    resetSessionContentIndexesForTests();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  const file = join(root, "history.jsonl");
  const header = { type: "session", version: 3, id: "history", cwd: root, timestamp };
  await writeFile(file, [header, ...entries].map((row) => JSON.stringify(row) + "\n").join(""));
  const index = await getSessionContentIndex(file);
  return { file, index, read: (options) => readIndexedContextPage(file, options, index) };
}

// Each word names a branch. Its prefixes give the reference path without following parentId.
function* words(alphabet, depth, prefix = "") {
  if (!depth) return;
  for (const letter of alphabet) {
    const word = prefix + letter;
    yield word;
    yield* words(alphabet, depth - 1, word);
  }
}
const pathOf = (word) => Array.from(word, (_, i) => word.slice(0, i + 1));
const charged = (id) => "uac".includes(id.at(-1));
const anchors = (id) => "uc".includes(id.at(-1));
function record(id) {
  const base = { id, parentId: id.slice(0, -1) || null, timestamp };
  const kind = id.at(-1);
  if (kind === "m") return { ...base, type: "custom", customType: "meta", data: "资料" };
  if (kind === "c") return { ...base, type: "compaction", summary: id, firstKeptEntryId: base.parentId, tokensBefore: 1 };
  const role = { u: "user", a: "assistant", t: "toolResult" }[kind];
  return { ...base, type: "message", message: { role, content: [{ type: "text", text: id }] } };
}

// Rank boundaries on a chronological array. The small cases never reach the raw/byte caps.
function suffix(path, tail) {
  const start = path.filter(charged).at(-tail);
  return start ? path.slice(path.indexOf(start)) : path;
}
function around(path, target, tail) {
  const at = path.indexOf(target);
  if (at < 0) return null;
  const quota = Math.floor(tail / 2);
  const right = path.slice(at + 1).filter(charged);
  const end = quota === 0 ? at + 1 : right.length < quota ? path.length : path.indexOf(right[quota - 1]) + 1;
  return { entries: suffix(path.slice(0, end), tail), newerEntryId: right[quota] };
}

const branches = [...words("uatmc", 3)];
const tree = branches.map(record);

test("68cd261f 50a2fd43 74e63e6a 5220b88f | every small branch and exclusive cursor obey visible ranks and turn offsets", async (t) => {
  const { read } = await indexed(t, tree);
  for (const leafId of branches) {
    const path = pathOf(leafId);
    for (const before of [undefined, ...path]) {
      const prefix = before ? path.slice(0, path.indexOf(before)) : path;
      for (const tail of [1, 2, 3, 4]) {
        const label = JSON.stringify({ leafId, before, tail });
        const expected = suffix(prefix, tail);
        const live = sliceActiveBranch(tree, before ?? leafId, tail, Boolean(before));
        const page = await read({ leafId, before, tail });
        assert.deepEqual(ids(live), expected, label);
        assert.deepEqual(ids(page.entries), expected, label);
        assert.equal(page.leafId, leafId, label);
        for (const id of expected) {
          assert.equal(page.turnsBefore(id), path.slice(0, path.indexOf(id)).filter(anchors).length, label);
        }
      }
    }
  }
});

test("84d9074e 50a2fd43 | through reaches exactly the eligible targets and points to the next charged record", async (t) => {
  const targets = [...words("uatmc", 4)];
  const entries = targets.map(record);
  const { read } = await indexed(t, entries);
  for (const leafId of targets) {
    const path = pathOf(leafId);
    for (const through of [...path, leafId.startsWith("u") ? "a" : "u", "missing"]) {
      assert.equal(branchHolds(entries, leafId, through), path.includes(through));
      for (const tail of [1, 2, 3, 4]) {
        const label = JSON.stringify({ leafId, through, tail });
        const expected = around(path, through, tail);
        const live = sliceActiveBranch(entries, leafId, tail, false, through);
        const page = await read({ leafId, through, tail });
        assert.deepEqual(ids(live), expected?.entries ?? suffix(path, tail), label);
        assert.equal(Boolean(page.targetMissing), !expected, label);
        assert.deepEqual(ids(page.entries), expected?.entries ?? [], label);
        assert.equal(page.newerEntryId, expected?.newerEntryId, label);
      }
    }
  }
});

test("df09b215 cd6032b9 210f61d3 | compacted first page and exclusive full-history pages reconstruct the timeline once", async (t) => {
  const paths = [];
  for (const word of words("ua", 4)) {
    for (let at = 1; at <= word.length; at++) {
      const path = pathOf(word.slice(0, at) + "c" + word.slice(at));
      for (let kept = 0; kept < at; kept++) paths.push({ path, at, kept });
    }
  }
  const entries = paths.flatMap((item, i) => {
    const name = (id) => `${i}-${id}`;
    const rows = item.path.map(record);
    item.path = item.path.map(name);
    rows[item.at].firstKeptEntryId = item.path[item.kept];
    return rows.map((row) => ({ ...row, id: name(row.id), parentId: row.parentId && name(row.parentId) }));
  });
  const { read } = await indexed(t, entries);
  for (const { path, at, kept } of paths) {
    const leafId = path.at(-1);
    for (let tail = 1; tail <= path.length + 1; tail++) {
      const label = JSON.stringify({ leafId, kept, tail });
      let end = path.length;
      let before;
      const accumulated = [];
      while (end > 0) {
        let start = Math.max(0, end - tail);
        // On the first page the SDK needs the retained boundary in the slice.
        if (!before && start <= at) start = start <= kept ? kept : at;
        const expected = path.slice(start, end);
        const live = buildSessionContext(entries, before ?? leafId, { tail, excludeLeaf: !!before, fullHistory: !!before });
        const page = await read({ leafId, before, tail });
        const disk = buildSessionContext(page.entries, page.entries.at(-1).id, { tail, fullHistory: !!before });
        for (const view of [live, disk]) {
          assert.deepEqual(view.entryIds, expected, label);
          assert.equal(view.messages.length, expected.length, label);
          assert.equal(view.oldestEntryId, expected[0], label);
          assert.equal(view.hasMore, start > 0, label);
        }
        const turns = path.slice(0, start).filter(anchors).length;
        assert.equal(live.turnsBefore, turns, label);
        assert.equal(page.turnsBefore(disk.oldestEntryId), turns, label);
        accumulated.unshift(...disk.entryIds);
        before = disk.oldestEntryId;
        end = start;
      }
      assert.deepEqual(accumulated, path, label);
    }
  }
});

test("08a20e40 | full view preserves branch-relative offsets after reopening the persisted index", async (t) => {
  const { file } = await indexed(t, [...pathOf("uaucau").map(record), record("uu"), record("uaucaua")]);
  resetSessionContentIndexesForTests();
  for (let tail = 1; tail <= 7; tail++) {
    const view = await readIndexedSessionFullView(file, { tail });
    const path = pathOf("uaucaua");
    assert.deepEqual(ids(view.entries), path.slice(-tail));
    assert.equal(view.turnsBefore(view.entries[0].id), path.slice(0, -tail).filter(anchors).length);
  }
});

test("e8708a9e | soft boundary, overflow minimum and hard stop on both readers", async (t) => {
  const rows = [];
  const cases = [];
  for (const tail of [3, 50, 51]) {
    const soft = tail === 3 ? 200 : tail * 6;
    const hard = tail === 51 ? 2040 : 2000;
    for (const gap of [soft - 1, soft, soft + 1, hard - 1, hard, hard + 1]) {
      // Read order is gap metadata rows, then 12 consecutive users.
      const count = gap < soft ? soft : Math.min(hard, gap + Math.min(10, tail));
      const chain = Array.from({ length: gap + 12 }, (_, i) => {
        const id = `${tail}-${gap}-${i}`;
        const parentId = i ? `${tail}-${gap}-${i - 1}` : null;
        return { ...record(i < 12 ? "u" : "m"), id, parentId };
      });
      rows.push(...chain);
      cases.push({ tail, chain, count });
    }
  }
  const { read } = await indexed(t, rows);
  for (const { tail, chain, count } of cases) {
    const leafId = chain.at(-1).id;
    const expected = ids(chain.slice(-count));
    assert.deepEqual(ids(sliceActiveBranch(chain, leafId, tail)), expected, leafId);
    assert.deepEqual(ids((await read({ leafId, tail })).entries), expected, leafId);
  }
});

test("e8708a9e 84d9074e | exact byte fit and adjacent overrun on either side of the target", () => {
  const rows = pathOf("uuu").map(record);
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const delta of [-1, 0, 1]) {
    const walker = createPageWalker(3);
    assert.equal(walker.accept(true, bytesLimit - 10), false);
    assert.equal(walker.canFit(10 + delta), delta <= 0);
    const ordinary = historyTail(byId, rows[2], 3, () => true,
      ({ id }) => id === "uuu" ? bytesLimit - 10 : id === "uu" ? 10 + delta : 11);
    assert.deepEqual(ids(ordinary), delta > 0 ? ["uuu"] : ["uu", "uuu"]);
    assert.equal(walker.accept(false, 10 + delta), delta >= 0);
    for (const neighbor of ["u", "uuu"]) {
      const result = historyWindowAround(byId, "uuu", "uu", 3, () => true,
        ({ id }) => id === "uu" ? bytesLimit - 10 : id === neighbor ? 10 + delta : 11);
      const expected = delta > 0 ? ["uu"] : ["u", "uu", "uuu"].filter((id) => id === "uu" || id === neighbor);
      assert.deepEqual(ids(result.entries), expected);
      assert.equal(result.newerEntryId, expected.includes("uuu") ? undefined : "uuu");
    }
  }
});

test("e8708a9e | ordinary indexed pages reject a row that would exceed 8 MiB", async (t) => {
  const rows = pathOf("umu").map(record);
  rows[1].data = "";
  rows[1].data = "x".repeat(bytesLimit - 10 - Buffer.byteLength(JSON.stringify(rows[1])));
  const { index, read } = await indexed(t, rows);
  const lengths = index.records.map((row) => row.length);
  assert.ok(lengths.every((n) => n < bytesLimit));
  assert.ok(lengths[1] + lengths[2] > bytesLimit);
  assert.deepEqual(ids((await read({ tail: 2 })).entries), ["umu"]);
  assert.deepEqual(ids((await read({ tail: 2, before: "umu" })).entries), ["um"]);
  assert.deepEqual(ids((await read({ tail: 2, before: "um" })).entries), ["u"]);
  assert.deepEqual(ids((await read({ tail: 2, through: "umu" })).entries), ["umu"]);
});

test("75dab2f9 e8708a9e | each ordinary page visits each reachable node at most once", async (t) => {
  const rows = pathOf("uuu").map(record);
  const { file, index } = await indexed(t, rows);
  // Change edges in memory only, keeping real JSONL offsets. Never pass cycles to the SDK projection.
  for (let start = 0; start < rows.length; start++) {
    const parentId = rows[start].id;
    const cycle = rows.map((row, i) => i ? row : { ...row, parentId });
    const records = index.records.map((row, i) => i ? row : { ...row, parentId });
    for (const tail of [1, 2, 3, 4]) {
      const expected = ids(rows.slice(-tail));
      assert.deepEqual(ids(sliceActiveBranch(cycle, "uuu", tail)), expected);
      const page = await readIndexedContextPage(file, { tail }, { ...index, records });
      assert.deepEqual(ids(page.entries), expected);
    }
  }
});

test("e8708a9e | oversized metadata advances alone and empty pages can backfill", async (t) => {
  const rows = pathOf("umm").map(record);
  rows[1].data = "x".repeat(bytesLimit);
  const { read } = await indexed(t, rows);
  let before;
  for (const id of ["umm", "um", "u"]) {
    const { entries } = await read({ tail: 2, before });
    assert.deepEqual(ids(entries), [id]);
    const view = buildSessionContext(entries, id, { tail: 2, fullHistory: !!before });
    assert.equal(view.hasMore, id !== "u");
    assert.deepEqual(view.entryIds, id === "u" ? [id] : []);
    before = view.oldestEntryId;
  }
});

test("68cd261f 75dab2f9 e8708a9e | self-loops terminate and exclude the cursor", async (t) => {
  const row = record("u");
  const { file, index } = await indexed(t, [row]);
  const loop = { ...row, parentId: "u" };
  const records = [{ ...index.records[0], parentId: "u" }];
  const first = buildSessionContext([loop], "u", { tail: 1, fullHistory: true });
  assert.equal(first.hasMore, false);
  assert.equal(first.oldestEntryId, "u");
  const before = first.oldestEntryId;
  assert.deepEqual(ids(sliceActiveBranch([loop], before, 1, true)), []);
  const page = await readIndexedContextPage(file, { before, tail: 1 }, { ...index, records });
  assert.deepEqual(ids(page.entries), []);
});

test("75dab2f9 | cycles spanning pages terminate after one visit per ID", async (t) => {
  const rows = pathOf("uuuu").map(record);
  const { file, index } = await indexed(t, rows);
  for (const parentId of ids(rows)) {
    const loop = (row, i) => i ? row : { ...row, parentId };
    const cycle = rows.map(loop);
    const damaged = { ...index, records: index.records.map(loop) };
    for (const tail of [1, 2, 3, 4]) {
      for (let end = rows.length; end > 0; end -= tail) {
        const before = rows[end]?.id;
        const expected = ids(rows.slice(Math.max(0, end - tail), end));
        const view = buildSessionContext(cycle, before ?? "uuuu", { tail, excludeLeaf: !!before, fullHistory: true });
        assert.deepEqual(view.entryIds, expected);
        assert.equal(view.hasMore, end > tail);
        const page = await readIndexedContextPage(file, { before, tail }, damaged);
        assert.deepEqual(ids(page.entries), expected);
        assert.equal(page.turnsBefore(expected[0]), Math.max(0, end - tail));
      }
    }
    const miss = await readIndexedContextPage(file, { before: "uu", through: parentId === "u" ? "uu" : parentId, tail: 4 }, damaged);
    assert.equal(miss.targetMissing, true);
  }
});

const duplicateRows = [
  { ...record("u"), id: "A", parentId: null },
  { ...record("uu"), id: "B", parentId: "A" },
  { ...record("uuu"), id: "A", parentId: "B" },
];

test("duplicate IDs that overwrite a previously ordered parent cannot reopen a cycle", async (t) => {
  const { read } = await indexed(t, duplicateRows);
  for (const leafId of ["A", "B"]) {
    const root = leafId === "A" ? "B" : "A";
    const map = historyBranchMap(duplicateRows, leafId);
    assert.equal(map.get(leafId).parentId, root);
    assert.equal(map.get(root).parentId, null);
    assert.equal(map.get("A").message.content[0].text, "uuu");
    const live = buildSessionContext(duplicateRows, leafId, { tail: 4 });
    assert.deepEqual(live.entryIds, [root, leafId]);
    assert.equal(live.hasMore, false);
    const older = await read({ leafId, before: leafId, tail: 1 });
    assert.deepEqual(ids(older.entries), [root]);
    assert.equal(older.entries[0].parentId, null);
    assert.deepEqual((await read({ leafId, before: root, tail: 1 })).entries, []);
    assert.equal((await read({ leafId, before: root, through: leafId, tail: 2 })).targetMissing, true);
  }
});

test("historyPageStart bounds missing cursor lookups even on an uncorrected cycle", () => {
  const map = new Map(duplicateRows.map((row) => [row.id, row]));
  let reads = 0;
  const get = map.get.bind(map);
  map.get = (id) => {
    assert.ok(++reads <= map.size + 1, "cursor walk revisited the cycle");
    return get(id);
  };
  assert.equal(historyPageStart(map, "A", "missing"), undefined);
});

test("historyTail emits each ID once even on an uncorrected cycle without visible rows", () => {
  const map = new Map(duplicateRows.map((row) => [row.id, row]));
  for (const visible of [true, false]) {
    const page = historyTail(map, map.get("A"), 5, () => visible);
    assert.equal(page.length, 2);
    assert.deepEqual(ids(page), ["B", "A"]);
  }
});

test("74e63e6a 84d9074e | before and through must both belong to the selected branch", async (t) => {
  const { read } = await indexed(t, ["u", "uu", "ua", "uau"].map(record));
  const options = { leafId: "uu", through: "ua", tail: 1 };
  assert.equal((await read(options)).targetMissing, true);
  const foreign = await read({ ...options, before: "uau" });
  assert.equal(foreign.leafId, "uu");
  assert.deepEqual(ids(foreign.entries), []);
  assert.equal(foreign.targetMissing, true);
  for (const before of ["uau", "missing"]) {
    assert.deepEqual((await read({ leafId: "uu", before, tail: 2 })).entries, []);
    assert.equal((await read({ ...options, before, through: "u" })).targetMissing, true);
  }
  assert.deepEqual(ids((await read({ ...options, before: "uu", through: "u" })).entries), ["u"]);
});

test("e8708a9e 2d95e70d | first-page backfill stops at content, rewrite, stalled cursor or three pages", async () => {
  for (const trace of words("emptv", 4)) {
    const first = { version: "v", leafId: "leaf", oldestEntryId: "0", hasMore: true, messages: [], entryIds: [] };
    let merged = first;
    const requests = [];
    const count = await backfillFirstPage({
      first,
      readOlder: async (before) => {
        const step = trace[requests.length];
        requests.push(before);
        if (!step) return null;
        const id = String(requests.length);
        const entryIds = step === "m" ? [id] : [];
        return { snapshot: { ...first, entryIds, messages: entryIds, oldestEntryId: step === "p" ? before : id,
          version: step === "v" ? "new" : "v", leafId: step === "t" ? "other" : "leaf" } };
      },
      commit: ({ snapshot }) => {
        if (!sameSessionView(first, snapshot)) return false;
        merged = mergeOlderPage(merged, snapshot);
        return true;
      },
    });
    const empty = trace.match(/^e*/)[0].length;
    const accepted = Math.min(3, empty + Number(/[mp]/.test(trace[empty] ?? "")));
    assert.equal(count, accepted, trace);
    assert.deepEqual(requests, ["0", "1", "2"].slice(0, empty + 1), trace);
    assert.deepEqual(merged.entryIds, empty < 3 && trace[empty] === "m" ? [String(empty + 1)] : [], trace);
    assert.equal(merged.version, "v", trace);
    assert.equal(merged.leafId, "leaf", trace);
  }
});
