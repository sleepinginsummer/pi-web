import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const root = mkdtempSync(join(tmpdir(), "pi-web-delete-start-"));
const agentDir = join(root, "agent");
const cwd = join(root, "cwd");
mkdirSync(agentDir); mkdirSync(cwd);
process.env.PI_CODING_AGENT_DIR = agentDir;
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [], extensions: [], skills: [] }));
const require = createRequire(import.meta.url);
const jiti = createJiti(import.meta.url);
const runtime = await jiti.import("./team-runtime.ts");
const teams = await jiti.import("./teams.ts");
const reader = await jiti.import("./session-reader.ts");
const rpc = await jiti.import("./rpc-manager.ts");
const { deleteOrArchiveSession } = await jiti.import("./session-delete.ts");
after(() => rmSync(root, { recursive: true, force: true }));

test("无列表缓存时也会找到另一目录里的子代理，保留普通分叉", async () => {
  const id = "parent-cold";
  const parent = join(root, `${id}.jsonl`);
  const childDir = join(agentDir, "sessions", "another-project");
  mkdirSync(childDir, { recursive: true });
  const child = join(childDir, "subagent.jsonl");
  const fork = join(root, "fork.jsonl");
  const header = { type: "session", version: 3, id, cwd, timestamp: new Date().toISOString() };
  writeFileSync(parent, JSON.stringify(header) + "\n");
  writeFileSync(fork, JSON.stringify({ ...header, id: "regular-fork", parentSession: parent }) + "\n");
  writeFileSync(child, [
    JSON.stringify({ ...header, id: "child-cold", parentSession: parent }),
    JSON.stringify({ type: "custom", customType: "pi-web:subagent", id: "meta", parentId: null, timestamp: header.timestamp,
      data: { version: 1, parentSessionId: id, parentSessionPath: parent, profile: "Explore", description: "Inspect" } }),
    "",
  ].join("\n"));
  reader.cacheSessionPath(id, parent);
  const result = await deleteOrArchiveSession(id, "permanent");
  assert.deepEqual(result.deletedSessionIds, [id, "child-cold"]);
  assert.equal(existsSync(child), false);
  assert.equal(reader.readSessionHeader(fork).parentSession, undefined);
});

function writeTestSession(project, id, { parent, mtime = 10, fileName = id } = {}) {
  const dir = join(agentDir, "sessions", project);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, fileName + ".jsonl");
  const timestamp = "2026-01-01T00:00:00.000Z";
  const lines = [{ type: "session", version: 3, id, cwd, timestamp, parentSession: parent?.path }];
  if (parent) lines.push({
    type: "custom", customType: "pi-web:subagent", id: "meta", parentId: null, timestamp,
    data: { version: 1, parentSessionId: parent.id, parentSessionPath: parent.path },
  });
  writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  utimesSync(path, mtime, mtime);
  return { id, path };
}

test("同 ID 的目标和子代理分别在两个目录，只删除最初解析的路径及其真实后代", async () => {
  const target = writeTestSession("primary", "duplicate-parent", { mtime: 20 });
  const copy = writeTestSession("copy", target.id);
  const child = writeTestSession("worker", "duplicate-child", { parent: target, mtime: 20 });
  const other = writeTestSession("copy", child.id, { parent: copy });
  const grandchild = writeTestSession("worker", "grandchild", { parent: child });
  const unrelated = writeTestSession("copy", "unrelated-grandchild", { parent: other });
  reader.cacheSessionPath(target.id, target.path);
  const result = await deleteOrArchiveSession(target.id, "permanent");
  for (const { path } of [target, child, grandchild]) assert.equal(existsSync(path), false, path);
  for (const { path } of [copy, other, unrelated]) assert.equal(existsSync(path), true, path);
  assert.deepEqual(result.deletedSessionIds, [target.id, child.id, grandchild.id]);
});

test("同目录旧子代理缺少头部父路径，仍能从前几条记录核对归属", async () => {
  const target = writeTestSession("legacy", "legacy-parent");
  const child = writeTestSession("legacy", "legacy-child");
  const meta = {
    type: "custom", customType: "pi-web:subagent", id: "meta", parentId: null,
    data: { version: 1, parentSessionId: target.id, parentSessionPath: target.path },
  };
  writeFileSync(child.path, [
    JSON.stringify(reader.readSessionHeader(child.path)), "",
    JSON.stringify({ type: "model_change", id: "model" }), JSON.stringify(meta), "",
  ].join("\n"));
  reader.cacheSessionPath(target.id, target.path);
  const result = await deleteOrArchiveSession(target.id, "permanent");
  assert.deepEqual(result.deletedSessionIds, [target.id, child.id]);
  assert.equal(existsSync(child.path), false);
});

