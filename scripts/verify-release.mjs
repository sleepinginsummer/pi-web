import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const tarball = process.argv[2];
if (!tarball) throw new Error("用法：node scripts/verify-release.mjs <预构建 npm 包.tgz>");
const packageFile = path.resolve(tarball);
const directory = await mkdtemp(path.join(tmpdir(), "pi-web-release-"));
let server;
let serverLog = "";

/** 独立目录只安装生产依赖，防止开发目录里的模块掩盖发布包缺失。 */
async function install() {
  await writeFile(path.join(directory, "package.json"), JSON.stringify({ private: true }), "utf8");
  // Windows 的 npm.cmd 不能直接 spawn；用当前 Node 执行同安装目录的 npm CLI，避免 shell 转义。
  const args = ["install", "--omit=dev", "--no-audit", "--no-fund", "--prefer-offline", packageFile];
  const npmCli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  const child = process.platform === "win32"
    ? spawn(process.execPath, [npmCli, ...args], { cwd: directory, stdio: "inherit" })
    : spawn("npm", args, { cwd: directory, stdio: "inherit" });
  const [code, signal] = await once(child, "exit");
  assert.equal(code, 0, `发布包安装失败：${signal ?? code}`);
}

async function availablePort() {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  return port;
}

async function checkPty(packageRoot) {
  // Windows 的 ConPTY 模块会保留原生句柄并锁住 DLL；限定在子进程内，断言后退出以释放资源。
  const script = `
    const assert = require("node:assert/strict");
    const requirePackage = require("node:module").createRequire(process.argv[1]);
    const terminal = requirePackage("node-pty").spawn(process.execPath, ["-e", 'process.stdout.write("pi-web-pty-ready")'], { cwd: process.argv[2], env: process.env });
    let output = "";
    const timer = setTimeout(() => { terminal.kill(); console.error("PTY 验证超时"); process.exit(1); }, 10000);
    terminal.onData((data) => { output += data; });
    terminal.onExit(({ exitCode }) => {
      clearTimeout(timer);
      try {
        assert.equal(exitCode, 0);
        assert.match(output, /pi-web-pty-ready/);
        process.exit(0);
      } catch (error) {
        console.error(error);
        process.exit(1);
      }
    });
  `;
  const child = spawn(process.execPath, ["--input-type=commonjs", "-e", script, path.join(packageRoot, "package.json"), directory], { cwd: directory, env: process.env, stdio: "inherit" });
  const [code, signal] = await once(child, "exit");
  assert.equal(code, 0, `PTY 子进程验证失败：${signal ?? code}`);
}

async function checkServer(packageRoot) {
  const port = await availablePort();
  const origin = `http://127.0.0.1:${port}`;
  const agentDirectory = path.join(directory, "agent");
  await mkdir(agentDirectory);
  const projectDirectory = path.join(directory, "project");
  await mkdir(projectDirectory);
  const sessionDirectory = path.join(agentDirectory, "sessions", "release-smoke");
  await mkdir(sessionDirectory, { recursive: true });
  const timestamp = new Date().toISOString();
  // 模型目录接口沿用文件授权：以真实会话登记测试 cwd，不绕过生产权限边界。
  const entries = [
    { type: "session", version: 3, id: "release-smoke", timestamp, cwd: projectDirectory },
    { type: "message", id: "smoke-user", parentId: null, timestamp, message: { role: "user", content: "release verification" } },
  ];
  await writeFile(path.join(sessionDirectory, "release-smoke.jsonl"), entries.map(entry => JSON.stringify(entry)).join("\n") + "\n", "utf8");
  const password = "release-smoke-test";
  const env = {
    ...process.env,
    PI_CODING_AGENT_DIR: agentDirectory,
    PI_WEB_SESSION_CONFIG_PATH: path.join(directory, "session.json"),
    PI_WEB_PASSWORD: password,
    PI_WEB_ALLOWED_HOSTS: "localhost",
    PI_WEB_SKIP_VERSION_CHECK: "1",
  };
  server = spawn(process.execPath, [path.join(packageRoot, "bin", "pi-web.js"), "-H", "127.0.0.1", "-p", String(port), "--no-open"], { cwd: directory, env, stdio: ["ignore", "pipe", "pipe"] });
  server.stdout.on("data", chunk => { serverLog += chunk; });
  server.stderr.on("data", chunk => { serverLog += chunk; });
  let spawnError;
  server.on("error", error => { spawnError = error; });
  const deadline = Date.now() + 60_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (spawnError) throw spawnError;
    if (server.exitCode !== null || server.signalCode !== null) throw new Error(`服务提前退出：${serverLog}`);
    try {
      const response = await fetch(`${origin}/login`, { signal: AbortSignal.timeout(2_000) });
      if (response.ok) { ready = true; break; }
    } catch (error) {
      // 只允许启动期间的连接失败或探测超时，其它错误立即报告。
      if (error.cause?.code !== "ECONNREFUSED" && error.name !== "TimeoutError") throw error;
    }
    await delay(250);
  }
  assert.ok(ready, `服务启动超时：${serverLog}`);
  assert.equal((await fetch(`${origin}/api/sessions`)).status, 401);
  const login = await fetch(`${origin}/api/web-auth/session`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ username: "pi", password }),
  });
  assert.equal(login.status, 200, await login.text());
  const cookie = login.headers.get("set-cookie")?.split(";", 1)[0];
  assert.ok(cookie);
  for (const pathname of ["/", "/api/sessions", `/api/models?cwd=${encodeURIComponent(projectDirectory)}`]) {
    const response = await fetch(`${origin}${pathname}`, { headers: { cookie }, signal: AbortSignal.timeout(30_000) });
    const body = await response.text();
    assert.equal(response.status, 200, `${pathname}：${body.slice(0, 500)}\n${serverLog}`);
    if (pathname === "/") assert.match(body, /_next\/static/);
    else JSON.parse(body);
  }
}

try {
  await install();
  const packageRoot = path.join(directory, "node_modules", "@agegr", "pi-web");
  const metadata = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8"));
  assert.ok((await readFile(path.join(packageRoot, ".next", "BUILD_ID"), "utf8")).trim());
  await checkPty(packageRoot);
  await checkServer(packageRoot);
  console.log(`发布包 ${metadata.version} 验证通过：独立安装、原生 PTY、登录、页面与 SDK API`);
} finally {
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = once(server, "exit");
    server.kill("SIGTERM");
    const timer = setTimeout(() => server.kill("SIGKILL"), 10_000);
    try { await exited; } finally { clearTimeout(timer); }
  }
  await rm(directory, { recursive: true, force: true });
}
