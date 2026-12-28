import {
  AW_JSON_SCHEMA_VERSION,
  dispatchJson,
  isoFromSeconds,
  projectJson,
  taskSummaryJson,
  warmupJson,
} from './json';
import { deriveAgentPhase } from './phase';
import { agentRuntimeId, taskSubRuntime } from './runtimes';
import {
  AgentDispatch,
  AgentRecord,
  AgentWarmup,
  ProjectRecord,
  RepoRole,
  StateData,
  TaskRecord,
} from './types';
import { getWorktreeState, WorktreeState } from './worktree';

export interface TaskWorktreeRow {
  repoId: string;
  role: RepoRole | '';
  runtime: string;
  baselineBranch: string;
  branch: string;
  worktreePath: string;
  legacy: boolean;
  cleaned: boolean;
  mergedAt: string;
  mergeCommit: string;
  pushedAt: string;
  state: WorktreeState;
}

export interface TaskWorktreeSummary {
  total: number;
  ready: number;
  dirty: number;
  missing: number;
  cleaned: number;
  legacy: boolean;
}

export interface TaskAgentRow {
  agentId: string;
  role: AgentRecord['role'];
  runtime: string;
  repoId: string;
  parentId: string | null;
  threadId: string;
  sessionUuid: string;
  tty: string;
  bound: boolean;
  alive: boolean | null;
  cwd: string;
  branch: string;
  /** 新空白子 Agent 的预热状态；旧记录没有该字段。 */
  warmup?: AgentWarmup;
  /** 主 Agent 通过 task dispatch 下发的工作；没有该字段表示尚未下发。 */
  dispatch?: AgentDispatch;
}

function emptyState(): WorktreeState {
  return { exists: false, isGit: false, branch: '', dirty: false, changedFiles: [] };
}

/** 汇总某个版本在每个仓库上的 worktree 状态；旧任务（无 repoPlans）回退到仓库目录。 */
export function collectTaskWorktreeRows(
  project: ProjectRecord,
  task: TaskRecord,
): TaskWorktreeRow[] {
  const repoById = new Map(project.repos.map((repo) => [repo.id, repo]));
  const planByRepoId = new Map((task.repoPlans ?? []).map((plan) => [plan.repoId, plan]));
  const legacy = !task.repoPlans || task.repoPlans.length === 0;

  return task.repos.map((repoId) => {
    const repo = repoById.get(repoId);
    if (legacy) {
      const worktreePath = repo?.path ?? '';
      return {
        repoId,
        role: repo?.role ?? '',
        runtime: taskSubRuntime(task),
        baselineBranch: '',
        branch: '',
        worktreePath,
        legacy: true,
        cleaned: false,
        mergedAt: '',
        mergeCommit: '',
        pushedAt: '',
        state: worktreePath ? getWorktreeState(worktreePath) : emptyState(),
      };
    }
    const plan = planByRepoId.get(repoId);
    const worktreePath = plan?.worktreePath ?? '';
    const cleaned = Boolean(plan?.cleanedAt);
    return {
      repoId,
      role: repo?.role ?? '',
      runtime: plan?.runtime ?? taskSubRuntime(task),
      baselineBranch: plan?.baselineBranch ?? '',
      branch: plan?.branch ?? '',
      worktreePath,
      legacy: false,
      cleaned,
      mergedAt: plan?.mergedAt ?? '',
      mergeCommit: plan?.mergeCommit ?? '',
      pushedAt: plan?.pushedAt ?? '',
      state: worktreePath && !cleaned ? getWorktreeState(worktreePath) : emptyState(),
    };
  });
}

export function summarizeTaskWorktrees(rows: TaskWorktreeRow[]): TaskWorktreeSummary {
  let ready = 0;
  let dirty = 0;
  let missing = 0;
  let cleaned = 0;
  for (const row of rows) {
    if (row.cleaned) {
      cleaned += 1;
      continue;
    }
    if (!row.state.exists) {
      missing += 1;
      continue;
    }
    if (row.state.dirty) dirty += 1;
    else ready += 1;
  }
  return {
    total: rows.length,
    ready,
    dirty,
    missing,
    cleaned,
    legacy: rows.some((row) => row.legacy),
  };
}

