/**
 * 触屏终端长按粘贴（iOS）。
 *
 * iOS 只在按住可选择文本或可编辑文本框时弹出编辑菜单（粘贴）。xterm 的输出是
 * `user-select: none`，隐藏文本框只有光标处一个字符宽、`opacity: 0`（WebKit 对透明文本框
 * 不显示编辑菜单），还继承 `.xterm` 的 `user-select: none`。桌面端 xterm 会在 `contextmenu`
 * 时把文本框移到指针下，但 iOS 触摸不会触发 `contextmenu`。
 *
 * 因此触屏上在触摸开始时把文本框移到手指下，用 `!important` CSS 固定住（xterm 每次光标移动都会
 * 用行内样式把它放回光标处），并由 `app/globals.css`（`.xterm.touch-paste`）让它可编辑且
 * 不用 `opacity: 0` 隐藏。触摸会保持开始时命中的目标，所以拖动仍作用于输出；只有长按菜单和
 * 点击的鼠标事件会命中文本框。输入、粘贴后（等 paste 事件结束）或失焦时把文本框放回光标处。
 *
 * xtermjs/xterm.js issue 3727 与仍打开的 PR 5961 会在 xterm 内部修复此问题。
 */

export const TOUCH_PASTE_CLASS = "touch-paste";
export const TOUCH_PASTE_HELD_CLASS = "touch-paste-held";
/** 手指下文本框的尺寸：Apple 建议的最小触摸目标。 */
export const TOUCH_PASTE_TARGET_PX = 44;

export function touchPastePosition(
  touch: { clientX: number; clientY: number },
  screen: { left: number; top: number },
): { x: number; y: number } {
  const half = TOUCH_PASTE_TARGET_PX / 2;
  return { x: Math.round(touch.clientX - screen.left - half), y: Math.round(touch.clientY - screen.top - half) };
}

export function attachTouchPaste(root: HTMLElement, screen: HTMLElement, textarea: HTMLTextAreaElement): () => void {
  root.classList.add(TOUCH_PASTE_CLASS);
  const release = () => root.classList.remove(TOUCH_PASTE_HELD_CLASS);
  const onTouchStart = (event: TouchEvent) => {
    if (event.touches.length !== 1) {
      release();
      return;
    }
    const { x, y } = touchPastePosition(event.touches[0], screen.getBoundingClientRect());
    root.style.setProperty("--touch-paste-x", `${x}px`);
    root.style.setProperty("--touch-paste-y", `${y}px`);
    root.classList.add(TOUCH_PASTE_HELD_CLASS);
  };
  // 在 paste 事件之后再释放，菜单自己的粘贴仍能找到文本框。
  const onPaste = () => setTimeout(release, 0);
  root.addEventListener("touchstart", onTouchStart, { capture: true, passive: true });
  textarea.addEventListener("keydown", release);
  textarea.addEventListener("compositionstart", release);
  textarea.addEventListener("input", release);
  textarea.addEventListener("blur", release);
  textarea.addEventListener("paste", onPaste);
  return () => {
    root.removeEventListener("touchstart", onTouchStart, { capture: true });
    textarea.removeEventListener("keydown", release);
    textarea.removeEventListener("compositionstart", release);
    textarea.removeEventListener("input", release);
    textarea.removeEventListener("blur", release);
    textarea.removeEventListener("paste", onPaste);
    release();
    root.classList.remove(TOUCH_PASTE_CLASS);
  };
}

/**
 * xterm 会从 `paste` 事件把文本发给 shell，却仍让浏览器把文本插入隐藏文本框，文本会一直留到
 * 下一次按键（密码也会留在 DOM 中）。xterm 已拿到文本后阻止这次插入，保持文本框为空。
 */
export function keepPasteOutOfTextarea(textarea: HTMLTextAreaElement): () => void {
  const onPaste = (event: ClipboardEvent) => {
    if (event.clipboardData?.types.includes("text/plain")) event.preventDefault();
  };
  textarea.addEventListener("paste", onPaste);
  return () => textarea.removeEventListener("paste", onPaste);
}

/** 从按钮读取剪贴板需要安全上下文（https 或 localhost）。 */
export function canReadClipboard(): boolean {
  return typeof window !== "undefined" && window.isSecureContext && typeof navigator.clipboard?.readText === "function";
}
