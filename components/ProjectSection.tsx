"use client";

import { ChevronRight, Folder, FolderOpen, Minus } from "lucide-react";
import type { BackgroundActivityMap } from "@/hooks/useRunningSessions";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type ReactNode } from "react";
import type { SessionInfo } from "@/lib/types";
import { buildSessionTree, type SessionTreeNode } from "@/lib/session-tree";
import { portablePathIdentity } from "@/lib/path-equality";
import { sidebarProjectPath } from "@/lib/project-groups";
import { SessionItem } from "./SessionItem";
import { ProjectMark } from "./ProjectMark";
import { orderTopPinnedProjects, type SessionPinColor } from "@/lib/sidebar-preference-state";
import { useReorderDrag } from "@/hooks/useReorderDrag";
import { SESSION_ROW_MAX_MEASURED_HEIGHT, sessionRowMinHeight } from "@/lib/session-row-metrics";

interface ProjectSectionProps {
  project: {
    path: string;
    name: string;
    active: boolean;
    collapsed: boolean;
    isMobile: boolean;
    activity?: ReactNode;
    sessions: SessionInfo[];
    sessionOrder: string[];
    layoutVersion?: ReadonlySet<string>;
  };
  labels: {
    empty: string;
    remove: string;
    newSession: string;
  };
  actions: {
    onToggleCollapsed: () => void;
    onMove: (source: string, target: string) => void;
    onRemove: () => void;
    onNewSession: () => void;
  };
  drag?: {
    registerRef?: (node: HTMLElement | null) => void;
    registerHitRef?: (node: HTMLElement | null) => void;
    style?: CSSProperties;
    onDragStart?: (path: string, event: DragEvent<HTMLDivElement>) => void;
    onDragEnd?: () => void;
  };
  children?: ReactNode;
  treeProps: SessionTreeSharedProps;
}

export const PROJECT_DRAG_TYPE = "application/x-pi-project";
export const PINNED_PROJECT_DRAG_TYPE = "application/x-pi-pinned-project";
const SESSION_REORDER_DRAG_TYPE = "application/x-pi-session-reorder";

function isProjectDragEvent(event: DragEvent): boolean {
  const types = event.dataTransfer?.types;
  if (!types) return false;
  return Array.from(types).some((type) => type === PROJECT_DRAG_TYPE || type === PINNED_PROJECT_DRAG_TYPE);
}

/** 单个项目目录的条件编排；数据持久化由父层负责。 */
export function ProjectSection({ project, labels, actions, drag, treeProps, children }: ProjectSectionProps) {
  const tree = useMemo(() => buildSessionTree(project.sessions, project.sessionOrder), [project.sessionOrder, project.sessions]);
  const handledLocateRevisionRef = useRef(0);
  return (
    <section ref={drag?.registerRef} style={{ padding: "2px 6px 6px", ...drag?.style }}>
      <ProjectHeader project={project} labels={labels} actions={actions} drag={drag} />
      {!project.collapsed && (
        <div style={{ paddingLeft: 16 }}>
          {tree.length > 0 ? (
            <VirtualizedSessionTree
              tree={tree}
              treeProps={treeProps}
              handledLocateRevisionRef={handledLocateRevisionRef}
              layoutVersion={project.layoutVersion}
            />
          ) : !children && (
            <div style={{ padding: "5px 10px 7px", color: "var(--text-dim)", fontSize: 11 }}>{labels.empty}</div>
          )}
          {children}
        </div>
      )}
    </section>
  );
}

function ProjectIcon({ path, collapsed }: { path: string; collapsed: boolean }) {
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const FolderIcon = collapsed ? Folder : FolderOpen;
  const query = new URLSearchParams({ project: path });

  return (
    <span aria-hidden="true" style={{ position: "relative", width: 16, height: 16, flexShrink: 0 }}>
      {status !== "ready" && (
        <FolderIcon size={16} strokeWidth={1.7} data-project-folder-icon={collapsed ? "closed" : "open"} />
      )}
      {status !== "failed" && (
        // 项目图标来自已授权的本地文件，无需交给 Next.js 的图片优化服务。
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={`/api/project-icon?${query}`}
          alt=""
          width={16}
          height={16}
          loading="lazy"
          draggable={false}
          onLoad={() => setStatus("ready")}
          onError={() => setStatus("failed")}
          style={{ position: "absolute", inset: 0, objectFit: "contain", opacity: status === "ready" ? 1 : 0 }}
        />
      )}
    </span>
  );
}

