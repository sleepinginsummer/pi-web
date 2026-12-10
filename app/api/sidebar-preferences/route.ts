import { NextResponse } from "next/server";
import { isSessionPinColor } from "@/lib/sidebar-preference-state";
import {
  readSidebarPreferences,
  SidebarPreferencesConflictError,
  updateSidebarPreferences,
  type SidebarPreferenceAction,
} from "@/lib/sidebar-preferences";

export const dynamic = "force-dynamic";

const MAX_IDENTIFIERS = 20_000;
const MAX_PROJECT_LENGTH = 4_096;
const MAX_SESSION_ID_LENGTH = 512;

function validString(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

function stringArray(value: unknown, maxLength: number): string[] | null {
  return Array.isArray(value)
    && value.length <= MAX_IDENTIFIERS
    && value.every((item) => validString(item, maxLength))
    ? value
    : null;
}

function parseAction(value: unknown): SidebarPreferenceAction | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  switch (body.type) {
    case "move_project": {
      const visibleIds = stringArray(body.visibleIds, MAX_PROJECT_LENGTH);
      return validString(body.source, MAX_PROJECT_LENGTH) && validString(body.target, MAX_PROJECT_LENGTH) && visibleIds
        ? { type: body.type, source: body.source, target: body.target, visibleIds }
        : null;
    }
    case "move_session": {
      const visibleIds = stringArray(body.visibleIds, MAX_SESSION_ID_LENGTH);
      return validString(body.source, MAX_SESSION_ID_LENGTH) && validString(body.target, MAX_SESSION_ID_LENGTH) && visibleIds
        ? { type: body.type, source: body.source, target: body.target, visibleIds }
        : null;
    }
    case "set_session_pinned":
      return validString(body.sessionId, MAX_SESSION_ID_LENGTH) && typeof body.pinned === "boolean"
        ? { type: body.type, sessionId: body.sessionId, pinned: body.pinned }
        : null;
    case "set_session_pin_color":
      return validString(body.sessionId, MAX_SESSION_ID_LENGTH) && isSessionPinColor(body.color)
        ? { type: body.type, sessionId: body.sessionId, color: body.color }
        : null;
    case "set_session_top_pinned": {
      if (!validString(body.sessionId, MAX_SESSION_ID_LENGTH) || typeof body.topPinned !== "boolean") return null;
      if (body.projectId !== undefined && !validString(body.projectId, MAX_PROJECT_LENGTH)) return null;
      if (body.removeProjectId !== undefined && !validString(body.removeProjectId, MAX_PROJECT_LENGTH)) return null;
      return {
        type: body.type,
        sessionId: body.sessionId,
        topPinned: body.topPinned,
        ...(body.projectId !== undefined ? { projectId: body.projectId } : {}),
        ...(body.removeProjectId !== undefined ? { removeProjectId: body.removeProjectId } : {}),
      };
    }
    case "move_top_pinned_session": {
      const visibleIds = stringArray(body.visibleIds, MAX_SESSION_ID_LENGTH);
      return validString(body.source, MAX_SESSION_ID_LENGTH) && validString(body.target, MAX_SESSION_ID_LENGTH) && visibleIds
        ? { type: body.type, source: body.source, target: body.target, visibleIds }
        : null;
    }
    case "move_top_pinned_project": {
      const visibleIds = stringArray(body.visibleIds, MAX_PROJECT_LENGTH);
      return validString(body.source, MAX_PROJECT_LENGTH) && validString(body.target, MAX_PROJECT_LENGTH) && visibleIds
        ? { type: body.type, source: body.source, target: body.target, visibleIds }
        : null;
    }
    case "sync_top_pinned_projects": {
      const projectIds = stringArray(body.projectIds, MAX_PROJECT_LENGTH);
      return projectIds ? { type: body.type, projectIds } : null;
    }
    case "remove_projects": {
      const ids = stringArray(body.ids, MAX_PROJECT_LENGTH);
      return ids ? { type: body.type, ids } : null;
    }
    case "remove_sessions": {
      const ids = stringArray(body.ids, MAX_SESSION_ID_LENGTH);
      if (!ids) return null;
      if (body.removedTopPinnedProjectIds === undefined) return { type: body.type, ids };
      const removedTopPinnedProjectIds = stringArray(body.removedTopPinnedProjectIds, MAX_PROJECT_LENGTH);
      return removedTopPinnedProjectIds ? { type: body.type, ids, removedTopPinnedProjectIds } : null;
    }
    case "set_collapsed_groups": {
      const group = body.group;
      if (group !== "project" && group !== "top-pinned-project" && group !== "team") return null;
      const ids = stringArray(body.ids, group === "team" ? MAX_SESSION_ID_LENGTH : MAX_PROJECT_LENGTH);
      if (!ids || ids.length === 0 || typeof body.collapsed !== "boolean") return null;
      return { type: body.type, group, ids, collapsed: body.collapsed };
    }
    case "merge_legacy_collapsed": {
      const projects = stringArray(body.projects, MAX_PROJECT_LENGTH);
      const topPinnedProjects = stringArray(body.topPinnedProjects, MAX_PROJECT_LENGTH);
      const teams = stringArray(body.teams, MAX_SESSION_ID_LENGTH);
      return projects && topPinnedProjects && teams
        ? { type: body.type, projects, topPinnedProjects, teams }
        : null;
    }
    case "merge_legacy": {
      const sessionOrder = stringArray(body.sessionOrder, MAX_SESSION_ID_LENGTH);
      const pinnedSessionIds = stringArray(body.pinnedSessionIds, MAX_SESSION_ID_LENGTH);
      return sessionOrder && pinnedSessionIds
        ? { type: body.type, sessionOrder, pinnedSessionIds }
        : null;
    }
    default:
      return null;
  }
}

export async function GET() {
  return NextResponse.json({ preferences: readSidebarPreferences() });
}

export async function PATCH(request: Request) {
  try {
    const body = await request.json() as { expectedRevision?: unknown; action?: unknown };
    const action = parseAction(body.action);
    if (!Number.isSafeInteger(body.expectedRevision) || (body.expectedRevision as number) < 0 || !action) {
      return NextResponse.json({ error: "valid expectedRevision and action are required" }, { status: 400 });
    }
    const preferences = await updateSidebarPreferences(body.expectedRevision as number, action);
    return NextResponse.json({ preferences });
  } catch (error) {
    if (error instanceof SidebarPreferencesConflictError) {
      return NextResponse.json({ error: error.message, preferences: error.current }, { status: 409 });
    }
    console.error("[pi-web] 更新侧边栏偏好失败:", error);
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