/** 汇总某个版本在 registry 里登记的 Agent 及其 bind / 存活情况。 */
export function collectTaskAgentRows(
  project: ProjectRecord,
  task: TaskRecord,
  agents: AgentRecord[],
  liveUuids: Set<string> | null,
): TaskAgentRow[] {
  return agents
    .filter((agent) => agent.project === project.id && agent.version === task.version)
    .sort((a, b) => a.agentId.localeCompare(b.agentId))
    .map((agent) => ({
      agentId: agent.agentId,
      role: agent.role,
      runtime: agentRuntimeId(agent),
      repoId: agent.repoId,
      parentId: agent.parentId ?? null,
      threadId: agent.threadId,
      sessionUuid: agent.sessionUuid,
      tty: agent.tty,
      bound: Boolean(agent.threadId),
      alive: !agent.sessionUuid ? false : liveUuids ? liveUuids.has(agent.sessionUuid) : null,
      cwd: agent.cwd,
      branch: agent.branch,
      ...(agent.warmup ? { warmup: agent.warmup } : {}),
      ...(agent.dispatch ? { dispatch: agent.dispatch } : {}),
    }));
}

/** Agent 对外的稳定状态枚举：优先反映存活/补绑，其次才是 watchdog 的 lastState。 */
export function agentStatusState(
  agent: Pick<TaskAgentRow, 'alive' | 'bound'>,
  lastState?: string,
): string {
  if (agent.alive === false) return 'session_gone';
  if (!agent.bound) return 'awaiting_input';
  return lastState || 'unknown';
}

export function worktreeJson(row: TaskWorktreeRow) {
  return {
    repoId: row.repoId,
    role: row.role || null,
    runtime: row.runtime || null,
    baselineBranch: row.baselineBranch || null,
    branch: row.branch || null,
    worktreePath: row.worktreePath || null,
    legacy: row.legacy,
    cleaned: row.cleaned,
    mergedAt: row.mergedAt || null,
    mergeCommit: row.mergeCommit || null,
    pushedAt: row.pushedAt || null,
    exists: row.state.exists,
    isGit: row.state.isGit,
    currentBranch: row.state.branch || null,
    dirty: row.state.dirty,
    changedFiles: [...row.state.changedFiles],
  };
}

export function agentJson(
  row: TaskAgentRow,
  state: StateData,
  options: { watchdogLoaded?: boolean } = {},
) {
  const st = state.agents[row.agentId] ?? {};
  const stateLabel = agentStatusState(row, st.lastState);
  return {
    agentId: row.agentId,
    runtime: row.runtime,
    role: row.role,
    repoId: row.repoId || null,
    parentId: row.parentId,
    cwd: row.cwd || null,
    branch: row.branch || null,
    threadId: row.threadId || null,
    sessionUuid: row.sessionUuid || null,
    tty: row.tty || null,
    bound: row.bound,
    alive: row.alive,
    state: stateLabel,
    phase: deriveAgentPhase({
      warmup: row.warmup,
      dispatch: row.dispatch,
      state: stateLabel,
      watchdogLoaded: options.watchdogLoaded,
    }),
    warmup: warmupJson(row.warmup),
    dispatch: dispatchJson(row.dispatch),
    lastCheckAt: isoFromSeconds(st.lastCheckAt),
  };
}

export interface StatusJsonInput {
  workspace: string;
  scope: 'overview' | 'project' | 'task';
  target: string | null;
  autoBound: string[];
  projects: ProjectRecord[];
  agents: AgentRecord[];
  state: StateData;
  live: Set<string> | null;
  /** watchdog 是否已加载（影响 aborted_429 的 phase 判定）；缺省按已加载。 */
  watchdogLoaded?: boolean;
}

/** `cli aw status --json` 的统一输出：三种视图都带 projects，scope 标明请求范围。 */
export function buildStatusJson(input: StatusJsonInput) {
  return {
    schemaVersion: AW_JSON_SCHEMA_VERSION,
    scope: input.scope,
    target: input.target,
    workspace: input.workspace,
    autoBound: input.autoBound,
    watchdogLoaded: input.watchdogLoaded !== false,
    projects: input.projects.map((project) => {
      const base = projectJson(input.workspace, project);
      return {
        ...base,
        tasks: project.tasks.map((task) => {
          const worktrees = collectTaskWorktreeRows(project, task);
          const agents = collectTaskAgentRows(project, task, input.agents, input.live);
          return {
            ...taskSummaryJson(task),
            worktreeSummary: summarizeTaskWorktrees(worktrees),
            worktrees: worktrees.map(worktreeJson),
            agents: agents.map((agent) =>
              agentJson(agent, input.state, { watchdogLoaded: input.watchdogLoaded }),
            ),
          };
        }),
      };
    }),
  };
}
