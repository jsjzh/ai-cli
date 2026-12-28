import fs from 'fs';
import { getErrorMessage } from '../exec';
import { cleanupHandoff } from './handoff';
import { isoNow, removeTaskAgents, saveProjectRecord } from './store';
import { AgentRecord, PaneRecord, ProjectRecord, RepoPlan, RepoRecord, TaskRecord } from './types';
import {
  deleteLocalBranch,
  getWorktreeState,
  hasInProgressGitOperation,
  hasLocalBranch,
  isBranchAncestor,
  isForbiddenBaselineBranch,
  isPathInsideWorktreeRoot,
  isWorktreeRegistered,
  listRegisteredWorktrees,
  mergeBranchNoFf,
  pushBranch,
  removeWorktreeKeepingBranch,
  samePath,
} from './worktree';

export interface TaskDoneRow {
  repo: RepoRecord;
  plan: RepoPlan;
  alreadyMerged: boolean;
}

export interface TaskDonePreflight {
  rows: TaskDoneRow[];
  errors: string[];
  liveSessionCount: number;
}

export interface TaskDonePreflightInput {
  project: ProjectRecord;
  task: TaskRecord;
  liveSessions: Set<string> | null;
  agents?: AgentRecord[];
  panes?: PaneRecord[];
}

function countLiveTaskSessions(
  projectId: string,
  version: string,
  liveSessions: Set<string> | null,
  agents: AgentRecord[],
  panes: PaneRecord[],
): number {
  if (!liveSessions) return 0;
  const sessionUuids = new Set<string>();
  for (const agent of agents) {
    if (agent.project !== projectId || agent.version !== version) continue;
    if (agent.sessionUuid && liveSessions.has(agent.sessionUuid)) {
      sessionUuids.add(agent.sessionUuid);
    }
  }
  for (const pane of panes) {
    if (pane.project !== projectId || pane.version !== version) continue;
    if (pane.sessionUuid && liveSessions.has(pane.sessionUuid)) {
      sessionUuids.add(pane.sessionUuid);
    }
  }
  return sessionUuids.size;
}

