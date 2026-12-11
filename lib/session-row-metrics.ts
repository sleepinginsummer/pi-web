/**
 * 侧栏会话行的固定高度。会话树按这个高度做窗口化（只挂载可见的那一段），
 * `SessionItem` 必须正好渲染成这个高度，两边共用这里的常量。
 *
 * 桌面一行 34px（标题 + 右侧短时间）；移动端 48px，可容纳最多两行标题。
 */
export const SESSION_ROW_HEIGHT = 34;
export const MOBILE_SESSION_ROW_HEIGHT = 48;

export function sessionRowHeight(isMobile: boolean): number {
  return isMobile ? MOBILE_SESSION_ROW_HEIGHT : SESSION_ROW_HEIGHT;
}
