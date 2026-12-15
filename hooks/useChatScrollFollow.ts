"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  getBottomScrollTop,
  getChatScrollFollowDecision,
  getDistanceToBottom,
  type ChatScrollDirection,
  type ChatScrollPositionRequest,
} from "@/lib/chat-scroll-position";

const BOTTOM_THRESHOLD_PX = 48;
const STREAMING_SCROLL_INTERVAL_MS = 50;
const PROGRAMMATIC_SCROLL_IGNORE_MS = 700;
const USER_SCROLL_INTENT_MS = 1200;
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " ", "Space", "Spacebar"]);
const UP_SCROLL_KEYS = new Set(["ArrowUp", "PageUp", "Home"]);


interface UseChatScrollFollowOptions {
  agentRunning: boolean;
  isStreaming: boolean;
  loading: boolean;
  messageCount: number;
  positionRequest: ChatScrollPositionRequest | null;
  deferInitialScroll?: boolean;
}

function useUserScrollFollow(
  scrollContainerRef: RefObject<HTMLDivElement | null>,
  attachmentKey: string,
) {
  const [isFollowing, setIsFollowing] = useState(true);
  const [isNearBottom, setIsNearBottom] = useState(true);
  const isFollowingRef = useRef(true);
  const userScrollIntentUntilRef = useRef(0);
  const userScrollDirectionRef = useRef<ChatScrollDirection>("unknown");
  const lastTouchYRef = useRef<number | null>(null);
  const ignoreProgrammaticScrollUntilRef = useRef(0);

  const updateFollowing = useCallback((following: boolean) => {
    isFollowingRef.current = following;
    setIsFollowing(following);
  }, []);

  const updateNearBottom = useCallback((nearBottom: boolean) => {
    setIsNearBottom((current) => current === nearBottom ? current : nearBottom);
  }, []);

  const beginProgrammaticScroll = useCallback(() => {
    userScrollIntentUntilRef.current = 0;
    userScrollDirectionRef.current = "unknown";
    ignoreProgrammaticScrollUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_IGNORE_MS;
    updateFollowing(true);
  }, [updateFollowing]);

  const pauseFollowing = useCallback(() => updateFollowing(false), [updateFollowing]);
  const markNearBottom = useCallback(() => updateNearBottom(true), [updateNearBottom]);

  const markUserScrollIntent = useCallback((event: Event) => {
    let direction: ChatScrollDirection = "unknown";
    if (event instanceof KeyboardEvent) {
      if (!SCROLL_KEYS.has(event.key)) return;
      if (event.target instanceof Element && event.target.closest("input, textarea, [contenteditable='true']")) return;
      direction = UP_SCROLL_KEYS.has(event.key) ? "up" : "down";
      updateFollowing(false);
    } else if (event instanceof WheelEvent) {
      direction = event.deltaY < 0 ? "up" : event.deltaY > 0 ? "down" : "unknown";
      // 流式 token 会在下一帧继续跟随；滚动输入必须先同步暂停，避免被拉回底部。
      updateFollowing(false);
    } else if (event instanceof TouchEvent) {
      const touchY = event.touches[0]?.clientY;
      const previousTouchY = event.type === "touchstart" ? null : lastTouchYRef.current;
      if (typeof touchY === "number") {
        direction = previousTouchY === null
          ? "unknown"
          : touchY > previousTouchY ? "up" : touchY < previousTouchY ? "down" : "unknown";
        lastTouchYRef.current = touchY;
      }
      // 流式 token 会在下一帧继续跟随；滚动输入必须先同步暂停，避免被拉回底部。
      updateFollowing(false);
    }
    // 用户开始滚动后，之前的 smooth/instant 滚动事件都不再属于当前操作，
    // 否则它们可能在本次滚动的 scroll 回调中重新打开跟随。
    ignoreProgrammaticScrollUntilRef.current = 0;
    userScrollDirectionRef.current = direction;
    userScrollIntentUntilRef.current = Date.now() + USER_SCROLL_INTENT_MS;
  }, [updateFollowing]);

  const syncScrollPosition = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const distance = getDistanceToBottom(
      container.scrollHeight,
      container.clientHeight,
      container.scrollTop,
    );
    updateNearBottom(distance <= BOTTOM_THRESHOLD_PX);
    const decision = getChatScrollFollowDecision({
      distanceToBottom: distance,
      bottomThreshold: BOTTOM_THRESHOLD_PX,
      now: Date.now(),
      userScrollIntentUntil: userScrollIntentUntilRef.current,
      userScrollDirection: userScrollDirectionRef.current,
      ignoreProgrammaticScrollUntil: ignoreProgrammaticScrollUntilRef.current,
    });
    if (decision === "follow") updateFollowing(true);
    else if (decision === "pause") updateFollowing(false);
  }, [scrollContainerRef, updateFollowing, updateNearBottom]);

  useEffect(() => {
    window.addEventListener("keydown", markUserScrollIntent);
    return () => {
      window.removeEventListener("keydown", markUserScrollIntent);
    };
  }, [markUserScrollIntent]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    container.addEventListener("pointerdown", markUserScrollIntent, { passive: true });
    container.addEventListener("wheel", markUserScrollIntent, { passive: true });
    container.addEventListener("touchstart", markUserScrollIntent, { passive: true });
    container.addEventListener("touchmove", markUserScrollIntent, { passive: true });
    container.addEventListener("scroll", syncScrollPosition, { passive: true });
    container.addEventListener("scrollend", syncScrollPosition, { passive: true });
    return () => {
      container.removeEventListener("pointerdown", markUserScrollIntent);
      container.removeEventListener("wheel", markUserScrollIntent);
      container.removeEventListener("touchstart", markUserScrollIntent);
      container.removeEventListener("touchmove", markUserScrollIntent);
      container.removeEventListener("scroll", syncScrollPosition);
      container.removeEventListener("scrollend", syncScrollPosition);
    };
  }, [attachmentKey, markUserScrollIntent, scrollContainerRef, syncScrollPosition]);

  return { beginProgrammaticScroll, isFollowing, isFollowingRef, isNearBottom, markNearBottom, pauseFollowing, syncScrollPosition };
}

