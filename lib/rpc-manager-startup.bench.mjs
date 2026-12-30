// node lib/rpc-manager-startup.bench.mjs [采样次数] [技能数量] [可选的对照模块路径]
// 运行本地 SDK 服务。各阶段有嵌套（如 reload 包含 resolve），不能直接相加。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const samples = Number(process.argv[2] ?? 100);
const skills = Number(process.argv[3] ?? 0);
const root = mkdtempSync(join(tmpdir(), "rpc-bench-"));
const cwd = join(root, "project");
const agent = join(root, "agent");
Object.assign(process.env, { HOME: root, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1" });

function setup() {
  mkdirSync(cwd);
  mkdirSync(agent);
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { bench: {
    api: "openai-completions", baseUrl: "http://localhost:1", apiKey: "fake", models: [{ id: "test" }],
  } } }));
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "bench", defaultModel: "test" }));
  for (let i = 0; i < skills; i++) {
    const dir = join(agent, "skills", `sample-${i}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `---\nname: sample-${i}\ndescription: A sample\n---\nTest`);
  }
}

let row;
function measure(target, key) {
  const original = target[key];
  target[key] = async function (...args) {
    const current = row;
    const label = key === "getAvailable" && current.total !== undefined ? "postStartupAvailability" : key;
    const index = (current[`${label}Count`] ?? 0) + 1;
    current[`${label}Count`] = index;
    const start = performance.now();
    try {
      return await original.apply(this, args);
    } finally {
      current[`${label}${index}`] = performance.now() - start;
    }
  };
}

const info = console.info;
function report(label, rows) {
  info(label, { samples, skills }, "p50 / p95 (ms)");
  for (const key of Object.keys(rows[0])) {
    if (key.endsWith("Count") || !rows.every((r) => Number.isFinite(r[key]))) continue;
    const sorted = rows.map((r) => r[key]).sort((a, b) => a - b);
    info(key, ...[0.5, 0.95].map((p) => sorted[Math.ceil(sorted.length * p) - 1].toFixed(2)));
  }
}

try {
  setup();
  const { ModelRuntime, DefaultResourceLoader, DefaultPackageManager } = await import("@earendil-works/pi-coding-agent");
  const jiti = createJiti(import.meta.url);
  const modules = ["./rpc-manager.ts", ...process.argv.slice(4, 5)];
  const runs = await Promise.all(modules.map(async (path) => ({
    path, rows: [], startRpcSession: (await jiti.import(path)).startRpcSession,
  })));
  measure(ModelRuntime, "create");
  measure(ModelRuntime.prototype, "getAvailable");
  measure(ModelRuntime.prototype, "refresh");
  measure(DefaultResourceLoader.prototype, "reload");
  measure(DefaultPackageManager.prototype, "resolve");
  console.log = () => {};
  console.info = (msg, data) => {
    if (msg === "[pi-web] RPC session startup") Object.assign(row, data);
  };
  const options = process.env.BENCH_EXPLICIT === "1"
    ? { initialModel: { provider: "bench", modelId: "test" }, initialModelExplicit: false }
    : {};
  for (let i = -10; i < samples; i++) {
    for (const run of runs.reverse()) {
      row = {};
      const start = performance.now();
      const { session } = await run.startRpcSession(`__new__bench${i}`, "", cwd, options);
      row.wall = performance.now() - start;
      await session.waitUntilReady();
      row.ready = performance.now() - start;
      if (session.inner.model?.provider !== "bench") throw Error("wrong model");
      await session.shutdown();
      if (i >= 0) run.rows.push(row);
    }
  }
  for (const run of runs) report(run.path, run.rows);
} finally {
  rmSync(root, { recursive: true, force: true });
}
