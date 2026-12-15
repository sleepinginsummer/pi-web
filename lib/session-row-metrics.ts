/**
 * 侧栏会话行的最小高度。标题最多两行，行会按内容自然撑开，
 * 虚拟列表再按实测高度定位；这里同时提供未测量时的保守估算。
 *
 * 桌面单行 34px、带子代理标记至少 40px；移动端至少 48px。
 * 两行标题会到 50px 左右，字体大小保持桌面 13px、移动端 14px。
 */
export const SESSION_ROW_HEIGHT = 34;
export const SESSION_SUBAGENT_ROW_HEIGHT = 40;
export const MOBILE_SESSION_ROW_HEIGHT = 48;
/** 无视异常测量（例如缩放/测试替身返回的整屏矩形），避免离奇高度撑坏虚拟列表。 */
export const SESSION_ROW_MAX_MEASURED_HEIGHT = 80;

export function sessionRowHeight(isMobile: boolean): number {
  return isMobile ? MOBILE_SESSION_ROW_HEIGHT : SESSION_ROW_HEIGHT;
}

export function sessionRowMinHeight(isMobile: boolean, hasSubagents = false): number {
  if (isMobile) return MOBILE_SESSION_ROW_HEIGHT;
  return hasSubagents ? SESSION_SUBAGENT_ROW_HEIGHT : SESSION_ROW_HEIGHT;
}
