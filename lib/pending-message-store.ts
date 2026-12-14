import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { writePrivateFileAtomicSync } from "./atomic-file";
import type { QueuedMessage, QueuedMessages } from "./queued-messages";
import { sessionPathKey } from "./session-path";

// 队列不进入对话历史，避免 fork 复制未发送的消息。同 ID 的另一份会话文件也不能取走它。
function snapshotPath(sessionId: string, file: string): string {
  const key = createHash("sha256").update(JSON.stringify([sessionId, sessionPathKey(file)])).digest("hex");
  return join(getAgentDir(), "pi-web-pending-messages", `${key}.json`);
}

function validRows(rows: unknown): rows is QueuedMessage[] {
  return Array.isArray(rows) && rows.every((row) => typeof row?.text === "string" && Array.isArray(row.images)
    && row.images.every((image: unknown) => image !== null && typeof image === "object"
      && "data" in image && typeof image.data === "string" && "mimeType" in image && typeof image.mimeType === "string"));
}

function removeSnapshot(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** 只在归档或删除事务成功后清理。关闭实例、重启和读取快照本身都不消费消息。 */
export function forgetPendingMessages(sessionId: string, file: string): void {
  removeSnapshot(snapshotPath(sessionId, file));
}

/** 每个存活会话独占一份原子快照。重启后只能移回，绝不据此自动重放可能已经执行的命令。 */
export class PendingMessageStore {
  private readonly path: string;
  private previous: QueuedMessages | undefined;
  // 界面只展示可移回的实时队列。磁盘另保留已出队但还没写入历史的那一批。
  private readonly queued = new Map<object, { group: keyof QueuedMessages; row: QueuedMessage }>();
  private starting?: { group: keyof QueuedMessages; row: QueuedMessage; source?: object };

  constructor(sessionId: string, file: string) {
    this.path = snapshotPath(sessionId, file);
  }

  read(): QueuedMessages | undefined {
    if (!existsSync(this.path)) return undefined;
    let snapshot;
    try {
      snapshot = JSON.parse(readFileSync(this.path, "utf8"));
    } catch {
      // JSON 解析异常可能带出消息片段，不能直接写到服务日志。
      throw new Error("无法读取待发消息快照");
    }
    if (snapshot?.version !== 1 || !validRows(snapshot.queue?.steering) || !validRows(snapshot.queue?.followUp)) {
      throw new Error("待发消息快照格式错误");
    }
    this.previous = snapshot.queue;
    return this.previous;
  }

  readonly observeQueued = (source: object, group: keyof QueuedMessages, row: QueuedMessage): void => {
    if (!this.queued.has(source)) this.queued.set(source, { group, row });
  };

  readonly forgetRecalled = (source: object): void => {
    this.queued.delete(source);
  };

  // SDK 一次只允许一轮启动。started 之后第一个用户消息才是这次提交，内容可能已被扩展改写。
  trackStarted(group: keyof QueuedMessages, row: QueuedMessage): void {
    this.starting = { group, row };
  }

  bindStartedMessage(source: object): void {
    if (this.starting && !this.starting.source && !this.queued.has(source)) this.starting.source = source;
  }

  confirmPersisted(source: object): boolean {
    if (this.queued.delete(source)) return true;
    if (this.starting?.source !== source) return false;
    this.starting = undefined;
    return true;
  }

  save(parked: QueuedMessages): void {
    const queue: QueuedMessages = { steering: [], followUp: [] };
    if (this.starting) queue[this.starting.group].push(this.starting.row);
    for (const { group, row } of this.queued.values()) queue[group].push(row);
    queue.steering.push(...parked.steering);
    queue.followUp.push(...parked.followUp);
    if (!queue.steering.length && !queue.followUp.length) {
      if (this.previous) removeSnapshot(this.path);
      this.previous = undefined;
      return;
    }
    // SDK 会为同一批入队和出队广播多次，图片只在队列真正变化时写盘。
    if (isDeepStrictEqual(this.previous, queue)) return;
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    writePrivateFileAtomicSync(this.path, JSON.stringify({ version: 1, queue }));
    this.previous = queue;
  }
}
