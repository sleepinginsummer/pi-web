import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { readJsonlByteLines } from "./jsonl-byte-lines";
import { entryFingerprint, registerColdEntry } from "./session-entry-fingerprint";
import { SESSION_EXTERNAL_WRITE_CODE } from "./session-external-write";
import { cachedMessageToolCallCount, countMessageToolCalls, registerColdMessageToolCallCount } from "./runtime-message-stats";

type Entry = Record<string, unknown>;
interface StoredEntry {
  path: string;
  offset: number;
  length: number;
  hash: string;
  metadataBytes: number;
  view: Entry;
  browseEntry: Entry;
}
export interface EntryLocation {
  offset: number;
  length: number;
  hash: string;
}
interface AdaptedManager extends SessionManager {
  setEntryReferenceAdapter(adapter: RuntimeEntryStorage): void;
  replaceEntryReferences(entries: Entry[]): void;
}
interface AdaptedFactory {
  openWithPreloadedEntries(path: string, entries: Entry[], sessionDir?: string, cwdOverride?: string): AdaptedManager;
}
const KEY = Symbol.for("pi-web:runtime-entry-storage:v1");
export const RUNTIME_ENTRY_STORAGE_MIN_BYTES = 32 * 1024 * 1024;
function stores(): WeakMap<object, RuntimeEntryStorage> {
  const host = globalThis as typeof globalThis & { [KEY]?: WeakMap<object, RuntimeEntryStorage> };
  return host[KEY] ??= new WeakMap();
}

