import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, statSync, utimesSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { createRuntimeLog, RETENTION_MS, MAX_TOTAL_BYTES } = require("../bin/runtime-log.js");

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pi-runtime-log-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "prod.log");
  return { dir, file, open: () => createRuntimeLog(file, options), size: () => readdirSync(dir).reduce((sum, name) => sum + statSync(join(dir, name)).size, 0) };
}

test("运行日志默认最多保留七天且总量300MiB", () => {
  assert.equal(RETENTION_MS, 7 * 24 * 60 * 60 * 1000);
  assert.equal(MAX_TOTAL_BYTES, 300 * 1024 * 1024);
});

test("写入过程中轮转并按总预算删除最旧文件，单次巨量输出同样受限", (t) => {
  const f = fixture(t, { maxBytes: 100, rotateBytes: 40 });
  const log = f.open();
  for (let i = 0; i < 10; i++) {
    log.write(String(i).repeat(20));
    assert.ok(f.size() <= 100);
  }
  assert.equal(readFileSync(f.file, "utf8"), "8".repeat(20) + "9".repeat(20));
  log.write("x".repeat(500));
  assert.ok(f.size() <= 100);
  assert.equal(readFileSync(f.file, "utf8"), "x".repeat(40));
});

test("空闲时清理过期活动日志和旧版 .1，但保留无关文件与符号链接目标", (t) => {
  let now = Date.now();
  const f = fixture(t, { now: () => now });
  const unrelated = join(f.dir, "service.env");
  writeFileSync(unrelated, "keep");
  writeFileSync(f.file, "old active");
  writeFileSync(f.file + ".1", "old backup");
  const old = new Date(now - RETENTION_MS - 1_000);
  utimesSync(f.file, old, old);
  utimesSync(f.file + ".1", old, old);
  const link = f.file + `.${now}-1-9`;
  symlinkSync(unrelated, link);
  const log = f.open();
  assert.equal(readFileSync(unrelated, "utf8"), "keep");
  assert.deepEqual(readdirSync(f.dir).sort(), ["service.env", link.split(/[\\/]/).at(-1)].sort());
  log.write("recent");
  now += RETENTION_MS + 1_000;
  log.sweep();
  assert.equal(readFileSync(unrelated, "utf8"), "keep");
  assert.ok(!readdirSync(f.dir).includes("prod.log"));
});

test("跨天轮转，清理不会误删七天以内的日志", (t) => {
  let now = Date.now();
  const f = fixture(t, { now: () => now });
  const log = f.open();
  log.write("yesterday");
  now += 24 * 60 * 60 * 1000;
  log.write("today");
  const archives = readdirSync(f.dir).filter((name) => name !== "prod.log");
  assert.equal(archives.length, 1);
  assert.equal(readFileSync(join(f.dir, archives[0]), "utf8"), "yesterday");
  assert.equal(readFileSync(f.file, "utf8"), "today");
});

test("启动时清掉已超总量的遗留日志，拒绝向符号链接写入", (t) => {
  const f = fixture(t, { maxBytes: 100, rotateBytes: 40 });
  writeFileSync(f.file, "x".repeat(200));
  const log = f.open();
  log.write("new");
  assert.ok(f.size() <= 100);
  const other = fixture(t);
  const target = join(other.dir, "target");
  writeFileSync(target, "keep");
  symlinkSync(target, other.file);
  assert.throws(() => other.open(), /不是普通文件/);
  assert.equal(readFileSync(target, "utf8"), "keep");
});

test("真实进程同时保留 stdout/stderr 和落盘，重复安装不双写且不阻止退出", (t) => {
  const f = fixture(t);
  const modulePath = fileURLToPath(new URL("../bin/runtime-log.js", import.meta.url));
  const result = spawnSync(process.execPath, ["-e", `
    const { installRuntimeLogging } = require(process.argv[1]);
    installRuntimeLogging(process.argv[2]);
    installRuntimeLogging(process.argv[2]);
    console.log('stdout marker');
    console.error('stderr marker');
    process.stdout.write('callback marker\\n', () => console.log('callback completed'));
  `, modulePath, f.file], { encoding: "utf8", timeout: 5_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes("stdout marker"));
  assert.ok(result.stderr.includes("stderr marker"));
  const saved = readFileSync(f.file, "utf8");
  for (const marker of ["stdout marker", "stderr marker", "callback marker", "callback completed"]) {
    assert.equal(saved.split(marker).length - 1, 1);
  }
});

test("launcher 退出前等子进程最后输出落盘", (t) => {
  const f = fixture(t);
  const modulePath = fileURLToPath(new URL("../bin/runtime-log.js", import.meta.url));
  const lifecyclePath = fileURLToPath(new URL("../bin/process-lifecycle.js", import.meta.url));
  const result = spawnSync(process.execPath, ["-e", `
    const { spawn } = require('node:child_process');
    const { installRuntimeLogging } = require(process.argv[1]);
    const { wireChildProcessLifecycle } = require(process.argv[2]);
    const log = installRuntimeLogging(process.argv[3]);
    const child = spawn(process.execPath, ['-e', "process.stdout.write('final child line\\\\n', () => process.exit(7))"], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', chunk => process.stdout.write(chunk));
    child.stderr.on('data', chunk => process.stderr.write(chunk));
    wireChildProcessLifecycle(child, process, undefined, console.error, () => log.flush());
  `, modulePath, lifecyclePath, f.file], { encoding: "utf8", timeout: 5_000 });
  assert.equal(result.status, 7, result.stderr);
  assert.ok(readFileSync(f.file, "utf8").includes("final child line"));
});
