import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const { listTeamMemberSessionIds } = await createJiti(import.meta.url).import("./teams.ts");
const team = (sessionId) => ({ id: "t1", name: "团队", members: [
  { id: "leader", name: "leader", role: "leader", sessionId: "leader-session", cwd: "/repo" },
  { id: "member", name: "member", role: "member", sessionId, cwd: "/repo" },
], cards: [], createdAt: 1, updatedAt: 1 });
const contents = (sessionId) => JSON.stringify({ version: 1, teams: [team(sessionId)] });

test("成员名单缓存识别文件创建、原子替换和删除，返回值不能污染缓存", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-team-member-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "teams.json");
  assert.deepEqual(listTeamMemberSessionIds(path), []);
  writeFileSync(path, contents("member-a"));
  const first = listTeamMemberSessionIds(path);
  assert.deepEqual(first, ["member-a"]);
  first.push("mutated");
  assert.deepEqual(listTeamMemberSessionIds(path), ["member-a"]);
  writeFileSync(path + ".next", contents("member-b"));
  renameSync(path + ".next", path);
  assert.deepEqual(listTeamMemberSessionIds(path), ["member-b"]);
  unlinkSync(path);
  assert.deepEqual(listTeamMemberSessionIds(path), []);
});

test("只改恢复日志时优先使用待发布快照，清除日志后恢复主文件", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-team-journal-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "teams.json");
  writeFileSync(path, contents("main"));
  assert.deepEqual(listTeamMemberSessionIds(path), ["main"]);
  const journal = path + ".rebuild-journal";
  writeFileSync(journal, JSON.stringify({ version: 1, committedSessionIds: [], pendingStore: { version: 1, teams: [team("pending")] } }));
  assert.deepEqual(listTeamMemberSessionIds(path), ["pending"]);
  writeFileSync(journal, JSON.stringify({ version: 1, committedSessionIds: [] }));
  assert.deepEqual(listTeamMemberSessionIds(path), ["main"]);
  unlinkSync(journal);
  assert.deepEqual(listTeamMemberSessionIds(path), ["main"]);
});
