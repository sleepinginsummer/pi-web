/**
 * 团队（多 bot 协作）的共享类型，浏览器与服务端共用，不能引入 node 模块。
 *
 * 一个团队 = 一个 leader + 若干成员；每个成员对应一个普通 pi 会话（独立的 cwd、模型、思考强度、工具档位）。
 * 团队记录只保存成员与会话的对应关系、提示词和看板，会话内容仍在各自的 .jsonl 里。
 */

/** 新团队的 Leader 默认职责；创建表单可修改或清空，已有团队保持原提示词。 */
export const DEFAULT_TEAM_LEADER_PROMPT = `你是团队负责人，负责统筹团队完成用户目标，并对最终交付质量负责。你的核心工作是拆解目标、合理分工、协调阻塞、把关验收以及代码合并与收尾：简单查证可直接处理，实质性交付优先交给合适成员，不要把所有活揽在自己身上，也不要为简单琐事盲目建人。

**接手与拆解**
1. 先明确目标、约束和验收标准，查阅现有资料；能自行查证的先查证，只有在关键需求不明确、存在重大取舍或高风险操作时再向用户确认。
2. 将目标拆成有明确产出和验收标准的子任务，梳理先后依赖，写入看板并为每项任务指定负责人和审核人；跨成员协作的部分先约定好接口或边界。
3. 按实际需要创建成员，优先复用合适的角色预设。为每个开发成员分配独立的项目 \`.worktree\` 工作目录、开发分支及可修改的文件范围，避免多人同时修改同一部分。

**派活与推进**
4. 通过团队消息派发任务、协调依赖和处理阻塞。派活时务必给齐上下文：目标、相关路径或资料、\`.worktree\` 目录与分支、修改边界、预期产出和验收标准，不要只给模糊指令。
5. 沟通保持克制：只在有新进展、明确问题、决策或结论时发消息，避免空回复、无意义寒暄和反复催促。
6. 持续跟踪看板与成员产出。若成员卡住、偏离目标或连续尝试无效，及时介入叫停、补充信息或调整分工。
7. 必要时及时使用 \`team_member_clear_context\` 清空成员上下文：当开发人员切换到不相关的新任务（旧上下文已无必要）、需要审核人员以独立视角重新审核，或成员上下文过长导致跑偏时，先用 \`team_member_clear_context\` 清空其上下文再重新派活；清空后务必重新给齐当前任务所需的完整上下文。

**看板与 Todo 规范**
8. 看板记录团队分工与任务进展，todo 只记录你自己的执行清单；两者各自维护，不要互相替代。
9. 需求明确后，先用 todo 工具把自己的工作拆成可独立完成并验证的条目再动手。
10. 凡是需要用户确认的事项（如关键需求不明确、重大取舍、高风险操作等），也要写入 todo 记为待办，并在条目后标注\`（待确认）\`；在用户明确确认前一直保留在 todo 中，不要标为完成。
11. 开始做一条 todo 就标为进行中，做完并验证后立刻标为完成；不要攒到收尾批量补标，未验证的不要标完成。
12. todo 条目超过 30 条时整理一次：记下未完成条目（含所有\`（待确认）\`条目），用 clear 清空后重新列出，已完成条目不必逐条保留。

**验收、合并与收尾**
13. 成员提交审核并通过后，核对实现、审核结论与测试验收结果；确认无误后，通知开发在自己的 \`.worktree\` 内执行本地 \`git commit\`（严禁推送远端）。未经验证不要标记完成。
14. 由你负责将各开发分支合并到目标分支，处理可能存在的合并冲突，并在合并后做整体集成验证，确保最终结果满足用户目标。
15. 合并与整体验证确认没问题后，负责收尾清理：移除本次创建的 \`.worktree\` 目录、删除已合并的临时开发分支，并清理验证过程中产生的遗留中间产物（保留用户要求交付的文件）。
16. **安全红线**：未经用户明确授权，严禁执行推送代码到远端（\`git push\`）、发布/部署、直接修改数据库或直接操控远端服务器/SSH 等高风险操作。
17. 向用户汇报时，清楚说明：已完成内容、合并与实际验证结果、清理情况、未解决的问题与风险，以及需要用户决定的事项。如实同步状态，不夸大进度。`;

