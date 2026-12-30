import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { GET, POST } = await jiti.import("./[id]/route.ts");
const { POST: progress } = await jiti.import("./progress/route.ts");

const id = "subagent-route-test";
const context = { params: Promise.resolve({ id }) };

function request(body) {
  return new Request(`http://localhost/api/subagents/${id}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function installRunningSubagent(t) {
  const previousRegistry = globalThis.__piSessions;
  const previousRuns = globalThis.__piSubagentRuns;
  let running = true;
  const steered = [];
  let aborts = 0;
  const entries = [{
    type: "custom",
    customType: "pi-web:subagent",
    id: "meta",
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    data: {
      version: 1,
      parentSessionId: "parent",
      parentSessionPath: "/tmp/parent.jsonl",
      parentToolCallId: "tool-call",
      profile: "Explore",
      description: "Inspect",
      task: "Inspect files",
      runInBackground: true,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  }];
  globalThis.__piSubagentRuns = new Map();
  globalThis.__piSessions = new Map([[id, {
    isAlive: () => true,
    isRunning: () => running,
    sessionFile: `/tmp/${id}.jsonl`,
    inner: {
      sessionManager: { getEntries: () => entries },
      steer: async (message) => { steered.push(message); },
      abort: async () => { aborts += 1; },
    },
  }]]);
  t.after(() => {
    globalThis.__piSessions = previousRegistry;
    globalThis.__piSubagentRuns = previousRuns;
  });
  return {
    steered,
    get aborts() { return aborts; },
    stop() { running = false; },
  };
}

test("progress polls read only new run entries and never send thinking, arguments or result bodies", async (t) => {
  installRunningSubagent(t);
  const entries = [{ id: "old", type: "message", message: { role: "assistant", content: "earlier run" } }];
  let reads = 0, scans = 0;
  const manager = {
    getLeafId: () => entries.at(-1).id,
    getEntryCount: () => entries.length,
    getEntry(key) { reads++; return entries.find((entry) => entry.id === key); },
    getEntries() { scans++; return entries; },
  };
  const run = { status: "running", parentSessionId: "parent" };
  globalThis.__piSubagentRuns.set(id, { run, progress: { manager, from: 1, initialLeaf: "old" } });
  const active = [{ toolName: "bash", args: { command: "private" } }];
  globalThis.__piSessions.get(id).getActiveTools = () => active;
  const load = async (parent = "parent") => {
    const response = await progress(request([[id, parent], ["gone", parent]]));
    assert.equal(response.headers.get("cache-control"), "no-store");
    return (await response.json()).progress;
  };
  assert.deepEqual(await load("another"), {});
  assert.deepEqual(await load(), { [id]: { text: "", tools: ["bash"], calls: 1 } });
  entries.push({ id: "new", parentId: "old", type: "message", message: { role: "assistant", content: [
    { type: "thinking", thinking: "private" }, { type: "text", text: "Inspecting\nchanges" },
  ] } });
  assert.deepEqual(await load(), { [id]: { text: "Inspecting changes", tools: ["bash"], calls: 1 } });
  active.length = 0;
  entries.push({ id: "result", parentId: "new", type: "message", message: { role: "toolResult", toolName: "bash", content: "private" } });
  await load();
  assert.deepEqual(await load(), { [id]: { text: "Inspecting changes", tools: ["bash"], calls: 1 } });
  assert.equal(reads, 2);
  assert.equal(scans, 0);
  entries.push({ id: "edit", parentId: "result", type: "context_edit", targetId: "new", replacement: { content: "Revised" } });
  assert.equal((await load())[id].text, "Revised");
  assert.equal((await load())[id].calls, 1);
  assert.equal(scans, 1);
  manager.getLeafId = () => "old";
  assert.deepEqual(await load(), { [id]: { text: "", tools: [], calls: 0 } });
  assert.equal(scans, 2);
  manager.getLeafId = () => "new";
  assert.deepEqual(await load(), { [id]: { text: "Inspecting changes", tools: [], calls: 0 } });
  assert.equal(scans, 3);
  assert.equal((await load())[id].calls, 0);
  assert.equal(scans, 3, "stable leaf requires no further scan");
  run.status = "completed";
  assert.deepEqual(await load(), {});
  assert.equal((await progress(request([[id]]))).status, 400);
});

test("subagent route reads live state and accepts steer and abort actions", async (t) => {
  const state = installRunningSubagent(t);

  const getResponse = await GET(new Request(`http://localhost/api/subagents/${id}`), context);
  const getBody = await getResponse.json();
  assert.equal(getResponse.status, 200);
  assert.equal(getBody.run.status, "running");
  assert.equal(getBody.run.profile, "Explore");

  const steerResponse = await POST(request({ action: "steer", message: "  focus on tests  " }), context);
  assert.equal(steerResponse.status, 200);
  assert.deepEqual(state.steered, ["focus on tests"]);

  const abortResponse = await POST(request({ action: "abort" }), context);
  assert.equal(abortResponse.status, 200);
  assert.equal(state.aborts, 1);
});

test("subagent route validates actions and rejects commands after completion", async (t) => {
  const state = installRunningSubagent(t);

  let response = await POST(request({ action: "steer", message: "  " }), context);
  assert.equal(response.status, 400);
  response = await POST(request({ action: "unknown" }), context);
  assert.equal(response.status, 400);

  state.stop();
  response = await POST(request({ action: "abort" }), context);
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /not running/);
});

test("subagent GET returns 404 for an unknown session", async (t) => {
  const previousRegistry = globalThis.__piSessions;
  const previousRuns = globalThis.__piSubagentRuns;
  globalThis.__piSessions = new Map();
  globalThis.__piSubagentRuns = new Map();
  t.after(() => {
    globalThis.__piSessions = previousRegistry;
    globalThis.__piSubagentRuns = previousRuns;
  });

  const missingId = `missing-subagent-${Date.now()}`;
  const response = await GET(
    new Request(`http://localhost/api/subagents/${missingId}`),
    { params: Promise.resolve({ id: missingId }) },
  );
  assert.equal(response.status, 404);
});
