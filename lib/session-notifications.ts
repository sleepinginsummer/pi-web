/**
 * 通知左侧色条：完成的通知用强调色，正在等用户回答/确认的那种用黄色，
 * 一眼就能从通知堆里分出「在等我」和「已经完事」。
 */
export type SessionNotificationTone = "attention";

export interface SessionNotificationOptions {
  folderName?: string;
  showWhenActive?: boolean;
  tone?: SessionNotificationTone;
  /** Leader 主动汇报独立于任务完成和问卷提醒。 */
  report?: boolean;
}

export interface SessionNotificationIntent {
  title: string;
  body: string;
  folderName?: string;
  sessionId?: string | null;
  showWhenActive?: boolean;
  tone?: SessionNotificationTone;
  url: string;
}
