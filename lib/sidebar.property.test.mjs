import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  emptySidebarPreferences: empty, parseSidebarPreferences: parse,
  reduceSidebarPreferences: reduce, rebaseSidebarPreferenceAction: rebase,
} = await jiti.import("./sidebar-preference-state.ts");
const marks = await jiti.import("./unread-markers.ts");
const history = await jiti.import("./sidebar-messages.ts");
const rail = await jiti.import("./sidebar-rail-counts.ts");

function* permutations(ids) {
  yield [];
  for (const id of ids) {
    for (const tail of permutations(ids.filter((other) => other !== id))) yield [id, ...tail];
  }
}

function* product(...domains) {
  if (!domains.length) {
    yield [];
    return;
  }
  const [first, ...rest] = domains;
  for (const item of first) for (const tail of product(...rest)) yield [item, ...tail];
}

// Breadth first, quotienting out only revision. Check both callers before merging states.
function explore(actions, check) {
  const initial = empty();
  const queue = new Map([[JSON.stringify(initial), { state: initial, trace: [] }]]);
  for (const { state, trace } of queue.values()) {
    for (const action of actions) {
      const path = [...trace, action];
      try {
        const before = structuredClone(state);
        const local = reduce(state, action, false);
        const server = reduce(state, action, true);
        assert.deepEqual(state, before);
        assert.equal(local.revision, 0);
        assert.equal(server.revision, server === state ? 0 : 1);
        assert.deepEqual({ ...server, revision: 0 }, local);
        assert.deepEqual(parse(JSON.parse(JSON.stringify(local))), local);
        check(state, action, local);
        const key = JSON.stringify(local);
        if (!queue.has(key)) queue.set(key, { state: local, trace: path });
      } catch (cause) {
        throw new Error(JSON.stringify(path), { cause });
      }
    }
  }
  return queue.size;
}

const bits = [false, true];
const pin = (pinned) => ({ type: "set_session_pinned", sessionId: "s", pinned });
const top = (topPinned) => ({ type: "set_session_top_pinned", sessionId: "s", topPinned, projectId: "/p" });
const remove = { type: "remove_sessions", ids: ["s"] };
const migrate = { type: "merge_legacy", sessionOrder: ["s"], pinnedSessionIds: ["s"] };

test("74e63e6a abf1346e fbbfae5d 46afae07 | exhaustive migration, color, independent pins and empty directory", () => {
  const actions = [...bits.map(pin), ...bits.map(top), remove, migrate,
    ...["yellow", "red", "blue"].map((color) => ({ type: "set_session_pin_color", sessionId: "s", color }))];
  const count = explore(actions, (state, action, next) => {
    const first = action === migrate && !state.legacyMigrationCompleted;
    const pinned = action === remove ? false : first || (action.pinned ?? state.pinnedSessionIds.length > 0);
    const color = pinned && (action.color ?? state.sessionPinColors.s);
    assert.deepEqual(next, {
      ...state,
      legacyMigrationCompleted: first || state.legacyMigrationCompleted,
      sessionOrder: action === remove ? [] : first ? ["s"] : state.sessionOrder,
      pinnedSessionIds: pinned ? ["s"] : [],
      sessionPinColors: color && color !== "yellow" ? { s: color } : {},
      topPinnedSessionIds: action === remove || action.topPinned === false ? [] : action.topPinned ? ["s"] : state.topPinnedSessionIds,
      topPinnedProjectOrder: action.topPinned ? ["/p"] : state.topPinnedProjectOrder,
    });
    if (action === migrate && !first) assert.equal(next, state);
  });
  // Migration/order: never, imported, removed. Color: absent, default, red, blue.
  // Top: never, empty directory, pinned.
  assert.equal(count, 3 * 4 * 3);
});