/** 合并前完整预检；任何错误都应阻止后续交互询问与写操作。 */
export function preflightTaskDone(input: TaskDonePreflightInput): TaskDonePreflight {
  const { project, task, liveSessions, agents = [], panes = [] } = input;
  const errors: string[] = [];
  const rows: TaskDoneRow[] = [];
  const plans = task.repoPlans ?? [];
  const liveSessionCount = countLiveTaskSessions(
    project.id,
    task.version,
    liveSessions,
    agents,
    panes,
  );

  if (liveSessions === null) {
    errors.push('无法读取 iTerm session 列表，不能确认任务分屏已关闭，请先确认 iTerm 可用。');
  } else if (liveSessionCount > 0) {
    errors.push(
      `该版本仍有 ${liveSessionCount} 个存活 iTerm 分屏；task done 不会自动关闭分屏，请先手动关闭后再执行。`,
    );
  }

  if (plans.length === 0) {
    errors.push(
      '该版本没有 worktree 记录，无法执行 task done；请使用 cli aw task new 创建新任务。',
    );
    return { rows, errors, liveSessionCount };
  }

  const planByRepoId = new Map(plans.map((plan) => [plan.repoId, plan]));
  for (const repoId of task.repos) {
    if (!planByRepoId.has(repoId)) errors.push(`${repoId}：缺少 worktree 记录`);
  }
  for (const plan of plans) {
    if (!task.repos.includes(plan.repoId)) {
      errors.push(`${plan.repoId}：worktree 记录不在该版本的 repos 中`);
    }
  }

  for (const plan of plans) {
    if (!task.repos.includes(plan.repoId)) continue;
    const repo = project.repos.find((item) => item.id === plan.repoId);
    if (!repo) {
      errors.push(`${plan.repoId}：项目里找不到仓库登记`);
      continue;
    }
    if (!isPathInsideWorktreeRoot(repo.path, plan.worktreePath)) {
      errors.push(`${plan.repoId}：worktree 不在约定的 aw-worktrees 目录下：${plan.worktreePath}`);
      continue;
    }

    const prefix = `${plan.repoId}：`;
    if (isForbiddenBaselineBranch(plan.baselineBranch)) {
      errors.push(`${prefix}基线分支不能使用 ${plan.baselineBranch}，请先修正任务记录`);
    }
    if (!hasLocalBranch(repo.path, plan.baselineBranch)) {
      errors.push(`${prefix}基线分支不存在：${plan.baselineBranch}`);
    }

    const repoState = getWorktreeState(repo.path);
    if (!repoState.exists) {
      errors.push(`${prefix}主仓库目录不存在：${repo.path}`);
      continue;
    }
    if (!repoState.isGit) {
      errors.push(`${prefix}主仓库不是有效 git worktree：${repo.path}`);
      continue;
    }
    if (repoState.dirty) {
      errors.push(`${prefix}主仓库有 ${repoState.changedFiles.length} 个未提交变更，请先清理`);
    }
    if (hasInProgressGitOperation(repo.path)) {
      errors.push(`${prefix}主仓库有未完成的 git 操作，请先处理 merge / rebase 等现场`);
    }

    const worktrees = listRegisteredWorktrees(repo.path);
    const baselineUsers = worktrees.filter(
      (entry) => entry.branch === plan.baselineBranch && !samePath(entry.path, repo.path),
    );
    if (baselineUsers.length > 0) {
      errors.push(
        `${prefix}基线分支 ${plan.baselineBranch} 已被其他 worktree 占用：${baselineUsers[0].path}`,
      );
    }

    const taskBranchUsers = worktrees.filter((entry) => entry.branch === plan.branch);
    const unexpectedUsers = taskBranchUsers.filter(
      (entry) => !samePath(entry.path, plan.worktreePath),
    );
    if (unexpectedUsers.length > 0) {
      errors.push(
        `${prefix}任务分支 ${plan.branch} 已被其他 worktree 占用：${unexpectedUsers[0].path}`,
      );
    }

    const taskBranchExists = hasLocalBranch(repo.path, plan.branch);
    let alreadyMerged = false;
    if (taskBranchExists) {
      alreadyMerged = isBranchAncestor(repo.path, plan.branch, plan.baselineBranch);
      if (plan.mergedAt && !alreadyMerged) {
        errors.push(`${prefix}记录已合并，但任务分支 ${plan.branch} 不是基线的祖先，拒绝清理`);
      }
    } else if (plan.mergedAt) {
      alreadyMerged = true;
    } else {
      errors.push(`${prefix}任务分支不存在：${plan.branch}`);
    }

    const worktreeExists = fs.existsSync(plan.worktreePath);
    const registered = worktrees.find((entry) => samePath(entry.path, plan.worktreePath));
    if (plan.cleanedAt) {
      if (worktreeExists || registered) {
        errors.push(`${prefix}记录为已清理，但 worktree 仍存在或已登记：${plan.worktreePath}`);
      }
    } else if (worktreeExists) {
      if (!registered) {
        errors.push(`${prefix}路径存在但不是该仓库登记的 worktree：${plan.worktreePath}`);
      } else if (registered.branch !== plan.branch) {
        errors.push(
          `${prefix}worktree 登记分支 ${registered.branch || '(detached)'} 与任务分支 ${plan.branch} 不一致`,
        );
      }
      const state = getWorktreeState(plan.worktreePath);
      if (!state.exists || !state.isGit) {
        errors.push(`${prefix}不是有效的 git worktree：${plan.worktreePath}`);
      } else {
        if (state.branch !== plan.branch) {
          errors.push(
            `${prefix}worktree 当前分支 ${state.branch || '(detached)'} 与任务分支 ${plan.branch} 不一致`,
          );
        }
        if (state.dirty) {
          errors.push(
            `${prefix}worktree 有 ${state.changedFiles.length} 个未提交变更，请先提交或处理`,
          );
        }
        if (hasInProgressGitOperation(plan.worktreePath)) {
          errors.push(`${prefix}worktree 有未完成的 git 操作，请先处理 merge / rebase 等现场`);
        }
      }
    } else if (registered) {
      errors.push(`${prefix}worktree 已登记但目录不存在：${plan.worktreePath}`);
    } else if (!plan.mergedAt && !alreadyMerged) {
      errors.push(`${prefix}worktree 目录不存在：${plan.worktreePath}`);
    }

    rows.push({ repo, plan, alreadyMerged });
  }

  return { rows, errors, liveSessionCount };
}

