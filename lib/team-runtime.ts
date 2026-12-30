import { existsSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { getSupportedThinkingLevels, uuidv7 } from "@earendil-works/pi-ai";
import { createAgentSessionServices, getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import { findDeferredStartupModel, rememberProviderModels, withDeferredProviderModels } from "./deferred-provider-models";
import {
  orderSelectorModels,
  resolveVisibleModels,
  restrictVisibleModelsToConfiguredCatalog,
  selectInitialModelScope,
} from "./model-scope";
import { readModelsConfigSnapshot } from "./models-config-commit";
import { llamaCppExtension } from "./pi-sdk-internals";
import { projectTrustReloadOptions } from "./project-trust";
import { writePrivateFileCreateAtomicSync } from "./atomic-file";
import { allowFileRoot } from "./file-access";
import { persistTeamRebuildSessionCommit } from "./team-rebuild-session-commit";
import { getPendingRpcSessionLifecycle, getRpcSession, getRunningRpcSessionIds, setRpcSessionTools } from "./rpc-manager";
import {
  getLatestModelChange,
  invalidateSessionListCache,
  resolveSessionPath,
} from "./session-reader";
import { readIndexedSessionCustomEntries } from "./session-content-index";
import { appendClearedSessionToolSelection, appendSessionToolSelection, readSessionToolSelection } from "./session-tool-selection";
import { deleteOrArchiveSession, type SessionDeleteMode } from "./session-delete";
import { openSessionForDelivery, wakeSession, type WakeDelivery } from "./session-wake";
import {
  cleanupTeamRoleSystemPromptAddon,
  removeSessionSystemPromptAddon,
  syncTeamRoleIntoSessionAddon,
  withSessionSystemPromptAddonLock,
  withSessionSystemPromptAddonLocks,
  writeSessionSystemPromptAddon,
} from "./system-prompt-addon";
import { isThinkingLevel, type ThinkingLevel } from "./thinking-levels";
import { getPresetFromToolNames, getToolNamesForPreset } from "./tool-presets";
import {
  DEFAULT_TEAM_LEADER_PROMPT,
  TEAM_MEMBER_ENTRY_TYPE,
  type Team,
  type TeamCard,
  type TeamMember,
  isTeamMemberToolPreset,
  memberToolPreset,
  type TeamMemberToolPreset,
} from "./team-types";
import {
  addTeamMember,
  createTeam,
  deleteTeam,
  findMembershipBySession,
  getTeam,
  rebuildTeam,
  TeamEditConflictError,
  removeTeamMember,
  replaceTeamMemberSession,
  resolveMember,
  setTeamMemberPaused,
  updateTeamMember,
  validateMemberDraft,
  validateTeamDraft,
} from "./teams";
import { TEAM_MESSAGE_TYPE } from "./wake-message-types";
import type { SessionEntry } from "./types";

/**
 * 团队运行时：成员会话创建、模型/思考强度继承、成员间消息投递（消息链越线只提醒 Leader）以及待审核自动通知。
 */

/** 单条消息链的跳数提醒阈值：达到 24 跳（之后每翻倍一次）提醒 Leader 审核，不再拦截消息。 */
export const TEAM_RELAY_HOP_NOTICE = 24;
/** 同一对成员（无序 A <-> B）累计往返的提醒阈值：达到 6 次（之后每翻倍一次）提醒 Leader，用于及早发现两人乒乓。 */
export const TEAM_RELAY_PAIR_NOTICE = 6;

export type TeamPairHopCounts = Record<string, number>;

export interface TeamRelayChainState {
  hop: number;
  pairHops: TeamPairHopCounts;
}

/** 生成规范化的无序成员对键，使 A->B 与 B->A 共用同一个往返计数。 */
export function teamPairKey(memberA: string, memberB: string): string {
  return memberA < memberB ? `${memberA}<->${memberB}` : `${memberB}<->${memberA}`;
}

/** 清洗外部传入或会话记录中的 pairHops，只保留有效的正整数计数。 */
export function sanitizeTeamPairHops(raw: unknown): TeamPairHopCounts {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: TeamPairHopCounts = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const count = Number(value);
    if (key && Number.isFinite(count) && count > 0) {
      result[key] = Math.floor(count);
    }
  }
  return result;
}

/** 越过提醒阈值的事件：只用于提醒 Leader 审核，不再拦截消息投递。 */
type TeamRelayNotice =
  | { reason: "total"; hop: number }
  | { reason: "pair"; pairHop: number; fromId: string; toId: string };

/** 提醒 Leader 的结果：失败原因回给发送方，但不影响本次投递。 */
export interface TeamRelayNoticeResult {
  notified: boolean;
  error?: string;
}

interface RelayAdvanceResult {
  hop: number;
  pairHop: number;
  pairHops: TeamPairHopCounts;
  notices: TeamRelayNotice[];
}

/**
 * 提醒阈值只在 1、2、4、8… 倍处触发：消息链越长提醒越稀，
 * 避免「提醒」自己把 Leader 卷进同一条刷屏循环。
 */
function crossesNoticeThreshold(value: number, step: number): boolean {
  if (value < step || value % step !== 0) return false;
  let ratio = value / step;
  while (ratio > 1 && ratio % 2 === 0) ratio /= 2;
  return ratio === 1;
}

/**
 * 推进消息链跳数并给出提醒。
 * 这里只统计、不拦截：越线时由调用方通知 Leader 审核，消息照常投递。
 */
function advanceRelayChain(
  currentHop: number | undefined,
  currentPairHops: TeamPairHopCounts | undefined,
  fromId: string,
  toId: string,
): RelayAdvanceResult {
  const nextHop = (currentHop ?? 0) + 1;
  const pairHops = sanitizeTeamPairHops(currentPairHops);
  const pairKey = teamPairKey(fromId, toId);
  const nextPairHop = (pairHops[pairKey] ?? 0) + 1;
  const notices: TeamRelayNotice[] = [];
  if (crossesNoticeThreshold(nextHop, TEAM_RELAY_HOP_NOTICE)) {
    notices.push({ reason: "total", hop: nextHop });
  }
  if (crossesNoticeThreshold(nextPairHop, TEAM_RELAY_PAIR_NOTICE)) {
    notices.push({ reason: "pair", pairHop: nextPairHop, fromId, toId });
  }
  return {
    hop: nextHop,
    pairHop: nextPairHop,
    pairHops: { ...pairHops, [pairKey]: nextPairHop },
    notices,
  };
}

export interface MemberModelSpec {
  provider: string;
  modelId: string;
}

export interface InheritedSessionConfig {
  cwd: string;
  model?: MemberModelSpec;
  thinkingLevel?: ThinkingLevel;
}

/** 按会话启动相同的模型范围与档位规则解析默认配置，供 leader 未启动或未显式落盘时继承。 */
async function resolveDefaultModelConfigForCwd(cwd: string, explicitModel?: MemberModelSpec): Promise<{
  model?: MemberModelSpec;
  thinkingLevel?: ThinkingLevel;
}> {
  if (!cwd || !existsSync(cwd)) return {};
  try {
    const agentDir = getAgentDir();
    const trustReloadOptions = projectTrustReloadOptions(cwd, agentDir);
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      resourceLoaderOptions: { extensionFactories: [llamaCppExtension] },
      ...(trustReloadOptions ? { resourceLoaderReloadOptions: trustReloadOptions } : {}),
    });
    const settings = services.settingsManager;
    const enabledModels = settings.getEnabledModels();
    // 与 rpc-manager.ts 启动路径保持同一套 SDK 运行时模型范围，不套用 Web 选择器的 models.json 列表过滤。
    const scope = await resolveVisibleModels(services.modelRuntime, enabledModels);
    const defaultProvider = settings.getDefaultProvider();
    const defaultModelId = settings.getDefaultModel();
    const defaultModel = defaultProvider && defaultModelId
      ? { provider: defaultProvider, modelId: defaultModelId }
      : undefined;

    let model = explicitModel;
    let scopedThinking: ThinkingLevel | undefined;
    if (model) {
      scopedThinking = scope.scopedModels.find(
        (scoped) => scoped.model.provider === model!.provider && scoped.model.id === model!.modelId,
      )?.thinkingLevel;
      if (!scopedThinking && !services.modelRuntime.getModel(model.provider, model.modelId)) {
        const deferred = await findDeferredStartupModel(services.modelRuntime, enabledModels, {
          requestedModel: model,
        });
        scopedThinking = deferred?.thinkingLevelPin;
      }
    } else {
      const initial = selectInitialModelScope(scope, {
        ...(defaultModel ? { defaultModel } : {}),
      });
      const startsOnDefault = Boolean(initial.model && defaultModel
        && initial.model.provider === defaultModel.provider && initial.model.id === defaultModel.modelId
        && (scope.scopedModels.length > 0 || !enabledModels?.some((pattern) => pattern.trim())));
      const deferredStartup = !startsOnDefault
        ? await findDeferredStartupModel(services.modelRuntime, enabledModels, defaultModel ? { defaultModel } : {})
        : undefined;
      const resolved = deferredStartup?.model ?? initial.model;
      if (resolved) {
        model = { provider: resolved.provider, modelId: resolved.id };
      }
      scopedThinking = deferredStartup ? deferredStartup.thinkingLevelPin : initial.thinkingLevel;
    }

    const rawThinking = scopedThinking
      ?? (model ? settings.getModelThinkingLevel(model.provider, model.modelId) : undefined)
      ?? settings.getDefaultThinkingLevel();
    const thinkingLevel = isThinkingLevel(rawThinking) ? rawThinking : undefined;
    return {
      ...(model ? { model } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
    };
  } catch (error) {
    console.warn(`[pi-web] 解析目录 ${cwd} 默认模型配置失败:`, error instanceof Error ? error.message : error);
    return {};
  }
}

