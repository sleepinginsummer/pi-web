"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { openNotificationTarget } from "@/lib/notification-navigation";
import type { SessionNotificationIntent, SessionNotificationOptions } from "@/lib/session-notifications";
import { notificationAllowed } from "@/lib/notification-preferences";
import { getNotificationPreferences, setNotificationPreference, useNotificationPreferences } from "./useNotificationPreferences";

const PROMPT_DISMISSED_KEY = "pi-notification-prompt-dismissed";
type CompletionNotificationPermission = NotificationPermission | "unsupported";
// 当前 TypeScript DOM 声明未包含已被浏览器实现的 renotify 标准选项。
type CompletionNotificationOptions = NotificationOptions & { renotify: boolean };

function getPermission(): CompletionNotificationPermission {
  if (typeof window === "undefined" || !("Notification" in window)) return "unsupported";
  return Notification.permission;
}

interface CompletionNotificationOptionsInput {
  onNotification?: (intent: SessionNotificationIntent) => void;
}

export function useCompletionNotification({ onNotification }: CompletionNotificationOptionsInput = {}) {
  const [permission, setPermission] = useState<CompletionNotificationPermission>(getPermission);
  const enabled = useNotificationPreferences().enabled && permission === "granted";
  const [showPrompt, setShowPrompt] = useState(() => (
    typeof window !== "undefined"
    && getPermission() === "default"
    && localStorage.getItem(PROMPT_DISMISSED_KEY) !== "true"
  ));
  const enabledRef = useRef(enabled);
  const onNotificationRef = useRef(onNotification);
  onNotificationRef.current = onNotification;

  useEffect(() => {
    enabledRef.current = enabled;
  }, [enabled]);

  const toggle = useCallback(async () => {
    if (!("Notification" in window)) return;

    localStorage.setItem(PROMPT_DISMISSED_KEY, "true");
    setShowPrompt(false);

    if (enabledRef.current) {
      enabledRef.current = false;
      setNotificationPreference("enabled", false);
      setPermission(Notification.permission);
      return;
    }

    const nextPermission = Notification.permission === "granted"
      ? "granted"
      : await Notification.requestPermission();
    setPermission(nextPermission);
    const nextEnabled = nextPermission === "granted";
    enabledRef.current = nextEnabled;
    setNotificationPreference("enabled", nextEnabled);
  }, []);

  const dismissPrompt = useCallback(() => {
    localStorage.setItem(PROMPT_DISMISSED_KEY, "true");
    setShowPrompt(false);
  }, []);

  const notifySession = useCallback(async (
    title: string,
    body: string,
    sessionId?: string | null,
    policy: SessionNotificationOptions = {},
  ) => {
    const url = sessionId ? `/?session=${encodeURIComponent(sessionId)}` : "/";
    const notificationTitle = policy.folderName ? `${policy.folderName} · ${title}` : title;
    try {
      onNotificationRef.current?.({
        title,
        body,
        folderName: policy.folderName,
        sessionId,
        url,
        showWhenActive: policy.showWhenActive,
        tone: policy.tone,
      });
    } catch (error) {
      // 站内观察者异常不能阻断系统通知投递。
      console.error("站内通知分发失败", { sessionId, error });
    }

    // 分类开关只影响浏览器通知，站内通知和团队主动汇报维持原有行为。
    const preferences = getNotificationPreferences();
    if (!policy.report && !notificationAllowed(preferences, policy.tone === "attention" ? "needsInput" : "turnComplete")) return;
    if (!enabledRef.current || Notification.permission !== "granted") return;
    const notificationOptions: CompletionNotificationOptions = {
      body,
      icon: "/icons/icon-192.png",
      badge: "/icons/icon-192.png",
      tag: sessionId ? `pi-session-${sessionId}` : "pi-session-complete",
      // 同一会话复用 tag 时仍要求系统重新提示，避免完成通知只更新不提醒。
      renotify: true,
      data: { url },
    };

    try {
      const controllingWorker = "serviceWorker" in navigator
        ? navigator.serviceWorker.controller
        : null;
      if (controllingWorker) {
        // 后台页面可能延迟异步注册查询；已有 controller 时必须同步投递消息。
        controllingWorker.postMessage({ type: "SHOW_NOTIFICATION", title: notificationTitle, options: notificationOptions });
        return;
      }

      const registration = "serviceWorker" in navigator
        ? await navigator.serviceWorker.getRegistration()
        : undefined;
      if (registration?.active) {
        registration.active.postMessage({ type: "SHOW_NOTIFICATION", title: notificationTitle, options: notificationOptions });
        return;
      }

      const notification = new Notification(notificationTitle, notificationOptions);
      notification.onclick = () => {
        window.focus();
        openNotificationTarget(url);
        notification.close();
      };
    } catch (error) {
      console.error("任务完成通知发送失败", error);
    }
  }, []);

  return {
    notificationEnabled: enabled,
    notificationPermission: permission,
    showNotificationPrompt: showPrompt,
    onNotificationToggle: toggle,
    dismissNotificationPrompt: dismissPrompt,
    notifySession,
  };
}

export type CompletionNotificationController = ReturnType<typeof useCompletionNotification>;
