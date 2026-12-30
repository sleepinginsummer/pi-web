import assert from 'node:assert/strict';
import test from 'node:test';
import { createJiti } from 'jiti';

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { sliceText, shortenText } = await jiti.import('./text-cut.ts');
const { sideChatNameFromText } = await jiti.import('./session-family.ts');
const { compactNotificationText, getAssistantNotificationPreview } = await jiti.import('./notification-text.ts');
const { extractOutlineSummary } = await jiti.import('./session-outline.ts');
const { DEFAULT_INTERRUPT_KEYS, setInterruptKeys, isInterruptKey } = await jiti.import('./interrupt-key.ts');

// 独立参考模型按完整码点累加宽度，只收完全在区间内的码点。
function inside(text, start, end) {
  let offset = 0;
  return Array.from(text).filter(point => {
    const left = offset;
    offset += point.length;
    return left >= start && offset <= end;
  }).join('');
}

test('921c92ab 6f8c76e1 所有切点必须保留完整码点且不超出正整数预算', () => {
  const tokens = ['a', '中', '🙂', '𠀀', 'é', '👩‍💻', '\0'];
  for (const a of tokens) for (const b of tokens) for (const c of tokens) {
    const text = a + b + c;
    for (let end = 0; end <= text.length + 1; end++) {
      for (let start = -1; start <= text.length + 1; start++) {
        assert.equal(sliceText(text, start, end), inside(text, start, end));
      }
      if (end > 0) assert.equal(shortenText(text, end), text.length <= end ? text : inside(text, 0, end - 1) + '…');
    }
  }
});

test('ddef2314 a8fc3443 侧聊按码点截首行，通知按码元压缩空白，均不能留下半个代理对', () => {
  for (let n = 0; n <= 82; n++) {
    for (const point of ['🙃', '𠀀', '文']) {
      const text = 'a'.repeat(n) + point + 'b'.repeat(83 - n);
      const name = sideChatNameFromText('  ' + text + '\n不可见');
      assert.equal(name, [...text].slice(0, 40).join('') + '…');
      for (const max of [1, 40, 48, 80]) {
        const result = compactNotificationText(' \t' + text + '\n ', max);
        assert.equal(result, inside(text, 0, max) + '…');
        assert.ok(result.isWellFormed());
      }
    }
  }
});

test('4d973f20 a8fc3443 失败回复不能复用上一轮的成功通知，工具结果与用户消息不参与正文', () => {
  for (const reason of ['stop', 'error']) for (const extra of ['', '新回复']) {
    for (const role of ['user', 'toolResult', 'custom']) {
      const messages = [
        { role: 'assistant', content: [{ type: 'text', text: '旧回复' }] },
        { role: 'assistant', stopReason: reason, content: [{ type: 'text', text: extra }] },
        { role, content: '无关内容' },
      ];
      assert.equal(getAssistantNotificationPreview(messages, '失败'), reason === 'error' ? '失败' : extra || '旧回复');
    }
  }
});

test('921c92ab 大纲摘要按默认预算或指定预算截断时不拆开代理对', () => {
  for (const prefix of ['a', '甲'.repeat(218)]) {
    const source = prefix + '🙂乙';
    const text = prefix.length === 218 ? extractOutlineSummary(source) : extractOutlineSummary(source, 3);
    assert.equal(text, prefix + '…');
    assert.equal(extractOutlineSummary(source, source.length), source);
  }
});

test('601e8833 仅可用的停止组合打断运行，普通输入和额外修饰键不触发', t => {
  t.after(() => setInterruptKeys(DEFAULT_INTERRUPT_KEYS));
  const modifiers = ['ctrl', 'alt', 'super', 'shift'];
  for (const [id, key] of [['escape', 'Escape'], ['f5', 'F5'], ['x', 'x'], ['enter', 'Enter'], ['space', ' ']]) {
    for (let binding = 0; binding < 16; binding++) {
      const selected = modifiers.filter((_, i) => binding & (1 << i));
      setInterruptKeys([[...selected, id].join('+')]);
      for (let actual = 0; actual < 16; actual++) {
        const press = { key, ctrlKey: !!(actual & 1), altKey: !!(actual & 2), metaKey: !!(actual & 4), shiftKey: !!(actual & 8) };
        const allowed = id === 'escape' || id === 'f5' || (binding & 7) !== 0;
        assert.equal(isInterruptKey(press), allowed && actual === binding, JSON.stringify({ binding, press }));
      }
    }
  }
});