test("4a221c7e 46afae07 | exhaustive collapse scopes, legacy union and explicit directory removal", () => {
  const fields = { project: "collapsedProjects", "top-pinned-project": "collapsedTopPinnedProjects", team: "collapsedTeams" };
  const projectId = "C:\\Repo\\";
  const actions = [...product(Object.keys(fields), bits)].map(([group, collapsed]) => ({
    type: "set_collapsed_groups", group, collapsed, ids: [projectId, projectId],
  }));
  const sync = { type: "sync_top_pinned_projects", projectIds: [projectId, "c:/repo"] };
  const drop = { type: "remove_top_pinned_project", projectId };
  const legacy = { type: "merge_legacy_collapsed", projects: [projectId], topPinnedProjects: [projectId], teams: [projectId] };
  const count = explore([...actions, sync, drop, legacy], (state, action, next) => {
    const expected = { ...state };
    if (action === sync) expected.topPinnedProjectOrder = ["c:/repo"];
    if (action === drop) {
      expected.topPinnedProjectOrder = [];
      expected.collapsedTopPinnedProjects = [];
    }
    for (const [group, field] of Object.entries(fields)) {
      if (action === legacy || action.group === group) {
        expected[field] = action.collapsed === false ? [] : [group === "team" ? projectId : "c:/repo"];
      }
    }
    assert.deepEqual(next, expected);
    assert.equal(reduce(next, action, true), next);
  });
  assert.equal(count, 16);
});

const ids = ["/a", "/b", "/c"];
const orders = [...permutations(ids)];

