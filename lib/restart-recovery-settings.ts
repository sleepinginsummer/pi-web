import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { writePrivateFileAtomicSync } from "./atomic-file";

/**
 * Settings › General's restart recovery switch: after pi-web starts, sessions whose
 * turn was still running when the previous process died are woken once.
 *
 * On by default. This switch only decides whether the next start recovers anything,
 * so it needs no session reload. A damaged file fails closed, like the other
 * switches in this file family.
 */

type StoredRestartRecoverySettings = Record<string, unknown> & { enabled?: unknown };

export function getRestartRecoverySettingsPath(agentDir = getAgentDir()): string {
  return join(agentDir, "pi-web-restart-recovery.json");
}

function readStored(settingsPath: string): StoredRestartRecoverySettings {
  if (!existsSync(settingsPath)) return {};
  const parsed: unknown = JSON.parse(readFileSync(settingsPath, "utf8"));
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid restart recovery settings: expected an object");
  }
  return parsed as StoredRestartRecoverySettings;
}

export function isRestartRecoveryEnabled(settingsPath = getRestartRecoverySettingsPath()): boolean {
  try {
    return readStored(settingsPath).enabled !== false;
  } catch {
    return false;
  }
}

export function writeRestartRecoveryEnabled(enabled: boolean, settingsPath = getRestartRecoverySettingsPath()): boolean {
  const stored = readStored(settingsPath);
  mkdirSync(dirname(settingsPath), { recursive: true });
  writePrivateFileAtomicSync(settingsPath, JSON.stringify({ ...stored, version: 1, enabled }, null, 2));
  return isRestartRecoveryEnabled(settingsPath);
}
