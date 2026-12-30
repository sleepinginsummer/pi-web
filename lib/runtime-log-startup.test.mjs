import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const projectRoot = fileURLToPath(new URL("../", import.meta.url));
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-log-startup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pkg = join(dir, "package");
  const cwd = join(dir, "unrelated");
  mkdirSync(pkg);
  mkdirSync(cwd);
  cpSync(new URL("../bin/", import.meta.url), join(pkg, "bin"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@agegr/pi-web", version: "test" }));
  return { dir, pkg, cwd, logFile: join(dir, "prod.log") };
}

for (const missingBuild of [true, false]) test(`${missingBuild ? "构建缺失" : "Next 入口缺失"}退出前保存错误日志`, t => {
  const f = fixture(t);
  if (!missingBuild) mkdirSync(join(f.pkg, ".next"));
  const result = spawnSync(process.execPath, [join(f.pkg, "bin/pi-web.js"), "--no-open"], {
    cwd: f.cwd, env: { ...process.env, PI_WEB_LOG_FILE: f.logFile }, encoding: "utf8", timeout: 5_000,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.ok(existsSync(f.logFile), "错误不能只留在将被 /dev/null 丢弃的 stderr 上");
  const expected = missingBuild ? "Build artifacts not found" : "Cannot find module 'next/dist/bin/next'";
  assert.ok(readFileSync(f.logFile, "utf8").includes(expected));
});

for (const missingModule of [false, true]) test(`异目录加载 Next 配置后，日志模块${missingModule ? "缺失只警告" : "按实际项目根初始化"}`, t => {
  const f = fixture(t);
  cpSync(new URL("../next.config.ts", import.meta.url), join(f.pkg, "next.config.ts"));
  symlinkSync(join(projectRoot, "node_modules"), join(f.pkg, "node_modules"), "junction");
  const instrumentation = readFileSync(new URL("../instrumentation-node.ts", import.meta.url), "utf8");
  const prelude = instrumentation.slice(instrumentation.indexOf("  ignoreClosedOutput();"), instrumentation.indexOf("  // Before any session can run"));
  const script = `
    const { createRequire } = require('node:module');
    const { join } = require('node:path');
    const loadConfig = require(process.argv[1]).default;
    const { PHASE_PRODUCTION_SERVER } = require(${JSON.stringify(require.resolve("next/constants"))});
    loadConfig(PHASE_PRODUCTION_SERVER, process.argv[2], { silent: true }).then(() => {
      if (process.argv[3] === "missing") process.env.PI_WEB_RUNTIME_PACKAGE_ROOT = join(process.argv[2], "missing");
      const initialize = new Function('process', 'ignoreClosedOutput', 'exitWithLauncher', 'createRequire', 'join', ${JSON.stringify(prelude)});
      initialize(process, () => {}, () => {}, createRequire, join);
      console.log('initialized from other cwd');
    }).catch(error => { console.error(error); process.exitCode = 1; });
  `;
  const env = { ...process.env, PI_WEB_LOG_FILE: f.logFile };
  delete env.PI_WEB_LAUNCHER_IPC;
  delete env.PI_WEB_RUNTIME_PACKAGE_ROOT;
  const result = spawnSync(process.execPath, ["-e", script, require.resolve("next/dist/server/config"), f.pkg, missingModule ? "missing" : "present"], {
    cwd: f.cwd, env, encoding: "utf8", timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
  if (missingModule) {
    assert.match(result.stderr, /运行日志初始化失败，继续启动服务/);
    assert.ok(result.stdout.includes("initialized from other cwd"));
  } else {
    assert.ok(existsSync(f.logFile), result.stderr);
    assert.ok(readFileSync(f.logFile, "utf8").includes("initialized from other cwd"));
  }
});