export function useChatScrollFollow({
  agentRunning,
  isStreaming,
  loading,
  messageCount,
  positionRequest,
  deferInitialScroll = false,
}: UseChatScrollFollowOptions) {
  const lastRenderedMessageRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const lastUserMsgRef = useRef<HTMLDivElement | null>(null);
  const initialScrollDoneRef = useRef(deferInitialScroll);
  // 已有阅读锚点由 ChatWindow 恢复；首次上下文的默认末尾指令不能随后覆盖它。
  const preserveRestoredPositionRef = useRef(deferInitialScroll);
  // 首屏定位前容器停在顶部，顶部哨兵此时可见；调用方据此推迟历史加载，
  // 否则它记录的“距顶部距离”会在前插后把已经滚到末尾的视图拉回顶部。
  const [initialScrollSettled, setInitialScrollSettled] = useState(deferInitialScroll);
  const handledPositionGenerationRef = useRef(0);
  const {
    beginProgrammaticScroll,
    isFollowing,
    isFollowingRef,
    isNearBottom,
    markNearBottom,
    pauseFollowing,
    syncScrollPosition,
  } = useUserScrollFollow(
    scrollContainerRef,
    `${loading}:${messageCount}`,
  );

  const scrollToLatest = useCallback((behavior: ScrollBehavior = "smooth") => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const targetTop = getBottomScrollTop(container.scrollHeight, container.clientHeight);
    if (Math.abs(container.scrollTop - targetTop) < 1) {
      beginProgrammaticScroll();
      markNearBottom();
      return;
    }
    // 明确的“跳到最新”立即重新接上流式跟随（#1954）：平滑滚动期间回复若继续增长，
    // 不能因为滚到的是旧底部就停在中途。
    beginProgrammaticScroll();
    // 这是明确的“跳到最新”操作，先同步按钮状态，等待最终 scroll 事件校正实际位置。
    markNearBottom();
    container.scrollTo({
      top: targetTop,
      behavior,
    });
  }, [beginProgrammaticScroll, markNearBottom]);

  // 打开会话、切回离开时位于底部的会话都直接停在末尾；
  // 居中最后一条消息会让超过一屏的长回复只露出中段。
  const scrollToInitialPosition = useCallback(() => {
    scrollToLatest("instant");
  }, [scrollToLatest]);

  const scrollUserMessageToTop = useCallback(() => {
    const container = scrollContainerRef.current;
    const element = lastUserMsgRef.current;
    if (!container || !element) return;
    const absoluteTop = element.getBoundingClientRect().top
      - container.getBoundingClientRect().top
      + container.scrollTop;
    beginProgrammaticScroll();
    container.scrollTo({ top: absoluteTop - 16, behavior: "smooth" });
  }, [beginProgrammaticScroll]);

  const scrollToElement = useCallback((element: HTMLElement, viewportOffset = 16) => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const absoluteTop = element.getBoundingClientRect().top
      - container.getBoundingClientRect().top
      + container.scrollTop;
    beginProgrammaticScroll();
    pauseFollowing();
    container.scrollTo({ top: absoluteTop - viewportOffset, behavior: "instant" });
  }, [beginProgrammaticScroll, pauseFollowing]);

  // 流式消息高度变化时统一完成状态校正和自动跟随，并限制刷新频率。
  // 这样无需让每个 token 各自触发布局读取和滚动写入。
  useEffect(() => {
    if (!agentRunning || !isStreaming) return;
    const container = scrollContainerRef.current;
    const content = container?.firstElementChild;
    if (!container || !content) {
      syncScrollPosition();
      return;
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastRunAt = 0;
    const scheduleSync = () => {
      if (timer !== null) return;
      const delay = Math.max(0, STREAMING_SCROLL_INTERVAL_MS - (performance.now() - lastRunAt));
      timer = setTimeout(() => {
        timer = null;
        lastRunAt = performance.now();
        const shouldFollow = isFollowingRef.current;
        syncScrollPosition();
        if (shouldFollow) scrollToLatest("instant");
      }, delay);
    };
    const observer = typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(scheduleSync);
    observer?.observe(content);
    scheduleSync();
    return () => {
      observer?.disconnect();
      if (timer !== null) clearTimeout(timer);
    };
  }, [agentRunning, isFollowingRef, isStreaming, messageCount, scrollContainerRef, scrollToLatest, syncScrollPosition]);

  useEffect(() => {
    let layoutFrame: number | null = null;
    const frame = requestAnimationFrame(() => {
      layoutFrame = requestAnimationFrame(() => {
        const hasUnhandledPosition = positionRequest
          && positionRequest.generation > handledPositionGenerationRef.current;
        if (hasUnhandledPosition) {
          handledPositionGenerationRef.current = positionRequest.generation;
          initialScrollDoneRef.current = true;
          setInitialScrollSettled(true);
          const preserveRestoredPosition = preserveRestoredPositionRef.current && positionRequest.position === "initial";
          preserveRestoredPositionRef.current = false;
          if (preserveRestoredPosition) return;
          // 指定 entry 的定位由 ChatWindow 的阅读锚点恢复负责，先挂载目标虚拟窗口。
          if (typeof positionRequest.position === "object") return;
          if (positionRequest.position === "user") {
            scrollUserMessageToTop();
          } else if (positionRequest.position === "running-end") {
            // 结束定位只能在权威最终上下文提交后执行，避免被后续消息布局覆盖。
            if (isFollowingRef.current) scrollToLatest("instant");
          } else {
            scrollToInitialPosition();
          }
          return;
        }
        if (!initialScrollDoneRef.current && messageCount > 0) {
          initialScrollDoneRef.current = true;
          setInitialScrollSettled(true);
          scrollToInitialPosition();
          return;
        }
        if (agentRunning && isFollowingRef.current) scrollToLatest("instant");
      });
    });
    return () => {
      cancelAnimationFrame(frame);
      if (layoutFrame !== null) cancelAnimationFrame(layoutFrame);
    };
  }, [agentRunning, isFollowingRef, messageCount, positionRequest, scrollToInitialPosition, scrollToLatest, scrollUserMessageToTop]);

  return {
    initialScrollSettled,
    isFollowing,
    isNearBottom,
    lastRenderedMessageRef,
    lastUserMsgRef,
    pauseFollowing,
    scrollContainerRef,
    scrollToElement,
    scrollToLatest,
  };
}
