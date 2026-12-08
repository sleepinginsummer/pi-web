import { closeSync, openSync, readSync } from "node:fs";

export interface JsonlByteLine {
  /** 缓冲区只在当前迭代内有效；需要保留原始字节时由调用方复制。 */
  bytes: Buffer;
  offset: number;
  terminated: boolean;
}

/** 按完整行解码之前先拼字节，避免块边界截断多字节字符；不保留整份文件。 */
export function* readJsonlByteLines(filePath: string, start = 0): Generator<JsonlByteLine> {
  const fd = openSync(filePath, "r");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let position = start;
  let lineOffset = start;
  let pending: Buffer[] = [];
  try {
    for (;;) {
      const size = readSync(fd, buffer, 0, buffer.length, position);
      if (size === 0) break;
      let cursor = 0;
      for (;;) {
        const end = buffer.indexOf(0x0a, cursor);
        if (end < 0 || end >= size) break;
        const fragment = buffer.subarray(cursor, end);
        const bytes = pending.length ? Buffer.concat([...pending, fragment]) : fragment;
        yield { bytes, offset: lineOffset, terminated: true };
        pending = [];
        cursor = end + 1;
        lineOffset = position + cursor;
      }
      if (cursor < size) pending.push(Buffer.from(buffer.subarray(cursor, size)));
      position += size;
    }
    if (pending.length) yield { bytes: Buffer.concat(pending), offset: lineOffset, terminated: false };
  } finally {
    closeSync(fd);
  }
}
