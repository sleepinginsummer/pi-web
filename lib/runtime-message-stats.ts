// 只给不可变冷消息登记；热消息可能变化，统计时仍读取其当前 content。
const KEY = Symbol.for("pi-web:cold-message-tool-call-counts:v1");
function counts(): WeakMap<object, number> {
  const host = globalThis as typeof globalThis & { [KEY]?: WeakMap<object, number> };
  return host[KEY] ??= new WeakMap<object, number>();
}

export function cachedMessageToolCallCount(message: object): number | undefined {
  return counts().get(message);
}

export function countMessageToolCalls(message: { content?: unknown }): number {
  const cached = cachedMessageToolCallCount(message);
  if (cached !== undefined) return cached;
  const content = message.content;
  return Array.isArray(content) ? content.filter((block) => block?.type === "toolCall").length : 0;
}

export function registerColdMessageToolCallCount(message: object, count: number): void {
  counts().set(message, count);
}
