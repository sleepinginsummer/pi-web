import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import ts from "typescript";

const jiti = createJiti(import.meta.url);
const { orderSelectorModels, resolveVisibleModels, selectInitialModelScope } = await jiti.import("./model-scope.ts");
const { parseModelsData } = await jiti.import("./model-data-schema.ts");
const { invalidateModelsCache, loadModelsWithCache, modelsCacheKey } = await jiti.import("./models-cache.ts");
const { createModelsCacheFileGuard } = await jiti.import("./models-cache-files.ts");
const { normalizeContextWindowOverrides, withContextWindowOverride, parseContextWindow } = await jiti.import("./model-context.ts");
const { computeSessionStats, computeMessageStats, MAX_SESSION_STATS_IDS } = await jiti.import("./session-stats.ts");
const { sinceCompactionThroughputFromEntries } = await jiti.import("./session-throughput.ts");
const { formatCompactCount } = await jiti.import("./session-stats-format.ts");
const { streamRateKey, streamRateStart, streamTokensPerSecond } = await jiti.import("./stream-token-rate.ts");
const { computeEnabledModelsState, pruneStaleEnabledModels, setModelsEnabled } = await jiti.import("./enabled-models.ts");
const { rememberProviderModels, deferredProviderModels, findDeferredStartupModel } = await jiti.import("./deferred-provider-models.ts");
const draft = await jiti.import("./draft-model-switch.ts");
const { getSessionSettings } = await jiti.import("./session-reader.ts");
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");

function* product(...domains) {
  if (!domains.length) return yield [];
  const [first, ...rest] = domains;
  for (const x of first) for (const xs of product(...rest)) yield [x, ...xs];
}
function* permutations(values) {
  if (!values.length) return yield [];
  for (const x of values) {
    for (const rest of permutations(values.filter(y => y !== x))) yield [x, ...rest];
  }
}
const bits = [false, true];
const models = [{ provider: "b", id: "shared" }, { provider: "a", id: "z" }, { provider: "a", id: "shared" }];
const ref = ({ provider, id }) => ({ provider, modelId: id });
const key = m => `${m.provider}/${m.id}`;

