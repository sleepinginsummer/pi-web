import { useIsMobile } from "./useIsMobile";
import { createStoredChoice } from "./useStoredChoice";

export type EnterSendMode = "enter" | "ctrlEnter";

/** 本浏览器在设置里选的发送键；`unset` 表示还没选过，由设备决定默认值。 */
export type EnterSendChoice = EnterSendMode | "unset";

export const ENTER_SEND_MODE_STORAGE_KEY = "pi-enter-send-mode";

const choice = createStoredChoice<EnterSendChoice>(
  ENTER_SEND_MODE_STORAGE_KEY,
  (raw) => (raw === "enter" || raw === "ctrlEnter" ? raw : "unset"),
  "unset",
);

/**
 * 实际生效的发送快捷键：优先用本浏览器的选择；没选过时，
 * 桌面键盘用 Enter 发送，手机用 Ctrl/Cmd+Enter——手机键盘的 Enter 是换行键（#2016）。
 */
export function effectiveEnterSendMode(stored: EnterSendChoice, isMobile: boolean): EnterSendMode {
  if (stored !== "unset") return stored;
  return isMobile ? "ctrlEnter" : "enter";
}

export function setEnterSendMode(next: EnterSendMode): void {
  choice.set(next);
}

/** 当前生效的发送快捷键，输入框和设置页选中态都读它。 */
export function useEnterSendMode(): EnterSendMode {
  const stored = choice.use();
  const isMobile = useIsMobile();
  return effectiveEnterSendMode(stored, isMobile);
}
