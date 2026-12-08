// 在独立生产构建验证真实 launcher 的 status、stop 和父进程消失后的回收。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream, mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import records from "../bin/run-records.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const artifacts = mkdtempSync(join(tmpdir(), "pi-web-launcher-e2e-"));
const agentDir = join(artifacts, "agent");
mkdirSync(agentDir);
const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_WEB_PASSWORD: "", PI_WEB_NO_OPEN: "1", PI_WEB_LOG_FILE: join(artifacts, "runtime.log") };
const bin = join(root, "bin", "pi-web.js");
const log = createWriteStream(join(artifacts, "launcher.log"));
const probe = createServer();
probe.listen(0, "127.0.0.1");
await once(probe, "listening");
const port = String(probe.address().port);
await new Promise((resolve) => probe.close(resolve));
let launcher;
let nextPid;
async function waitFor(predicate, message, milliseconds = 20000) {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) { if (await predicate()) return; await delay(100); }
  assert.fail(message);
}
async function launch() {
  launcher = spawn(process.execPath, [bin, "-H", "127.0.0.1", "-p", port, "--no-open"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  launcher.stdout.pipe(log, { end: false }); launcher.stderr.pipe(log, { end: false });
  await waitFor(async () => {
    assert.equal(launcher.exitCode, null, "launcher 不能在就绪之前退出");
    const live = await records.listRunRecords(records.getRunDir(env));
    const own = live.find((record) => record.pid === launcher.pid);
    if (!own) return false;
    nextPid = own.nextPid;
    return true;
  }, "实际生产服务没有登记或未就绪");
}
async function command(name) {
  const child = spawn(process.execPath, [bin, name, ...(name === "status" ? [] : ["-p", port])], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (part) => { output += part; }); child.stderr.pipe(log, { end: false });
  const [code] = await once(child, "exit");
  assert.equal(code, 0, name);
  return output;
}
try {
  console.log("Artifacts:", artifacts);
  await launch();
  assert.match(await command("status"), new RegExp(port));
  const firstExit = once(launcher, "exit");
  await command("stop");
  await firstExit;
  await waitFor(() => !records.isRecordProcess(nextPid, "next"), "Stop 后实际 HTTP 子进程仍然存活");
  await launch();
  const secondExit = once(launcher, "exit");
  launcher.kill("SIGKILL");
  await secondExit;
  await waitFor(() => !records.isRecordProcess(nextPid, "next"), "launcher 消失后 HTTP 子进程没有通过 IPC 退出", 10000);
  console.log("PASS: 实际原生入口的 status、Stop、IPC 丢失和子进程回收");
} finally {
  if (launcher?.exitCode === null && launcher.signalCode === null) launcher.kill("SIGTERM");
  if (nextPid && records.isRecordProcess(nextPid, "next")) process.kill(nextPid, "SIGTERM");
  log.end();
}
