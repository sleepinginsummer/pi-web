#!/usr/bin/env node
// 用同一份 TypeScript 夹具在独立进程间测 jiti 磁盘缓存，不加载真实扩展或创建会话。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const suppliedLoader = process.argv.indexOf("--loader");
const loaderPath = suppliedLoader >= 0 ? process.argv[suppliedLoader + 1]
  : join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "core/extensions/loader.js");
if (!loaderPath) throw new Error("--loader 需要 SDK loader.js 的绝对路径");

if (process.argv.includes("--child")) {
  const fixture = process.argv[process.argv.indexOf("--fixture") + 1];
  const { createJiti } = createRequire(loaderPath)("jiti");
  const reference = createJiti(loaderPath, { moduleCache: false });
  const transform = reference.options.transform;
  let transforms = 0;
  const jiti = createJiti(loaderPath, { moduleCache: false, transform(options) {
    transforms += 1;
    return transform(options);
  } });
  const startedAt = performance.now();
  const result = await jiti.import(fixture);
  assert.equal(result.answer, 42);
  console.log(JSON.stringify({ fsCache: jiti.options.fsCache, moduleCache: jiti.options.moduleCache,
    transforms, elapsedMs: Number((performance.now() - startedAt).toFixed(2)) }));
} else {
  const artifacts = mkdtempSync(join(tmpdir(), "pi-web-jiti-cache-"));
  const fixture = join(artifacts, "fixture.ts");
  writeFileSync(fixture, "enum Value { answer = 42 }\nexport const answer: number = Value.answer;\n");
  const run = () => {
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--child", "--loader", loaderPath, "--fixture", fixture], {
      encoding: "utf8", env: { ...process.env, JITI_DEBUG: "0" }, timeout: 30_000,
    });
    if (child.error) throw child.error;
    if (child.status !== 0) throw new Error(child.stderr || child.stdout || "缓存测量进程失败");
    return JSON.parse(child.stdout.trim());
  };
  const cold = run();
  const warm = run();
  const hit = cold.transforms > 0 && warm.transforms === 0;
  console.log(JSON.stringify({ loaderPath, artifacts, cold, warm, hit }, null, 2));
  if (cold.fsCache !== false && !hit) process.exitCode = 1;
}
