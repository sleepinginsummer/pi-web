import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createAgentEventStream } = await jiti.import("./agent-event-stream.ts");
const { deferLiveImages } = await jiti.import("./live-images.ts");
const png = { type: "image", mimeType: "image/png", data: "AAAA".repeat(30_000) };
const user = { role: "user", content: [{ type: "text", text: "what?" }, png], timestamp: 12 };
const result = { ...user, role: "toolResult", toolCallId: "tool1", toolName: "read" };

async function stream(t, deferImages) {
  let listener, saved;
  const sessionManager = {
    getLeafId: () => "meta",
    getEntry: id => id === "meta" ? { type: "custom", parentId: "entry/1" } : saved,
  };
  const reader = createAgentEventStream(new Request("http://localhost/events"), "session 1", Promise.resolve({
    isStreaming: true, inner: { sessionManager },
    onEvent(callback) { listener = callback; return () => {}; },
  }), { deferImages }).getReader();
  t.after(() => reader.cancel());
  const read = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(6));
  await reader.read();
  assert.equal((await read()).type, "connected");
  return { read, emit: listener, save: message => { saved = { type: "message", message }; } };
}

for (const message of [user, result]) test(`live ${message.role} resolves the just-appended image before the following frame`, async t => {
  const { read, emit, save } = await stream(t, true);
  emit({ type: "message_start", message });
  emit({ type: "message_end", message });
  save(message === user ? message : structuredClone(message));
  if (message === user) await Promise.resolve();
  emit({ type: "agent_end" });
  assert.deepEqual((await read()).message, { role: message.role });
  const end = await read();
  assert.equal(end.message.content[1].source?.url, "/api/sessions/session%201/entries/entry%2F1/tool-result-image?blockIndex=1");
  assert.ok(JSON.stringify(end).length < 500);
  assert.equal((await read()).type, "agent_end");
  assert.ok(message.content[1].data);
});

test("legacy streams, missing entries and mismatched copies keep image bytes", async t => {
  for (const defer of [false, true]) {
    const { read, emit, save } = await stream(t, defer);
    emit({ type: "message_end", message: user });
    if (!defer) save(user);
    assert.deepEqual((await read()).message, user);
  }
  for (const other of [{ ...result, toolCallId: "other" }, { ...result, content: [png] }, structuredClone(user)]) {
    const message = other.role === "user" ? user : result;
    const projected = deferLiveImages(message, "s", { getLeafId: () => "id", getEntry: () => ({ type: "message", message: other }) });
    assert.deepEqual(projected, message);
  }
});
