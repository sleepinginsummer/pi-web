"use client";

import { useCallback, useEffect, useRef, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";

/** 按住多久算长按：比系统选字（约 500ms）稍早，选字已经开始时让给系统。 */
export const MESSAGE_LONG_PRESS_MS = 450;
const MOVE_TOLERANCE_PX = 10;

/**
 * 触屏长按一条回答：打开它的底部操作表（复制、从这里新建会话，以及模型与用量）。
 *
 * 只认触摸指针，鼠标右键不受影响。手指移动超过 10px（在滚动）、抬起、或者系统已经
 * 选中了文字时都不触发，原生的长按选字照常可用。触发后吞掉紧跟着的 contextmenu，
 * 安卓不会再弹系统菜单。
 */
export function useMessageLongPress(enabled: boolean, onLongPress: () => void): {
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onContextMenu: (event: ReactMouseEvent<HTMLDivElement>) => void;
} {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startRef = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const firedAtRef = useRef(0);
  const callbackRef = useRef(onLongPress);
  callbackRef.current = onLongPress;
  // 全局 move/up/cancel 监听只在一次触摸按下期间挂着：长会话里每条回答都挂一份的话，
  // 鼠标移动和滚动会把所有实例的回调都跑一遍。
  const detachRef = useRef<(() => void) | null>(null);

  const cancel = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
    startRef.current = null;
    detachRef.current?.();
    detachRef.current = null;
  }, []);

  useEffect(() => cancel, [cancel]);

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    cancel();
    if (!enabled || event.pointerType !== "touch") return;
    // 按在按钮、链接、输入框这类自己会响应的元素上：交给它们。
    if ((event.target as Element | null)?.closest("button, a, input, textarea, select, [role='button']")) return;
    const start = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    startRef.current = start;
    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== start.pointerId) return;
      if (Math.hypot(moveEvent.clientX - start.x, moveEvent.clientY - start.y) > MOVE_TOLERANCE_PX) cancel();
    };
    const onEnd = (endEvent: PointerEvent) => {
      if (endEvent.pointerId === start.pointerId) cancel();
    };
    document.addEventListener("pointermove", onMove, { passive: true });
    document.addEventListener("pointerup", onEnd);
    document.addEventListener("pointercancel", onEnd);
    detachRef.current = () => {
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onEnd);
      document.removeEventListener("pointercancel", onEnd);
    };
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      cancel();
      // 系统已经开始选字：用户要的是复制一段，不打断它。
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed) return;
      firedAtRef.current = Date.now();
      callbackRef.current();
    }, MESSAGE_LONG_PRESS_MS);
  }, [cancel, enabled]);

  const onContextMenu = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (Date.now() - firedAtRef.current < 1000) event.preventDefault();
  }, []);

  return { onPointerDown, onContextMenu };
}
