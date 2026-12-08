import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const { readLaunchConfigs } = await createJiti(import.meta.url).import("./dev-server-config.ts");

test("配置缓存识别创建、同大小原子替换和删除，调用方修改不污染缓存", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-launch-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, ".pi"));
  const path = join(dir, ".pi", "launch.json");
  assert.deepEqual(await readLaunchConfigs(dir), { configs: [], errors: [] });
  const contents = (port) => JSON.stringify({ configurations: [{ name: "web", runtimeExecutable: "npm", runtimeArgs: ["run", "dev"], port }] });
  writeFileSync(path, contents(4000));
  const first = await readLaunchConfigs(dir);
  first.configs[0].runtimeArgs.push("mutated");
  assert.deepEqual((await readLaunchConfigs(dir)).configs[0].runtimeArgs, ["run", "dev"]);
  writeFileSync(path + ".next", contents(4001));
  renameSync(path + ".next", path);
  assert.equal((await readLaunchConfigs(dir)).configs[0].port, 4001);
  writeFileSync(path, "{");
  assert.equal((await readLaunchConfigs(dir)).errors.length, 1);
  writeFileSync(path, contents(4002));
  assert.equal((await readLaunchConfigs(dir)).configs[0].port, 4002);
  unlinkSync(path);
  assert.deepEqual(await readLaunchConfigs(dir), { configs: [], errors: [] });
});