/** 读取某个成员当前生效的模型与思考强度，新建成员未显式指定时从 leader 抄一份。 */
export async function readSessionModelConfig(
  sessionId: string,
  fallbackCwd?: string,
): Promise<Partial<InheritedSessionConfig>> {
  const live = getRpcSession(sessionId);
  if (live?.isAlive()) {
    // 复用 startupModel()，避免 leader 仍在等待延迟 provider 切模时读到占位模型。
    const startup = typeof live.startupModel === "function" ? live.startupModel() : undefined;
    const rawModel = startup?.model ?? live.inner.model;
    const model = rawModel
      ? { provider: rawModel.provider, modelId: rawModel.id }
      : undefined;
    const rawThinking = startup?.thinkingLevel ?? live.inner.agent.state?.thinkingLevel;
    const thinkingLevel = isThinkingLevel(rawThinking) ? rawThinking : undefined;
    const defaults = !model || !thinkingLevel ? await resolveDefaultModelConfigForCwd(live.cwd, model) : {};
    const resolvedModel = model ?? defaults.model;
    const resolvedThinking = thinkingLevel ?? defaults.thinkingLevel;
    return {
      cwd: live.cwd,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(resolvedThinking ? { thinkingLevel: resolvedThinking } : {}),
    };
  }

  let effectiveCwd = fallbackCwd;
  let model: MemberModelSpec | undefined;
  let thinkingLevel: ThinkingLevel | undefined;

  const sessionFile = await resolveSessionPath(sessionId);
  if (sessionFile && existsSync(sessionFile)) {
    try {
      const manager = SessionManager.open(sessionFile, undefined);
      effectiveCwd = manager.getCwd();
      const branch = manager.getBranch() as unknown as SessionEntry[];
      const savedModel = getLatestModelChange(branch);
      const savedThinking = branch.findLast(
        (entry) => entry.type === "thinking_level_change",
      ) as { thinkingLevel?: unknown } | undefined;
      if (savedModel) model = { provider: savedModel.provider, modelId: savedModel.modelId };
      if (savedThinking && isThinkingLevel(savedThinking.thinkingLevel)) {
        thinkingLevel = savedThinking.thinkingLevel;
      }
    } catch (error) {
      console.warn(`[pi-web] 读取会话 ${sessionId} 模型配置失败:`, error instanceof Error ? error.message : error);
    }
  }

  if (effectiveCwd && (!model || !thinkingLevel)) {
    const defaults = await resolveDefaultModelConfigForCwd(effectiveCwd, model);
    model = model ?? defaults.model;
    thinkingLevel = thinkingLevel ?? defaults.thinkingLevel;
  }

  return {
    ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
  };
}

function cleanupOrphanSessionFile(sessionFile: string): void {
  try {
    unlinkSync(sessionFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`[pi-web] 清理失败的孤立成员会话文件出错 (${sessionFile}):`, error instanceof Error ? error.message : error);
    }
  }
  invalidateSessionListCache();
}

export interface CreateMemberSessionInput {
  cwd: string;
  displayName: string;
  teamId?: string;
  memberName: string;
  model?: MemberModelSpec;
  thinkingLevel?: ThinkingLevel;
  /** 工具档位；缺省等于 configured（不写 pi-web:tool-selection 记录）。 */
  tools?: TeamMemberToolPreset;
}

function assertTeamWorkingDirectory(cwd: string): void {
  if (!cwd) throw new Error("工作目录不能为空");
  const cwdStats = statSync(cwd, { throwIfNoEntry: false });
  if (!cwdStats) throw new Error(`工作目录不存在: ${cwd}`);
  if (!cwdStats.isDirectory()) throw new Error(`工作目录必须是目录: ${cwd}`);
}

/** 准备会话参数，调用方决定何时发布。 */
function prepareTeamMemberSession(input: CreateMemberSessionInput) {
  const cwd = input.cwd.trim();
  assertTeamWorkingDirectory(cwd);
  return { ...input, cwd, sessionId: uuidv7() };
}

function publishTeamMemberSession(
  input: ReturnType<typeof prepareTeamMemberSession>,
  requiresTeamRebuildCommit = false,
): string {
  const sessionManager = SessionManager.create(input.cwd, undefined, { id: input.sessionId });
  if (input.model) {
    sessionManager.appendModelChange(input.model.provider, input.model.modelId);
  }
  if (input.thinkingLevel) {
    sessionManager.appendThinkingLevelChange(input.thinkingLevel);
  }
  sessionManager.appendSessionInfo(input.displayName);
  sessionManager.appendCustomEntry(TEAM_MEMBER_ENTRY_TYPE, {
    version: 1,
    ...(input.teamId ? { teamId: input.teamId } : {}),
    memberName: input.memberName,
  });
  // 工具档位写在会话文件里（与输入栏同一个 pi-web:tool-selection 记录），
  // configured 不写记录：没有记录才表示跟随 settings.json 的 defaultTools。
  const toolNames = getToolNamesForPreset(memberToolPreset(input));
  if (toolNames !== undefined) appendSessionToolSelection(sessionManager, toolNames);

  const sessionFile = sessionManager.getSessionFile();
  const header = sessionManager.getHeader();
  if (!sessionFile || !header) throw new Error("无法创建成员会话文件");
  const fileHeader = requiresTeamRebuildCommit ? { ...header, requiresTeamRebuildCommit: true } : header;
  const lines = [fileHeader, ...sessionManager.getEntries()].map((entry) => JSON.stringify(entry));
  // Pi 1.8 起延迟创建目录，团队成员在第一轮对话之前就要原子发布会话。
  mkdirSync(dirname(sessionFile), { recursive: true, mode: 0o700 });
  writePrivateFileCreateAtomicSync(sessionFile, `${lines.join("\n")}\n`);
  invalidateSessionListCache();
  return sessionFile;
}

export function createTeamMemberSessionFile(input: CreateMemberSessionInput): { sessionId: string; sessionFile: string } {
  const session = prepareTeamMemberSession(input);
  const sessionFile = publishTeamMemberSession(session);
  allowFileRoot(session.cwd);
  return { sessionId: session.sessionId, sessionFile };
}

export interface ProvisionTeamInput {
  name: string;
  prompt?: string;
  cwd: string;
  leaderName?: string;
  leaderTitle?: string;
  leaderPrompt?: string;
  model?: MemberModelSpec;
  thinkingLevel?: ThinkingLevel;
  /** Leader 会话的工具档位；缺省等于 configured。 */
  tools?: TeamMemberToolPreset;
}

/** 初始化成员会话的补充提示词快照（先于团队提交，失败时一并回滚）。 */
function initMemberRolePromptAddon(sessionId: string, prompt?: string): void {
  const trimmed = (prompt ?? "").trim();
  writeSessionSystemPromptAddon(sessionId, {
    enabled: trimmed.length > 0,
    text: trimmed,
    teamManaged: true,
    ...(trimmed ? { teamRoleText: trimmed, teamRoleOffset: 0 } : {}),
  });
}

