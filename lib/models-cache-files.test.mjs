import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, stat, utimes, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url);
const { createModelsCacheFileGuard } = await jiti.import("./models-cache-files.ts");
const { invalidateModelsCache, loadModelsWithCache, modelsCacheKey } = await jiti.import("./models-cache.ts");

const data = (id) => ({ models: {}, modelList: [{ id }], defaultModel: null });

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-model-cache-files-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const first = join(root, "first");
  const second = join(root, "second");
  await Promise.all([agentDir, join(first, ".pi"), join(second, ".pi")].map((path) => mkdir(path, { recursive: true })));
  invalidateModelsCache();
  return { agentDir, first, second, guard: createModelsCacheFileGuard() };
}

for (const name of ["settings.json", "models.json", "models-store.json", "auth.json", "pi-web-model-capabilities.json"]) {
  test(`${name} 外部创建、替换和删除使所有目录及 all 列表失效`, async (t) => {
    const { agentDir, first, second, guard } = await fixture(t);
    const path = join(agentDir, name);
    await guard(agentDir, first);
    await guard(agentDir, second);
    for (const change of [
      () => writeFile(path, "old"),
      async () => {
        await writeFile(`${path}.next`, "new");
        await rename(`${path}.next`, path);
      },
      () => rm(path),
    ]) {
      invalidateModelsCache();
      const keys = [first, modelsCacheKey(first, true), second, modelsCacheKey(second, true)];
      for (const key of keys) {
        await loadModelsWithCache(key, async () => data("old"));
      }
      await change();
      await guard(agentDir, first);
      // 全局变化在第一个目录读到时就清理其它目录，不等待其它目录自己检查。
      for (const key of keys) {
        assert.deepEqual(await loadModelsWithCache(key, async () => data("new")), data("new"));
      }
    }
  });
}

test("文件未变时命中缓存，项目配置变化只清理本项目", async (t) => {
  const { agentDir, first, second, guard } = await fixture(t);
  await guard(agentDir, first);
  await guard(agentDir, second);
  for (const key of [first, modelsCacheKey(first, true), second]) await loadModelsWithCache(key, async () => data("old"));
  await guard(agentDir, first);
  assert.deepEqual(await loadModelsWithCache(first, async () => data("unexpected")), data("old"));
  await writeFile(join(first, ".pi", "settings.json"), "{}");
  await guard(agentDir, first);
  for (const key of [first, modelsCacheKey(first, true)]) {
    assert.deepEqual(await loadModelsWithCache(key, async () => data("new")), data("new"));
  }
  assert.deepEqual(await loadModelsWithCache(second, async () => data("unexpected")), data("old"));
});

test("同大小且恢复 mtime 的模型修改仍会失效", async (t) => {
  const { agentDir, first, guard } = await fixture(t);
  const path = join(agentDir, "models.json");
  await writeFile(path, "old");
  await guard(agentDir, first);
  await loadModelsWithCache(first, async () => data("old"));
  const before = await stat(path);
  await writeFile(path, "new");
  await utimes(path, before.atime, before.mtime);
  await guard(agentDir, first);
  assert.deepEqual(await loadModelsWithCache(first, async () => data("new")), data("new"));
});