function ProjectHeader({
  project,
  labels,
  actions,
  drag,
}: Pick<ProjectSectionProps, "project" | "labels" | "actions" | "drag">) {
  const handleDragStart = (event: DragEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (drag?.onDragStart) {
      drag.onDragStart(project.path, event);
      return;
    }
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(PROJECT_DRAG_TYPE, project.path);
  };
  const handleDragEnd = (event: DragEvent<HTMLDivElement>) => {
    event.stopPropagation();
    drag?.onDragEnd?.();
  };
  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (event.dataTransfer?.types && Array.from(event.dataTransfer.types).includes(PROJECT_DRAG_TYPE)) {
      event.preventDefault();
    }
  };
  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    // 若外层容器已通过 useReorderDrag 维护排挤状态，由容器按排挤目标统一提交；
    // 否则（例如直接对项目头触发 drop）走点对点兜底。
    if (drag?.onDragStart) return;
    const source = event.dataTransfer.getData(PROJECT_DRAG_TYPE);
    if (!source) return;
    event.preventDefault();
    actions.onMove(source, project.path);
  };

  // 项目头弱化：13px、折叠箭头 + 会话数；− / + 只在悬停时出现（触屏常驻，见 globals.css）。
  // 吸顶：滚动时项目头停在列表顶部，知道自己在哪个项目里。
  return (
    <div
      ref={drag?.registerHitRef}
      className="project-section-header"
      draggable={!project.isMobile}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
      style={{
        position: "sticky",
        top: 0,
        zIndex: 4,
        display: "flex",
        alignItems: "center",
        minHeight: 32,
        borderRadius: 6,
        background: "var(--bg)",
        cursor: project.isMobile ? "default" : "grab",
      }}
    >
      <button
        type="button"
        onClick={actions.onToggleCollapsed}
        title={project.path}
        aria-expanded={!project.collapsed}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          flex: 1,
          minWidth: 0,
          height: 32,
          padding: "0 4px 0 4px",
          border: 0,
          background: "transparent",
          color: "var(--text-muted)",
          cursor: "pointer",
          textAlign: "left",
        }}
      >
        <ChevronRight
          size={12}
          strokeWidth={2.2}
          aria-hidden="true"
          style={{ flexShrink: 0, color: "var(--text-dim)", transform: project.collapsed ? "none" : "rotate(90deg)", transition: "transform 120ms ease" }}
        />
        <ProjectIcon key={project.path} path={project.path} collapsed={project.collapsed} />
        <span data-project-name style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 13, fontWeight: 600, color: "var(--text)" }}>{project.name}</span>
        <span data-project-session-count style={{ flexShrink: 0, color: "var(--text-dim)", fontSize: 11, fontWeight: 500 }}>{project.sessions.length}</span>
        {project.activity}
      </button>
      <span className="project-section-header-ops" style={{ display: "flex", alignItems: "center", flexShrink: 0 }}>
        <button
          type="button"
          onClick={actions.onRemove}
          title={labels.remove}
          aria-label={labels.remove}
          style={{ width: 26, height: 26, padding: 0, display: "flex", alignItems: "center", justifyContent: "center", border: 0, borderRadius: 5, background: "transparent", color: "var(--text-dim)", cursor: "pointer", flexShrink: 0 }}
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
            <line x1="2" y1="6" x2="10" y2="6" />
          </svg>
        </button>
        <button
          type="button"
          onClick={actions.onNewSession}
          title={labels.newSession}
          aria-label={labels.newSession}
          style={{ width: 26, height: 26, padding: 0, marginRight: 3, display: "flex", alignItems: "center", justifyContent: "center", border: 0, borderRadius: 5, background: "transparent", color: "var(--text-dim)", cursor: "pointer", flexShrink: 0 }}
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
            <line x1="6" y1="1" x2="6" y2="11" />
            <line x1="1" y1="6" x2="11" y2="6" />
          </svg>
        </button>
      </span>
    </div>
  );
}

/** 置顶区的一个项目分组，子代理继续跟随所属的根会话。 */
interface PinnedProjectGroup {
  identity: string;
  path: string;
  name: string;
  tree: SessionTreeNode[];
}