/** 创建团队，同时为 leader 建好独立会话与角色补充提示词快照。 */
export async function provisionTeam(input: ProvisionTeamInput): Promise<Team> {
  const leaderName = input.leaderName?.trim() || "leader";
  const leaderTitle = input.leaderTitle?.trim() || "Leader";
  const leaderPrompt = input.leaderPrompt ?? DEFAULT_TEAM_LEADER_PROMPT;
  validateTeamDraft({
    name: input.name,
    prompt: input.prompt,
    leader: { name: leaderName, title: leaderTitle, prompt: leaderPrompt },
  });
  const { sessionId, sessionFile } = createTeamMemberSessionFile({
    cwd: input.cwd,
    displayName: `${input.name.trim()} · ${leaderName}`,
    memberName: leaderName,
    model: input.model,
    thinkingLevel: input.thinkingLevel,
    tools: input.tools,
  });
  try {
    initMemberRolePromptAddon(sessionId, leaderPrompt);
    return await createTeam({
      name: input.name,
      prompt: input.prompt,
      leader: {
        sessionId,
        name: leaderName,
        title: leaderTitle,
        prompt: leaderPrompt,
        cwd: input.cwd.trim(),
        tools: input.tools,
      },
    });
  } catch (error) {
    removeSessionSystemPromptAddon(sessionId);
    cleanupOrphanSessionFile(sessionFile);
    throw error;
  }
}

/** 编辑后重建 leader；旧成员会话转为普通会话，团队角色快照与团队记录一起提交或回滚。 */
export async function rebuildTeamWithCleanup(
  teamId: string,
  input: ProvisionTeamInput & { expectedUpdatedAt: number },
): Promise<Team> {
  const previous = getTeam(teamId);
  if (!previous) throw new Error("团队不存在");
  if (previous.updatedAt !== input.expectedUpdatedAt) throw new TeamEditConflictError();
  const leader = previous.members.find((member) => member.role === "leader");
  const inherited = leader ? await readSessionModelConfig(leader.sessionId, leader.cwd) : {};
  const leaderName = input.leaderName?.trim() || "leader";
  const leaderTitle = input.leaderTitle?.trim() ?? leader?.title ?? "Leader";
  const created = prepareTeamMemberSession({
    cwd: input.cwd,
    displayName: `${input.name.trim()} · ${leaderName}`,
    teamId,
    memberName: leaderName,
    model: input.model ?? inherited.model,
    thinkingLevel: input.thinkingLevel ?? inherited.thinkingLevel,
    tools: input.tools ?? leader?.tools,
  });
  let committed = false;
  try {
    initMemberRolePromptAddon(created.sessionId, input.leaderPrompt);
    return await rebuildTeam(teamId, {
      name: input.name,
      prompt: input.prompt,
      expectedUpdatedAt: input.expectedUpdatedAt,
      leader: { sessionId: created.sessionId, name: leaderName, title: leaderTitle, prompt: input.leaderPrompt, cwd: created.cwd, tools: created.tools },
    }, undefined, {
      aroundSave: async (current, commitTeams) => {
        await withSessionSystemPromptAddonLocks(current.members.map((member) => member.sessionId), () => {
          assertTeamWorkingDirectory(created.cwd);
          const rollbacks: Array<() => void> = [];
          try {
            for (const member of current.members) rollbacks.push(cleanupTeamRoleSystemPromptAddon(member.sessionId));
            // 会话目录也是文件访问授权来源，版本和输入通过锁内校验后才发布。
            const sessionFile = publishTeamMemberSession(created, true);
            rollbacks.push(() => cleanupOrphanSessionFile(sessionFile));
            commitTeams();
            committed = true;
          } catch (error) {
            for (const rollback of rollbacks.reverse()) rollback();
            throw error;
          }
          persistTeamRebuildSessionCommit(created.sessionId);
          allowFileRoot(created.cwd);
        });
      },
    });
  } catch (error) {
    if (!committed) removeSessionSystemPromptAddon(created.sessionId);
    throw error;
  }
}

export interface ProvisionMemberInput {
  teamId: string;
  name: string;
  title?: string;
  prompt?: string;
  /** 缺省继承 leader 的工作目录。 */
  cwd?: string;
  /** 缺省在创建那一刻从 leader 抄一份模型。 */
  model?: MemberModelSpec;
  /** 缺省在创建那一刻从 leader 抄一份思考强度。 */
  thinkingLevel?: ThinkingLevel;
  /** 工具档位；缺省等于 configured（不跟着 leader 继承，新成员默认按 settings.json 走）。 */
  tools?: TeamMemberToolPreset;
}

/** 在现有团队里创建一名新成员并为其建好独立会话（cwd / 模型 / 思考强度默认抄 leader）。 */
export async function provisionTeamMember(input: ProvisionMemberInput): Promise<TeamMember> {
  validateMemberDraft(input.teamId, { name: input.name, title: input.title, prompt: input.prompt });
  const team = getTeam(input.teamId);
  if (!team) throw new Error(`团队 ${input.teamId} 不存在`);
  const leader = team.members.find((member) => member.role === "leader");
  const inherited = leader ? await readSessionModelConfig(leader.sessionId, leader.cwd) : {};
  const cwd = input.cwd?.trim() || inherited.cwd || leader?.cwd || "";
  if (!cwd) throw new Error("缺少工作目录，且无法从 leader 继承");
  const model = input.model ?? inherited.model;
  const thinkingLevel = input.thinkingLevel ?? inherited.thinkingLevel;

  const { sessionId, sessionFile } = createTeamMemberSessionFile({
    cwd,
    displayName: `${team.name} · ${input.name.trim()}`,
    teamId: team.id,
    memberName: input.name.trim(),
    model,
    thinkingLevel,
    tools: input.tools,
  });

  try {
    initMemberRolePromptAddon(sessionId, input.prompt);
    return await addTeamMember(team.id, {
      sessionId,
      name: input.name,
      title: input.title,
      prompt: input.prompt,
      cwd,
      tools: input.tools,
    });
  } catch (error) {
    removeSessionSystemPromptAddon(sessionId);
    cleanupOrphanSessionFile(sessionFile);
    throw error;
  }
}

/** 更新成员资料并在团队文件锁内同步角色补充提示词快照；快照失败时中止提交，避免脏写或并发覆盖。 */
export async function updateTeamMemberWithPrompt(
  teamId: string,
  memberId: string,
  patch: { name?: string; title?: string; prompt?: string; tools?: TeamMemberToolPreset },
): Promise<TeamMember> {
  return updateTeamMember(teamId, memberId, patch, undefined, undefined, {
    aroundSave: patch.prompt !== undefined
      ? async (updated, _previous, commitTeams) => {
        // 持会话快照锁完成职责写入、团队落盘与失败回滚，避免跨进程顶栏切换开关打断回滚。
        await withSessionSystemPromptAddonLock(updated.sessionId, () => {
          const rollback = syncTeamRoleIntoSessionAddon(updated.sessionId, updated.prompt);
          try {
            commitTeams();
          } catch (error) {
            rollback();
            throw error;
          }
        });
      }
      : undefined,
  });
}

/** 移出成员前先持会话快照锁清理其团队托管角色，团队落盘失败时回滚快照清理，避免删人后留下生效旧职责。 */
export async function removeTeamMemberWithCleanup(
  teamId: string,
  memberId: string,
  options?: { expectedSessionId?: string; beforeCommit?: () => void },
): Promise<TeamMember> {
  return removeTeamMember(teamId, memberId, undefined, undefined, {
    expectedSessionId: options?.expectedSessionId,
    aroundSave: async (removed, commitTeams) => {
      await withSessionSystemPromptAddonLock(removed.sessionId, () => {
        const rollback = cleanupTeamRoleSystemPromptAddon(removed.sessionId);
        try {
          options?.beforeCommit?.();
          commitTeams();
        } catch (error) {
          rollback();
          throw error;
        }
      });
    },
  });
}

export type DisbandSessionAction = "keep" | SessionDeleteMode;

export interface DisbandSessionFailure {
  sessionId: string;
  memberId: string;
  memberName: string;
  error: string;
}

export interface DisbandTeamResult {
  team: Team;
  sessionAction: DisbandSessionAction;
  /** 仅包含实际确认归档或删除成功的会话 ID；keep 模式下为空数组。 */
  succeededSessionIds: string[];
  failedSessions: DisbandSessionFailure[];
}

