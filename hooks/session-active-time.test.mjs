import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";
const { computeMessageStats, createEmptySessionStats } = await createJiti(import.meta.url).import("../lib/session-stats.ts");
import { Script, createContext } from "node:vm";
import ts from "typescript";

const source = ts.createSourceFile("useAgentSession.ts", await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const nodes = [];
function visit(node) { nodes.push(node); ts.forEachChild(node, visit); }
visit(source);

function callback(name) {
  const node = nodes.find((node) => ts.isVariableDeclaration(node) && node.name.getText(source) === name);
  assert.ok(node, `missing ${name}`);
  return new Script(ts.transpileModule(`(${node.initializer.arguments[0].getText(source)})`, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText);
}

function setup({ snapshotActiveMs = 0, liveActiveMs, liveSessionId = "a", sessionId = "a",
  fileStats = createEmptySessionStats(), messages = [], persisted = messages.length } = {}) {
  const context = createContext({
    sessionStatsOverride: null,
    contextUsage: null,
    messages, entryIds: Array(persisted), fileStats, computeMessageStats,
    session: { id: sessionId, name: "s" },
    sessionIdRef: { current: sessionId },
    liveTotalActiveMs: liveActiveMs === undefined ? null : { sessionId: liveSessionId, value: liveActiveMs },
    sessionTotalActiveMs: snapshotActiveMs, sessionThroughput: undefined, details: null,
  });
  return callback("sessionStats").runInContext(context)();
}

test("压缩和前插历史保留全量费用，实时消息只算一次", () => {
  const fileStats = { ...createEmptySessionStats(), cost: 10 };
  const reply = (total) => ({ role: "assistant", content: [], usage: { output: 2, cost: { total } } });
  assert.equal(setup({ fileStats, messages: [reply(1)] }).cost, 10);
  assert.equal(setup({ fileStats, messages: [reply(9), reply(1)] }).cost, 10);
  const messages = [reply(9), reply(1), reply(2)];
  const live = setup({ fileStats, messages, persisted: 2 });
  assert.equal(live.cost, 12);
  assert.equal(live.tokens.output, 2);
  assert.equal(fileStats.tokens.output, 0);
  assert.equal(setup({ fileStats: live, messages }).cost, 12);
  assert.equal(setup({ fileStats: null, messages }).cost, 12);
});
test("a live reading ahead of the snapshot is shown while a run appends entries", () => {
  const stats = setup({ snapshotActiveMs: 383_100_000, liveActiveMs: 406_500_000 });
  assert.equal(stats.totalActiveMs, 406_500_000);
});

test("a newer snapshot wins over an older live reading, as after a compaction", () => {
  // Manual compaction appends its entry and only reloads the session, so the
  // snapshot advances without another state read.
  const stats = setup({ snapshotActiveMs: 407_327_590, liveActiveMs: 406_500_000 });
  assert.equal(stats.totalActiveMs, 407_327_590);
});

test("a live reading from another session is ignored", () => {
  const stats = setup({ snapshotActiveMs: 1000, liveActiveMs: 999_000, liveSessionId: "b" });
  assert.equal(stats.totalActiveMs, 1000);
});

test("without either reading the panel shows none", () => {
  assert.equal(setup({}).totalActiveMs, undefined);
  assert.equal(setup({ liveActiveMs: 5000 }).totalActiveMs, 5000);
});
