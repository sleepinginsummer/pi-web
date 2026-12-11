import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runConcurrentCases } from "./concurrent-cases.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const entry = join(root, "e2e/run.mjs");
const args = process.argv.slice(2);
const mode = process.env.E2E_SERVER_MODE || "dev";
const concurrency = Number(process.env.E2E_LAYOUT_CONCURRENCY ?? 2);
assert.ok(Number.isSafeInteger(concurrency) && concurrency >= 1 && concurrency <= 4, "E2E_LAYOUT_CONCURRENCY 必须是 1 到 4 的整数");
const active = new Set();
let interrupted = false;
const interrupt = () => {
  interrupted = true;
  process.exitCode = 1;
  for (const child of active) child.kill("SIGTERM");
};
process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);

async function run({ name, args: childArgs, shard }) {
  if (interrupted) throw new Error("e2e 已被中止");
  const startedAt = performance.now();
  console.log(`START: 独立 e2e 进程 ${name}`);
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...childArgs], {
      cwd: root,
      env: {
        ...process.env,
        E2E_ARTIFACT_SUBDIR: name,
        ...(shard ? { E2E_LAYOUT_SHARD: shard } : {}),
      },
      stdio: "inherit",
    });
    active.add(child);
    child.once("error", (error) => { active.delete(child); reject(error); });
    child.once("exit", (code, signal) => {
      active.delete(child);
      if (code === 0) resolve();
      else reject(new Error(`${name} e2e 失败：${signal ?? code}`));
    });
  });
  console.log(`PASS: 独立 e2e 进程 ${name}，耗时 ${((performance.now() - startedAt) / 1000).toFixed(1)}s`);
}

try {
  // 多个 next dev 会抢同一份 .next/dev/lock；开发模式与串行排查继续走原入口。
  if (mode !== "start" || concurrency === 1 || args.includes("--task-returns-only")) {
    console.log("e2e 使用单进程；生产模式可通过 E2E_LAYOUT_CONCURRENCY=2 开启独立后端并发");
    await run({ name: "serial", args });
  } else {
    // 每个子进程创建自己的临时 agentDir、后端端口、浏览器和模型服务；只共享只读构建产物。
    const cases = args.includes("--layout-only") ? [] : [{ name: "core", args: [...args, "--skip-layout"] }];
    for (let index = 1; index <= concurrency; index++) {
      cases.push({ name: `layout-${index}-of-${concurrency}`, args: ["--layout-only"], shard: `${index}/${concurrency}` });
    }
    console.log(`e2e 独立进程并发数：${concurrency}`);
    await runConcurrentCases(cases, concurrency, run);
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
}