/** 解散团队前按字典序持全部成员快照锁清理团队托管角色；解散后逐项归档或永久删除成员会话，并精确回报成功与失败项。 */
export async function disbandTeamWithCleanup(
  teamId: string,
  options?: { sessionAction?: DisbandSessionAction },
): Promise<DisbandTeamResult | undefined> {
  const deleted = await deleteTeam(teamId, undefined, {
    aroundDelete: async (target, commitTeams) => {
      await withSessionSystemPromptAddonLocks(
        target.members.map((member) => member.sessionId),
        () => {
          const rollbacks: Array<() => void> = [];
          try {
            for (const member of target.members) {
              rollbacks.push(cleanupTeamRoleSystemPromptAddon(member.sessionId));
            }
            commitTeams();
          } catch (error) {
            for (let i = rollbacks.length - 1; i >= 0; i -= 1) {
              rollbacks[i]();
            }
            throw error;
          }
        },
      );
    },
  });
  if (!deleted) return undefined;
  const action = options?.sessionAction ?? "keep";
  const succeededSessionIds: string[] = [];
  const failedSessions: DisbandSessionFailure[] = [];
  if (action === "archive" || action === "permanent") {
    for (const member of deleted.members) {
      try {
        await deleteOrArchiveSession(member.sessionId, action);
        succeededSessionIds.push(member.sessionId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[pi-web] 解散团队后${action === "permanent" ? "删除" : "归档"}成员会话失败 (${member.name}):`, error);
        failedSessions.push({
          sessionId: member.sessionId,
          memberId: member.id,
          memberName: member.name,
          error: message,
        });
      }
    }
  }
  return {
    team: deleted,
    sessionAction: action,
    succeededSessionIds,
    failedSessions,
  };
}

export interface ArchiveTeamMemberResult {
  archivedMember: TeamMember;
  archivedSessionId: string;
  archived: boolean;
  /** 单点归档 Leader 时，团队原地切换到新的 Leader 会话。 */
  replacementMember?: TeamMember;
}

/**
 * 归档或永久删除成员会话。先核对请求快照，关闭运行时后在团队写锁内再次核对绑定。
 * 普通成员移出团队，Leader（需 allowLeader）原地换新会话，保留团队与看板。
 */
export async function archiveTeamMemberSession(
  teamId: string,
  memberId: string,
  options?: { allowLeader?: boolean; mode?: SessionDeleteMode; expectedSessionId?: string },
): Promise<ArchiveTeamMemberResult> {
  const mode = options?.mode ?? "archive";
  const expectedSessionId = options?.expectedSessionId;
  if ((mode === "permanent" || expectedSessionId !== undefined) && !expectedSessionId?.trim()) {
    throw new Error("请提供预期的成员会话 sessionId");
  }
  const team = getTeam(teamId);
  if (!team) throw new Error(`团队 ${teamId} 不存在`);
  const target = team.members.find((member) => member.id === memberId);
  if (!target) throw new Error(`成员 ${memberId} 不存在`);

  if (expectedSessionId !== undefined && target.sessionId !== expectedSessionId) {
    throw new Error("成员会话已变化，请刷新后重试");
  }

  if (target.role === "leader") {
    if (!options?.allowLeader) {
      throw new Error("leader 不能归档自己");
    }
    const inherited = await readSessionModelConfig(target.sessionId, target.cwd);
    const { sessionId: newSessionId, sessionFile: newSessionFile } = createTeamMemberSessionFile({
      cwd: target.cwd,
      displayName: `${team.name} · ${target.name}`,
      teamId: team.id,
      memberName: target.name,
      model: inherited.model,
      thinkingLevel: inherited.thinkingLevel,
      tools: target.tools,
    });
    let committed = false;
    try {
      initMemberRolePromptAddon(newSessionId, target.prompt);
      let replacement!: { updated: TeamMember; previous: TeamMember };
      const result = await deleteOrArchiveSession(target.sessionId, mode, {
        aroundArchive: async (publishArchive) => {
          replacement = await replaceTeamMemberSession(team.id, target.id, newSessionId, undefined, undefined, {
            expectedSessionId: target.sessionId,
            aroundSave: async (_next, prev, commitTeams) => {
              await withSessionSystemPromptAddonLock(prev.sessionId, () => {
                const rollback = cleanupTeamRoleSystemPromptAddon(prev.sessionId);
                try {
                  publishArchive();
                  commitTeams();
                  committed = true;
                } catch (error) {
                  rollback();
                  throw error;
                }
              });
            },
          });
        },
      });
      return {
        archivedMember: replacement.previous,
        archivedSessionId: replacement.previous.sessionId,
        archived: result.found,
        replacementMember: replacement.updated,
      };
    } catch (error) {
      if (!committed) {
        removeSessionSystemPromptAddon(newSessionId);
        cleanupOrphanSessionFile(newSessionFile);
      }
      throw error;
    }
  }

  let removed!: TeamMember;
  const result = await deleteOrArchiveSession(target.sessionId, mode, {
    aroundArchive: async (publishArchive) => {
      removed = await removeTeamMemberWithCleanup(team.id, target.id, {
        expectedSessionId: target.sessionId,
        beforeCommit: publishArchive,
      });
    },
  });
  return {
    archivedMember: removed,
    archivedSessionId: removed.sessionId,
    archived: result.found,
  };
}

export interface CompactTeamMemberSessionResult {
  member: TeamMember;
  /** 压缩前估算的上下文 token 数；历史太短或刚压缩过时缺省。 */
  tokensBefore?: number;
  /** 压缩后估算的上下文 token 数。 */
  estimatedTokensAfter?: number;
}

/**
 * 压缩成员会话的历史：早期记录换成摘要卡片，会话本身不变。
 *
 * 拒绝 Leader 自己与运行中的成员——SDK 的 `compact()` 一进来就 abort 当前回合，
 * 压缩一个正在干活的成员等于替它点 Stop，而 Leader 就是调用方（会打断自己这一轮）。
 */
export async function compactTeamMemberSession(
  teamId: string,
  memberId: string,
  options?: { customInstructions?: string },
): Promise<CompactTeamMemberSessionResult> {
  const team = getTeam(teamId);
  if (!team) throw new Error(`团队 ${teamId} 不存在`);
  const target = team.members.find((member) => member.id === memberId);
  if (!target) throw new Error(`成员 ${memberId} 不存在`);
  if (target.role === "leader") throw new Error("leader 不能压缩自己的上下文，请用输入栏的压缩按钮");
  const live = getRpcSession(target.sessionId);
  if (live?.isAlive() && live.isRunning()) {
    throw new Error(`成员 ${target.name} 正在运行，压缩会中断这一轮（先 team_member_pause 或等它结束）`);
  }
  const session = await openSessionForDelivery(target.sessionId);
  await session.waitUntilReady();
  // 等初始化的这段时间成员可能刚被唤醒：此时压缩会替它中断这一轮。
  if (session.isRunning()) {
    throw new Error(`成员 ${target.name} 刚开始了新的一轮，等它结束后再压缩`);
  }
  const customInstructions = options?.customInstructions?.trim();
  let raw: unknown;
  try {
    raw = await session.send({ type: "compact", ...(customInstructions ? { customInstructions } : {}) });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // 历史本来就短、或刚压缩过不算故障：原样回报，免得 Leader 反复重试。
    if (/Nothing to compact|Already compacted/i.test(message)) return { member: target };
    throw error;
  }
  const shaped = (raw ?? {}) as { tokensBefore?: unknown; estimatedTokensAfter?: unknown };
  return {
    member: target,
    ...(typeof shaped.tokensBefore === "number" ? { tokensBefore: shaped.tokensBefore } : {}),
    ...(typeof shaped.estimatedTokensAfter === "number" ? { estimatedTokensAfter: shaped.estimatedTokensAfter } : {}),
  };
}

export interface ClearTeamMemberSessionResult {
  member: TeamMember;
  previousMember: TeamMember;
  /** 换下来的旧会话归档前的路径；历史已移入回收站。 */
  previousSessionFile?: string;
}

/**
 * 清空成员上下文：给成员换一个干净的新会话，身份、职责、模型、思考强度与工具档位都保留。
 *
 * - 旧会话解除团队托管职责后移入回收站，归档与新会话换绑在同一事务内完成。
 * - 拒绝 Leader：它就是调用方，换掉自己的会话会连这一轮的工具调用一起打断。
 * - 拒绝运行中的成员：换会话会丢掉只在内存里的排队消息，也会留下一个继续写旧文件的实例。
 */
export async function clearTeamMemberSession(
  teamId: string,
  memberId: string,
  options?: { expectedSessionId?: string },
): Promise<ClearTeamMemberSessionResult> {
  const team = getTeam(teamId);
  if (!team) throw new Error(`团队 ${teamId} 不存在`);
  const target = team.members.find((member) => member.id === memberId);
  if (!target) throw new Error(`成员 ${memberId} 不存在`);
  if (target.role === "leader") throw new Error("leader 不能清空自己的上下文");
  if (options?.expectedSessionId !== undefined && target.sessionId !== options.expectedSessionId) {
    throw new Error("成员会话已变化，请刷新后重试");
  }
  // 启动/关闭中的实例先结算：按旧会话起好的实例会在换会话之后继续写旧文件。
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const pending = getPendingRpcSessionLifecycle(target.sessionId);
    if (!pending) break;
    if (attempt === 3) throw new Error("成员会话正在启动中，请稍后再试");
    await pending.catch(() => undefined);
  }
  // 新会话沿用成员此刻生效的模型与档位，所以先读配置、再关旧实例。
  const inherited = await readSessionModelConfig(target.sessionId, target.cwd);
  const live = getRpcSession(target.sessionId);
  if (live?.isAlive()) {
    if (live.isRunning()) {
      throw new Error(`成员 ${target.name} 正在运行，请先 team_member_pause 或等这一轮结束再清空上下文`);
    }
  }

  const { sessionId: newSessionId, sessionFile: newSessionFile } = createTeamMemberSessionFile({
    cwd: target.cwd,
    displayName: `${team.name} · ${target.name}`,
    teamId: team.id,
    memberName: target.name,
    model: inherited.model,
    thinkingLevel: inherited.thinkingLevel,
    tools: target.tools,
  });
  let committed = false;
  try {
    initMemberRolePromptAddon(newSessionId, target.prompt);
    const previousSessionFile = await resolveSessionPath(target.sessionId).catch(() => undefined);
    let replacement!: { updated: TeamMember; previous: TeamMember };
    await deleteOrArchiveSession(target.sessionId, "archive", {
      aroundArchive: async (publishArchive) => {
        replacement = await replaceTeamMemberSession(team.id, target.id, newSessionId, undefined, undefined, {
          expectedSessionId: target.sessionId,
          aroundSave: async (_next, previous, commitTeams) => {
            await withSessionSystemPromptAddonLock(previous.sessionId, () => {
              // 归档和换绑一起提交，任一步失败都恢复旧文件与团队职责。
              const rollback = cleanupTeamRoleSystemPromptAddon(previous.sessionId);
              try {
                publishArchive();
                commitTeams();
                committed = true;
              } catch (error) {
                rollback();
                throw error;
              }
            });
          },
        });
      },
    });
    if (target.paused) {
      // 换会话会清掉 paused 标记：按调用前的状态放回去，别顺手把暂停中的成员叫醒。
      try {
        await setTeamMemberPaused(team.id, target.id, true, { reason: target.pausedReason });
      } catch (error) {
        console.warn(`[pi-web] 清空成员上下文后恢复暂停状态失败 (${target.name}):`, error instanceof Error ? error.message : error);
      }
    }
    return {
      member: replacement.updated,
      previousMember: replacement.previous,
      ...(previousSessionFile ? { previousSessionFile } : {}),
    };
  } catch (error) {
    if (!committed) {
      removeSessionSystemPromptAddon(newSessionId);
      cleanupOrphanSessionFile(newSessionFile);
    }
    throw error;
  }
}

export interface SendTeamMessageInput {
  team: Team;
  from: TeamMember;
  toNameOrId: string;
  message: string;
  delivery?: WakeDelivery;
  /** 当前轮次已发生的转发跳数；人类直接发起为 0。 */
  currentHop?: number;
  /** 当前消息链中各成员对已发生的累计往返次数。 */
  currentPairHops?: TeamPairHopCounts;
}

export interface AvailableTeamModel {
  provider: string;
  modelId: string;
  name: string;
  thinkingLevels: ThinkingLevel[];
}

/** 列出指定工作目录下可用的模型及支持的思考强度，供 Leader 在过程中为成员选型。 */
export async function listAvailableModelsForCwd(cwd: string): Promise<AvailableTeamModel[]> {
  assertTeamWorkingDirectory(cwd);
  const agentDir = getAgentDir();
  const trustReloadOptions = projectTrustReloadOptions(cwd, agentDir);
  const services = await createAgentSessionServices({
    cwd,
    agentDir,
    resourceLoaderOptions: { extensionFactories: [llamaCppExtension] },
    ...(trustReloadOptions ? { resourceLoaderReloadOptions: trustReloadOptions } : {}),
  });
  await rememberProviderModels(services.modelRuntime);
  const snapshot = await readModelsConfigSnapshot();
  const scope = restrictVisibleModelsToConfiguredCatalog(
    await resolveVisibleModels(
      withDeferredProviderModels(services.modelRuntime),
      services.settingsManager.getEnabledModels(),
    ),
    snapshot.modelsConfig,
  );
  return orderSelectorModels(scope).map((model) => ({
    provider: model.provider,
    modelId: model.id,
    name: model.name,
    thinkingLevels: getSupportedThinkingLevels(model),
  }));
}

export interface MemberSessionConfigPatch {
  model?: MemberModelSpec;
  thinkingLevel?: ThinkingLevel;
}

export interface MemberSessionConfigUpdateResult {
  model?: MemberModelSpec;
  thinkingLevel?: ThinkingLevel;
  wasRunning: boolean;
}

/**
 * 过程中修改成员会话的模型或思考强度：
 * 统一走 rpc-manager 的 set_model / set_thinking_level，复用模型校验、档位限幅与持久化。
 * 若同时传 model 和 thinkingLevel，必须先切模型再切思考强度，避免切模时的默认档位覆盖显式指定值。
 */
export async function updateTeamMemberSessionConfig(
  sessionId: string,
  patch: MemberSessionConfigPatch,
): Promise<MemberSessionConfigUpdateResult> {
  if (!patch.model && !patch.thinkingLevel) {
    throw new Error("至少需要提供 model 或 thinkingLevel 之一");
  }
  if (patch.thinkingLevel !== undefined && !isThinkingLevel(patch.thinkingLevel)) {
    throw new Error(`无效的 thinkingLevel: ${patch.thinkingLevel}`);
  }
  const session = await openSessionForDelivery(sessionId);
  await session.waitUntilReady();
  if (!session.isAlive()) {
    throw new Error("成员会话已关闭，无法更新模型配置");
  }
  const wasRunning = session.isRunning();
  if (patch.model) {
    await session.send({
      type: "set_model",
      provider: patch.model.provider,
      modelId: patch.model.modelId,
    });
  }
  if (patch.thinkingLevel) {
    await session.send({
      type: "set_thinking_level",
      level: patch.thinkingLevel,
    });
  }
  const appliedModel = session.inner.model
    ? { provider: session.inner.model.provider, modelId: session.inner.model.id }
    : undefined;
  const rawThinking = session.inner.agent.state?.thinkingLevel;
  const appliedThinking = isThinkingLevel(rawThinking) ? rawThinking : undefined;
  return {
    ...(appliedModel ? { model: appliedModel } : {}),
    ...(appliedThinking ? { thinkingLevel: appliedThinking } : {}),
    wasRunning,
  };
}

export type TeamMemberToolsApplied = "live" | "persisted" | "unchanged";

/** 成员会话里能出现的工具状态：4 个可选档位 + 输入栏可能留下的 Chat only（"none"）。 */
export type TeamMemberToolsState = TeamMemberToolPreset | "none";

/** 由会话里的名单推出档位：没有钉死是 configured，空名单是 Chat only，其余按内置工具推算。 */
export function teamMemberToolsStateOf(toolNames: string[] | undefined): TeamMemberToolsState {
  if (toolNames === undefined) return "configured";
  if (toolNames.length === 0) return "none";
  return getPresetFromToolNames(toolNames);
}

/**
 * 成员会话当前钉死的工具名单（存活实例的内存记录优先，否则读会话文件里的自定义记录）。
 * undefined 表示没有记录、跟随 settings.json；回滚也靠它取调用前的原始名单。
 */
export async function readTeamMemberToolNames(sessionId: string): Promise<string[] | undefined> {
  const live = getRpcSession(sessionId);
  if (live?.isAlive()) {
    // 按文件顺序读，与 startRpcSession() 恢复会话时的口径一致（切过分支的会话也不分叉）。
    return readSessionToolSelection(live.inner.sessionManager.getEntries() as unknown as SessionEntry[]);
  }
  const sessionFile = await resolveSessionPath(sessionId);
  if (!sessionFile || !existsSync(sessionFile)) return undefined;
  // 只读索引里的自定义记录：不为了取一条名单把整份会话解析进内存。
  return readSessionToolSelection(await readIndexedSessionCustomEntries(sessionFile));
}

export async function readTeamMemberToolsState(sessionId: string): Promise<TeamMemberToolsState> {
  return teamMemberToolsStateOf(await readTeamMemberToolNames(sessionId));
}

/**
 * 写入工具名单，与启动/关闭共用同一套生命周期仲裁。
 *
 * 启动中的实例在 `startRpcSession()` 里只读一次会话内容，所以必须先等它结束再应用；
 * 否则它按旧名单起来，团队记录与编辑表单却已显示新档位，随后还会被磁盘一致性检查当成外部改写。
 * 真正离线时才直接追加记录，并且「查启动任务 + 写文件」放在同一个同步片段里，
 * `startRpcSession()` 在返回给调用方之前就已登记启动任务，插不进来。
 */
async function writeTeamMemberToolNames(
  sessionId: string,
  sessionFile: string,
  toolNames: string[] | undefined,
): Promise<TeamMemberToolsApplied> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const pending = getPendingRpcSessionLifecycle(sessionId);
    if (pending) {
      await pending.catch(() => undefined);
      continue;
    }
    const existing = getRpcSession(sessionId);
    if (existing) {
      if (existing.isRunning()) {
        throw new Error("成员正在运行，工具改动要等这一轮结束（普通成员可先 team_member_pause 暂停）后再试");
      }
      // setRpcSessionTools 自己还会再等一次启动/关闭锁，并负责原地更新或重建实例。
      await setRpcSessionTools(sessionId, sessionFile, toolNames);
      return "live";
    }
    // 检查与写入之间没有 await，启动任务插不进来。
    const manager = SessionManager.open(sessionFile, undefined);
    if (toolNames === undefined) appendClearedSessionToolSelection(manager);
    else appendSessionToolSelection(manager, toolNames);
    invalidateSessionListCache();
    return "persisted";
  }
  throw new Error("成员会话正在启动中，请稍后再试");
}

/** 把工具档位写进成员会话；`configured` 写一条 cleared 记录，撤销之前的钉死。 */
export async function applyTeamMemberTools(
  sessionId: string,
  preset: TeamMemberToolPreset,
): Promise<TeamMemberToolsApplied> {
  if (!isTeamMemberToolPreset(preset)) throw new Error(`无效的工具档位: ${String(preset)}`);
  const sessionFile = await resolveSessionPath(sessionId);
  if (!sessionFile || !existsSync(sessionFile)) {
    throw new Error("成员会话文件不存在，无法修改工具");
  }
  return writeTeamMemberToolNames(sessionId, sessionFile, getToolNamesForPreset(preset));
}

/** 提交失败时把会话恢复成调用前的名单；回滚失败只记日志，不能盖住原始错误。 */
export async function restoreTeamMemberToolNames(sessionId: string, toolNames: string[] | undefined): Promise<void> {
  try {
    const sessionFile = await resolveSessionPath(sessionId);
    if (!sessionFile || !existsSync(sessionFile)) return;
    await writeTeamMemberToolNames(sessionId, sessionFile, toolNames);
  } catch (error) {
    console.warn(`[pi-web] 回滚成员工具档位失败 (${sessionId}):`, error instanceof Error ? error.message : error);
  }
}

/**
 * 改成员工具档位：要不要写会话以**会话当前实际选择**为准（团队记录可能因输入栏改动而过期），
 * 团队记录则同步成目标值，顺带修复漂移；记录提交失败时把会话回滚到调用前的名单。
 */
export async function updateTeamMemberTools(
  teamId: string,
  memberId: string,
  preset: TeamMemberToolPreset,
): Promise<{ member: TeamMember; applied: TeamMemberToolsApplied }> {
  const team = getTeam(teamId);
  if (!team) throw new Error(`团队 ${teamId} 不存在`);
  const target = team.members.find((member) => member.id === memberId);
  if (!target) throw new Error(`成员 ${memberId} 不存在`);
  if (!isTeamMemberToolPreset(preset)) throw new Error(`无效的工具档位: ${String(preset)}`);

  const previous = await readTeamMemberToolNames(target.sessionId);
  const sessionMatches = teamMemberToolsStateOf(previous) === preset;
  const recordMatches = memberToolPreset(target) === preset;
  if (sessionMatches && recordMatches) return { member: target, applied: "unchanged" };
  const applied = sessionMatches ? "unchanged" : await applyTeamMemberTools(target.sessionId, preset);
  if (recordMatches) return { member: target, applied };
  try {
    const member = await updateTeamMemberWithPrompt(teamId, memberId, { tools: preset });
    return { member, applied };
  } catch (error) {
    if (applied !== "unchanged") await restoreTeamMemberToolNames(target.sessionId, previous);
    throw error;
  }
}

/**
 * 输入栏（`/api/agent/[id]` 的 set_tools）改了成员会话的工具后同步团队记录：
 * 侧栏、`team_list` 和编辑表单都以团队记录为准，不同步就会一直显示旧档位。
 * Chat only（空名单）不写进记录——团队侧不提供这一档，它会让成员会话不加载扩展。
 */
export async function syncTeamMemberToolsFromSession(sessionId: string): Promise<void> {
  const membership = findMembershipBySession(sessionId);
  if (!membership) return;
  const state = await readTeamMemberToolsState(sessionId);
  if (!isTeamMemberToolPreset(state)) return;
  if (memberToolPreset(membership.member) === state) return;
  try {
    await updateTeamMember(membership.team.id, membership.member.id, { tools: state });
  } catch (error) {
    console.warn(`[pi-web] 同步成员工具档位失败 (${sessionId}):`, error instanceof Error ? error.message : error);
  }
}

export interface PauseTeamMemberResult {
  member: TeamMember;
  aborted: boolean;
  alreadyPaused: boolean;
}

class TeamMemberPausedDuringWakeError extends Error {
  readonly member: TeamMember;

  constructor(member: TeamMember) {
    super(`成员 ${member.name} 在投递前已被暂停`);
    this.name = "TeamMemberPausedDuringWakeError";
    this.member = member;
  }
}

/**
 * 在 wakeSession 真正投递前的临界区重新核对成员状态，拦住在等待初始化期间发生的三种变化：
 * 团队解散 / 成员被移出、成员被暂停、成员会话被换掉（清空上下文）。
 * 会话换掉时必须报错而不是投递：消息是按旧会话 ID 捕获的，投进去等于写进一份已被弃用的对话。
 */
function assertTeamMemberActiveBeforeDeliver(teamId: string, memberId: string, expectedSessionId?: string): void {
  const latestTeam = getTeam(teamId);
  if (!latestTeam) throw new Error(`团队 ${teamId} 已解散，取消投递`);
  const latestMember = latestTeam.members.find((member) => member.id === memberId);
  if (!latestMember) throw new Error(`成员 ${memberId} 已不在团队中，取消投递`);
  if (latestMember.paused) throw new TeamMemberPausedDuringWakeError(latestMember);
  if (expectedSessionId !== undefined && latestMember.sessionId !== expectedSessionId) {
    throw new Error(`成员 ${latestMember.name} 的上下文已被清空（换成了新会话），这条消息没有投递，请重新发送`);
  }
}

/** 暂停成员：先落盘 paused 标记拦截后续唤醒，若当前正在运行则以 keepQueue 模式 abort，避免丢弃尚未发送的用户排队消息。 */
export async function pauseTeamMember(
  teamId: string,
  memberId: string,
  options?: { reason?: string },
): Promise<PauseTeamMemberResult> {
  const team = getTeam(teamId);
  if (!team) throw new Error(`团队 ${teamId} 不存在`);
  const target = team.members.find((member) => member.id === memberId);
  if (!target) throw new Error(`成员 ${memberId} 不存在`);
  if (target.role === "leader") throw new Error("leader 不能被暂停");

  const alreadyPaused = Boolean(target.paused);
  const updated = await setTeamMemberPaused(teamId, memberId, true, { reason: options?.reason });
  let aborted = false;
  const live = getRpcSession(updated.sessionId);
  if (live?.isAlive() && live.isRunning()) {
    // 暂停不是前端点 Stop：没有调用方会把 abort 返回值放回输入框，必须保留排队消息。
    await live.send({ type: "abort", keepQueue: true });
    aborted = true;
  }
  return { member: updated, aborted, alreadyPaused };
}

export interface ResumeTeamMemberResult {
  member: TeamMember;
  wasPaused: boolean;
  woke: boolean;
}

/** 恢复成员：清除 paused 标记；禁止恢复 Leader 或自身，带 message 唤醒时同样累计消息链跳数。 */
export async function resumeTeamMember(
  teamId: string,
  memberId: string,
  options?: { message?: string; fromLeader?: TeamMember; currentHop?: number; currentPairHops?: TeamPairHopCounts },
): Promise<ResumeTeamMemberResult> {
  const team = getTeam(teamId);
  if (!team) throw new Error(`团队 ${teamId} 不存在`);
  const target = team.members.find((member) => member.id === memberId);
  if (!target) throw new Error(`成员 ${memberId} 不存在`);
  if (target.role === "leader") throw new Error("leader 不能被暂停或恢复");
  if (options?.fromLeader && target.id === options.fromLeader.id) {
    throw new Error("不能恢复或唤醒自己");
  }

  const wasPaused = Boolean(target.paused);
  const instruction = options?.message?.trim();
  if (instruction && !wasPaused) {
    throw new Error(`成员 ${target.name} 当前未处于暂停状态，请直接使用 team_send 发送消息。`);
  }

  let relay: { hop: number; pairHops: TeamPairHopCounts } | undefined;
  if (instruction) {
    const actorId = options?.fromLeader?.id ?? team.members.find((member) => member.role === "leader")?.id ?? "leader";
    const advanced = advanceRelayChain(options?.currentHop, options?.currentPairHops, actorId, target.id);
    relay = { hop: advanced.hop, pairHops: advanced.pairHops };
  }

  const updated = await setTeamMemberPaused(teamId, memberId, false);
  let woke = false;
  if (instruction && relay) {
    const leaderLabel = options?.fromLeader
      ? (options.fromLeader.title ? `${options.fromLeader.name}（${options.fromLeader.title}）` : options.fromLeader.name)
      : "Leader";
    await wakeSession({
      sessionId: updated.sessionId,
      cwd: updated.cwd,
      customType: TEAM_MESSAGE_TYPE,
      content: `[团队消息 · ${leaderLabel} 已恢复你的工作]\n${instruction}`,
      details: {
        teamId: team.id,
        ...(options?.fromLeader ? { fromMemberId: options.fromLeader.id, fromName: options.fromLeader.name } : {}),
        toMemberId: updated.id,
        toName: updated.name,
        kind: "member-resume",
        hop: relay.hop,
        pairHops: relay.pairHops,
      },
      delivery: "followUp",
      beforeDeliver: () => assertTeamMemberActiveBeforeDeliver(team.id, updated.id, updated.sessionId),
      onLateError: (error) => {
        console.warn(`[pi-web] 恢复成员后唤醒执行失败 (${updated.name}):`, error);
      },
    });
    woke = true;
  }
  return { member: updated, wasPaused, woke };
}

/** 当成员或看板试图唤醒已暂停成员时，告知 Leader 由其决定是否恢复或改派。 */
async function notifyLeaderAboutPausedTarget(options: {
  team: Team;
  target: TeamMember;
  actorId: string;
  actorLabel: string;
  summary: string;
  currentHop?: number;
  currentPairHops?: TeamPairHopCounts;
  kind: "paused-message-blocked" | "paused-reviewer-blocked";
  cardId?: string;
}): Promise<{ notified: boolean; error?: string }> {
  const leader = options.team.members.find((member) => member.role === "leader");
  if (!leader || leader.id === options.actorId) {
    return { notified: false };
  }
  const advanced = advanceRelayChain(options.currentHop, options.currentPairHops, options.actorId, leader.id);

  const reasonLine = options.target.pausedReason ? `暂停原因：${options.target.pausedReason}` : undefined;
  const lines = [
    `[团队暂停拦截通知] ${options.actorLabel} 尝试联系已暂停成员 ${options.target.name}（${options.target.title || "成员"}），消息未送达。`,
    ...(reasonLine ? [reasonLine] : []),
    options.summary,
    `请决定是否调用 team_member_resume 恢复 ${options.target.name}，或改派其他成员处理。`,
  ];
  try {
    await wakeSession({
      sessionId: leader.sessionId,
      cwd: leader.cwd,
      customType: TEAM_MESSAGE_TYPE,
      content: lines.join("\n"),
      details: {
        teamId: options.team.id,
        fromMemberId: options.actorId,
        toMemberId: leader.id,
        toName: leader.name,
        targetMemberId: options.target.id,
        targetName: options.target.name,
        ...(options.cardId ? { cardId: options.cardId } : {}),
        kind: options.kind,
        hop: advanced.hop,
        pairHops: advanced.pairHops,
      },
      delivery: "followUp",
      onLateError: (error) => {
        console.warn(`[pi-web] 通知 Leader 处理暂停拦截失败 (${options.target.name}):`, error);
      },
    });
    return { notified: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[pi-web] 无法通知 Leader 处理暂停拦截 (${options.target.name}):`, message);
    return { notified: false, error: message };
  }
}

/**
 * 消息链越过提醒阈值时通知 Leader 审核。
 * 阈值只提醒、不拦截，所以这里唯一职责是把「可能陷入死循环」的信号送到决策者手上：
 * Leader 自己是动作发起方时不通知（它已经看到工具返回），通知失败也不影响本次投递。
 */
async function notifyLeaderAboutRelayChain(options: {
  team: Team;
  actor: TeamMember;
  targetName: string;
  advanced: RelayAdvanceResult;
  summary: string;
  source: "message" | "review";
  cardId?: string;
}): Promise<TeamRelayNoticeResult> {
  if (options.advanced.notices.length === 0) return { notified: false };
  const latestTeam = getTeam(options.team.id) ?? options.team;
  const leader = latestTeam.members.find((member) => member.role === "leader");
  if (!leader || leader.id === options.actor.id) return { notified: false };

  const actorLabel = options.actor.title ? `${options.actor.name}（${options.actor.title}）` : options.actor.name;
  const lines: string[] = [];
  for (const notice of options.advanced.notices) {
    lines.push(notice.reason === "total"
      ? `[团队消息链提醒] 本条消息链已连续转发 ${notice.hop} 跳（提醒阈值 ${TEAM_RELAY_HOP_NOTICE}），可能已经陷入循环。`
      : `[团队消息链提醒] ${actorLabel} 与 ${options.targetName} 在本条消息链中已往返 ${notice.pairHop} 次（提醒阈值 ${TEAM_RELAY_PAIR_NOTICE}），可能在做无意义的互相确认。`);
  }
  lines.push("本条消息已照常送达，系统没有拦截，这个提醒只是让你知道可能需要介入。");
  lines.push(`最近一条消息摘要：${options.summary}`);
  lines.push("请用 board_list 核对该成员的真实进度：卡在循环就改派或叫停（team_send / team_member_pause），正常推进就忽略这条提醒。");

  try {
    await wakeSession({
      sessionId: leader.sessionId,
      cwd: leader.cwd,
      customType: TEAM_MESSAGE_TYPE,
      content: lines.join("\n"),
      details: {
        teamId: latestTeam.id,
        ...(options.cardId ? { cardId: options.cardId } : {}),
        fromMemberId: options.actor.id,
        fromName: options.actor.name,
        toMemberId: leader.id,
        toName: leader.name,
        kind: "relay-chain-notice",
        source: options.source,
        notices: options.advanced.notices,
        // 提醒不算一次转发，但把链条状态带给 Leader：它接下来的团队消息仍属同一条链。
        hop: options.advanced.hop,
        pairHops: options.advanced.pairHops,
      },
      delivery: "followUp",
      onLateError: (error) => {
        console.warn(`[pi-web] 消息链提醒投递失败 (${options.actor.name} -> ${options.targetName}):`, error);
      },
    });
    return { notified: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[pi-web] 无法提醒 Leader 审核消息链 (${options.actor.name} -> ${options.targetName}):`, message);
    return { notified: false, error: message };
  }
}

async function rejectPausedTeamMessage(input: SendTeamMessageInput, target: TeamMember, body: string): Promise<never> {
  const reasonSuffix = target.pausedReason ? `（原因：${target.pausedReason}）` : "";
  if (input.from.role === "leader") {
    throw new Error(`成员 ${target.name} 当前处于已暂停状态${reasonSuffix}，消息未发送。如需继续请先调用 team_member_resume 恢复该成员。`);
  }
  const fromLabel = input.from.title ? `${input.from.name}（${input.from.title}）` : input.from.name;
  const preview = body.length > 240 ? `${body.slice(0, 240)}…` : body;
  const latestTeam = getTeam(input.team.id) ?? input.team;
  const notified = await notifyLeaderAboutPausedTarget({
    team: latestTeam,
    target,
    actorId: input.from.id,
    actorLabel: fromLabel,
    summary: `原消息摘要：${preview}`,
    currentHop: input.currentHop,
    currentPairHops: input.currentPairHops,
    kind: "paused-message-blocked",
  });
  const leaderSuffix = notified.notified
    ? "系统已通知 Leader 由其决定是否恢复或改派。"
    : (notified.error ? `（未能自动通知 Leader：${notified.error}）` : "请联系 Leader 决定是否恢复或改派。");
  throw new Error(`成员 ${target.name} 当前已被 Leader 暂停${reasonSuffix}，消息未送达。${leaderSuffix}`);
}

/** 发送团队消息：走 session-wake 唤醒目标成员会话；目标已暂停或在等待初始化期间被暂停时拒绝投递并告知 Leader。 */
export async function sendTeamMessage(
  input: SendTeamMessageInput,
): Promise<{ to: TeamMember; hop: number; pairHops: TeamPairHopCounts; relayNotice?: TeamRelayNoticeResult }> {
  const body = input.message.trim();
  if (!body) throw new Error("消息内容不能为空");
  const target = resolveMember(input.team, input.toNameOrId);
  if (!target) throw new Error(`团队里找不到成员 "${input.toNameOrId}"`);
  if (target.id === input.from.id) throw new Error("不能给自己发团队消息");

  if (target.paused) {
    await rejectPausedTeamMessage(input, target, body);
  }

  const advanced = advanceRelayChain(input.currentHop, input.currentPairHops, input.from.id, target.id);
  const fromLabel = input.from.title ? `${input.from.name}（${input.from.title}）` : input.from.name;
  const content = `[团队消息 · 来自 ${fromLabel}]\n${body}`;
  try {
    await wakeSession({
      sessionId: target.sessionId,
      cwd: target.cwd,
      customType: TEAM_MESSAGE_TYPE,
      content,
      details: {
        teamId: input.team.id,
        fromMemberId: input.from.id,
        fromName: input.from.name,
        toMemberId: target.id,
        toName: target.name,
        hop: advanced.hop,
        pairHops: advanced.pairHops,
      },
      delivery: input.delivery ?? "followUp",
      beforeDeliver: () => assertTeamMemberActiveBeforeDeliver(input.team.id, target.id, target.sessionId),
      onLateError: (error) => {
        console.warn(`[pi-web] 团队消息后续执行失败 (${input.from.name} -> ${target.name}):`, error);
      },
    });
  } catch (error) {
    if (error instanceof TeamMemberPausedDuringWakeError) {
      await rejectPausedTeamMessage(input, error.member, body);
    }
    throw error;
  }
  const relayNotice = advanced.notices.length > 0
    ? await notifyLeaderAboutRelayChain({
        team: input.team,
        actor: input.from,
        targetName: target.name,
        advanced,
        summary: body.length > 240 ? `${body.slice(0, 240)}…` : body,
        source: "message",
      })
    : undefined;
  return { to: target, hop: advanced.hop, pairHops: advanced.pairHops, relayNotice };
}

async function handlePausedReviewerNotification(options: {
  team: Team;
  card: TeamCard;
  actorName: string;
  actorId?: string;
  note?: string;
  currentHop?: number;
  currentPairHops?: TeamPairHopCounts;
}, reviewer: TeamMember): Promise<{ notified: false; reviewerName: string; error: string }> {
  const latestTeam = getTeam(options.team.id) ?? options.team;
  const actor = options.actorId ? latestTeam.members.find((member) => member.id === options.actorId) : undefined;
  if (actor?.role === "leader") {
    return {
      notified: false,
      reviewerName: reviewer.name,
      error: "审核人已暂停，未自动通知，请先恢复或改派审核人",
    };
  }
  const leaderNotified = await notifyLeaderAboutPausedTarget({
    team: latestTeam,
    target: reviewer,
    actorId: options.actorId ?? "user",
    actorLabel: options.actorName,
    summary: `卡片 [${options.card.id}]「${options.card.title}」已移至待审核${options.note ? `（说明：${options.note}）` : ""}，但审核人 ${reviewer.name} 当前已暂停。`,
    currentHop: options.currentHop,
    currentPairHops: options.currentPairHops,
    kind: "paused-reviewer-blocked",
    cardId: options.card.id,
  });
  return {
    notified: false,
    reviewerName: reviewer.name,
    error: leaderNotified.notified
      ? "审核人已暂停，未自动通知（已告知 Leader 决定）"
      : `审核人已暂停，未自动通知${leaderNotified.error ? `（${leaderNotified.error}）` : ""}`,
  };
}

/** 当卡片流转到 review 且指定了审核人时，自动发一条团队消息通知审核人；审核人已暂停或在投递前被暂停时改通知 Leader。 */
export async function notifyCardReviewer(options: {
  team: Team;
  card: TeamCard;
  actorName: string;
  actorId?: string;
  note?: string;
  currentHop?: number;
  currentPairHops?: TeamPairHopCounts;
}): Promise<{ notified: boolean; reviewerName?: string; error?: string; relayNotice?: TeamRelayNoticeResult }> {
  if (options.card.status !== "review" || !options.card.reviewerId) {
    return { notified: false };
  }
  if (options.actorId && options.card.reviewerId === options.actorId) {
    return { notified: false };
  }
  const reviewer = options.team.members.find((member) => member.id === options.card.reviewerId);
  if (!reviewer) return { notified: false };

  if (reviewer.paused) {
    return handlePausedReviewerNotification(options, reviewer);
  }

  const actorId = options.actorId ?? "user";
  const latestTeam = getTeam(options.team.id) ?? options.team;
  const actor = options.actorId ? latestTeam.members.find((member) => member.id === options.actorId) : undefined;
  const advanced = advanceRelayChain(options.currentHop, options.currentPairHops, actorId, reviewer.id);
  const assignee = options.card.assigneeId
    ? options.team.members.find((member) => member.id === options.card.assigneeId)?.name
    : undefined;
  const lines = [
    `[看板待审核通知] 卡片 [${options.card.id}]「${options.card.title}」已由 ${options.actorName} 移至待审核。`,
    ...(assignee ? [`负责人：${assignee}`] : []),
    ...(options.card.description ? [`描述：${options.card.description}`] : []),
    ...(options.note ? [`说明：${options.note}`] : []),
    `请审核后使用 board_update 更新该卡片状态（done / doing / blocked）并写明审核结论。`,
  ];
  try {
    await wakeSession({
      sessionId: reviewer.sessionId,
      cwd: reviewer.cwd,
      customType: TEAM_MESSAGE_TYPE,
      content: lines.join("\n"),
      details: {
        teamId: options.team.id,
        cardId: options.card.id,
        fromName: options.actorName,
        toMemberId: reviewer.id,
        toName: reviewer.name,
        kind: "review-request",
        hop: advanced.hop,
        pairHops: advanced.pairHops,
      },
      delivery: "followUp",
      beforeDeliver: () => assertTeamMemberActiveBeforeDeliver(options.team.id, reviewer.id, reviewer.sessionId),
      onLateError: (error) => {
        console.warn(`[pi-web] 审核通知执行失败 (${options.card.id} -> ${reviewer.name}):`, error);
      },
    });
    const relayNotice = advanced.notices.length > 0 && actor
      ? await notifyLeaderAboutRelayChain({
          team: latestTeam,
          actor,
          targetName: reviewer.name,
          advanced,
          summary: `卡片 [${options.card.id}]「${options.card.title}」已进入待审核${options.note ? `（说明：${options.note}）` : ""}`,
          source: "review",
          cardId: options.card.id,
        })
      : undefined;
    return { notified: true, reviewerName: reviewer.name, relayNotice };
  } catch (error) {
    if (error instanceof TeamMemberPausedDuringWakeError) {
      return handlePausedReviewerNotification(options, error.member);
    }
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[pi-web] 无法通知审核人 ${reviewer.name}:`, message);
    return { notified: false, reviewerName: reviewer.name, error: message };
  }
}

export type TeamMemberRuntimeStatus = "running" | "idle" | "paused";

/** 结合运行中会话集合与暂停标记，格式化成员当前状态，供 team_list 与看板使用。 */
export function getMemberRuntimeStatus(sessionId: string, paused?: boolean): TeamMemberRuntimeStatus {
  if (paused) return "paused";
  return getRunningRpcSessionIds().includes(sessionId) ? "running" : "idle";
}