// Like hooks/context-usage.test.mjs, execute the real callback with controlled refs.
// Transpile once per expression. No React mount, SDK session or HTTP server is needed.
function expressions(path) {
  const file = ts.createSourceFile(path, readFileSync(new URL(path, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
  const nodes = [];
  function visit(node) { nodes.push(node); ts.forEachChild(node, visit); }
  visit(file);
  function inSessionHook(node) {
    const owner = ts.findAncestor(node, ts.isFunctionLike);
    return owner?.name?.getText(file) === "useAgentSession";
  }
  return (name, kind = "value") => {
    const matches = nodes.filter(n => (kind === "function" ? ts.isFunctionDeclaration(n) : ts.isVariableDeclaration(n))
      && n.name?.getText(file) === name
      && (path !== "../hooks/useAgentSession.ts" || inSessionHook(n)));
    assert.equal(matches.length, 1, `${path} ${name}`);
    const node = matches[0];
    const expression = kind === "function" ? node.getText(file).replace(/^export /, "")
      : (kind === "callback" ? node.initializer.arguments[0] : node.initializer).getText(file);
    const js = ts.transpileModule(`const result = (${expression});`, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
    const factories = new Map();
    return bindings => {
      const names = Object.keys(bindings).join(",");
      if (!factories.has(names)) factories.set(names, new Function(`{${names}}`, `${js} return result;`));
      return factories.get(names)(bindings);
    };
  };
}
const hook = expressions("../hooks/useAgentSession.ts");
const makeUsage = hook("applyContextUsage", "callback");
const makeStats = hook("sessionStats", "callback");
const makeState = hook("applyRuntimeState", "callback");
const makeSnapshot = hook("applyRuntimeSnapshot", "callback");
const liveModel = hook("liveModel");
const currentModel = hook("currentModel");
const routeKey = expressions("../app/api/models/route.ts")("cacheKey");
const cacheKey = params => routeKey({ ...params, modelsCacheKey });
const fetchUsage = expressions("../components/AgentSessionPanel.tsx")("fetchAgentUsage", "function")({ MAX_SESSION_STATS_IDS });

test("faccb235 14c0c947 启动选模按完整身份、显式选择、范围默认与首项优先，显式档位覆盖 pin", () => {
  const choices = [undefined, ...models.map(ref), { provider: "gone", modelId: "shared" }];
  for (const [a, b, c, requestedModel, defaultModel, thinkingLevel, all] of product(bits, bits, bits, choices, choices, [undefined, "off"], bits)) {
    const subset = models.filter((_, i) => [a, b, c][i]);
    const visible = subset.length ? subset : models;
    const scopedModels = subset.map(model => ({ model: { ...model }, thinkingLevel: model.provider === "a" ? "high" : "low" }));
    const select = () => selectInitialModelScope({ visible, scopedModels }, {
      requestedModel, defaultModel, thinkingLevel, availableModels: all ? models : undefined,
    });
    const lookup = (list, choice) => list.find(m => choice && key(m) === `${choice.provider}/${choice.modelId}`);
    const expected = requestedModel ? lookup(all ? models : visible, requestedModel) : lookup(visible, defaultModel) ?? subset[0];
    if (requestedModel && !expected) {
      assert.throws(select, /Model is not available/);
      continue;
    }
    const selected = select();
    assert.deepEqual(selected.model, expected);
    assert.equal(selected.thinkingLevel, thinkingLevel ?? scopedModels[subset.indexOf(expected)]?.thinkingLevel);
    assert.deepEqual(selected.scopedModels, scopedModels);
  }
});

test("a3a158a0 f6078166 faccb235 06522eb3 5c033d25 排序、部分失配警告与同名模型的现行 SDK 语义", async () => {
  for (const visible of permutations(models)) {
    const runtime = { getAvailable: async () => visible.map(m => ({ ...m, name: m.id })) };
    const ordered = ["a", "b"].flatMap(p => visible.filter(m => m.provider === p));
    assert.deepEqual(orderSelectorModels({ visible, scopedModels: [] }), ordered);
    assert.deepEqual(orderSelectorModels({ visible, scopedModels: visible.map(model => ({ model })) }), visible);
    const bare = await resolveVisibleModels(runtime, ["shared:high"]);
    assert.deepEqual(bare.visible.map(key).sort(), ["a/shared", "b/shared"]);
    assert.deepEqual(bare.thinkingLevelPins, { "a/shared": "high", "b/shared": "high" });
    assert.ok(bare.warnings.length);
    for (const [hit, miss] of product(bits, ["missing/*:low", "missing/exact"])) {
      const scope = await resolveVisibleModels(runtime, hit ? ["a/*:high", miss] : [miss]);
      assert.deepEqual(scope.visible.map(key).sort(), visible.filter(m => !hit || m.provider === "a").map(key).sort());
      assert.equal(scope.warnings.length > 0, !hit || miss === "missing/exact");
      assert.deepEqual(scope.thinkingLevelPins, hit ? { "a/z": "high", "a/shared": "high" } : {});
    }
  }
});

test("158e9149 7977dafa 未登录项按失配处理，普通编辑保留，显式清理移除", () => {
  const stale = { pattern: "signed-out/*", matched: [] };
  const pinned = { pattern: "a/*:high", matched: ["a/x", "a/y"], pin: "high" };
  const other = { pattern: "b/x", matched: ["b/x"] };
  for (const resolutions of permutations([stale, pinned, other])) {
    const patterns = resolutions.map(r => r.pattern);
    const input = { resolutions, patterns, availableRefs: ["a/x", "a/y", "b/x"] };
    assert.deepEqual(computeEnabledModelsState(input).stalePatterns, [stale.pattern]);
    assert.deepEqual(pruneStaleEnabledModels(input).patterns, patterns.filter(p => p !== stale.pattern));
    for (const target of pinned.matched) {
      const remaining = target === "a/x" ? "a/y:high" : "a/x:high";
      assert.deepEqual(setModelsEnabled(input, [target], false).patterns, patterns.map(p => p === pinned.pattern ? remaining : p));
    }
    assert.deepEqual(setModelsEnabled(input, input.availableRefs, false), { ok: false, reason: "last-model" });
  }
});

test("a1362679 f78c6720 eb135e5e 延迟目录只补缺席提供商，默认模型受范围和档位约束", async t => {
  const previous = globalThis.__piWebProviderModelCatalog;
  const names = globalThis.__piWebProviderNameCatalog;
  t.after(() => {
    globalThis.__piWebProviderModelCatalog = previous;
    globalThis.__piWebProviderNameCatalog = names;
    invalidateModelsCache();
  });
  const late = { provider: "late", id: "m", name: "Late", api: "openai-responses" };
  const local = { ...late, provider: "local", name: "Local" };
  for (const [extension, known, scope, explicit] of product(bits, bits, [undefined, "late/*:high", "local/*"], bits)) {
    globalThis.__piWebProviderModelCatalog = new Map();
    globalThis.__piWebProviderNameCatalog = new Map();
    await rememberProviderModels({ getRegisteredProviderIds: () => extension ? ["late"] : [],
      getAvailable: async () => [late], getModels: () => [late] });
    const runtime = { getModels: () => known ? [local, late] : [local], getAvailable: async () => [local] };
    const deferred = extension && !known;
    assert.deepEqual(deferredProviderModels(runtime), deferred ? [late] : []);
    const pick = await findDeferredStartupModel(runtime, scope && [scope], {
      defaultModel: ref(late), requestedModel: explicit ? ref(local) : undefined,
    });
    const expected = deferred && !explicit && scope !== "local/*";
    assert.deepEqual(pick?.model, expected ? late : undefined);
    assert.equal(pick?.thinkingLevelPin, expected && scope ? "high" : undefined);
  }
});

test("f98d16a2 同目录新切模解除旧等待，三次任务的登记与结算乱序不影响最新选择", async () => {
  for (const order of permutations([0, 1, 2])) {
    const cwd = `/draft/${order.join("")}`;
    const other = `${cwd}/other`;
    const independent = draft.beginDraftModelSwitch(other);
    const tasks = [];
    for (let i = 0; i < 3; i++) {
      const version = draft.beginDraftModelSwitch(cwd);
      const { promise, resolve } = Promise.withResolvers();
      draft.registerDraftModelSwitch(cwd, version, promise);
      const wait = draft.waitForDraftModelSwitchTask(cwd, draft.getDraftModelSwitch(cwd));
      tasks.push({ version, promise, resolve, wait });
    }
    assert.deepEqual(await Promise.all(tasks.slice(0, 2).map(x => x.wait)), [null, null]);
    let settled = false;
    for (const i of order) {
      const task = tasks[i];
      if (i !== 2) draft.registerDraftModelSwitch(cwd, task.version, task.promise);
      task.resolve({ model: ref(models[i]) });
      draft.settleDraftModelSwitch(cwd, task.version);
      settled ||= i === 2;
      assert.equal(draft.getDraftModelSwitch(cwd)?.task, settled ? undefined : tasks[2].promise);
      assert.equal(draft.isLatestDraftModelSwitch(cwd, task.version), i === 2);
      assert.ok(draft.isLatestDraftModelSwitch(other, independent));
    }
    assert.deepEqual(await tasks[2].wait, { model: ref(models[2]) });
  }
});

test("f367a838 范围标志和提供商名称独立穿过模型响应解析", () => {
  for (const [isScoped, providerName] of product([...bits, undefined, 1], ["Gateway", "", undefined, false])) {
    const { data } = parseModelsData({ models: {}, defaultModel: null, isScoped, thinkingLevelMaps: {}, thinkingLevels: {},
      thinkingLevelPins: {}, modelList: [{ ...models[0], name: "M", providerName, fastAvailable: false }] });
    assert.equal(data.isScoped, typeof isScoped === "boolean" ? isScoped : undefined);
    assert.equal(data.modelList[0].providerName, typeof providerName === "string" ? providerName : undefined);
  }
});

test("f87d8e95 f367a838 同代请求合并，项目或全局失效后旧请求不能覆盖或撤销新请求", async t => {
  t.after(() => invalidateModelsCache());
  for (const [global, scopeAll, oldFirst] of product(bits, bits, bits)) {
    invalidateModelsCache();
    const cwd = "/project";
    const id = cacheKey({ cwd, scopeAll });
    const old = Promise.withResolvers();
    const next = Promise.withResolvers();
    const one = loadModelsWithCache(id, () => old.promise);
    assert.equal(loadModelsWithCache(id, assert.fail), one);
    invalidateModelsCache(global ? undefined : cwd);
    const two = loadModelsWithCache(id, () => next.promise);
    assert.notEqual(one, two);
    for (const first of [oldFirst, !oldFirst]) {
      (first ? old : next).resolve(first ? "old" : "new");
      assert.equal(await (first ? one : two), first ? "old" : "new");
      if (first && oldFirst) assert.equal(loadModelsWithCache(id, assert.fail), two);
    }
    assert.equal(await loadModelsWithCache(id, assert.fail), "new");
  }
});

test("14c0c947 目录名以 #all 结尾时，两目录的两个范围独立缓存和失效", async t => {
  t.after(() => invalidateModelsCache());
  for (const dirs of [["/p", "/p#all"], ["/p#all", "/p#all#all"]]) {
    for (const target of dirs) {
      invalidateModelsCache();
      for (const [cwd, scopeAll] of product(dirs, [true, false])) {
        const value = { cwd, scopeAll };
        assert.deepEqual(await loadModelsWithCache(cacheKey({ cwd, scopeAll }), () => value), value);
      }
      invalidateModelsCache(target);
      for (const [cwd, scopeAll] of product(dirs, bits)) {
        const result = await loadModelsWithCache(cacheKey({ cwd, scopeAll }), () => "fresh");
        assert.deepEqual(result, cwd === target ? "fresh" : { cwd, scopeAll });
      }
    }
  }
});

test("084c337d 六种文件的创建、变长、删除分别使全局或项目缓存失效", async t => {
  const dir = await mkdtemp(join(tmpdir(), "model-usage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = join(dir, "project");
  await mkdir(join(cwd, ".pi"), { recursive: true });
  const calls = [];
  const guard = createModelsCacheFileGuard(path => calls.push(path));
  await guard(dir, cwd);
  assert.deepEqual(calls.splice(0), [undefined]);
  for (const file of ["settings.json", "models.json", "models-store.json", "auth.json", "pi-web-model-capabilities.json", ".pi/settings.json"]) {
    const local = file.startsWith(".pi/");
    const path = join(local ? cwd : dir, file);
    for (const body of ["{}", "{\"changed\":true}", null]) {
      if (body === null) await unlink(path);
      else await writeFile(path, body);
      await guard(dir, cwd);
      await guard(dir, cwd);
      assert.deepEqual(calls.splice(0), [local ? cwd : undefined], file);
    }
  }
});

test("ed840edf 77b69f1f de2e70be 活动分支优先显式模型，重记不同身份一次后幂等", () => {
  const changes = models.map(m => ({ type: "model_change", ...ref(m) }));
  const reply = { type: "message", message: { role: "assistant", provider: "old", model: "answer" } };
  for (const [x, y, model] of product([...changes, reply], [...changes, reply], models)) {
    const branch = [{ ...x, id: "1", parentId: null }, { ...y, id: "2", parentId: "1" }];
    const sibling = { ...changes[2], id: "3", parentId: "1" };
    const recorded = [y, x].find(e => e.type === "model_change");
    const read = () => getSessionSettings([...branch, sibling], branch.at(-1).id).model;
    assert.deepEqual(read(), recorded ? { provider: recorded.provider, modelId: recorded.modelId } : { provider: "old", modelId: "answer" });
    const manager = { getBranch: () => branch, appendModelChange(provider, modelId) {
      branch.push({ type: "model_change", id: `new${branch.length}`, parentId: branch.at(-1).id, provider, modelId });
    } };
    const changed = recorded && (recorded.provider !== model.provider || recorded.modelId !== model.id);
    for (let i = 0; i < 2; i++) AgentSessionWrapper.prototype.recordModelOnBranch.call({ inner: { model, sessionManager: manager } });
    assert.equal(branch.length, changed ? 3 : 2);
    if (recorded) assert.deepEqual(read(), ref(model));
  }
});

test("de2e70be 900e4d2b 运行时回退模型只对当前会话优先于文件记录", () => {
  for (const [override, sid, history, pending] of product(bits, [null, "a", "b"], bits, bits)) {
    const live = liveModel({ session: { id: "a" }, runtimeModel: sid && { sessionId: sid, model: "live" } });
    const displayed = currentModel({ currentModelOverride: override ? "pick" : null, liveModel: live,
      contextModel: history ? "history" : null, pendingModel: pending ? "pending" : null });
    assert.equal(displayed, override ? "pick" : sid === "a" ? "live" : history ? "history" : pending ? "pending" : null);
  }
});

const cell = current => ({ current });
test("de2e70be 9ade9bca 三次读取乱序返回时切模确认、思考选择与压缩事件各自隔离旧快照", () => {
  for (const order of permutations([1, 2, 3])) {
    for (const [confirmed, pending, changedAt] of product([0, 1, 2, 3], bits, [0, 1, 2, 3])) {
      const writes = [];
      let flags;
      const apply = makeSnapshot({ lastAppliedRuntimeSeqRef: cell(0), lastAppliedQueueSeqRef: cell(0),
        lastAppliedThinkingSeqRef: cell(0), queueStateGenerationRef: cell(0), thinkingChoiceRevisionRef: cell(1),
        compactionEpochRef: cell(1), runtimeBusySnapshotRef: cell(null), modelConfirmedThroughRef: cell(confirmed),
        modelSwitchPendingRef: cell(pending), sessionIdRef: cell("a"), setRuntimeModel: value => writes.push(value.model.modelId),
        applyRuntimeState: (_state, _usage, adopted) => { flags = adopted; } });
      let latest = 0;
      for (const seq of order) {
        const fresh = seq > latest;
        const revision = Number(seq > changedAt);
        apply({ seq, thinkingRevision: revision, compactionEpoch: revision, queueGeneration: 0 },
          { sessionId: "a", model: { provider: "p", id: String(seq) } });
        assert.equal(flags.thinking, fresh && seq > changedAt);
        assert.equal(flags.compaction, fresh && seq > changedAt);
        latest = Math.max(latest, seq);
        assert.equal(writes.at(-1), !pending && latest > confirmed ? String(latest) : undefined);
      }
    }
  }
});

test("9182fdfa 上下文用量只采纳当前轮次成功返回的最新值，允许未知用量", () => {
  for (const order of permutations([1, 2, 3])) {
    for (const kinds of product(...Array(3).fill(["ok", "null", "failed", "session", "run", "unmounted"]))) {
      const mounted = cell(true);
      const writes = [];
      const apply = makeUsage({ sessionHookMountedRef: mounted, sessionIdRef: cell("a"), promptRunIdRef: cell(1),
        contextUsageAppliedIdRef: cell(0), setContextUsage: value => writes.push(value) });
      const accepted = [];
      for (const id of order) {
        const kind = kinds[id - 1];
        mounted.current = kind !== "unmounted";
        const value = kind === "null" ? null : { tokens: id };
        if (kind !== "failed") apply(kind === "session" ? "b" : "a", kind === "run" ? 2 : 1, id, value);
        if (kind === "ok" || kind === "null") accepted.push(id);
        const best = Math.max(...accepted);
        assert.equal(writes.at(-1)?.tokens ?? writes.at(-1), !accepted.length ? undefined : kinds[best - 1] === "null" ? null : best);
        assert.equal(writes.length, new Set(accepted.map((_, i) => Math.max(...accepted.slice(0, i + 1)))).size);
      }
    }
  }
});

test("9182fdfa 9ade9bca 1d9e5f12 旧快照不能恢复压缩前的用量和速度", () => {
  const noop = () => {};
  const writes = [];
  const rates = [];
  const applyContextUsage = makeUsage({ sessionHookMountedRef: cell(true), sessionIdRef: cell("a"), promptRunIdRef: cell(1),
    contextUsageAppliedIdRef: cell(0), setContextUsage: usage => writes.push(usage.tokens) });
  const applyRuntimeState = makeState({
    applyContextUsage, setSessionThroughput: rate => rates.push(rate),
    setRunningCommands: noop, setFastEnabled: noop, setRuntimeFastAvailable: noop, applyShadowRuntimeState: noop,
    setIsCompacting: noop, updateQueuedMessages: noop, normalizeQueuedMessages: noop, modelSelectionActions: { setThinkingLevel: noop },
    extensionStatusKeyRevisionsRef: cell(new Map()), extensionWidgetKeyRevisionsRef: cell(new Map()),
    setExtensionStatuses: noop, setExtensionWidgets: noop, filterVisibleExtensionWidgets: noop, newSessionCwd: null,
  });
  const apply = makeSnapshot({ applyRuntimeState, lastAppliedRuntimeSeqRef: cell(0), lastAppliedQueueSeqRef: cell(0),
    lastAppliedThinkingSeqRef: cell(0), queueStateGenerationRef: cell(0), thinkingChoiceRevisionRef: cell(0),
    compactionEpochRef: cell(1), runtimeBusySnapshotRef: cell(null), modelConfirmedThroughRef: cell(0),
    modelSwitchPendingRef: cell(false), setRuntimeModel: noop });
  const read = (seq, compactionEpoch) => ({ seq, compactionEpoch, queueGeneration: 0, thinkingRevision: 0,
    usageRead: { sid: "a", runId: 1, requestId: seq } });
  const oldRate = { outputTokens: 7, generationMs: 400 };
  apply(read(2, 1), { contextUsage: { tokens: null } });
  for (const stale of [read(1, 0), read(1, 1), read(3, 0)]) {
    apply(stale, { contextUsage: { tokens: 900 }, throughput: oldRate });
  }
  assert.deepEqual({ writes, rates }, { writes: [null], rates: [undefined] });
});

test("0e78bbea 上下文窗口文本只接受正安全整数，规范化幂等，重置保留邻项", () => {
  const alphabet = ["0", "1", " ", ".", "e", "+"];
  for (let n = 0; n <= 4; n++) for (const chars of product(...Array(n).fill(alphabet))) {
    const text = chars.join("");
    const digits = [...text.trim()];
    const valid = digits.includes("1") && digits.every(x => x === "0" || x === "1");
    assert.equal(parseContextWindow(text), valid ? Number(text) : undefined, JSON.stringify(text));
  }
  assert.equal(parseContextWindow("9007199254740991"), Number.MAX_SAFE_INTEGER);
  assert.equal(parseContextWindow("9007199254740992"), undefined);
  for (const [p, id, value] of product(["p", "__proto__"], ["constructor", "__proto__", "a/b"], [" 003 ", 0.5])) {
    const config = { providers: { [p]: { modelOverrides: { [id]: { maxTokens: 2 }, other: { contextWindow: 8 } } } } };
    const original = structuredClone(config);
    const saved = normalizeContextWindowOverrides(withContextWindowOverride(config, p, id, value));
    assert.equal(saved.providers[p].modelOverrides[id].contextWindow, Number(value));
    assert.deepEqual(normalizeContextWindowOverrides(saved), saved);
    assert.deepEqual(withContextWindowOverride(saved, p, id, undefined), original);
    assert.deepEqual(config, original);
  }
});

const usage = n => ({ input: n, output: 2 * n, cacheRead: 3 * n, cacheWrite: 4 * n, cost: { total: n / 8 } });
const entries = [
  { type: "message", message: { role: "user" } },
  { type: "message", message: { role: "assistant", usage: usage(1), content: [{ type: "toolCall" }, { type: "text" }, { type: "toolCall" }] } },
  { type: "message", message: { role: "toolResult", usage: usage(2) } },
  { type: "message", message: { role: "system" } },
  { type: "compaction", usage: usage(4) }, { type: "branch_summary", usage: usage(8) }, { type: "usage", usage: usage(16) },
  { type: "model_change" },
];

test("93633c8c da1b28b2 全文件计量包含压缩、分支摘要和独立用量，追加非负记录不回退", () => {
  for (const ids of product(...Array(4).fill([...entries.keys()]))) {
    const counts = entries.map((_, i) => ids.filter(id => id === i).length);
    const n = counts[1] + 2 * counts[2] + 4 * counts[4] + 8 * counts[5] + 16 * counts[6];
    const file = ids.map(i => entries[i]);
    const stats = computeSessionStats(file);
    assert.deepEqual(stats, { userMessages: counts[0], assistantMessages: counts[1], toolCalls: counts[1] * 2,
      toolResults: counts[2], totalMessages: ids.filter(i => i < 4).length,
      tokens: { input: n, output: 2*n, cacheRead: 3*n, cacheWrite: 4*n, total: 10*n }, cost: n / 8 });
    const before = computeSessionStats(file.slice(0, -1));
    assert.ok(stats.cost >= before.cost && stats.tokens.total >= before.tokens.total);
  }
});

const statsBindings = {
  session: { id: "a" }, sessionIdRef: cell("a"), details: null, sessionStatsOverride: null,
  sessionThroughput: undefined, contextUsage: null, computeMessageStats, liveTotalActiveMs: null, sessionTotalActiveMs: 0,
};

test("71ee20c5 活跃时间取本会话快照与实时值的较大者", () => {
  for (const [sid, file, live, override] of product(["a", "b"], [0, 10, 30], [0, 10, 30], bits)) {
    const stats = makeStats({ ...statsBindings, sessionTotalActiveMs: file, liveTotalActiveMs: { sessionId: sid, value: live },
      sessionStatsOverride: override ? {} : null, fileStats: computeSessionStats([]), messages: [], entryIds: [] })();
    assert.equal(stats.totalActiveMs ?? 0, sid === "a" ? Math.max(file, live) : file);
  }
});

test("f6128cc3 任意分页前缀加实时后缀等于一次全文件统计，重复翻页不改快照", () => {
  const custom = { role: "custom", customType: "compaction" };
  for (const file of product(entries, entries, entries)) {
    const base = computeSessionStats(file);
    const original = structuredClone(base);
    const history = file.map(e => e.message ?? custom);
    for (const tail of product(entries.slice(0, 4), entries.slice(0, 4))) {
      const expected = computeSessionStats([...file, ...tail]);
      for (let start = 0; start <= history.length; start++) {
        const page = history.slice(start);
        const result = makeStats({ ...statsBindings, messages: [...page, custom, ...tail.map(e => e.message)],
          fileStats: base, entryIds: page.map((_, i) => String(start + i)) })();
        assert.deepEqual(result, { ...expected, sessionFile: undefined, sessionId: "a", sessionName: undefined });
      }
    }
    assert.deepEqual(base, original);
  }
});

test("1d9e5f12 四节点有序树的每个叶端只累计本分支最后一次压缩后的有效输出和耗时", () => {
  const kinds = [null, [2, 100], [7, 400], [0, 300], [9, 0]];
  for (const parents of product([-1], [0], [0, 1], [0, 1, 2])) {
    for (const values of product(kinds, kinds, kinds, kinds)) {
      const paths = [];
      const tree = values.map((v, i) => {
        const link = { id: String(i), parentId: i ? String(parents[i]) : null };
        paths.push(v ? [...(paths[parents[i]] ?? []), v] : []);
        return v ? { ...link, type: "message", message: { role: "assistant", usage: { output: v[0] }, durationMs: v[1] } }
          : { ...link, type: "compaction" };
      });
      for (const [i, path] of paths.entries()) {
        const valid = path.filter(([tokens, ms]) => tokens && ms);
        const sum = j => valid.reduce((n, pair) => n + pair[j], 0);
        assert.deepEqual(sinceCompactionThroughputFromEntries(tree, String(i)), valid.length ? { outputTokens: sum(0), generationMs: sum(1) } : undefined);
      }
    }
  }
});

test("5fd1e674 重挂载保留回复起点，半秒后只计加入以来的输出", () => {
  let timestamp = 0;
  for (const [initial, delta, ms] of product([0, 1000], [0, 1, 50], [0, 499, 500, 501, 1000])) {
    const id = streamRateKey({ provider: "p", model: "m", timestamp: ++timestamp });
    streamRateStart(id, initial, 1000);
    const start = streamRateStart(id, initial + delta, 1000 + ms);
    assert.deepEqual(start, { at: 1000, tokens: initial });
    assert.equal(streamTokensPerSecond(start, initial + delta, 1000 + ms), ms <= 500 ? null : delta / (ms / 1000));
  }
});

test("345112e6 百万进位边界不显示 1000k", () => {
  for (let n = 999000; n <= 1000000; n++) assert.equal(formatCompactCount(n), n < 999500 ? "999k" : "1.0M");
});

test("5921408b 家族用量按接口上限分批，任一批失败都不交付部分结果", async () => {
  assert.equal(MAX_SESSION_STATS_IDS, 200);
  for (const size of [0, 1, 199, 200, 201, 399, 400, 401]) {
    const ids = Array.from({ length: size }, (_, i) => `s${i}`);
    const batches = Math.ceil(size / 200);
    for (let fail = 0; fail <= batches; fail++) {
      const sent = [];
      const result = await fetchUsage(ids, undefined, async (_url, init) => {
        const chunk = JSON.parse(init.body).ids;
        assert.ok(chunk.length > 0 && chunk.length <= 200);
        sent.push(chunk);
        return { ok: sent.length !== fail, json: async () => ({ stats: Object.fromEntries(chunk.map(id => [id, { id }])) }) };
      });
      assert.equal(sent.length, fail || batches);
      assert.deepEqual(sent.flat(), ids.slice(0, fail ? 200 * fail : size));
      if (fail) assert.equal(result, null);
      else assert.deepEqual(Object.values(result).map(row => row.id), ids);
    }
  }
});