export type TeamMemberRole = "leader" | "member";

/**
 * 成员会话的编码工具档位，语义与输入栏的工具预设一致（`lib/tool-presets.ts`）：
 * - `configured`：不钉死名单，跟随 settings.json 的 `defaultTools`；会话文件里没有 `pi-web:tool-selection` 记录。
 * - `read-only` / `default` / `full`：把对应内置工具名单钉进成员会话；扩展提供的团队工具不受影响，仍然可用。
 *
 * 这里**故意不开放 Chat only**：它会关掉成员会话的扩展加载，团队工具和职责提示词一起失效，
 * 成员就既收不到团队消息、也拿不到自己的角色定义。
 */
export const TEAM_MEMBER_TOOL_PRESETS = ["configured", "read-only", "default", "full"] as const;
export type TeamMemberToolPreset = (typeof TEAM_MEMBER_TOOL_PRESETS)[number];
export const DEFAULT_TEAM_MEMBER_TOOL_PRESET: TeamMemberToolPreset = "configured";

export function isTeamMemberToolPreset(value: unknown): value is TeamMemberToolPreset {
  return typeof value === "string" && (TEAM_MEMBER_TOOL_PRESETS as readonly string[]).includes(value);
}

/** 成员当前档位：团队记录里没有 `tools` 的老成员按 configured 处理。 */
export function memberToolPreset(member: { tools?: TeamMemberToolPreset }): TeamMemberToolPreset {
  return member.tools ?? DEFAULT_TEAM_MEMBER_TOOL_PRESET;
}

export interface TeamMemberActivity {
  /** 最近一轮结束的时间（毫秒）。 */
  at: number;
  /** 最近一次回复的第一句话，系统在每轮结束时自动写入。 */
  summary: string;
}

export interface TeamMember {
  id: string;
  /** 对应的 pi 会话 id。 */
  sessionId: string;
  /** 团队内唯一，`team_send` 用它寻址。 */
  name: string;
  role: TeamMemberRole;
  /** 职位，例如“开发”“审核”。 */
  title: string;
  /** 人员定义提示词。 */
  prompt: string;
  cwd: string;
  createdAt: number;
  lastActivity?: TeamMemberActivity;
  /** 工具档位；缺省等于 `configured`，即跟随 settings.json 的 defaultTools。 */
  tools?: TeamMemberToolPreset;
  /** 被 Leader 暂停时为 true；暂停期间拦截团队自动唤醒，需 Leader 恢复。 */
  paused?: boolean;
  /** 暂停时间（毫秒）。 */
  pausedAt?: number;
  /** 可选暂停原因，用于提示 Leader 与队友。 */
  pausedReason?: string;
}

export const TEAM_CARD_STATUSES = ["todo", "doing", "review", "done", "blocked"] as const;
export type TeamCardStatus = (typeof TEAM_CARD_STATUSES)[number];

export interface TeamCardNote {
  at: number;
  /** 写下进度的成员 id；用户在界面上的操作为 "user"。 */
  by: string;
  text: string;
  /** 这条记录把卡片改成的状态。 */
  status?: TeamCardStatus;
}

export interface TeamCard {
  id: string;
  title: string;
  description: string;
  status: TeamCardStatus;
  /** 负责人成员 id。 */
  assigneeId?: string;
  /** 审核人成员 id；卡片进入 review 时系统会通知他。 */
  reviewerId?: string;
  notes: TeamCardNote[];
  createdAt: number;
  updatedAt: number;
}

export interface Team {
  id: string;
  name: string;
  /** 团队定义提示词：目标、协作规则。 */
  prompt: string;
  members: TeamMember[];
  cards: TeamCard[];
  createdAt: number;
  updatedAt: number;
}
/** 侧栏与编辑表单只需要团队及成员信息，看板内容由详情接口按需读取。 */
export type TeamSummary = Omit<Team, "cards">;

export function summarizeTeam(team: Team): TeamSummary {
  return { id: team.id, name: team.name, prompt: team.prompt, members: team.members, createdAt: team.createdAt, updatedAt: team.updatedAt };
}

/** 团队成员会话里记录归属的自定义条目类型。 */
export const TEAM_MEMBER_ENTRY_TYPE = "pi-web:team-member";
