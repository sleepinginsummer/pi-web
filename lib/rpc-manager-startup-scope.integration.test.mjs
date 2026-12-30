import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const root = await mkdtemp(join(tmpdir(), "pi-web-startup-scope-"));
process.env.PI_CODING_AGENT_DIR = root;
process.env.HOME = root;
process.env.PI_OFFLINE = "1";
const { DefaultResourceLoader, ModelRuntime } = await import("@earendil-works/pi-coding-agent");
const { AgentSessionWrapper, startRpcSession } = await createJiti(import.meta.url).import("./rpc-manager.ts");
const cwd = join(root, "project");
await mkdir(cwd);
test.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));

const model = (modelId) => ({ provider: "local-test", modelId });
async function configure(ids, enabledModels) {
  await writeFile(join(root, "models.json"), JSON.stringify({ providers: { "local-test": {
    api: "openai-completions", baseUrl: "http://localhost:1", apiKey: "fake", models: ids.map((id) => ({ id })),
  } } }));
  await writeFile(join(root, "settings.json"), JSON.stringify({
    defaultProvider: "local-test", defaultModel: ids[0], enabledModels,
  }));
}

async function start(t, initialModel, allowInitialModelFallback = false) {
  const { session } = await startRpcSession(`__new__${crypto.randomUUID()}`, "", cwd, {
    initialModel, initialModelExplicit: false, allowInitialModelFallback,
  });
  t.after(() => session.shutdown());
  await session.waitUntilReady();
  return session.inner;
}

test("ordinary startup checks availability once before binding for default and visible choices", async (t) => {
  const reads = new Map();
  const available = ModelRuntime.prototype.getAvailable;
  t.mock.method(ModelRuntime.prototype, "getAvailable", function (...args) {
    reads.set(this, (reads.get(this) ?? 0) + 1);
    return available.apply(this, args);
  });
  const beforeBinding = new Map();
  const bind = AgentSessionWrapper.prototype.beginExtensionBinding;
  t.mock.method(AgentSessionWrapper.prototype, "beginExtensionBinding", function (...args) {
    beforeBinding.set(this.inner, reads.get(this.inner.modelRuntime));
    return bind.apply(this, args);
  });
  for (const scope of [undefined, ["local-test/*"], ["missing/*"]]) {
    await configure(["a", "b"], scope);
    for (const choice of [undefined, model("b")]) {
      const session = await start(t, choice);
      assert.equal(session.model.id, choice?.modelId ?? "a");
      assert.equal(beforeBinding.get(session), 1);
    }
  }
});

test("explicit choices outside the scope, missing choices and fallback retain SDK availability checks", async (t) => {
  await configure(["a", "b"], ["local-test/a"]);
  assert.equal((await start(t, model("b"))).model.id, "b");
  await configure(["a"], ["local-test/a"]);
  await assert.rejects(start(t, model("b")), /Model is not available/);
  assert.equal((await start(t, model("b"), true)).model.id, "a");
});

test("a configuration change during service creation rejects the stale start and permits a fresh retry", async (t) => {
  await configure(["a"], ["local-test/*"]);
  const reload = DefaultResourceLoader.prototype.reload;
  const id = `__new__${crypto.randomUUID()}`;
  t.mock.method(DefaultResourceLoader.prototype, "reload", async function (...args) {
    await reload.apply(this, args);
    await configure(["b"], ["local-test/*"]);
  }, { times: 1 });
  await assert.rejects(startRpcSession(id, "", cwd), /模型配置在 runtime 创建期间发生变化/);
  const { session } = await startRpcSession(id, "", cwd);
  t.after(() => session.shutdown());
  await session.waitUntilReady();
  assert.equal(session.inner.model.id, "b");
});

test("concurrent sessions have independent services and later starts see configuration changes", async (t) => {
  await configure(["a", "b"], ["local-test/*"]);
  const [first, second] = await Promise.all([start(t, model("a")), start(t, model("b"))]);
  for (const key of ["modelRuntime", "settingsManager", "resourceLoader"]) {
    assert.ok(first[key]);
    assert.notEqual(first[key], second[key]);
  }
  assert.notEqual(first.resourceLoader.getExtensions().runtime, second.resourceLoader.getExtensions().runtime);
  assert.notEqual(first.modelRuntime.getModel("local-test", "a"), second.modelRuntime.getModel("local-test", "a"));
  await configure(["c"], ["local-test/c"]);
  assert.equal((await start(t)).model.id, "c");
  assert.deepEqual([first.model.id, second.model.id], ["a", "b"]);
});
