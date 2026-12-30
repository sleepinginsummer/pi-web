import assert from 'node:assert/strict';
import test from 'node:test';
import { createJiti } from 'jiti';

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { streamReducer, INITIAL_STREAMING_STATE } = await jiti.import('./streaming-message.ts');
const { ToolOutputEncoder, ToolOutputDecoder, toolOutputDelta } = await jiti.import('./tool-output-delta.ts');
const { createTerminalSlot } = await jiti.import('./terminal-stream.ts');
const { diffRunningSessions } = await jiti.import('./running-session-transitions.ts');
const { notificationAllowed } = await jiti.import('./notification-preferences.ts');

// 穷举每个 UTF-16 边界切或不切，包含代理对中间和 CRLF 中间。
function* partitions(text) {
  if (!text.length) { yield []; return; }
  for (let end = 1; end <= text.length; end++) {
    for (const rest of partitions(text.slice(end))) yield [text.slice(0, end), ...rest];
  }
}

test('002400d4 e8d91efd 快照已含首块时，任意分片和分批均只渲染一次', () => {
  for (const [type, field] of [['text', 'text'], ['thinking', 'thinking'], ['toolcall', 'rawInput']]) {
    for (const text of ['', '中🙂\r\na', '重复重复', '{"a":1}']) {
      for (const parts of partitions(text)) {
        const block = type === 'toolcall'
          ? { type: 'toolCall', toolCallId: 'id', toolName: 'read', input: {}, rawInput: text }
          : { type, [field]: text };
        const message = { role: 'assistant', content: [block] };
        const start = streamReducer(INITIAL_STREAMING_STATE, { type: 'snapshot', message });
        const events = [{ type: `${type}_start`, contentIndex: 0, id: 'id', toolName: 'read' },
          ...parts.map(delta => ({ type: `${type}_delta`, contentIndex: 0, delta }))];
        let state = start;
        for (const [i, event] of events.entries()) {
          state = streamReducer(state, { type: 'delta', event });
          assert.equal(state.streamingMessage.content[0][field], parts.slice(0, i).join(''));
          const batch = streamReducer(start, { type: 'delta_batch', events: events.slice(0, i + 1) });
          assert.deepEqual(batch, state);
        }
        assert.equal(block[field], text);
        assert.deepEqual(streamReducer(state, { type: 'end' }), INITIAL_STREAMING_STATE);
      }
    }
  }
});

test('4787a147 恢复流式状态时不清空已收到的内容，非助手快照不能覆盖它', () => {
  for (const text of ['', '初始回复', '🙂', 'x'.repeat(65536)]) {
    const message = { role: 'assistant', content: [{ type: 'text', text }] };
    const state = streamReducer(INITIAL_STREAMING_STATE, { type: 'snapshot', message });
    for (const role of ['user', 'toolResult', 'custom']) {
      const resumed = streamReducer(state, { type: 'resume' });
      const next = streamReducer(resumed, { type: 'snapshot', message: { role, content: [] } });
      assert.equal(next.streamingMessage.content[0].text, text);
      assert.equal(next.isStreaming, true);
    }
  }
});

test('e67ea2be 工具输出差量能无损还原，跨越探针长度、重复串和截断边界', () => {
  let deltas = 0;
  for (const unit of ['a', '进度\r\n', '🙂', 'a\0b']) {
    for (const n of [0, 1, 255, 256, 257, 512, 4096]) {
      const previous = unit.repeat(n) + '尾';
      for (const cut of [0, 1, 16, 17, 255, 256, previous.length]) {
        for (const suffix of ['', '新', unit.repeat(n), '\r\n']) {
          const next = previous.slice(cut) + suffix;
          const delta = toolOutputDelta(previous, next);
          if (!delta) continue;
          deltas++;
          assert.ok(0 <= delta.start && delta.start <= delta.end && delta.end <= previous.length);
          assert.equal(previous.slice(delta.start, delta.end) + delta.append, next);
        }
      }
    }
  }
  assert.ok(deltas > 0, '生成器必须实际走到差量路径');
});

test('e67ea2be 丢弃未发送帧、交错两个工具和重连时，接收方仍能还原每个已发送帧', () => {
  const base = '中🙂'.repeat(128);
  for (let mask = 0; mask < 256; mask++) {
    const tx = new ToolOutputEncoder();
    const rx = new ToolOutputDecoder();
    for (let i = 0; i < 12; i++) {
      if (i === 6) {
        const reset = { type: 'connected' };
        tx.settle(reset);
        rx.decode(reset);
      }
      const text = base + i;
      const frame = i % 3 === 0 ? { type: 'bash_output', output: text }
        : { type: 'tool_execution_update', toolCallId: String(i % 3), partialResult: { content: [{ type: 'text', text }] } };
      const wire = tx.encode(frame);
      if (mask & (1 << i)) continue;
      tx.note(frame, wire);
      assert.deepEqual(rx.decode(JSON.parse(JSON.stringify(wire))), frame, `mask=${mask}, i=${i}`);
    }
  }
});

