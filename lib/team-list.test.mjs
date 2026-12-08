import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const store = await jiti.import("./teams.ts");
const { GET } = await jiti.import("../app/api/teams/route.ts");

test("侧栏摘要保留编辑与成员状态，默认详情保留完整看板，ETag 随内容改变", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-team-list-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  const path = store.getTeamsPath(dir);
  const team = await store.createTeam({ name: "测试团队", prompt: "目标", leader: { sessionId: "s-leader", name: "leader", prompt: "职责", cwd: "/repo" } }, 1000, path);
  await store.createTeamCard(team.id, { title: "任务", description: "历史正文".repeat(500) }, "user", 1001, path);
  const before = await readFile(path, "utf8");
  assert.deepEqual(await store.listTeamsAsync(path), store.listTeams(path));
  const full = await GET(new Request("http://localhost/api/teams"));
  const summary = await GET(new Request("http://localhost/api/teams?summary=1"));
  const fullText = await full.text();
  const summaryText = await summary.text();
  const payload = JSON.parse(summaryText);
  assert.equal(payload.teams[0].cards, undefined);
  assert.deepEqual(payload.teams[0].members, JSON.parse(fullText).teams[0].members);
  assert.equal(payload.teams[0].prompt, "目标");
  assert.ok(summaryText.length < fullText.length / 5);
  const etag = summary.headers.get("ETag");
  const unchanged = await GET(new Request("http://localhost/api/teams?summary=1", { headers: { "If-None-Match": etag } }));
  assert.equal(unchanged.status, 304);
  assert.equal(await unchanged.text(), "");
  assert.equal(await readFile(path, "utf8"), before, "查询不会改写团队存储");
  await store.recordMemberActivity("s-leader", "已完成", 1002, path);
  const changed = await GET(new Request("http://localhost/api/teams?summary=1", { headers: { "If-None-Match": etag } }));
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get("ETag"), etag);
});

test("异步团队查询遵循恢复日志优先，损坏与缺失时不写盘", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-team-read-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "teams.json");
  assert.deepEqual(await store.listTeamsAsync(path), []);
  const team = await store.createTeam({ name: "团队", leader: { sessionId: "leader", name: "leader", cwd: "/repo" } }, 1, path);
  await writeFile(path + ".rebuild-journal", JSON.stringify({ version: 1, committedSessionIds: [], pendingStore: { version: 1, teams: [{ ...team, name: "恢复快照" }] } }));
  assert.deepEqual(await store.listTeamsAsync(path), store.listTeams(path));
  assert.equal((await store.listTeamsAsync(path))[0].name, "恢复快照");
  await rm(path + ".rebuild-journal");
  await writeFile(path, "{broken");
  assert.deepEqual(await store.listTeamsAsync(path), []);
  assert.equal(await readFile(path, "utf8"), "{broken");
});


test("摘要缓存跟随恢复日志与主文件变化，不保留看板正文", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-team-summary-cache-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "teams.json");
  const team = await store.createTeam({ name: "原名", leader: { sessionId: "leader", name: "leader", cwd: "/repo" } }, 1, path);
  const first = await store.readTeamSummaryResponse(path);
  assert.equal(JSON.parse(first.payload).teams[0].cards, undefined);
  assert.deepEqual(await store.readTeamSummaryResponse(path), first);
  await writeFile(path + ".rebuild-journal", JSON.stringify({ version: 1, committedSessionIds: [], pendingStore: { version: 1, teams: [{ ...team, name: "恢复快照" }] } }));
  assert.equal(JSON.parse((await store.readTeamSummaryResponse(path)).payload).teams[0].name, "恢复快照");
  await rm(path + ".rebuild-journal");
  assert.deepEqual(await store.readTeamSummaryResponse(path), first);
  await store.updateTeam(team.id, { name: "新名" }, 2, path);
  assert.notEqual((await store.readTeamSummaryResponse(path)).etag, first.etag);
});
