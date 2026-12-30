import assert from 'node:assert/strict';
import test from 'node:test';
import { createJiti } from 'jiti';

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { sanitizeProjectCommandEnvironment } = await jiti.import('./project-command-env.ts');
const { SubmitGuard } = await jiti.import('./submit-guard.ts');

test('5d07375e 6ad18cdd 0959a99d 94fd6e0f 7b7bf753 命令环境只删除宿主变量，重复隔离不改变结果', () => {
  // 仅使用合成标记，不读取测试进程的环境。
  for (const platform of ['win32', 'darwin', 'linux']) {
    for (const name of ['PORT', 'NODE_ENV', 'NEXT_', 'NEXT_RUNTIME', 'PI_WEB_PASSWORD']) {
      const source = { PORTABLE: 'keep', PROJECT_PORT: 'keep', NEXT: 'keep', NODE_ENV2: 'keep', Path: 'keep' };
      // 同时生成所有大小写组合，覆盖 Windows 上同名不同拼写并存。
      let variants = [''];
      for (const c of name) variants = variants.flatMap(prefix => /[A-Z]/.test(c)
        ? [prefix + c, prefix + c.toLowerCase()] : [prefix + c]);
      for (const key of variants) source[key] = 'fixture';
      Object.freeze(source);
      const clean = sanitizeProjectCommandEnvironment(source, platform);
      const expected = Object.fromEntries(Object.entries(source).filter(([key, value]) => {
        if (value === 'keep') return true;
        if (platform === 'win32') return false;
        return name.startsWith('NEXT_') ? !key.startsWith('NEXT_') : key !== name;
      }));
      assert.deepEqual(clean, expected, platform + ' ' + name);
      assert.deepEqual(sanitizeProjectCommandEnvironment(clean, platform), clean);
    }
  }
});

test('fa0d6952 Stop 守闸仅拦截已取消的在途 RPC，旧提交的结束不清除新票据', () => {
  // 对空闲、在途、已取消、已拦截四个状态分别执行每种操作，检查下一状态及可观察输出。
  const prefixes = [[], ['begin'], ['begin', 'stop'], ['begin', 'stop', 'rpc']];
  const inputs = ['stop', 'rpc', 'other', 'end', 'staleEnd'];
  for (const prefix of prefixes) for (const action of inputs) for (const probe of inputs) {
    const guard = new SubmitGuard();
    const stale = guard.begin(0);
    guard.end(stale);
    let ticket;
    let state = 'idle';
    const trace = [...prefix, action, probe];
    for (const op of trace) {
      const context = trace.join(' → ') + ' @' + op;
      if (op === 'begin') {
        ticket = guard.begin(1);
        state = 'active';
      } else if (op === 'stop') {
        assert.equal(guard.cancelInFlight(), state === 'active', context);
        if (state === 'active') state = 'cancelled';
      } else if (op === 'end' || op === 'staleEnd') {
        if (op === 'end' && state !== 'idle') {
          guard.end(ticket);
          state = 'idle';
        } else guard.end(stale);
      } else {
        const blocked = op === 'rpc' && ['cancelled', 'swallowed'].includes(state);
        assert.equal(guard.guardInput({ source: op, text: '扩展已改写正文' }), blocked, context);
        if (blocked) state = 'swallowed';
      }
      if (state !== 'idle') {
        assert.equal(ticket.cancelled, state !== 'active', context);
        assert.equal(ticket.swallowed, state === 'swallowed', context);
      }
      assert.equal(stale.cancelled, false, context);
    }
  }
});