function conflict(): Error {
  return Object.assign(new Error("会话文件与冷历史快照不一致，请重新打开会话"), {
    name: "SessionFileConflictError", code: SESSION_EXTERNAL_WRITE_CODE, status: 409,
  });
}
function version(path: string): string | null {
  try {
    const stat = statSync(path, { bigint: true });
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
function object(value: unknown): value is Entry {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function copiedScalar(value: unknown): unknown {
  // 避免短 id/字段值作为 sliced string 拖住数 MB 的原始 JSON 行。
  return typeof value === "string" ? JSON.parse(JSON.stringify(value)) : value;
}

function freezeMetadata(value: object): object {
  // 共享指纹只适用于不可变视图；小 usage 元数据的嵌套对象也必须冻结。
  const pending = [value];
  while (pending.length) {
    const current = pending.pop()!;
    for (const child of Object.values(current)) if (child !== null && typeof child === "object") pending.push(child);
    Object.freeze(current);
  }
  return value;
}

export class RuntimeEntryStorage {
  private records: StoredEntry[] = [];
  private byId = new Map<string, StoredEntry>();
  private trustedVersion: string | null = null;
  private eof = 0;
  private active = false;
  private failure: unknown;
  private lastBody: { record: StoredEntry; json: string } | undefined;
  private manager: AdaptedManager | undefined;
  readonly threshold: number;

  constructor(private filePath: string, threshold = RUNTIME_ENTRY_STORAGE_MIN_BYTES) { this.threshold = threshold; }

  /** SDK 统计与应用统计共用冷消息元数据，不展开正文。 */
  getToolCallCount(message: object): number | undefined { return cachedMessageToolCallCount(message); }

  private body(record: StoredEntry): Entry {
    if (this.lastBody?.record === record) return JSON.parse(this.lastBody.json) as Entry;
    const fd = openSync(record.path, "r");
    try {
      const bytes = Buffer.allocUnsafe(record.length);
      let read = 0;
      while (read < bytes.length) {
        const count = readSync(fd, bytes, read, bytes.length - read, record.offset + read);
        if (!count) throw conflict();
        read += count;
      }
      const json = bytes.toString("utf8");
      const body: unknown = JSON.parse(json);
      if (!object(body) || entryFingerprint(body) !== record.hash) throw conflict();
      // 缓存不可变的 JSON 文本，每次返回独立对象，调用方不能改坏已校验的冷记录。
      // 只缓存一条小记录；WeakRef 在同一任务内仍会临时保活全部正文。
      this.lastBody = record.length <= 1024 * 1024 ? { record, json } : undefined;
      return body;
    } finally { closeSync(fd); }
  }

  private lightObject(source: Entry, record: StoredEntry, message = false): Entry {
    const view: Entry = {};
    for (const [key, value] of Object.entries(source)) {
      record.metadataBytes += 32 + key.length * 2;
      if (!message && key === "message" && object(value)) {
        Object.defineProperty(view, key, { enumerable: true, value: this.lightObject(value, record, true) });
      } else if (value === null || typeof value === "boolean" || typeof value === "number"
        || (typeof value === "string" && value.length <= 512)) {
        Object.defineProperty(view, key, { enumerable: true, value: copiedScalar(value) });
        if (typeof value === "string") record.metadataBytes += value.length * 2;
      } else if (key === "usage" && object(value)) {
        // 用量查询无需读取历史图片/工具正文；usage 的标准结构只有标量和 cost。
        const text = JSON.stringify(value);
        if (text.length <= 4096) {
          const usage = JSON.parse(text) as Entry;
          Object.defineProperty(view, key, { enumerable: true, value: freezeMetadata(usage) });
          record.metadataBytes += text.length * 2;
        } else {
          Object.defineProperty(view, key, { enumerable: true, get: () => message ? (this.body(record).message as Entry)[key] : this.body(record)[key] });
        }
      } else {
        Object.defineProperty(view, key, { enumerable: true, get: () => message ? (this.body(record).message as Entry)[key] : this.body(record)[key] });
      }
    }
    if (message && source.role === "assistant") {
      registerColdMessageToolCallCount(view, countMessageToolCalls(source));
      record.metadataBytes += 32;
    }
    return Object.freeze(view);
  }

  private record(entry: Entry, offset: number, length: number, path = this.filePath): StoredEntry {
    const record: StoredEntry = { path, offset, length, hash: entryFingerprint(entry), metadataBytes: 128, view: {}, browseEntry: {} };
    record.view = this.lightObject(entry, record);
    const base: Entry = {};
    for (const [key, value] of Object.entries(entry)) {
      if (value === null || typeof value === "number" || typeof value === "boolean"
        || (typeof value === "string" && value.length <= 512)) Object.defineProperty(base, key, { enumerable: true, writable: true, configurable: true, value: copiedScalar(value) });
    }
    const short = (value: unknown): string => {
      if (typeof value !== "string") return "";
      let text = value.slice(0, 80);
      if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
      return copiedScalar(text) as string;
    };
    if (object(entry.message)) {
      const content = entry.message.content;
      let text = typeof content === "string" ? short(content) : "";
      if (Array.isArray(content)) for (const block of content) {
        if (object(block) && typeof block.text === "string") text += short(block.text).slice(0, 80 - text.length);
        if (text.length >= 80) break;
      }
      base.message = { role: copiedScalar(entry.message.role), content: copiedScalar(text),
        ...(typeof entry.message.toolName === "string" ? { toolName: short(entry.message.toolName) } : {}) };
    }
    if (typeof entry.summary === "string") base.summary = short(entry.summary);
    if (typeof entry.content === "string") base.content = short(entry.content);
    record.browseEntry = base;
    record.metadataBytes += 256 + JSON.stringify(base).length * 2;
    registerColdEntry(record.view, record.hash);
    return record;
  }

  /** 初次打开只保留目录和按需 getter，不把已压缩正文累积到数组。 */
  load(): { header: Entry; entries: Entry[] } | null {
    const before = version(this.filePath);
    if (!before) return null;
    const records: StoredEntry[] = [];
    const byId = new Map<string, StoredEntry>();
    let header: Entry | undefined;
    for (const line of readJsonlByteLines(this.filePath)) {
      if (!line.terminated) return null;
      if (!line.bytes.length) continue;
      let entry: unknown;
      try { entry = JSON.parse(line.bytes.toString("utf8")); } catch { return null; }
      if (!object(entry)) return null;
      if (!header) {
        if (entry.type !== "session" || entry.version !== 3) return null;
        header = entry;
      } else {
        if (entry.type === "session" || typeof entry.id !== "string" || byId.has(entry.id)) return null;
        const record = this.record(entry, line.offset, line.bytes.length);
        records.push(record);
        byId.set(record.view.id as string, record);
      }
    }
    if (version(this.filePath) !== before) throw conflict();
    if (!header) return null;
    this.records = records;
    this.byId = byId;
    this.trustedVersion = before;
    this.eof = statSync(this.filePath).size;
    return { header, entries: records.map((record) => record.view) };
  }

  private hotIds(leaf: string | null): Set<string> | null {
    if (leaf === null) return new Set();
    const branch: StoredEntry[] = [];
    const visited = new Set<string>();
    let id: string | null = leaf;
    while (id !== null) {
      if (visited.has(id)) return null;
      visited.add(id);
      const record = this.byId.get(id);
      if (!record) return null;
      branch.push(record);
      id = typeof record.view.parentId === "string" ? record.view.parentId : null;
    }
    branch.reverse();
    let compactionIndex = -1;
    for (let index = branch.length - 1; index >= 0; index--) {
      if (branch[index].view.type === "compaction") {
        compactionIndex = index;
        break;
      }
    }
    // 没有压缩的旧分支仍需完整输入；必须实际保热并计入容量预算。
    if (compactionIndex < 0) return new Set(branch.map((record) => record.view.id as string));
    // 与 SDK 的 buildContextEntries() 保持同一保留口径：最新压缩条目、它之前的
    // firstKeptEntryId 起非 system 条目，以及压缩之后的全部条目。
    const hot = new Set<string>();
    const compaction = branch[compactionIndex];
    hot.add(compaction.view.id as string);
    const firstKept = compaction.view.firstKeptEntryId;
    let foundFirstKept = false;
    for (let index = 0; index < compactionIndex; index++) {
      const view = branch[index].view;
      if (view.id === firstKept) foundFirstKept = true;
      const message = view.message;
      const isSystem = view.type === "message" && object(message) && message.role === "system";
      if (foundFirstKept && !isSystem) hot.add(view.id as string);
    }
    for (let index = compactionIndex + 1; index < branch.length; index++) {
      hot.add(branch[index].view.id as string);
    }
    return hot;
  }

  bind(manager: AdaptedManager): void {
    this.manager = manager;
    stores().set(manager, this);
    manager.setEntryReferenceAdapter(this);
    if (this.records.length) this.updateWindow(manager);
  }

  private updateWindow(manager: AdaptedManager): void {
    const hot = this.hotIds(manager.getLeafId());
    // 分支目录链不完整时不根据局部记录重新分配引用。
    if (hot === null) return;
    const current = manager.getEntries() as unknown as Entry[];
    if (current.length !== this.records.length) throw conflict();
    const next = current.map((entry, index) => {
      const record = this.records[index];
      if (entry.id !== record.view.id || entryFingerprint(entry) !== record.hash) throw conflict();
      return hot.has(entry.id as string) ? (entry === record.view ? this.body(record) : entry) : record.view;
    });
    manager.replaceEntryReferences([manager.getHeader() as unknown as Entry, ...next]);
    this.active = true;
    this.lastBody = undefined;
  }

  beforePersist(manager: AdaptedManager): void {
    if (this.failure) throw this.failure;
    const path = manager.getSessionFile();
    if (path !== this.filePath) {
      this.filePath = path ?? "";
      this.records = [];
      this.byId.clear();
      this.active = false;
      this.lastBody = undefined;
      this.trustedVersion = null;
    }
    if (this.active && version(this.filePath) !== this.trustedVersion) throw conflict();
  }

  afterAppend(manager: AdaptedManager, entry: Entry): void {
    try {
      const path = manager.getSessionFile();
      if (!path || !existsSync(path)) return;
      if (this.records.length) {
        const serialized = JSON.stringify(entry);
        const size = statSync(path).size;
        if (size !== this.eof + Buffer.byteLength(serialized) + 1) throw conflict();
        const record = this.record(entry, this.eof, Buffer.byteLength(serialized), path);
        this.records.push(record);
        this.byId.set(entry.id as string, record);
        this.eof = size;
        this.trustedVersion = version(path);
      }
      if (entry.type === "compaction" && statSync(path).size >= this.threshold) {
        if (!this.records.length) {
          this.filePath = path;
          if (!this.load()) throw conflict();
        }
        this.updateWindow(manager);
      }
    } catch (error) {
      // 追加已经落盘，不能伪装写入失败让 SDK 回滚条目。后续写入拒绝，要求重开恢复。
      this.failure = error;
      console.error("[pi-web] 冷历史目录维护失败，已暂停后续写入", { sessionId: manager.getSessionId(), error });
    }
  }

  afterOpen(manager: AdaptedManager): void {
    this.filePath = manager.getSessionFile() ?? "";
    this.records = [];
    this.byId.clear();
    this.lastBody = undefined;
    this.active = false;
    this.failure = undefined;
    this.trustedVersion = null;
    if (this.filePath && existsSync(this.filePath) && statSync(this.filePath).size >= this.threshold) {
      if (!this.load()) return;
      this.updateWindow(manager);
    }
  }
  afterBranch(manager: AdaptedManager): void {
    if (this.active) this.updateWindow(manager);
  }

  /** SDK 整文件重写必须先写暂存文件：不能先 truncate 原文件再读取冷正文。 */
  rewriteFile(entries: Entry[], target: string): void {
    if (this.failure) throw this.failure;
    const sourceVersion = version(this.filePath);
    if (this.active && sourceVersion !== this.trustedVersion) throw conflict();
    const targetVersion = version(target);
    const mode = statSync(target, { throwIfNoEntry: false })?.mode;
    const temporary = join(dirname(target), "." + randomUUID() + ".session-storage-tmp");
    // SDK 1.8 起 _rewriteFile() 会按需创建目录；适配器接管后必须保留同样的行为。
    mkdirSync(dirname(target), { recursive: true });
    const fd = openSync(temporary, "wx", 0o600);
    try {
      try {
        for (const entry of entries) writeFileSync(fd, JSON.stringify(entry) + "\n");
        fsyncSync(fd);
      } finally { closeSync(fd); }
      if (version(this.filePath) !== sourceVersion || version(target) !== targetVersion) throw conflict();
      if (mode !== undefined) chmodSync(temporary, mode & 0o777);
      renameSync(temporary, target);
      this.filePath = target;
      const loaded = this.load();
      if (!loaded) throw conflict();
      if (this.manager) {
        this.manager.replaceEntryReferences([loaded.header, ...loaded.entries]);
        this.updateWindow(this.manager);
      }
      this.lastBody = undefined;
    } finally {
      try { unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
  }

  /** 只有 Inspector 已逐条确认完整文件后才能接受新位置，不能据新文件重新“证明”旧记录。 */
  adoptValidatedLocations(locations: readonly EntryLocation[], header: Entry): void {
    if (!this.records.length || !this.manager) return;
    if (locations.length !== this.records.length) throw conflict();
    for (let i = 0; i < locations.length; i++) {
      if (locations[i].hash !== this.records[i].hash) throw conflict();
      Object.assign(this.records[i], { offset: locations[i].offset, length: locations[i].length });
    }
    const existingHeader = this.manager.getHeader() as unknown as Entry;
    if (header.id === existingHeader.id && header.cwd === existingHeader.cwd) {
      for (const key of Object.keys(existingHeader)) if (!Object.hasOwn(header, key)) delete existingHeader[key];
      for (const [key, value] of Object.entries(header)) Object.defineProperty(existingHeader, key, { enumerable: true, writable: true, configurable: true, value });
    }
    this.eof = statSync(this.filePath).size;
    this.trustedVersion = version(this.filePath);
    this.lastBody = undefined;
  }

  /** 浏览树只需要有界预览，不能因序列化旧分支节点重新加载大图片或工具结果。 */
  browseTree<T extends { entry: unknown; children: T[] }>(tree: T[]): T[] {
    const pending = [...tree];
    while (pending.length) {
      const node = pending.pop()!;
      const id = (node.entry as Entry).id;
      const record = typeof id === "string" ? this.byId.get(id) : undefined;
      if (record) node.entry = record.browseEntry;
      pending.push(...node.children);
    }
    return tree;
  }

  get isActive(): boolean { return this.active; }
  estimatedRetainedBytes(): number {
    return this.stats().retainedPayloadBytes * 2 + this.records.reduce((total, record) => total + record.metadataBytes, 0)
      + (this.lastBody?.record.length ?? 0) * 2;
  }
  stats(): { entries: number; coldEntries: number; retainedPayloadBytes: number } {
    const entries = this.manager?.getEntries() as unknown as Entry[] | undefined;
    let coldEntries = 0;
    let retainedPayloadBytes = 0;
    entries?.forEach((entry, index) => {
      if (entry === this.records[index]?.view) coldEntries += 1;
      else retainedPayloadBytes += this.records[index]?.length ?? 0;
    });
    return { entries: entries?.length ?? 0, coldEntries, retainedPayloadBytes };
  }
}

export function getRuntimeEntryStorage(manager: object): RuntimeEntryStorage | undefined { return stores().get(manager); }

export function attachRuntimeEntryStorage(manager: SessionManager, threshold = RUNTIME_ENTRY_STORAGE_MIN_BYTES): void {
  if (stores().has(manager)) return;
  const adapted = manager as AdaptedManager;
  if (typeof adapted.setEntryReferenceAdapter !== "function") throw new Error("SDK 存储补丁未安装，请运行 npm install 并重启服务");
  new RuntimeEntryStorage(manager.getSessionFile() ?? "", threshold).bind(adapted);
}

export function openRuntimeSessionManager(
  filePath: string,
  threshold = RUNTIME_ENTRY_STORAGE_MIN_BYTES,
  sessionDir?: string,
  cwdOverride?: string,
): SessionManager {
  if (statSync(filePath).size < threshold) {
    const manager = SessionManager.open(filePath, sessionDir, cwdOverride);
    attachRuntimeEntryStorage(manager, threshold);
    return manager;
  }
  const storage = new RuntimeEntryStorage(filePath, threshold);
  const loaded = storage.load();
  if (!loaded) {
    const manager = SessionManager.open(filePath, sessionDir, cwdOverride);
    attachRuntimeEntryStorage(manager, threshold);
    return manager;
  }
  const factory = SessionManager as unknown as AdaptedFactory;
  if (typeof factory.openWithPreloadedEntries !== "function") throw new Error("SDK 存储补丁未安装，请运行 npm install 并重启服务");
  const manager = factory.openWithPreloadedEntries(
    filePath,
    [loaded.header, ...loaded.entries],
    sessionDir,
    cwdOverride,
  );
  storage.bind(manager);
  return manager;
}
