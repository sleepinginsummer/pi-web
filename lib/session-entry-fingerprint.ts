import { createHash } from "node:crypto";

const KEY = Symbol.for("pi-web:cold-session-entry-fingerprints:v1");
function fingerprints(): WeakMap<object, string> {
  const host = globalThis as typeof globalThis & { [KEY]?: WeakMap<object, string> };
  return host[KEY] ??= new WeakMap<object, string>();
}

/** 与既有磁盘检查相同，比较 JSON.stringify 的语义和字段顺序，不忽略任何正文。 */
export function entryFingerprint(value: unknown): string {
  if (value !== null && typeof value === "object") {
    const cold = fingerprints().get(value);
    if (cold !== undefined) return cold;
  }
  return serializedFingerprint(JSON.stringify(value));
}

export function serializedFingerprint(serialized: string | undefined): string {
  return createHash("sha256").update(serialized ?? "undefined").digest("base64url");
}

/** 只有从已验证原始条目建立的只读冷引用才能登记；不能用于任意可变对象。 */
export function registerColdEntry(value: object, fingerprint: string): void {
  fingerprints().set(value, fingerprint);
}
