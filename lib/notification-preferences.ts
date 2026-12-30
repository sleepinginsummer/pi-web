export type NotificationKind = "turnComplete" | "needsInput";

export interface NotificationPreferences {
  // 保留 fork 的总开关，必须由用户明确授权。
  enabled: boolean;
  turnComplete: boolean;
  needsInput: boolean;
}

export const NOTIFICATION_PREFERENCE_KEYS = {
  enabled: "pi-notification-enabled",
  turnComplete: "pi-web:notify-turn-complete",
  needsInput: "pi-web:notify-needs-input",
} as const satisfies Record<keyof NotificationPreferences, string>;

/** Stored as "true" / "false"; anything but "false" (nothing stored, too) reads as on. */
export type StoredSwitch = "true" | "false";

export function parseStoredSwitch(raw: string | null): StoredSwitch {
  return raw === "false" ? "false" : "true";
}

/** Whether a page notification of `kind` may show. */
export function notificationAllowed(preferences: NotificationPreferences, kind: NotificationKind): boolean {
  return preferences.enabled && preferences[kind];
}
