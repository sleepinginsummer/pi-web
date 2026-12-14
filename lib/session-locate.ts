/** 侧栏定位会切换到的互斥视图（消息视图不参与会话归属）。 */
export type SessionLocateView = "pinned" | "teams" | "projects";

/**
 * 定位目标真正所属的会话树。
 *
 * 顶部置顶是显式归属，优先于团队和项目：待写入偏好的自动置顶会话也要立刻算作置顶，
 * 否则它会先被当成普通项目会话，定位请求还会把这次误判永久记成已处理。
 *
 * 首份侧栏偏好还没落地（也没明确失败）时，除已知待置顶外一律返回 null 让调用方等待：
 * 此时置顶集合是空的，任何「项目」判断都可能是错的。
 */
export function resolveSessionLocateView(input: {
  topPinned: boolean;
  teamMember: boolean;
  preferencesReady: boolean;
}): SessionLocateView | null {
  if (input.topPinned) return "pinned";
  if (!input.preferencesReady) return null;
  if (input.teamMember) return "teams";
  return "projects";
}
