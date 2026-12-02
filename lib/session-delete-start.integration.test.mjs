import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