test("74e63e6a 0cbca6b7 46afae07 | stale file revisions reject both orders of concurrent edits before replay", async (t) => {
  const { updateSidebarPreferences: update, readSidebarPreferences: read, SidebarPreferencesConflictError } =
    await jiti.import("./sidebar-preferences.ts");
  const dir = mkdtempSync(join(tmpdir(), "sidebar-property-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sync = { type: "sync_top_pinned_projects", projectIds: ["/p", "/q"] };
  const drop = { type: "remove_top_pinned_project", projectId: "/p" };
  for (const [first, stale] of [[sync, drop], [drop, sync]]) {
    const file = join(dir, `${first.type}.json`);
    await update(0, { ...sync, projectIds: ["/p"] }, file);
    const winner = await update(1, first, file);
    assert.equal(winner.revision, 2);
    await assert.rejects(update(1, stale, file), (error) => {
      assert.ok(error instanceof SidebarPreferencesConflictError);
      assert.deepEqual(error.current, winner);
      return true;
    });
    assert.deepEqual(read(file), winner);
    const final = await update(2, rebase(winner, stale), file);
    assert.deepEqual(final.topPinnedProjectOrder, first === sync ? ["/q"] : []);
    assert.equal(final.revision, first === sync ? 3 : 2);
    assert.deepEqual(read(file), final);
  }
});

test("0cbca6b7 2c9e89e5 | partial sync preserves manual order, stale sync is discarded", () => {
  for (const [stored, incoming] of product(orders, orders)) {
    const state = { ...empty(), topPinnedProjectOrder: stored };
    const action = { type: "sync_top_pinned_projects", projectIds: [...incoming, ...incoming] };
    const next = reduce(state, action, true);
    assert.deepEqual(next.topPinnedProjectOrder, [...incoming.filter((id) => !stored.includes(id)), ...stored]);
    assert.equal(reduce(next, action, true), next);
    assert.equal(reduce(state, rebase(state, action), true), state);
  }
});

test("7c2c6e49 fbbfae5d | exhaustive project and top session drag after conflicting reorder", () => {
  for (const [stored, visibleIds, source, target] of product(orders, orders, ids, ids)) {
    const state = { ...empty(), projectOrder: stored, topPinnedSessionIds: stored };
    const retained = stored.filter((id) => visibleIds.includes(id));
    for (const field of ["projectOrder", "topPinnedSessionIds"]) {
      const project = field === "projectOrder";
      const type = project ? "move_project" : "move_top_pinned_session";
      const action = rebase(state, { type, visibleIds, source, target });
      const baseline = project ? [...ids.filter((id) => visibleIds.includes(id) && !stored.includes(id)), ...retained] : retained;
      assert.deepEqual(action.visibleIds, baseline);
      const actual = reduce(state, action, false)[field];
      if (source === target || !baseline.includes(source) || !baseline.includes(target)) {
        assert.deepEqual(actual, stored);
      } else {
        assert.equal(actual.indexOf(source), baseline.indexOf(target));
        assert.deepEqual(actual.filter((id) => id !== source), [
          ...baseline.filter((id) => id !== source), ...stored.filter((id) => !visibleIds.includes(id)),
        ]);
      }
    }
  }
});

test("bcf4f2ef | exhaustive two-session marker roundtrip and receipt composition", () => {
  const times = [undefined, 0, 1, 2];
  const entries = (a, b) => [["a", a], ["b", b]].filter(([, t]) => t !== undefined);
  const pairs = [...product(times, times)].map(([a, b]) => entries(a, b));
  for (const [initial, first, second] of product(pairs, pairs, pairs)) {
    const current = new Map(initial);
    const restored = marks.parseUnreadMarks(marks.serializeUnreadMarks(current));
    assert.deepEqual(restored, current);
    assert.equal(marks.sameMarksOr(current, restored), current);
    const step = marks.withoutReadMarks(current, Object.fromEntries(first));
    const actual = marks.withoutReadMarks(step, Object.fromEntries(second));
    const expected = initial.filter(([id, t]) => ![...first, ...second].some(([key, at]) => key === id && at >= t));
    assert.deepEqual([...actual], expected);
    assert.deepEqual([...current], initial);
    if (expected.length === initial.length) assert.equal(actual, current);
  }
  assert.deepEqual([...marks.parseUnreadMarks('["a","b","a"]')], entries(0, 0));
});

function event(id, kind, sessionId, createdAt, read = false) {
  return { id, kind, sessionId, createdAt, read, bucket: "projects", title: sessionId, project: "/p" };
}

test("87bb0122 bcf4f2ef | receipt slack is inclusive for history and absent from unread markers", () => {
  for (const [delta, read] of product([-1, 0, 1, 1999, 2000, 2001], bits)) {
    const time = 10000 + delta;
    const messages = [event("1", "ask", "a", time, read), event("2", "notify", "b", time)];
    const receipt = { a: 10000 };
    const next = history.markReceiptsRead(messages, receipt);
    assert.deepEqual(Object.fromEntries(next.map((m) => [m.sessionId, m.read])), { a: read || delta <= 2000, b: false });
    assert.equal(history.markReceiptsRead(next, receipt), next);
    assert.equal(marks.unreadIdsOf(new Map([["a", time]]), receipt).has("a"), delta > 0);
  }
});

test("87bb0122 c429e4bd | all arrival orders of completion, mirror, ask and team report", () => {
  const events = [event("1", "done", "a", 4), event("2", "unread", "a", 4),
    event("3", "ask", "a", 3), event("4", "notify", "a", 2), event("5", "unread", "b", 1)];
  for (const order of permutations(events)) {
    const merged = order.reduce((list, m) => history.mergeSidebarMessages(list, [m]), []);
    const expected = events.filter((m) => order.includes(m) && !(m.id === "2" && order.includes(events[0])));
    assert.deepEqual(merged, expected);
    assert.deepEqual(history.mergeSidebarMessages(merged, order), expected);
    const plain = history.dropPlainTeamMemberMessages(merged, (id) => id === "a");
    assert.deepEqual(plain, expected.filter((m) => ["3", "4", "5"].includes(m.id)));
    const read = history.markSessionsRead(merged, new Set(["a"]));
    assert.deepEqual(read, expected.map((m) => ({ ...m, read: m.sessionId === "a" })));
    assert.deepEqual(history.sessionIdsToMarkRead(read), order.includes(events[4]) ? ["b"] : []);
    assert.deepEqual(history.sessionIdsToMarkRead(merged, ["3", "4"]), plain.some((m) => m.sessionId === "a") ? ["a"] : []);
  }
});

test("407e1956 | premarking a subagent burst preserves the full pending history", () => {
  const pending = Array.from({ length: 200 }, (_, i) => event(`p${i}`, "notify", "parent", 200 - i));
  for (const size of [1, 30, 31, 200, 201]) {
    const burst = Array.from({ length: size }, (_, i) => event(`s${i}`, "done", `child${i}`, 201 + i));
    const fresh = history.markSessionsRead(burst, new Set(burst.map((m) => m.sessionId)));
    const merged = history.mergeSidebarMessages(pending, fresh);
    assert.deepEqual(merged.filter((m) => !m.read), pending);
    assert.equal(merged.length, 200 + Math.min(size, 30));
  }
});

test("4a221c7e | seeded history keeps newest 200 pending and 30 read independently", () => {
  for (let seed = 1; seed <= 64; seed++) {
    let n = seed;
    const random = () => (n = (Math.imul(n, 1664525) + 1013904223) >>> 0);
    const events = Array.from({ length: 500 }, (_, i) => event(String(i), "notify", String(random() % 5), i, random() % 7 < 2));
    const pending = events.filter((m) => !m.read).slice(-200);
    const read = events.filter((m) => m.read).slice(-30);
    const kept = new Set([...pending, ...read]);
    const expected = events.filter((m) => kept.has(m)).reverse();
    for (let i = events.length - 1; i > 0; i--) {
      const j = random() % (i + 1);
      [events[i], events[j]] = [events[j], events[i]];
    }
    const actual = history.trimSidebarMessages(events);
    assert.deepEqual(actual, expected, `seed=${seed}`);
    assert.deepEqual(history.trimSidebarMessages(actual), actual, `seed=${seed}`);
  }
});

test("1965e512 | exhaustive two-session bucket priority, red badges and navigation", () => {
  const subsets = [[], ["a"], ["b"], ["a", "b"]].map((s) => new Set(s));
  for (const [pinnedSessionIds, topPinnedSessionIds, teamSessionIds, unread] of product(subsets, subsets, subsets, subsets)) {
    const messages = [event("ask", "ask", "a", 1), event("read", "done", "b", 2, true)];
    for (const id of unread) messages.push(event(id, "done", id, 3), event(`${id}2`, "notify", id, 4));
    const input = { pinnedSessionIds, topPinnedSessionIds, teamSessionIds, messages, awaitingInputSessionIds: new Set(["a"]), runningSessionIds: new Set(["b"]) };
    const counts = rail.buildRailCounts(input);
    assert.equal(counts.messages.unread, 2 * unread.size);
    const bucket = (id) => pinnedSessionIds.has(id) || topPinnedSessionIds.has(id) ? "pinned" : teamSessionIds.has(id) ? "teams" : "projects";
    for (const view of ["pinned", "teams", "projects", "messages"]) {
      const sessionIds = ["b", "a"];
      const expected = sessionIds.filter((id) => unread.has(id) && (view === "messages" || bucket(id) === view));
      if (view !== "messages") assert.deepEqual(counts[view], { unread: expected.length, ask: Number(bucket("a") === view), running: bucket("b") === view });
      const actual = rail.unreadSessionsForView({ sessionIds, unreadSessionIds: unread, view, bucketOf: (id) => rail.resolveSessionBucket(id, input) });
      assert.deepEqual(actual, expected);
      let cursor = "gone";
      for (const id of [...expected, expected[0] ?? null]) {
        cursor = rail.nextInCycle(actual, cursor);
        assert.equal(cursor, id);
      }
    }
  }
});

test("2c9e89e5 46afae07 | regression: stale directory drag cannot restore a deleted group", () => {
  const visibleIds = ["/p", "/q"];
  const before = reduce(empty(), { type: "sync_top_pinned_projects", projectIds: visibleIds }, true);
  const after = reduce(before, { type: "remove_top_pinned_project", projectId: "/p" }, true);
  assert.deepEqual(after.topPinnedProjectOrder, ["/q"]);
  const drag = { type: "move_top_pinned_project", visibleIds, source: "/p", target: "/q" };
  assert.equal(reduce(after, rebase(after, drag), true), after);
  // An earlier queued request may already have advanced the revision, bypassing 409.
  assert.equal(reduce(after, drag, true), after);
  for (const [stored, visibleIds, source, target] of product(orders, orders, ids, ids)) {
    const current = { ...empty(), topPinnedProjectOrder: stored };
    const action = rebase(current, { ...drag, source, target, visibleIds });
    assert.deepEqual(action.visibleIds, stored.filter((id) => visibleIds.includes(id)));
    for (const candidate of [action, { ...drag, source, target, visibleIds }]) {
      const next = reduce(current, candidate, true);
      assert.deepEqual([...next.topPinnedProjectOrder].sort(), [...stored].sort());
      if (!stored.includes(source) || !stored.includes(target)) assert.equal(next, current);
    }
  }
});

test("46afae07 | regression: removing an empty UNC directory clears its collapse key", () => {
  const projectId = "\\\\Host\\Share\\Repo";
  const synced = reduce(empty(), { type: "sync_top_pinned_projects", projectIds: [projectId] }, true);
  const folded = reduce(synced, { type: "set_collapsed_groups", group: "top-pinned-project", ids: [projectId], collapsed: true }, true);
  assert.deepEqual(folded.topPinnedProjectOrder, ["//host/share/repo"]);
  const next = reduce(folded, { type: "remove_top_pinned_project", projectId }, true);
  assert.deepEqual(next.topPinnedProjectOrder, []);
  assert.deepEqual(next.collapsedTopPinnedProjects, []);
  for (const alias of ["//host/share/repo", "//HOST/SHARE/Repo/"]) {
    assert.deepEqual(reduce(folded, { type: "remove_top_pinned_project", projectId: alias }, true), next);
  }
});

test("4a221c7e | regression: first occurrence wins across and within batches", () => {
  const m = event("n", "notify", "a", 1);
  const batch = history.mergeSidebarMessages([], [m, { ...m }]);
  assert.deepEqual(batch, [m]);
  const replay = { ...m, read: true };
  for (const split of [0, 1, 2]) {
    const input = [m, replay];
    const first = history.mergeSidebarMessages([], input.slice(0, split));
    assert.deepEqual(history.mergeSidebarMessages(first, input.slice(split)), [m]);
  }
  assert.deepEqual(history.mergeSidebarMessages([m], [m]), [m]);
});

test("87bb0122 | regression: only the matching completion suppresses an unread marker", () => {
  const old = event("done:1:a", "done", "a", 1000, true);
  const fresh = event("unread:a:9000", "unread", "a", 9000);
  const merged = history.mergeSidebarMessages([old], [fresh]);
  assert.deepEqual(merged, [fresh, old]);
  assert.deepEqual(history.sessionIdsToMarkRead(merged), ["a"]);
  for (const [delta, read] of product([-1, 0, 1, 8000], bits)) {
    const done = { ...old, createdAt: fresh.createdAt + delta, read };
    for (const pair of [[done, fresh], [fresh, done]]) {
      const result = history.mergeSidebarMessages([pair[0]], [pair[1]]);
      assert.equal(result.includes(fresh), delta !== 0);
      assert.ok(result.includes(done));
    }
  }
});

test("1965e512 | regression: messages ask counts every waiting session independently of history", () => {
  const counts = rail.buildRailCounts({
    pinnedSessionIds: new Set(), topPinnedSessionIds: new Set(), teamSessionIds: new Set(),
    awaitingInputSessionIds: new Set(["a"]), runningSessionIds: new Set(["a"]),
    messages: [event("ask", "ask", "a", 1)],
  });
  assert.equal(counts.projects.ask, 1);
  assert.equal(counts.messages.ask, 1);
  for (const waiting of [[], ["a"], ["a", "b", "c"]]) {
    const result = rail.buildRailCounts({ pinnedSessionIds: new Set(["b"]), teamSessionIds: new Set(["b", "c"]),
      topPinnedSessionIds: new Set(), awaitingInputSessionIds: new Set(waiting), runningSessionIds: new Set(), messages: [] });
    assert.equal(result.messages.ask, waiting.length);
    assert.equal(result.messages.ask, result.projects.ask + result.pinned.ask + result.teams.ask);
  }
});

test("1965e512 | regression: repeated session rows advance once per distinct session", () => {
  for (const view of ["messages", "projects", "teams", "pinned"]) {
    for (const sessionIds of [["a", "a", "b"], ["a", "b", "a", "b"]]) {
      const candidates = rail.unreadSessionsForView({ sessionIds, unreadSessionIds: new Set(["a", "b"]), view, bucketOf: () => view });
      assert.deepEqual(candidates, ["a", "b"]);
      assert.equal(rail.nextInCycle(candidates, "a"), "b");
      assert.equal(rail.nextInCycle(candidates, "b"), "a");
    }
  }
});
