import { AgentRecord, ProjectRecord, RepoRole, TaskRecord } from './types';
import { getWorktreeState, WorktreeState } from './worktree';

export interface TaskWorktreeRow {
  repoId: string;
  role: RepoRole | '';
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
  repoId: string;
  threadId: string;
  sessionUuid: string;
  bound: boolean;
  alive: boolean | null;
  cwd: string;
  branch: string;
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
      repoId: agent.repoId,
      threadId: agent.threadId,
      sessionUuid: agent.sessionUuid,
      bound: Boolean(agent.threadId),
      alive: !agent.sessionUuid ? false : liveUuids ? liveUuids.has(agent.sessionUuid) : null,
      cwd: agent.cwd,
      branch: agent.branch,
    }));
}
