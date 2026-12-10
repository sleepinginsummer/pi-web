import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  hasCollapsedMigrationCompleted,
  markCollapsedMigrationCompleted,
  readCollapsedCache,
  saveCollapsedCache,
} = await jiti.import("./sidebar-collapse-cache.ts");

function createStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem(key) {
      return values.get(key) ?? null;
    },
    setItem(key, value) {
      values.set(key, value);
    },
    removeItem(key) {
      values.delete(key);
    },
  };
}

test("按三类折叠写入并可读回", () => {
  const storage = createStorage();
  saveCollapsedCache({
    collapsedProjects: ["/workspace/a"],
    collapsedTopPinnedProjects: ["/workspace/b"],
    collapsedTeams: ["team-1"],
  }, storage);
  assert.deepEqual(readCollapsedCache(storage), {
    projects: ["/workspace/a"],
    topPinnedProjects: ["/workspace/b"],
    teams: ["team-1"],
  });
});

test("全部展开时清掉对应存储键", () => {
  const storage = createStorage({
    "pi-web:collapsed-projects": '["/workspace/a"]',
    "pi-web:collapsed-top-pinned-projects": '["/workspace/b"]',
    "pi-web:collapsed-teams": '["team-1"]',
  });
  saveCollapsedCache({ collapsedProjects: [], collapsedTopPinnedProjects: [], collapsedTeams: [] }, storage);
  assert.equal(storage.values.has("pi-web:collapsed-projects"), false);
  assert.equal(storage.values.has("pi-web:collapsed-top-pinned-projects"), false);
  assert.equal(storage.values.has("pi-web:collapsed-teams"), false);
});

test("项目键归一化成路径身份，团队键保持原样", () => {
  const storage = createStorage({
    "pi-web:collapsed-projects": '["/workspace/a/", "/workspace/a", "/workspace/b"]',
  });
  assert.deepEqual(readCollapsedCache(storage).projects, ["/workspace/a", "/workspace/b"]);
});

test("忽略坏数据、非字符串项和异常存储", () => {
  assert.deepEqual(readCollapsedCache(createStorage({ "pi-web:collapsed-teams": "not-json" })).teams, []);
  assert.deepEqual(
    readCollapsedCache(createStorage({ "pi-web:collapsed-teams": '["team-1",42,""]' })).teams,
    ["team-1"],
  );
  const unavailable = {
    getItem() { throw new Error("blocked"); },
    setItem() { throw new Error("blocked"); },
    removeItem() { throw new Error("blocked"); },
  };
  assert.deepEqual(readCollapsedCache(unavailable), { projects: [], topPinnedProjects: [], teams: [] });
  assert.doesNotThrow(() => saveCollapsedCache({ collapsedProjects: ["/a"], collapsedTopPinnedProjects: [], collapsedTeams: [] }, unavailable));
  assert.doesNotThrow(() => saveCollapsedCache({ collapsedProjects: [], collapsedTopPinnedProjects: [], collapsedTeams: [] }, null));
  assert.deepEqual(readCollapsedCache(null), { projects: [], topPinnedProjects: [], teams: [] });
});

test("迁移标记只写一次，读不到存储时按已完成处理", () => {
  const storage = createStorage();
  assert.equal(hasCollapsedMigrationCompleted(storage), false);
  markCollapsedMigrationCompleted(storage);
  assert.equal(hasCollapsedMigrationCompleted(storage), true);

  const unavailable = {
    getItem() { throw new Error("blocked"); },
    setItem() { throw new Error("blocked"); },
    removeItem() {},
  };
  assert.equal(hasCollapsedMigrationCompleted(unavailable), true);
  assert.doesNotThrow(() => markCollapsedMigrationCompleted(unavailable));
  assert.equal(hasCollapsedMigrationCompleted(null), true);
});