test("同 ID 的运行实例属于另一份文件时不停止它，也不删除任何一份", async (t) => {
  const target = writeTestSession("inactive", "duplicate-active");
  const other = writeTestSession("active", target.id);
  const { session } = await rpc.startRpcSession(other.id, other.path, cwd, { toolNames: [] });
  t.after(() => session.shutdown());
  reader.cacheSessionPath(target.id, target.path);
  await assert.rejects(deleteOrArchiveSession(target.id, "permanent"), /运行中的会话.*路径不同/);
  assert.ok(session.isAlive());
  assert.ok(existsSync(target.path) && existsSync(other.path));
});

test("跨目录子代理已落盘但不在目录扫描结果中，仍从存活实例找到并先关闭", async (t) => {
  const parent = writeTestSession("live-parent", "unlisted-parent");
  // 放在项目目录的下一层，模拟枚举完成后另一个工作树才写出的文件。
  const child = writeTestSession("other/unlisted", "unlisted-child", { parent });
  const { session } = await rpc.startRpcSession(child.id, child.path, cwd, { toolNames: [] });
  t.after(() => session.shutdown());
  reader.cacheSessionPath(parent.id, parent.path);
  const result = await deleteOrArchiveSession(parent.id, "permanent");
  assert.deepEqual(result.deletedSessionIds, [parent.id, child.id]);
  assert.equal(session.isAlive(), false);
  assert.equal(existsSync(child.path), false);
});

for (const live of [true, false]) {
  test(`提交前新增跨目录子代理（${live ? "存活" : "已结束"}）时保留父会话和整批后代`, async (t) => {
    const target = writeTestSession("racing", `racing-${live}`);
    const child = writeTestSession("first-worker", `racing-child-${live}`, { parent: target });
    reader.cacheSessionPath(target.id, target.path);
    let late;
    await assert.rejects(deleteOrArchiveSession(target.id, "archive", {
      async aroundArchive(publish) {
        late = writeTestSession(live ? "other/unlisted" : "second-worker", `late-${live}`, { parent: child });
        if (live) {
          const { session } = await rpc.startRpcSession(late.id, late.path, cwd, { toolNames: [] });
          t.after(() => session.shutdown());
        }
        publish();
      },
    }), /新增子代理/);
    for (const { path } of [target, child, late]) assert.ok(existsSync(path), path);
  });
}

test("前导空行和坏行不影响父会话、跨目录子代理的删除，普通分叉只改真实会话头", async () => {
  const target = writeTestSession("prefix", "prefix-parent");
  const child = writeTestSession("prefix-worker", "prefix-child", { parent: target });
  const fork = writeTestSession("prefix", "prefix-fork");
  const prefix = "\r\n{broken}\n" + " ".repeat(4050) + "\n";
  for (const { path } of [target, child]) writeFileSync(path, prefix + readFileSync(path, "utf8"));
  const forkHeader = { ...reader.readSessionHeader(fork.path), parentSession: target.path };
  const info = JSON.stringify({ type: "session_info", id: "info", name: "普通分叉" });
  writeFileSync(fork.path, prefix + JSON.stringify(forkHeader) + "\n" + info + "\n");
  const summaries = await reader.listSessionSummaries();
  assert.ok(summaries.some((row) => row.id === target.id));
  const result = await deleteOrArchiveSession(target.id, "permanent");
  assert.deepEqual(result.deletedSessionIds, [target.id, child.id]);
  assert.ok(!existsSync(target.path) && !existsSync(child.path));
  delete forkHeader.parentSession;
  assert.equal(readFileSync(fork.path, "utf8"), prefix + JSON.stringify(forkHeader) + "\n" + info + "\n");
});

