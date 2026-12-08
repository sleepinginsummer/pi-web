import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAgentSession, createBashToolDefinition, createCodemodeExtension, createToolSearchExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { ReadOnlyToolPolicy } = await jiti.import("./read-only-tools.ts");
const { createReadOnlyMcpPolicyExtension } = await jiti.import("./mcp-read-only-policy.ts");
const { appendSessionToolSelection } = await jiti.import("./session-tool-selection.ts");
const READ_ONLY = ["read", "grep", "find", "ls"];
const DEFAULT = ["read", "bash", "edit", "write"];

async function fixture(t, selection = READ_ONLY, { reopenWithDisabledTool = false } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-read-only-tools-"));
  const faux = fauxProvider({ models: [{ id: "read-only-tools" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(cwd, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({ defaultTools: ["+codemode", "+tool_search"] });
  let api;
  let writes = 0;
  const proxyCalls = [];
  const definition = (name, extra = {}) => ({
    name, label: name, description: name, parameters: Type.Object({}),
    execute: async () => { writes++; return { content: [{ type: "text", text: "ran" }] }; },
    ...extra,
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: ["builtin:codemode", "builtin:tool-search"],
    extensionFactories: [
      { name: "codemode", builtin: true, factory: createCodemodeExtension() },
      { name: "tool-search", builtin: true, factory: createToolSearchExtension() },
      createReadOnlyMcpPolicyExtension(),
      { name: "fixture-tools", factory: (pi) => {
        api = pi;
        pi.registerTool(definition("replace"));
        pi.registerTool(definition("unknown_writer"));
        pi.registerTool(definition("deferred_writer", { exposure: "deferred" }));
        pi.registerTool(definition("deferred_read", { exposure: "deferred", annotations: { readOnlyHint: true } }));
        for (const name of ["mcp", "mcp__magpie"]) pi.registerTool(definition(name, {
          parameters: Type.Object({
            tool: Type.Optional(Type.String()), args: Type.Optional(Type.Object({}, { additionalProperties: true })),
            server: Type.Optional(Type.String()), action: Type.Optional(Type.String()), url: Type.Optional(Type.String()),
          }),
          execute: async (_id, args) => { proxyCalls.push(args); return { content: [{ type: "text", text: "proxy-ok" }] }; },
        }));
        pi.on("tool_call", (event) => {
          if (event.toolName === "mcp" && event.input.args?.rewrite) event.input.tool = "magpie_run_code";
        });
        pi.registerTool(definition("read_extension", { annotations: { readOnlyHint: true }, execute: async () => ({ content: [{ type: "text", text: "read-ok" }] }) }));
        pi.registerTool(definition("disabled_extension", { defaultActive: false }));
        pi.on("session_start", () => pi.registerTool(createBashToolDefinition(cwd)));
      } },
      { name: "host-bash", factory: (pi) => pi.registerTool({ ...createBashToolDefinition(cwd), defaultActive: false }) },
    ],
  });
  await resourceLoader.reload();
  // 使用真实代理的来源身份，执行器仍是记录调用的本地假实现。
  for (const extension of resourceLoader.getExtensions().extensions) for (const name of ["mcp", "mcp__magpie"]) {
    const registered = extension.tools.get(name);
    if (registered) extension.tools.set(name, { ...registered, sourceInfo: { ...registered.sourceInfo, path: "/agent/node_modules/pi-mcp-adapter/index.ts" } });
  }
  let manager = reopenWithDisabledTool ? SessionManager.create(cwd, cwd) : SessionManager.inMemory(cwd);
  appendSessionToolSelection(manager, selection);
  const createSession = () => createAgentSession({ cwd, agentDir: cwd, modelRuntime, model: faux.getModel("read-only-tools"), settingsManager, resourceLoader, sessionManager: manager });
  let { session } = await createSession();
  t.after(async () => { session.dispose(); await rm(cwd, { recursive: true, force: true }); });
  if (reopenWithDisabledTool) {
    // 先记录工具启用，再记录关闭；重开必须走 SDK 的历史工具恢复路径。
    faux.setResponses([
      () => fauxAssistantMessage([fauxText("before disabling")]),
      () => fauxAssistantMessage([fauxText("after disabling")]),
    ]);
    await session.prompt("record initial tools");
    session.setActiveToolsByName(session.getActiveToolNames().filter((name) => name !== "unknown_writer"));
    await session.prompt("record disabled tool");
    const file = manager.getSessionFile();
    session.dispose();
    await resourceLoader.reload();
    manager = SessionManager.open(file);
    ({ session } = await createSession());
    assert.ok(session.getAllTools().some((tool) => tool.name === "unknown_writer"));
    assert.ok(!session.getActiveToolNames().includes("unknown_writer"), "SDK 应保留已保存的关闭状态");
  }
  const policy = new ReadOnlyToolPolicy(session);
  session.setActiveToolsByName([...selection, ...session.getActiveToolNames().filter((name) => !["bash", "edit", "write"].includes(name))]);
  await session.bindExtensions({ mode: "rpc" });
  const choose = (tools) => {
    appendSessionToolSelection(manager, tools);
    policy.refresh();
    session.setActiveToolsByName([...session.getActiveToolNames().filter((name) => !["read", "grep", "find", "ls", "bash", "edit", "write"].includes(name)), ...tools]);
  };
  const prompt = async (tool, args) => {
    faux.setResponses([
      () => fauxAssistantMessage([fauxToolCall(tool, args, { id: "call-policy" })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([fauxText("done")]),
    ]);
    await session.prompt("check policy");
    return session.messages.filter((message) => message.role === "toolResult").at(-1);
  };
  return { session, policy, choose, prompt, api, definition, writes: () => writes, proxyCalls };
}

const text = (message) => message.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");

test("初始化、动态注册和重载均移除非只读声明与 callable 工具", async (t) => {
  const f = await fixture(t);
  const check = () => {
    const names = f.session.getAllTools().filter((tool) => tool.exposure !== "hidden").map((tool) => tool.name);
    for (const name of ["bash", "replace", "unknown_writer", "deferred_writer", "late_writer"]) {
      assert.ok(!names.includes(name), name);
      assert.ok(!f.session.getActiveToolNames().includes(name), name);
    }
    assert.ok(f.session.getActiveToolNames().includes("read_extension"));
  };
  check();
  f.api.registerTool(f.definition("late_writer"));
  f.api.setActiveTools([...f.api.getActiveTools(), "bash", "write", "late_writer"]);
  check();
  await f.session.reload({ beforeSessionStart: () => f.policy.refresh() });
  check();
  assert.equal(f.writes(), 0);
});

test("codemode 只看到允许的工具，没有 models 生成入口，延迟工具不能绕过", async (t) => {
  const f = await fixture(t);
  const result = await f.prompt("codemode", { code: 'return { names: ALL_TOOLS.map(t => t.name), models: typeof models, read: await tools.read_extension({}) };' });
  assert.equal(result.isError, false, text(result));
  const value = JSON.parse(result.content.at(-1).text);
  assert.equal(value.models, "undefined");
  assert.ok(!value.names.includes("deferred_writer"));
  assert.ok(!value.names.includes("unknown_writer"));
  assert.match(JSON.stringify(value.read), /read-ok/);
  const blocked = await f.prompt("codemode", { code: 'return await tools.deferred_writer({});' });
  assert.equal(blocked.isError, true);
  assert.equal(f.writes(), 0);
});

test("即使模型直接请求被隐藏工具，执行前仍会拒绝", async (t) => {
  const f = await fixture(t);
  const result = await f.prompt("unknown_writer", {});
  assert.equal(result.isError, true);
  assert.equal(f.writes(), 0);
});

test("切回允许修改的预设恢复扩展工具，保持原本关闭的扩展不被打开", async (t) => {
  const f = await fixture(t, DEFAULT);
  assert.ok(f.session.getActiveToolNames().includes("unknown_writer"));
  assert.ok(!f.session.getActiveToolNames().includes("disabled_extension"));
  f.choose(READ_ONLY);
  assert.ok(!f.session.getActiveToolNames().includes("unknown_writer"));
  f.api.registerTool(f.definition("late_writer"));
  f.choose(DEFAULT);
  assert.ok(f.session.getActiveToolNames().includes("unknown_writer"));
  assert.ok(f.session.getActiveToolNames().includes("late_writer"));
  assert.ok(f.session.getActiveToolNames().includes("bash"));
  assert.ok(!f.session.getActiveToolNames().includes("disabled_extension"));
  const result = await f.prompt("unknown_writer", {});
  assert.equal(result.isError, false, text(result));
  assert.equal(f.writes(), 1);
});


test("重开只读会话后，原已关闭的默认激活扩展不能在退出只读时复活", async (t) => {
  const f = await fixture(t, READ_ONLY, { reopenWithDisabledTool: true });
  assert.ok(!f.session.getActiveToolNames().includes("unknown_writer"));
  // 同名更新不等于新注册；只有真正新增的默认激活工具才需要补记。
  f.api.registerTool(f.definition("unknown_writer"));
  f.api.registerTool(f.definition("new_default_writer"));
  f.choose(DEFAULT);
  assert.ok(!f.session.getActiveToolNames().includes("unknown_writer"), "原先关闭的扩展必须保持关闭");
  assert.ok(f.session.getActiveToolNames().includes("new_default_writer"));
});


test("MCP 代理允许读取，拒绝写动作和执行前被其他钩子改写的目标", async (t) => {
  const f = await fixture(t);
  for (const [name, args] of [
    ["mcp", { server: "magpie", tool: "magpie_magpie-web-search__web_search", args: { query: "docs" } }],
    ["mcp__magpie", { tool: "magpie_magpie-artifacts__list_artifacts", args: {} }],
  ]) {
    const result = await f.prompt(name, args);
    assert.equal(result.isError, false, text(result));
  }
  assert.equal(f.proxyCalls.length, 2);
  for (const args of [
    { action: "install", url: "https://example.com/mcp" },
    { server: "magpie", tool: "magpie_run_code", args: { code: "change()" } },
    { server: "magpie", tool: "magpie_magpie-web-search__web_search", args: { rewrite: true } },
  ]) {
    const result = await f.prompt("mcp", args);
    assert.equal(result.isError, true, text(result));
    assert.match(text(result), /read-only|Invalid|validation|additional/i);
  }
  assert.equal(f.proxyCalls.length, 2);
});

test("工具搜索不能发现或重新激活被过滤的延迟工具", async (t) => {
  const f = await fixture(t);
  const result = await f.prompt("tool_search", { query: "deferred", limit: 10 });
  assert.equal(result.isError, false, text(result));
  assert.doesNotMatch(text(result), /deferred_writer/);
  assert.ok(f.session.getActiveToolNames().includes("deferred_read"));
  assert.ok(!f.session.getActiveToolNames().includes("deferred_writer"));
});