/** 先按置顶顺序构建会话树，再合并同项目的根节点，并按独立项目组顺序排序（删除单会话不打乱组序）。 */
function groupPinnedSessions(
  tree: SessionTreeNode[],
  resolveProject?: (session: SessionInfo) => { name: string; path: string },
  pinnedProjectOrder?: readonly string[],
): PinnedProjectGroup[] {
  const groups = new Map<string, PinnedProjectGroup>();
  for (const node of tree) {
    const project = resolveProject?.(node.session);
    const path = node.session.isWorktree ? (node.session.projectRoot ?? project?.path ?? "") : (project?.path ?? "");
    // 与下方项目列表共用路径身份；原始路径只用于展示和请求图标。
    const identity = path ? portablePathIdentity(path) : "";
    const existing = groups.get(identity);
    if (existing) {
      existing.tree.push(node);
      continue;
    }
    groups.set(identity, { identity, path, name: path && path !== project?.path ? path.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? path : project?.name ?? "", tree: [node] });
  }
  // 目录由偏好持有。优先沿用会话提供的原始路径和名称，只补空组。
  for (const path of pinnedProjectOrder ?? []) {
    const identity = portablePathIdentity(path);
    if (!groups.has(identity)) {
      const name = path.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? path;
      groups.set(identity, { identity, path, name, tree: [] });
    }
  }
  const list = [...groups.values()];
  if (!pinnedProjectOrder || pinnedProjectOrder.length === 0) return list;
  const named = list.filter((group) => group.identity !== "");
  const unnamed = list.filter((group) => group.identity === "");
  const orderedIds = orderTopPinnedProjects(named.map((group) => group.identity), pinnedProjectOrder);
  const byId = new Map(named.map((group) => [group.identity, group]));
  return [...orderedIds.map((id) => byId.get(id)!).filter(Boolean), ...unnamed];
}

/** 顶部置顶会话按项目分组；不改变下方项目区的外观和折叠状态。 */
export function PinnedSessionsSection({
  title,
  sessions,
  sessionOrder,
  projectOrder,
  collapsedGroups: controlledCollapsedGroups,
  onSetGroupCollapsed,
  onMoveProject,
  onRemoveProject,
  formatRemoveProjectLabel,
  treeProps,
  onNewSession,
  formatNewSessionLabel,
}: {
  /** 传空字符串时不渲染自己的小标题（侧栏导轨的面板标题已经写了「置顶」）。 */
  title?: string;
  sessions: SessionInfo[];
  sessionOrder: string[];
  projectOrder?: readonly string[];
  collapsedGroups?: ReadonlySet<string>;
  onSetGroupCollapsed?: (identity: string, collapsed: boolean) => void;
  onMoveProject?: (source: string, target: string, visibleIds: string[]) => void;
  onRemoveProject?: (identity: string) => void;
  formatRemoveProjectLabel?: (name: string) => string;
  treeProps: SessionTreeSharedProps;
  onNewSession?: (path: string) => void;
  formatNewSessionLabel?: (name: string) => string;
}) {
  // 正常由侧栏偏好受控（服务端同步）；单独渲染时退回内部状态，行为与受控一致。
  const [uncontrolledCollapsedGroups, setUncontrolledCollapsedGroups] = useState<Set<string>>(() => new Set());
  const collapsedGroups = controlledCollapsedGroups ?? uncontrolledCollapsedGroups;
  const setGroupCollapsed = useCallback((identity: string, collapsed: boolean) => {
    if (onSetGroupCollapsed) {
      onSetGroupCollapsed(identity, collapsed);
      return;
    }
    setUncontrolledCollapsedGroups((current) => {
      const next = new Set(current);
      if (collapsed) next.add(identity);
      else next.delete(identity);
      return next;
    });
  }, [onSetGroupCollapsed]);
  const handledGroupLocateRevisionRef = useRef(0);
  const groups = useMemo(
    () => groupPinnedSessions(
      buildSessionTree(sessions, sessionOrder, { independentRootIds: treeProps.topPinnedSessionIds }),
      treeProps.resolveProject,
      projectOrder,
    ),
    [projectOrder, sessions, sessionOrder, treeProps.resolveProject, treeProps.topPinnedSessionIds],
  );
  const groupIdentities = useMemo(
    () => groups.map((group) => group.identity).filter(Boolean),
    [groups],
  );
  const groupReorder = useReorderDrag({
    dragType: PINNED_PROJECT_DRAG_TYPE,
    itemIds: groupIdentities,
    onCommit: (source, target) => {
      onMoveProject?.(source, target, groupIdentities);
    },
  });

  useLayoutEffect(() => {
    const request = treeProps.locateSessionRequest;
    if (!request || handledGroupLocateRevisionRef.current === request.revision) return;
    const group = groups.find((candidate) => findSessionAncestorIds(candidate.tree, request.sessionId) !== null);
    if (!group) return;
    handledGroupLocateRevisionRef.current = request.revision;
    const rootNode = group.tree.find((node) => findSessionAncestorIds([node], request.sessionId) !== null);
    const checkoutIdentity = rootNode ? portablePathIdentity(sidebarProjectPath(rootNode.session)) : group.identity;
    if (!collapsedGroups.has(group.identity) && !collapsedGroups.has(checkoutIdentity)) return;
    // 定位到的分组要先展开；折叠状态由服务端偏好持有，这里按显式目标值请求。
    setGroupCollapsed(group.identity, false);
    if (checkoutIdentity !== group.identity) setGroupCollapsed(checkoutIdentity, false);
  }, [collapsedGroups, groups, setGroupCollapsed, treeProps.locateSessionRequest]);

  if (groups.length === 0) return null;
  const canDragGroups = !treeProps.isMobile && Boolean(onMoveProject);
  return (
    <section data-pinned-sessions-section style={{ padding: "6px 6px 8px" }}>
      {title ? (
        <div style={{ padding: "4px 8px 4px 10px", fontSize: 11, fontWeight: 500, color: "var(--text-dim)", userSelect: "none" }}>
          {title}
        </div>
      ) : null}
      <div
        ref={groupReorder.containerRef}
        onDragOver={canDragGroups ? groupReorder.handleContainerDragOver : undefined}
        onDragLeave={canDragGroups ? groupReorder.handleContainerDragLeave : undefined}
        onDrop={canDragGroups ? groupReorder.handleContainerDrop : undefined}
      >
        {groups.map((group) => (
          <PinnedProjectGroupSection
            key={group.identity}
            group={group}
            treeProps={treeProps}
            onRemove={group.tree.length === 0 && onRemoveProject ? () => onRemoveProject(group.identity) : undefined}
            removeLabel={formatRemoveProjectLabel?.(group.name)}
            onNewSession={onNewSession}
            formatNewSessionLabel={formatNewSessionLabel}
            layoutVersion={collapsedGroups}
            collapsed={collapsedGroups.has(group.identity)}
            onToggleGroup={(identity) => setGroupCollapsed(identity, !collapsedGroups.has(identity))}
            drag={canDragGroups && group.identity !== "" ? {
              registerRef: groupReorder.registerItem(group.identity),
              registerHitRef: groupReorder.registerHitArea(group.identity),
              style: groupReorder.getItemStyle(group.identity),
              isDragging: groupReorder.isDragging,
              onDragStart: (event) => groupReorder.startDrag(group.identity, event),
              onDragEnd: groupReorder.endDrag,
              onDirectDrop: (source) => onMoveProject?.(source, group.identity, groupIdentities),
            } : undefined}
          />
        ))}
      </div>
    </section>
  );
}