test("前导坏行后第一条有效记录必须是匹配的会话头，不能越过其他记录寻找目标 ID", async () => {
  const target = writeTestSession("prefix", "prefix-mismatch");
  const header = readFileSync(target.path, "utf8");
  for (const first of [{ type: "message", id: "foreign" }, { type: "session", id: "foreign" }]) {
    const content = "\n{broken}\n" + JSON.stringify(first) + "\n" + header;
    writeFileSync(target.path, content);
    reader.cacheSessionPath(target.id, target.path);
    await assert.rejects(deleteOrArchiveSession(target.id, "permanent"), /会话文件已变化/);
    assert.equal(readFileSync(target.path, "utf8"), content);
  }
});

test("两个同 ID 文件都声明直属同一父会话，归档前拒绝猜测归属", async () => {
  const parent = writeTestSession("ambiguous", "same-parent");
  const one = writeTestSession("ambiguous", "ambiguous-child", { parent });
  const two = writeTestSession("another", one.id, { parent });
  reader.cacheSessionPath(parent.id, parent.path);
  await assert.rejects(deleteOrArchiveSession(parent.id, "archive"), /重复.*ID/);
  for (const { path } of [parent, one, two]) assert.equal(existsSync(path), true, path);
});

test("发布前目标被不同 ID 文件替换时保留整批文件", async () => {
  const target = writeTestSession("replaced", "replaced-parent");
  const child = writeTestSession("replaced", "replaced-child", { parent: target });
  reader.cacheSessionPath(target.id, target.path);
  await assert.rejects(deleteOrArchiveSession(target.id, "archive", {
    async aroundArchive(publish) {
      writeTestSession("replaced", "new-owner", { fileName: target.id });
      publish();
    },
  }), /会话文件已变化/);
  assert.equal(reader.readSessionHeader(target.path).id, "new-owner");
  assert.equal(existsSync(child.path), true);
});

async function pauseModelSnapshot(t) {
  // 独立进程持锁，真实启动会在读取模型快照时等待，尚未注册 wrapper。
  const child = spawn(process.execPath, ["-e", `
    const lockfile = require(${JSON.stringify(require.resolve("proper-lockfile"))});
    lockfile.lock(process.argv[1], { realpath: false, lockfilePath: process.argv[1] + "/models.json.pi-web.lock" })
      .then(release => {
        process.stdout.write("ready");
        process.stdin.once("data", () => release().then(() => process.exit(0)));
      });
  `, agentDir], { stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => child.kill());
  await once(child.stdout, "data");
  return async () => {
    const exit = once(child, "exit");
    child.stdin.end("release");
    await exit;
  };
}

for (const mode of ["archive", "permanent", "team"]) {
  test(`${mode} 不得移动尚在初始化的会话文件或提交成员清理`, async (t) => {
    const team = await runtime.provisionTeam({ name: `启动竞争-${mode}`, cwd });
    const member = await runtime.provisionTeamMember({ teamId: team.id, name: `worker-${mode}`, cwd });
    const path = await reader.resolveSessionPath(member.sessionId);
    const beforeTeam = teams.getTeam(team.id);
    const release = await pauseModelSnapshot(t);
    const starting = rpc.startRpcSession(member.sessionId, path, cwd, { toolNames: [] });
    starting.catch(() => {});
    let session;
    let blocked = false;
    try {
      assert.ok(rpc.getRpcStartingSessionIds().includes(member.sessionId));
      assert.equal(rpc.getRpcSession(member.sessionId), undefined);
      const beforeFile = readFileSync(path, "utf8");
      await assert.rejects(mode === "team"
        ? runtime.archiveTeamMemberSession(team.id, member.id)
        : deleteOrArchiveSession(member.sessionId, mode), /正在初始化/);
      blocked = true;
      assert.equal(existsSync(path), true);
      assert.equal(readFileSync(path, "utf8"), beforeFile);
      assert.deepEqual(teams.getTeam(team.id), beforeTeam);
    } finally {
      await release();
      const result = await starting;
      session = result.session;
      try {
        if (blocked) {
          assert.equal(reader.readSessionHeader(path).id, member.sessionId);
          assert.equal(session.diskFreshness(), "current");
        }
      } finally {
        await session.shutdown();
      }
    }
    // 初始化结束后可以正常重试，团队归档也应仅在这时移除成员。
    if (mode === "team") await runtime.archiveTeamMemberSession(team.id, member.id);
    else await deleteOrArchiveSession(member.sessionId, mode);
    assert.equal(existsSync(path), false);
    if (mode === "team") assert.ok(!teams.getTeam(team.id).members.some(item => item.id === member.id));
  });
}