test('94651342 不同终端共享一个租约，任意释放顺序及重复清理均不提前关闭', () => {
  // 四个终端的 8 个动作，枚举所有满足订阅先于释放的排列。
  function visit(states, trace) {
    if (states.every(s => s === 2)) {
      let leases = 0;
      const subscribe = createTerminalSlot((slots, grant) => {
        assert.equal(slots, 1);
        leases++;
        grant(1);
        return () => { leases--; };
      });
      const releases = new Map();
      for (const id of trace) {
        if (!releases.has(id)) releases.set(id, subscribe(slots => assert.equal(slots, 1)));
        else {
          const release = releases.get(id);
          release();
          release();
          releases.delete(id);
        }
        assert.equal(leases, Number(releases.size > 0), trace.join(''));
      }
      return;
    }
    for (let id = 0; id < states.length; id++) {
      if (states[id] === 2) continue;
      states[id]++;
      visit(states, [...trace, id]);
      states[id]--;
    }
  }
  visit([0, 0, 0, 0], []);
});

test('94651342 同一回调订阅两次时，释放其中一次应保留另一份租约', () => {
  let leases = 0;
  const subscribe = createTerminalSlot((slots, grant) => {
    leases++;
    grant(slots);
    return () => { leases--; };
  });
  const listener = slots => assert.equal(slots, 1);
  const first = subscribe(listener);
  const second = subscribe(listener);
  assert.equal(leases, 1);
  first();
  const remaining = leases;
  second();
  assert.equal(leases, 0);
  assert.equal(remaining, 1);
});

test('a897a548 b5e24407 787676ed 终端首连可响应启动查询，重连必须等本次历史和所有旧写入完成', async () => {
  const { createTerminalReplayGate } = await jiti.import('./terminal-client.ts');
  // 两次重连都可以有历史或无历史。旧连接的回调可在下一次打开、收到历史前后任意返回。
  // 固定顺序为打开、接收、再打开、再接收。第二次写完必在末尾，第一次写完可插入之后的每个间隙。
  function verify(trace, remainingWrites) {
    const notified = new Set();
    let ready = 0;
    const gate = createTerminalReplayGate(() => { ready++; });
    gate.open(true);
    assert.equal(gate.canSend(), true);
    const callbacks = new Map();
    let expected = 1;
    const prefix = [];
    for (const event of trace) {
      const id = event.at(-1);
      if (event.startsWith('open')) {
        gate.disconnect();
        assert.equal(gate.canSend(), false);
        gate.open(false);
      } else if (event.startsWith('history')) {
        if (remainingWrites.includes(id)) callbacks.set(id, gate.beginHistoryWrite());
        else gate.historyEmpty();
      } else {
        callbacks.get(id)();
        callbacks.get(id)();
      }
      prefix.push(event);
      // 参考结果只从已发生的事件推导，不依赖实现里的计数和连接代次。
      const current = prefix.includes('open2') ? '2' : '1';
      const allowed = prefix.includes(`history${current}`) && remainingWrites.every(n =>
        !prefix.includes(`history${n}`) || prefix.includes(`finish${n}`));
      if (allowed && !notified.has(current)) {
        expected++;
        notified.add(current);
      }
      assert.equal(gate.canSend(), allowed, prefix.join(','));
      assert.equal(ready, expected, prefix.join(','));
    }
  }
  for (const second of [false, true]) {
    const trace = ['open1', 'history1', 'open2', 'history2'];
    const writes = second ? ['2'] : [];
    if (second) trace.push('finish2');
    verify(trace, writes);
    for (let i = 2; i <= trace.length; i++) {
      verify(trace.toSpliced(i, 0, 'finish1'), ['1', ...writes]);
    }
  }
});

test('12224dd1 任意会话切换时，后台完成与新启动互斥，选中项不会进入后台完成', () => {
  const ids = ['A', 'B', 'C', 'D'];
  const sets = Array.from({ length: 16 }, (_, mask) => new Set(ids.filter((_, i) => mask & (1 << i))));
  for (const prev of sets) for (const next of sets) for (const selected of [null, ...ids]) {
    const result = diffRunningSessions(prev, next, selected);
    const { completedInBackground: done, started } = result;
    assert.equal(new Set([...done, ...started]).size, done.length + started.length);
    for (const id of ids) {
      const change = Number(next.has(id)) - Number(prev.has(id));
      assert.equal(done.includes(id), change === -1 && selected !== id);
      assert.equal(started.includes(id), change === 1);
    }
  }
});

test('dd6cf303 通知总开关与分类开关的完整真值表', () => {
  for (let bits = 0; bits < 8; bits++) {
    const prefs = { enabled: !!(bits & 4), turnComplete: !!(bits & 2), needsInput: !!(bits & 1) };
    assert.equal(notificationAllowed(prefs, 'turnComplete'), [6, 7].includes(bits));
    assert.equal(notificationAllowed(prefs, 'needsInput'), [5, 7].includes(bits));
  }
});