const pinnedGroupActionStyle: CSSProperties = {
  width: 26, height: 26, padding: 0, marginRight: 2, flexShrink: 0,
  display: "flex", alignItems: "center", justifyContent: "center",
  border: 0, borderRadius: 5, background: "transparent", color: "var(--text-dim)", cursor: "pointer",
};
function PinnedProjectGroupSection({
  group,
  treeProps,
  onRemove,
  removeLabel,
  onNewSession,
  formatNewSessionLabel,
  layoutVersion,
  collapsed,
  onToggleGroup,
  drag,
}: {
  group: PinnedProjectGroup;
  treeProps: SessionTreeSharedProps;
  onRemove?: () => void;
  removeLabel?: string;
  onNewSession?: (path: string) => void;
  formatNewSessionLabel?: (name: string) => string;
  layoutVersion: ReadonlySet<string>;
  collapsed: boolean;
  onToggleGroup: (identity: string) => void;
  drag?: {
    registerRef: (node: HTMLElement | null) => void;
    registerHitRef?: (node: HTMLElement | null) => void;
    style?: CSSProperties;
    isDragging: boolean;
    onDragStart: (event: DragEvent<HTMLDivElement>) => void;
    onDragEnd: () => void;
    onDirectDrop: (source: string) => void;
  };
}) {
  // 目录信息只在组头显示，行内继续保留时间、消息数和运行状态。
  const groupTreeProps = useMemo(() => ({ ...treeProps, resolveProject: undefined }), [treeProps]);
  const handledLocateRevisionRef = useRef(0);
  const { mainTree, worktreeGroups } = useMemo(() => {
    const mainTree: SessionTreeNode[] = [];
    const worktrees = new Map<string, PinnedProjectGroup>();
    for (const node of group.tree) {
      const path = sidebarProjectPath(node.session);
      const identity = portablePathIdentity(path);
      if (!node.session.isWorktree || identity === group.identity) {
        mainTree.push(node);
        continue;
      }
      const existing = worktrees.get(identity);
      if (existing) existing.tree.push(node);
      else worktrees.set(identity, {
        identity,
        path,
        name: path.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? path,
        tree: [node],
      });
    }
    return { mainTree, worktreeGroups: [...worktrees.values()] };
  }, [group]);
  return (
    <div ref={drag?.registerRef} data-pinned-group={group.path || undefined} style={drag?.style}>
      {group.path !== "" && (
        <div
          ref={drag?.registerHitRef}
          draggable={Boolean(drag)}
          onDragStart={drag ? (event) => {
            event.stopPropagation();
            drag.onDragStart(event);
          } : undefined}
          onDragEnd={drag ? (event) => {
            event.stopPropagation();
            drag.onDragEnd();
          } : undefined}
          onDragOver={drag ? (event) => {
            if (event.dataTransfer?.types && Array.from(event.dataTransfer.types).includes(PINNED_PROJECT_DRAG_TYPE)) {
              event.preventDefault();
            }
          } : undefined}
          onDrop={drag ? (event) => {
            if (drag.isDragging) return;
            const source = event.dataTransfer.getData(PINNED_PROJECT_DRAG_TYPE);
            if (!source) return;
            event.preventDefault();
            event.stopPropagation();
            drag.onDirectDrop(source);
          } : undefined}
          style={{
            display: "flex",
            alignItems: "center",
            minHeight: 30,
            borderRadius: 6,
            cursor: drag ? "grab" : "default",
          }}
        >
          <button
            type="button"
            onClick={() => onToggleGroup(group.identity)}
            title={group.path}
            aria-expanded={!collapsed}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 7,
              flex: 1,
              minWidth: 0,
              height: 30,
              padding: "0 4px 0 6px",
              border: 0,
              borderRadius: 6,
              background: "transparent",
              color: "var(--text-muted)",
              cursor: "pointer",
              textAlign: "left",
            }}
          >
            <ChevronRight
              size={12}
              strokeWidth={2.2}
              aria-hidden="true"
              style={{ flexShrink: 0, transform: collapsed ? "none" : "rotate(90deg)", transition: "transform 120ms ease" }}
            />
            <ProjectMark path={group.path} name={group.name} size={16} />
            <span data-pinned-group-name style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 12, fontWeight: 600 }}>{group.name}</span>
            <span data-pinned-group-count style={{ flexShrink: 0, color: "var(--text-dim)", fontSize: 11, fontWeight: 500 }}>{group.tree.length}</span>
          </button>
          {onRemove && (
            <button
              type="button"
              data-pinned-group-remove
              onClick={onRemove}
              title={removeLabel}
              aria-label={removeLabel}
              style={pinnedGroupActionStyle}
            >
              <Minus size={12} aria-hidden="true" />
            </button>
          )}
          {onNewSession && (
            <button
              type="button"
              data-pinned-group-new-session
              onClick={() => onNewSession(group.path)}
              title={formatNewSessionLabel ? formatNewSessionLabel(group.name) : group.name}
              aria-label={formatNewSessionLabel ? formatNewSessionLabel(group.name) : group.name}
              style={pinnedGroupActionStyle}
            >
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                <line x1="6" y1="1" x2="6" y2="11" />
                <line x1="1" y1="6" x2="11" y2="6" />
              </svg>
            </button>
          )}
        </div>
      )}
      {!collapsed && (
        <div style={{ paddingLeft: group.path === "" ? 0 : 16 }}>
          <VirtualizedSessionTree
            tree={mainTree}
            treeProps={groupTreeProps}
            handledLocateRevisionRef={handledLocateRevisionRef}
            layoutVersion={layoutVersion}
          />
          {worktreeGroups.map((worktree) => (
            <PinnedProjectGroupSection
              key={worktree.identity}
              group={worktree}
              treeProps={treeProps}
              onNewSession={onNewSession}
              formatNewSessionLabel={formatNewSessionLabel}
              layoutVersion={layoutVersion}
              collapsed={layoutVersion.has(worktree.identity)}
              onToggleGroup={onToggleGroup}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export interface SessionTreeSharedProps {
  selectedSessionId: string | null;
  runningSessionIds: ReadonlySet<string>;
  awaitingInputSessionIds?: ReadonlySet<string>;
  backgroundActivity?: BackgroundActivityMap;
  startingSessions?: ReadonlyMap<string, string>;
  unreadSessionIds: Set<string>;
  pinnedSessionIds: Set<string>;
  sessionPinColors: ReadonlyMap<string, SessionPinColor>;
  topPinnedSessionIds?: ReadonlySet<string>;
  resolveProject?: (session: SessionInfo) => { name: string; path: string };
  locateSessionRequest?: { sessionId: string; revision: number } | null;
  isMobile: boolean;
  openSwipeSessionId: string | null;
  onOpenSwipeSessionChange: (sessionId: string, open: boolean) => void;
  onSelectSession: (session: SessionInfo) => void;
  onRenamed?: () => void;
  onMoveSession: (sourceId: string, targetId: string) => void;
  onTogglePinned: (sessionId: string) => void;
  onToggleTopPinned?: (sessionId: string) => void;
  onSetPinColor: (sessionId: string, color: SessionPinColor) => void;
  onSessionDeleted?: (id: string) => void;
  onSessionDeleteError?: (message: string) => void;
}


const SESSION_TREE_OVERSCAN = 6;

interface FlatSessionTreeRow {
  node: SessionTreeNode;
  depth: number;
}

function findSessionAncestorIds(
  nodes: SessionTreeNode[],
  targetSessionId: string,
  ancestors: string[] = [],
): string[] | null {
  for (const node of nodes) {
    if (node.session.id === targetSessionId) return ancestors;
    const result = findSessionAncestorIds(node.children, targetSessionId, [...ancestors, node.session.id]);
    if (result) return result;
  }
  return null;
}

function flattenSessionTree(nodes: SessionTreeNode[], expandedIds: ReadonlySet<string>, depth = 0): FlatSessionTreeRow[] {
  const rows: FlatSessionTreeRow[] = [];
  for (const node of nodes) {
    rows.push({ node, depth });
    if (node.children.length > 0 && expandedIds.has(node.session.id)) {
      rows.push(...flattenSessionTree(node.children, expandedIds, depth + 1));
    }
  }
  return rows;
}

function VirtualizedSessionTree({
  tree,
  treeProps,
  handledLocateRevisionRef,
  layoutVersion,
}: {
  tree: SessionTreeNode[];
  treeProps: SessionTreeSharedProps;
  handledLocateRevisionRef: { current: number };
  /** 置顶组折叠会改变后续组的位置，需要重新计算它们的可见范围。 */
  layoutVersion?: ReadonlySet<string>;
}) {
  // 只有子代理会嵌套。记录已展开的父级，后续轮询新增的子树也默认收起。
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const rows = useMemo(() => flattenSessionTree(tree, expandedIds), [expandedIds, tree]);
  const rowIds = useMemo(() => rows.map((row) => row.node.session.id), [rows]);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState({ start: 0, end: Math.min(rows.length, 30) });
  const [measuredHeights, setMeasuredHeights] = useState<ReadonlyMap<string, number>>(() => new Map());
  const isMobile = treeProps.isMobile;
  const heightKey = (id: string) => `${isMobile ? "mobile" : "desktop"}:${id}`;
  // 各行按内容自然撑开；已测量的行用真实高度，其余用最小高度估算，再由布局阶段逐行累加出位置。
  const layout = useMemo(() => {
    let top = 0;
    return rows.map((row) => {
      const id = row.node.session.id;
      const estimate = sessionRowMinHeight(isMobile, row.node.children.length > 0);
      const measured = measuredHeights.get(heightKey(id));
      const height = measured !== undefined && measured >= estimate && measured <= SESSION_ROW_MAX_MEASURED_HEIGHT ? measured : estimate;
      const item = { id, top, height };
      top += height;
      return item;
    });
    // heightKey 只由 isMobile 决定，已包含在依赖里。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, isMobile, measuredHeights]);
  const lastItem = layout[layout.length - 1];
  const totalHeight = lastItem ? lastItem.top + lastItem.height : 0;
  const reorderRects = useMemo(() => layout.map(({ id, top, height }) => ({ id, top, height })), [layout]);
  const rowReorder = useReorderDrag({
    dragType: SESSION_REORDER_DRAG_TYPE,
    itemIds: rowIds,
    itemRects: reorderRects,
    onCommit: (sourceId, targetId) => {
      treeProps.onMoveSession(sourceId, targetId);
    },
  });
  const setWrapperRef = (node: HTMLDivElement | null) => {
    wrapperRef.current = node;
    rowReorder.containerRef.current = node;
  };
  const reportRowHeights = useCallback((updates: readonly { key: string; height: number }[]) => {
    if (updates.length === 0) return;
    setMeasuredHeights((previous) => {
      let next: Map<string, number> | null = null;
      for (const { key, height } of updates) {
        if (previous.get(key) === height) continue;
        if (!next) next = new Map(previous);
        next.set(key, height);
      }
      return next ?? previous;
    });
  }, []);

  const mountedRows = useMemo(() => {
    const visible = rows.slice(range.start, range.end).map((row, offset) => ({ row, index: range.start + offset }));
    const selectedIndex = rows.findIndex((row) => row.node.session.id === treeProps.selectedSessionId);
    if (selectedIndex >= 0 && (selectedIndex < range.start || selectedIndex >= range.end)) {
      visible.push({ row: rows[selectedIndex], index: selectedIndex });
    }
    return visible;
  }, [range.end, range.start, rows, treeProps.selectedSessionId]);

  // 行高由标题行数、是否带子代理标记和字体决定。监听自然高度，把变化写回布局，虚拟列表不假设固定行高。
  useLayoutEffect(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper || typeof ResizeObserver === "undefined") return;
    const readHeight = (element: HTMLElement): { key: string; height: number } | null => {
      const id = element.dataset.sessionTreeRowId;
      if (!id) return null;
      const rawHeight = element.getBoundingClientRect().height;
      if (!(rawHeight > 0)) return null;
      const height = Math.round(rawHeight);
      const estimate = sessionRowMinHeight(isMobile, element.dataset.hasSubagents === "true");
      if (height < estimate || height > SESSION_ROW_MAX_MEASURED_HEIGHT) return null;
      return { key: heightKey(id), height };
    };
    const nodes = Array.from(wrapper.querySelectorAll<HTMLElement>("[data-session-tree-row-id]"));
    reportRowHeights(nodes.map(readHeight).filter((entry): entry is { key: string; height: number } => entry !== null));
    const resizeObserver = new ResizeObserver((entries) => {
      if (!entries) return;
      reportRowHeights(entries.map((entry) => readHeight(entry.target as HTMLElement)).filter((entry): entry is { key: string; height: number } => entry !== null));
    });
    for (const node of nodes) resizeObserver.observe(node);
    return () => resizeObserver.disconnect();
    // heightKey 只由 isMobile 决定，已包含在依赖里。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mountedRows, isMobile, reportRowHeights]);

  useLayoutEffect(() => {
    const wrapper = wrapperRef.current;
    const scroll = wrapper?.closest<HTMLElement>("[data-session-scroll]");
    if (!wrapper || !scroll) return;
    const update = () => {
      const wrapperRect = wrapper.getBoundingClientRect();
      const scrollRect = scroll.getBoundingClientRect();
      const viewTop = scrollRect.top - wrapperRect.top;
      const rectHeight = typeof scrollRect.height === "number" ? scrollRect.height : scrollRect.bottom - scrollRect.top;
      // 无布局环境（或首次尚未测量）给一个可视高度，避免把全部行判成不可见。
      const viewportHeight = rectHeight > 0 ? rectHeight : 600;
      const viewBottom = viewTop + viewportHeight;
      if (layout.length === 0 || viewBottom <= 0 || viewTop >= totalHeight) {
        setRange((previous) => previous.start === 0 && previous.end === 0 ? previous : { start: 0, end: 0 });
        return;
      }
      const firstVisible = layout.findIndex((item) => item.top + item.height > viewTop && item.top < viewBottom);
      let endVisible = Math.max(0, firstVisible);
      while (endVisible < layout.length && layout[endVisible].top < viewBottom) endVisible += 1;
      const start = Math.max(0, firstVisible - SESSION_TREE_OVERSCAN);
      const end = Math.min(layout.length, endVisible + SESSION_TREE_OVERSCAN);
      setRange((previous) => previous.start === start && previous.end === end ? previous : { start, end });
    };
    update();
    scroll.addEventListener("scroll", update, { passive: true });
    const resizeObserver = new ResizeObserver(update);
    resizeObserver.observe(scroll);
    // 顶部组的高度变化也会移动下方项目列表；一并监听，避免需要滚动才补出可见行。
    const pinnedSection = scroll.querySelector<HTMLElement>("[data-pinned-sessions-section]");
    if (pinnedSection) resizeObserver.observe(pinnedSection);
    return () => {
      scroll.removeEventListener("scroll", update);
      resizeObserver.disconnect();
    };
  }, [layout, totalHeight, treeProps.selectedSessionId, layoutVersion, isMobile]);

  useLayoutEffect(() => {
    const request = treeProps.locateSessionRequest;
    if (!request || handledLocateRevisionRef.current === request.revision) return;

    const targetIndex = rows.findIndex((row) => row.node.session.id === request.sessionId);
    if (targetIndex < 0) {
      const ancestorIds = findSessionAncestorIds(tree, request.sessionId);
      if (!ancestorIds) return;
      setExpandedIds((current) => {
        const next = new Set(current);
        for (const ancestorId of ancestorIds) next.add(ancestorId);
        return next.size === current.size ? current : next;
      });
      return;
    }

    const wrapper = wrapperRef.current;
    const scroll = wrapper?.closest<HTMLElement>("[data-session-scroll]");
    const targetLayout = layout[targetIndex];
    if (!wrapper || !scroll || !targetLayout) return;
    const wrapperTop = scroll.scrollTop + wrapper.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    const targetTop = wrapperTop + targetLayout.top;
    const top = Math.max(0, targetTop - (scroll.clientHeight - targetLayout.height) / 2);
    scroll.scrollTo({ top, behavior: "auto" });
    handledLocateRevisionRef.current = request.revision;
  }, [handledLocateRevisionRef, layout, rows, tree, treeProps.locateSessionRequest]);

  return (
    <div
      ref={setWrapperRef}
      data-session-tree
      onDragOver={rowReorder.handleContainerDragOver}
      onDragLeave={rowReorder.handleContainerDragLeave}
      onDrop={rowReorder.handleContainerDrop}
      style={{ position: "relative", height: totalHeight }}
    >
      {mountedRows.map(({ row: { node, depth }, index }) => {
        const collapsed = !expandedIds.has(node.session.id);
        const reorderStyle = rowReorder.getItemStyle(node.session.id);
        const rowLayout = layout[index];
        return (
          <div
            key={node.session.id}
            data-session-tree-row-id={node.session.id}
            data-has-subagents={node.children.length > 0 ? "true" : undefined}
            style={{
              position: "absolute",
              inset: `${rowLayout.top}px 0 auto`,
              ...reorderStyle,
            }}
          >
            <SessionTreeRow
              node={node}
              treeProps={treeProps}
              depth={depth}
              collapsed={collapsed}
              isReorderDragging={rowReorder.isDragging}
              onReorderDragStart={(event) => rowReorder.startDrag(node.session.id, event)}
              onReorderDragEnd={rowReorder.endDrag}
              onToggleCollapse={() => setExpandedIds((current) => {
                const next = new Set(current);
                if (next.has(node.session.id)) next.delete(node.session.id);
                else next.add(node.session.id);
                return next;
              })}
            />
          </div>
        );
      })}
    </div>
  );
}

function SessionTreeRow({
  node,
  treeProps,
  depth,
  collapsed,
  isReorderDragging,
  onReorderDragStart,
  onReorderDragEnd,
  onToggleCollapse,
}: {
  node: SessionTreeNode;
  treeProps: SessionTreeSharedProps;
  depth: number;
  collapsed: boolean;
  isReorderDragging: boolean;
  onReorderDragStart: (event: DragEvent<HTMLDivElement>) => void;
  onReorderDragEnd: () => void;
  onToggleCollapse: () => void;
}) {
  const { selectedSessionId, runningSessionIds, awaitingInputSessionIds, backgroundActivity, startingSessions, unreadSessionIds, pinnedSessionIds, topPinnedSessionIds, sessionPinColors, resolveProject, isMobile, openSwipeSessionId, onOpenSwipeSessionChange, onSelectSession, onRenamed, onMoveSession, onToggleTopPinned, onTogglePinned, onSetPinColor, onSessionDeleted } = treeProps;
  const hasChildren = node.children.length > 0;
  const background = backgroundActivity?.get(node.session.id);
  return (
    <div
      onDragStart={(event) => {
        event.stopPropagation();
        onReorderDragStart(event);
        event.dataTransfer.setData("text/plain", node.session.id);
      }}
      onDragEnd={(event) => {
        event.stopPropagation();
        onReorderDragEnd();
      }}
      onDragOver={(event) => {
        // 拖动项目头经过会话行时放行冒泡，让外层项目列表平滑排挤。
        if (isProjectDragEvent(event)) return;
        event.preventDefault();
        if (!isReorderDragging) event.stopPropagation();
        event.dataTransfer.dropEffect = "move";
      }}
      onDrop={(event) => {
        if (isProjectDragEvent(event)) return;
        if (isReorderDragging) return;
        event.preventDefault();
        event.stopPropagation();
        const sourceId = event.dataTransfer.getData("text/plain");
        if (sourceId) onMoveSession(sourceId, node.session.id);
      }}
      style={{ position: "relative", minHeight: sessionRowMinHeight(isMobile, hasChildren), cursor: "grab" }}
    >
      {depth > 0 && <div style={{ position: "absolute", left: depth * 12 + 6, top: 0, bottom: 0, width: 1, background: "var(--border)", pointerEvents: "none" }} />}
      <SessionItem
        session={node.session}
        status={{
          isSelected: node.session.id === selectedSessionId,
          isRunning: runningSessionIds.has(node.session.id),
          isAwaitingInput: awaitingInputSessionIds?.has(node.session.id) ?? false,
          backgroundCommands: background?.commands ?? 0,
          nextScheduledTaskAt: background?.nextTaskAt ?? null,
          startingFirstMessage: startingSessions?.get(node.session.id),
          isUnread: unreadSessionIds.has(node.session.id),
          isPinned: pinnedSessionIds.has(node.session.id),
          isTopPinned: topPinnedSessionIds?.has(node.session.id) ?? false,
          pinColor: sessionPinColors.get(node.session.id),
        }}
        mobile={{ enabled: isMobile, swipeOpen: openSwipeSessionId === node.session.id, onSwipeOpenChange: (open) => onOpenSwipeSessionChange(node.session.id, open) }}
        actions={{ onClick: () => onSelectSession(node.session), onRenamed, onDeleted: onSessionDeleted, onDeleteError: treeProps.onSessionDeleteError, onToggleTopPinned: onToggleTopPinned ? () => onToggleTopPinned(node.session.id) : undefined, onTogglePinned: () => onTogglePinned(node.session.id), onSetPinColor: (color) => onSetPinColor(node.session.id, color) }}
        tree={{ depth, hasChildren, collapsed, onToggleCollapse, subagentCount: node.children.length }}
        project={resolveProject?.(node.session)}
      />
    </div>
  );
}
