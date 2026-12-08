/** 有界终端回放，长度与 SSE offset 一样按 UTF-16 code unit 计。 */
export class TerminalBacklog {
  private chunks: string[] = [];
  private head = 0;
  private firstOffset = 0;
  length = 0;

  constructor(private readonly limit: number) {}

  append(data: string): void {
    if (!data || this.limit <= 0) return;
    if (data.length >= this.limit) {
      this.chunks = [data.slice(-this.limit)];
      this.head = 0;
      this.firstOffset = 0;
      this.length = this.limit;
      return;
    }
    this.chunks.push(data);
    this.length += data.length;
    let excess = this.length - this.limit;
    while (excess > 0) {
      const available = this.chunks[this.head].length - this.firstOffset;
      const removed = Math.min(excess, available);
      this.firstOffset += removed;
      this.length -= removed;
      excess -= removed;
      if (this.firstOffset === this.chunks[this.head].length) {
        this.chunks[this.head++] = "";
        this.firstOffset = 0;
      }
    }
    // 清掉队首槽位，摊销 O(1)，不在每块输出上复制整个回放字符串。
    if (this.head > 1024 && this.head * 2 > this.chunks.length) {
      this.chunks = this.chunks.slice(this.head);
      this.head = 0;
    }
  }

  toString(): string {
    if (this.head === this.chunks.length) return "";
    return this.chunks[this.head].slice(this.firstOffset) + this.chunks.slice(this.head + 1).join("");
  }
}
