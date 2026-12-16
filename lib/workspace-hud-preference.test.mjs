import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  defaultWorkspaceHudSections,
  loadWorkspaceHudCollapsed,
  loadWorkspaceHudMcpExpandedServers,
  loadWorkspaceHudMcpOpen,
  loadWorkspaceHudSections,
  loadWorkspaceHudSubagentsVisible,
  saveWorkspaceHudCollapsed,
  saveWorkspaceHudMcpExpandedServers,
  saveWorkspaceHudMcpOpen,
  saveWorkspaceHudSections,
  saveWorkspaceHudSubagentsVisible,
} = await jiti.import("./workspace-hud-preference.ts");

function createStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
    dump() {
      return Object.fromEntries(store);
    },
  };
}

test("整卡折叠没有保存过时返回 null，保存后可在新会话读取", () => {
  const storage = createStorage();
  assert.equal(loadWorkspaceHudCollapsed(storage), null);

  saveWorkspaceHudCollapsed(true, storage);
  assert.equal(loadWorkspaceHudCollapsed(storage), true);

  saveWorkspaceHudCollapsed(false, storage);
  assert.equal(loadWorkspaceHudCollapsed(storage), false);

  assert.equal(loadWorkspaceHudCollapsed(createStorage({ "pi-web:workspace-hud-collapsed": "maybe" })), null);
});

test("栏目开合默认全部收起，部分或损坏的 JSON 不会破坏其余默认值", () => {
  const storage = createStorage();
  assert.deepEqual(loadWorkspaceHudSections(storage), defaultWorkspaceHudSections());

  saveWorkspaceHudSections({ ...defaultWorkspaceHudSections(), changes: true, servers: true }, storage);
  assert.deepEqual(loadWorkspaceHudSections(storage), {
    ...defaultWorkspaceHudSections(),
    changes: true,
    servers: true,
  });

  const partial = createStorage({
    "pi-web:workspace-hud-sections": JSON.stringify({ changes: true, artifacts: "yes", unknown: true }),
  });
  assert.deepEqual(loadWorkspaceHudSections(partial), {
    ...defaultWorkspaceHudSections(),
    changes: true,
  });

  const broken = createStorage({ "pi-web:workspace-hud-sections": "{not-json" });
  assert.deepEqual(loadWorkspaceHudSections(broken), defaultWorkspaceHudSections());
});

test("子代理入口默认显示，隐藏状态跨会话记住", () => {
  const storage = createStorage();
  assert.equal(loadWorkspaceHudSubagentsVisible(storage), true);

  saveWorkspaceHudSubagentsVisible(false, storage);
  assert.equal(loadWorkspaceHudSubagentsVisible(storage), false);

  saveWorkspaceHudSubagentsVisible(true, storage);
  assert.equal(loadWorkspaceHudSubagentsVisible(storage), true);
});

test("MCP 栏目开合与服务器展开状态可保存并过滤无效项", () => {
  const storage = createStorage();
  assert.equal(loadWorkspaceHudMcpOpen(storage), false);
  assert.deepEqual(loadWorkspaceHudMcpExpandedServers(storage), {});

  saveWorkspaceHudMcpOpen(true, storage);
  assert.equal(loadWorkspaceHudMcpOpen(storage), true);

  saveWorkspaceHudMcpExpandedServers({ "user:web": true, "project:docs": false }, storage);
  assert.deepEqual(loadWorkspaceHudMcpExpandedServers(storage), { "user:web": true, "project:docs": false });

  const broken = createStorage({
    "pi-web:workspace-hud-mcp-expanded-servers": JSON.stringify({ "user:web": true, bad: "yes" }),
  });
  assert.deepEqual(loadWorkspaceHudMcpExpandedServers(broken), { "user:web": true });
});

test("localStorage 抛错时读写不崩溃并退回默认值", () => {
  const brokenStorage = {
    getItem() { throw new Error("blocked"); },
    setItem() { throw new Error("blocked"); },
  };
  assert.equal(loadWorkspaceHudCollapsed(brokenStorage), null);
  assert.equal(loadWorkspaceHudSubagentsVisible(brokenStorage), true);
  assert.equal(loadWorkspaceHudMcpOpen(brokenStorage), false);
  assert.deepEqual(loadWorkspaceHudSections(brokenStorage), defaultWorkspaceHudSections());
  assert.doesNotThrow(() => saveWorkspaceHudCollapsed(true, brokenStorage));
  assert.doesNotThrow(() => saveWorkspaceHudSections(defaultWorkspaceHudSections(), brokenStorage));
  assert.doesNotThrow(() => saveWorkspaceHudSubagentsVisible(false, brokenStorage));
  assert.doesNotThrow(() => saveWorkspaceHudMcpOpen(true, brokenStorage));
  assert.doesNotThrow(() => saveWorkspaceHudMcpExpandedServers({}, brokenStorage));
});