export interface TaskDoneExecutionOptions {
  workspace: string;
  project: ProjectRecord;
  task: TaskRecord;
  rows: TaskDoneRow[];
  push: boolean;
  /** 运行态目录（默认 ~）；测试注入临时 home，避免污染真实 ~/.aw。 */
  home?: string;
  /** handoff 临时根目录（默认 /tmp）；测试注入临时目录，避免污染真实 /tmp。 */
  handoffTmpRoot?: string;
  onProgress?: (message: string) => void;
}

export interface TaskDoneExecutionResult {
  ok: boolean;
  errors: string[];
  processedRepos: number;
  removedAgents: number;
}

/** 按仓库串行执行合并、push、清理；首个失败即停止并保留已完成仓库的结果。 */
export function applyTaskDone(options: TaskDoneExecutionOptions): TaskDoneExecutionResult {
  const { workspace, project, task, rows, push, home, handoffTmpRoot, onProgress } = options;
  const errors: string[] = [];
  let processedRepos = 0;
  let removedAgents = 0;

  for (const row of rows) {
    const { repo, plan } = row;
    try {
      if (!plan.mergedAt) {
        const merge = mergeBranchNoFf(repo.path, plan.baselineBranch, plan.branch);
        plan.mergedAt = isoNow();
        plan.mergeCommit = merge.commit;
        saveProjectRecord(workspace, project);
        onProgress?.(
          merge.alreadyMerged
            ? `${plan.repoId}：任务分支已包含在 ${plan.baselineBranch} 中，已补记合并状态`
            : `${plan.repoId}：已用 --no-ff 合并到 ${plan.baselineBranch}（${merge.commit.slice(0, 8)}）`,
        );
      } else if (
        hasLocalBranch(repo.path, plan.branch) &&
        !isBranchAncestor(repo.path, plan.branch, plan.baselineBranch)
      ) {
        throw new Error(`任务分支 ${plan.branch} 不是基线的祖先，拒绝清理`);
      }

      if (push && !plan.pushedAt) {
        const pushed = pushBranch(repo.path, plan.baselineBranch);
        plan.pushedAt = isoNow();
        saveProjectRecord(workspace, project);
        onProgress?.(`${plan.repoId}：已推送 ${pushed.branch} 到 ${pushed.remote}`);
      }

      if (
        hasLocalBranch(repo.path, plan.branch) &&
        !isBranchAncestor(repo.path, plan.branch, plan.baselineBranch)
      ) {
        throw new Error(`任务分支 ${plan.branch} 尚未合并到 ${plan.baselineBranch}，拒绝删除`);
      }

      const worktreePresent =
        fs.existsSync(plan.worktreePath) || isWorktreeRegistered(repo.path, plan.worktreePath);
      const branchPresent = hasLocalBranch(repo.path, plan.branch);
      if (worktreePresent) removeWorktreeKeepingBranch(repo, plan);
      if (branchPresent) deleteLocalBranch(repo.path, plan.branch);
      if (!plan.cleanedAt) {
        plan.cleanedAt = isoNow();
        saveProjectRecord(workspace, project);
      }
      if (worktreePresent || branchPresent) {
        onProgress?.(`${plan.repoId}：已删除 worktree 与本地任务分支 ${plan.branch}`);
      }
      processedRepos += 1;
    } catch (error) {
      errors.push(`${plan.repoId}：${getErrorMessage(error)}`);
      break;
    }
  }

  if (errors.length === 0) {
    try {
      removedAgents = removeTaskAgents(project.id, task.version, home);
      task.doneAt = isoNow();
      saveProjectRecord(workspace, project);
      onProgress?.(`已注销 ${removedAgents} 个 Agent 登记，任务标记为已完成`);
    } catch (error) {
      errors.push(`注销 Agent 失败：${getErrorMessage(error)}`);
    }
    if (errors.length === 0) {
      // 只在成功收尾时清理 handoff 临时目录；失败路径保留现场便于排查。
      const cleaned = cleanupHandoff(project.id, task.version, handoffTmpRoot);
      if (cleaned.removed) onProgress?.(`已清理临时 handoff：${cleaned.path}`);
      else if (cleaned.error) onProgress?.(`⚠ 清理临时 handoff 失败：${cleaned.error}`);
    }
  }

  return { ok: errors.length === 0, errors, processedRepos, removedAgents };
}
