import fs from 'fs';
import path from 'path';
import { getErrorMessage, run, RunResult } from '../exec';
import { RepoPlan, RepoRecord } from './types';

export const WORKTREE_DIR = 'aw-worktrees';

export interface RegisteredWorktree {
  path: string;
  branch: string;
}

export interface WorktreeState {
  exists: boolean;
  isGit: boolean;
  branch: string;
  dirty: boolean;
  changedFiles: string[];
}

export function taskBranchName(projectId: string, version: string): string {
  return `aw-version/${projectId}/${version}`;
}

export function worktreeRootForRepo(repoPath: string): string {
  return path.join(path.dirname(path.resolve(repoPath)), WORKTREE_DIR);
}

/** 固定目录布局：<仓库父目录>/aw-worktrees/<project>/<version>/<repoId>。 */
export function expectedWorktreePath(
  repoPath: string,
  projectId: string,
  version: string,
  repoId: string,
): string {
  return path.join(worktreeRootForRepo(repoPath), projectId, version, repoId);
}

export function canonicalPath(input: string): string {
  let current = path.resolve(input);
  const tail: string[] = [];
  while (true) {
    try {
      const real = fs.realpathSync(current);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(input);
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

export function samePath(a: string, b: string): boolean {
  return canonicalPath(a) === canonicalPath(b);
}

export function isPathInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function isPathInsideWorktreeRoot(repoPath: string, worktreePath: string): boolean {
  const root = path.resolve(worktreeRootForRepo(repoPath));
  const candidate = path.resolve(worktreePath);
  if (!isPathInside(root, candidate)) return false;
  const rootReal = canonicalPath(root);
  const candidateReal = canonicalPath(candidate);
  return isPathInside(rootReal, candidateReal);
}

function git(repoPath: string, args: string[], timeout = 10_000): RunResult {
  return run('git', ['-C', repoPath, ...args], { timeout });
}

function gitFailure(prefix: string, result: RunResult): Error {
  const detail = (result.stderr || result.stdout || `status=${result.status ?? 'unknown'}`).trim();
  return new Error(`${prefix}：${detail}`);
}

export function isGitRepository(repoPath: string): boolean {
  if (!fs.existsSync(repoPath) || !fs.statSync(repoPath).isDirectory()) return false;
  try {
    const result = git(repoPath, ['rev-parse', '--is-inside-work-tree'], 5000);
    return result.status === 0 && result.stdout.trim() === 'true';
  } catch {
    return false;
  }
}

export function getCurrentBranch(repoPath: string): string {
  try {
    const result = git(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'], 5000);
    if (result.status !== 0) return '';
    const branch = result.stdout.trim();
    return branch && branch !== 'HEAD' ? branch : '';
  } catch {
    return '';
  }
}

export function listLocalBranches(repoPath: string): string[] {
  try {
    const result = git(repoPath, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], 5000);
    if (result.status !== 0) return [];
    return result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function hasLocalBranch(repoPath: string, branch: string): boolean {
  return listLocalBranches(repoPath).includes(branch);
}

/** 推荐分支置顶，其余保持 git 的字典序。 */
export function orderedBranches(branches: string[], preferred: string): string[] {
  if (!preferred || !branches.includes(preferred)) return [...branches];
  return [preferred, ...branches.filter((branch) => branch !== preferred)];
}

export function branchPickerChoices(
  branches: string[],
  preferred: string,
  current = '',
): { name: string; value: string; short: string }[] {
  const effectivePreferred = branches.includes(preferred) ? preferred : current;
  return orderedBranches(branches, effectivePreferred).map((branch) => {
    const suffix = branch === preferred ? '（默认）' : branch === current ? '（当前）' : '';
    return { name: `${branch}${suffix}`, value: branch, short: branch };
  });
}

export function isForbiddenBaselineBranch(branch: string): boolean {
  return branch === 'main' || branch === 'master';
}

export function baselineBranchPickerChoices(
  branches: string[],
  preferred: string,
  current = '',
): { name: string; value: string; short: string }[] {
  return branchPickerChoices(
    branches.filter((branch) => !isForbiddenBaselineBranch(branch)),
    preferred,
    current,
  );
}

export function listRegisteredWorktrees(repoPath: string): RegisteredWorktree[] {
  try {
    const result = git(repoPath, ['worktree', 'list', '--porcelain'], 5000);
    if (result.status !== 0) return [];
    const entries: RegisteredWorktree[] = [];
    let current: RegisteredWorktree | null = null;
    const flush = (): void => {
      if (current) entries.push(current);
      current = null;
    };
    for (const rawLine of result.stdout.split(/\r?\n/)) {
      const line = rawLine.trimEnd();
      if (!line) {
        flush();
        continue;
      }
      if (line.startsWith('worktree ')) {
        flush();
        current = { path: line.slice('worktree '.length), branch: '' };
      } else if (current && line.startsWith('branch ')) {
        current.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
      }
    }
    flush();
    return entries;
  } catch {
    return [];
  }
}

export function isWorktreeRegistered(repoPath: string, worktreePath: string): boolean {
  return listRegisteredWorktrees(repoPath).some((entry) => samePath(entry.path, worktreePath));
}

export function getHeadCommit(repoPath: string): string {
  const result = git(repoPath, ['rev-parse', 'HEAD'], 5000);
  if (result.status !== 0) throw gitFailure('读取 HEAD 失败', result);
  return result.stdout.trim();
}

export function getBranchTip(repoPath: string, branch: string): string {
  const result = git(repoPath, ['rev-parse', `refs/heads/${branch}`], 5000);
  if (result.status !== 0) throw gitFailure(`读取分支 ${branch} 失败`, result);
  return result.stdout.trim();
}

export function isBranchAncestor(repoPath: string, ancestor: string, descendant: string): boolean {
  const result = git(repoPath, ['merge-base', '--is-ancestor', ancestor, descendant], 5000);
  return result.status === 0;
}

export function hasInProgressGitOperation(repoPath: string): boolean {
  const gitDirResult = git(repoPath, ['rev-parse', '--git-dir'], 5000);
  if (gitDirResult.status !== 0) return false;
  const rawGitDir = gitDirResult.stdout.trim();
  if (!rawGitDir) return false;
  const gitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(repoPath, rawGitDir);
  return [
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'rebase-merge',
    'rebase-apply',
    'BISECT_LOG',
  ].some((name) => fs.existsSync(path.join(gitDir, name)));
}

export interface BranchMergeResult {
  commit: string;
  alreadyMerged: boolean;
}

/** 将任务分支合入基线分支；冲突时 abort 并恢复主仓库原分支。 */
export function mergeBranchNoFf(
  repoPath: string,
  baselineBranch: string,
  taskBranch: string,
): BranchMergeResult {
  if (isBranchAncestor(repoPath, taskBranch, baselineBranch)) {
    return { commit: getBranchTip(repoPath, baselineBranch), alreadyMerged: true };
  }

  const originalBranch = getCurrentBranch(repoPath);
  const originalHead = originalBranch ? '' : getHeadCommit(repoPath);
  let switched = false;
  let result: BranchMergeResult | null = null;
  let primaryError: unknown = null;

  try {
    if (originalBranch !== baselineBranch) {
      const switchResult = git(repoPath, ['switch', baselineBranch], 15_000);
      if (switchResult.status !== 0) {
        throw gitFailure(`切换到基线分支 ${baselineBranch} 失败`, switchResult);
      }
      switched = true;
    }

    const mergeResult = git(repoPath, ['merge', '--no-ff', '--no-edit', taskBranch], 60_000);
    if (mergeResult.status !== 0) {
      if (hasInProgressGitOperation(repoPath)) {
        git(repoPath, ['merge', '--abort'], 30_000);
      }
      throw gitFailure(`合并 ${taskBranch} 到 ${baselineBranch} 失败`, mergeResult);
    }
    result = { commit: getHeadCommit(repoPath), alreadyMerged: false };
  } catch (error) {
    primaryError = error;
  }

  let restoreError: string | null = null;
  if (switched) {
    const restoreResult = originalBranch
      ? git(repoPath, ['switch', originalBranch], 15_000)
      : git(repoPath, ['checkout', '--detach', originalHead], 15_000);
    if (restoreResult.status !== 0) {
      restoreError = gitFailure('恢复主仓库原分支失败', restoreResult).message;
    }
  }

  if (primaryError) {
    const message = getErrorMessage(primaryError);
    throw new Error(restoreError ? `${message}；${restoreError}` : message, {
      cause: primaryError,
    });
  }
  if (restoreError) throw new Error(`合并已完成，但${restoreError}`);
  if (!result) throw new Error('合并流程未返回结果');
  return result;
}

export interface BranchPushResult {
  remote: string;
  branch: string;
}

function listRemotes(repoPath: string): string[] {
  const result = git(repoPath, ['remote'], 5000);
  if (result.status !== 0) return [];
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function resolvePushRemote(repoPath: string, branch: string): string {
  const remotes = listRemotes(repoPath);
  if (remotes.length === 0) throw new Error('仓库未配置 remote，无法 push');
  const configured = git(repoPath, ['config', '--get', `branch.${branch}.remote`], 5000);
  const preferred = configured.status === 0 ? configured.stdout.trim() : '';
  if (preferred && preferred !== '.' && remotes.includes(preferred)) return preferred;
  if (remotes.includes('origin')) return 'origin';
  if (remotes.length === 1) return remotes[0];
  throw new Error(`仓库有多个 remote（${remotes.join(', ')}），且基线分支未配置上游`);
}

export function pushBranch(repoPath: string, branch: string): BranchPushResult {
  const remote = resolvePushRemote(repoPath, branch);
  const result = git(
    repoPath,
    ['push', '--set-upstream', remote, `refs/heads/${branch}:refs/heads/${branch}`],
    120_000,
  );
  if (result.status !== 0) throw gitFailure(`推送分支 ${branch} 失败`, result);
  return { remote, branch };
}

export function deleteLocalBranch(repoPath: string, branch: string): boolean {
  if (!hasLocalBranch(repoPath, branch)) return false;
  const usedBy = listRegisteredWorktrees(repoPath).find((entry) => entry.branch === branch);
  if (usedBy) throw new Error(`分支 ${branch} 仍被 worktree 使用：${usedBy.path}`);
  const result = git(repoPath, ['branch', '-D', branch], 15_000);
  if (result.status !== 0) throw gitFailure(`删除任务分支 ${branch} 失败`, result);
  return true;
}

export function buildRepoPlan(
  repo: RepoRecord,
  projectId: string,
  version: string,
  baselineBranch: string,
  createdAt = new Date().toISOString(),
): RepoPlan {
  return {
    repoId: repo.id,
    baselineBranch,
    branch: taskBranchName(projectId, version),
    worktreePath: expectedWorktreePath(repo.path, projectId, version, repo.id),
    createdAt,
  };
}

export function validateWorktreePlan(
  repo: RepoRecord,
  projectId: string,
  version: string,
  baselineBranch: string,
): string[] {
  const errors: string[] = [];
  const repoPath = path.resolve(repo.path);
  if (!fs.existsSync(repoPath) || !fs.statSync(repoPath).isDirectory()) {
    return [`仓库目录不存在：${repoPath}`];
  }
  if (!isGitRepository(repoPath)) {
    return [`不是 git 仓库：${repoPath}`];
  }

  const branch = taskBranchName(projectId, version);
  const branches = listLocalBranches(repoPath);
  if (isForbiddenBaselineBranch(baselineBranch)) {
    errors.push(`基线分支不能使用 ${baselineBranch}，请选择 stable、develop 等集成分支`);
  }
  if (!branches.includes(baselineBranch)) {
    errors.push(`基线分支不存在：${baselineBranch}`);
  }

  const worktrees = listRegisteredWorktrees(repoPath);
  if (branches.includes(branch)) {
    errors.push(`任务分支已存在：${branch}`);
  } else if (worktrees.some((entry) => entry.branch === branch)) {
    errors.push(`任务分支已被 worktree 占用：${branch}`);
  }

  const worktreePath = expectedWorktreePath(repo.path, projectId, version, repo.id);
  if (
    fs.existsSync(worktreePath) ||
    worktrees.some((entry) => samePath(entry.path, worktreePath))
  ) {
    errors.push(`worktree 路径已存在或已登记：${worktreePath}`);
  }
  if (!isPathInsideWorktreeRoot(repo.path, worktreePath)) {
    errors.push(`worktree 路径不在约定的 aw-worktrees 目录下：${worktreePath}`);
  }
  return errors;
}

export function createWorktree(repo: RepoRecord, plan: RepoPlan): void {
  if (!isPathInsideWorktreeRoot(repo.path, plan.worktreePath)) {
    throw new Error(`拒绝在约定的 aw-worktrees 目录外创建 worktree：${plan.worktreePath}`);
  }
  fs.mkdirSync(path.dirname(plan.worktreePath), { recursive: true });
  const result = git(
    repo.path,
    ['worktree', 'add', '-b', plan.branch, plan.worktreePath, plan.baselineBranch],
    30_000,
  );
  if (result.status !== 0) {
    throw gitFailure(`为 ${repo.id} 创建 worktree 失败`, result);
  }
}

function removePathForRollback(repoPath: string, worktreePath: string): string | null {
  try {
    if (!isPathInsideWorktreeRoot(repoPath, worktreePath)) {
      return `拒绝回滚约定 aw-worktrees 目录外的路径：${worktreePath}`;
    }
    if (fs.existsSync(worktreePath)) {
      fs.rmSync(worktreePath, { recursive: true, force: true });
    }
    git(repoPath, ['worktree', 'prune'], 10_000);
    return null;
  } catch (error) {
    return getErrorMessage(error);
  }
}

export interface RollbackOptions {
  /** 判断是否删除本次可能新建的分支；默认删除。 */
  deleteBranch?: (plan: RepoPlan) => boolean;
}

export function rollbackWorktrees(
  repos: Map<string, RepoRecord>,
  plans: RepoPlan[],
  options: RollbackOptions = {},
): string[] {
  const errors: string[] = [];
  for (const plan of [...plans].reverse()) {
    const repo = repos.get(plan.repoId);
    if (!repo) {
      errors.push(`找不到仓库 ${plan.repoId}，无法回滚`);
      continue;
    }

    const registered = isWorktreeRegistered(repo.path, plan.worktreePath);
    if (registered) {
      const result = git(repo.path, ['worktree', 'remove', '--force', plan.worktreePath], 30_000);
      if (result.status !== 0) {
        const cleanupError = removePathForRollback(repo.path, plan.worktreePath);
        if (cleanupError) errors.push(cleanupError);
      }
    } else if (fs.existsSync(plan.worktreePath)) {
      const cleanupError = removePathForRollback(repo.path, plan.worktreePath);
      if (cleanupError) errors.push(cleanupError);
    }

    const stillRegistered = isWorktreeRegistered(repo.path, plan.worktreePath);
    if (stillRegistered) {
      errors.push(`worktree 仍处于登记状态：${plan.worktreePath}`);
      continue;
    }
    if (options.deleteBranch && !options.deleteBranch(plan)) continue;
    if (!hasLocalBranch(repo.path, plan.branch)) continue;
    const usedBy = listRegisteredWorktrees(repo.path).find((entry) => entry.branch === plan.branch);
    if (usedBy) {
      errors.push(`分支 ${plan.branch} 仍被 worktree 使用：${usedBy.path}`);
      continue;
    }
    const result = git(repo.path, ['branch', '-D', plan.branch], 10_000);
    if (result.status !== 0) {
      errors.push(gitFailure(`删除回滚分支 ${plan.branch} 失败`, result).message);
    }
  }
  return errors;
}

export function createWorktreesAtomically(repos: Map<string, RepoRecord>, plans: RepoPlan[]): void {
  const attempted: RepoPlan[] = [];
  const preexistingBranches = new Set<string>();
  try {
    for (const plan of plans) {
      const repo = repos.get(plan.repoId);
      if (!repo) throw new Error(`找不到仓库：${plan.repoId}`);
      if (hasLocalBranch(repo.path, plan.branch))
        preexistingBranches.add(`${repo.id}\0${plan.branch}`);
      attempted.push(plan);
      createWorktree(repo, plan);
    }
  } catch (error) {
    // 只回滚本次新建的分支，避免误删调用前已经存在的分支。
    const rollbackErrors = rollbackWorktrees(repos, attempted, {
      deleteBranch: (plan) => !preexistingBranches.has(`${plan.repoId}\0${plan.branch}`),
    });
    if (rollbackErrors.length > 0) {
      throw new Error(
        `${getErrorMessage(error)}；worktree 回滚失败：${rollbackErrors.join('；')}`,
        {
          cause: error,
        },
      );
    }
    throw new Error(getErrorMessage(error), { cause: error });
  }
}

export function getWorktreeState(worktreePath: string): WorktreeState {
  if (!fs.existsSync(worktreePath) || !fs.statSync(worktreePath).isDirectory()) {
    return { exists: false, isGit: false, branch: '', dirty: false, changedFiles: [] };
  }

  let branch = '';
  try {
    const result = git(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD'], 5000);
    if (result.status === 0) branch = result.stdout.trim();
  } catch {
    // 读取分支失败时按非 git 目录处理
  }
  if (!branch) {
    return { exists: true, isGit: false, branch: '', dirty: false, changedFiles: [] };
  }

  let dirty = false;
  let changedFiles: string[] = [];
  try {
    const result = git(worktreePath, ['status', '--porcelain', '--untracked-files=normal'], 10_000);
    if (result.status === 0) {
      const lines = result.stdout.split(/\r?\n/).filter(Boolean);
      dirty = lines.length > 0;
      changedFiles = lines.map((line) => (line.length > 3 ? line.slice(3).trim() : line.trim()));
    }
  } catch {
    // 状态检查失败时只保留目录/分支信息
  }
  return { exists: true, isGit: true, branch, dirty, changedFiles };
}

export function removeWorktreeKeepingBranch(
  repo: RepoRecord,
  plan: RepoPlan,
  forceDirty = false,
): void {
  if (!isPathInsideWorktreeRoot(repo.path, plan.worktreePath)) {
    throw new Error(`拒绝删除约定 aw-worktrees 目录外的 worktree：${plan.worktreePath}`);
  }
  if (!fs.existsSync(plan.worktreePath)) {
    git(repo.path, ['worktree', 'prune'], 10_000);
    pruneEmptyWorktreeDirs(repo.path, plan.worktreePath);
    return;
  }
  const registered = listRegisteredWorktrees(repo.path).find((entry) =>
    samePath(entry.path, plan.worktreePath),
  );
  if (!registered) {
    throw new Error(`路径存在但不是该仓库登记的 worktree，拒绝删除：${plan.worktreePath}`);
  }
  if (registered.branch !== plan.branch) {
    throw new Error(
      `worktree 分支与任务记录不一致：实际 ${registered.branch || '(detached)'}，记录 ${plan.branch}`,
    );
  }
  const args = ['worktree', 'remove'];
  if (forceDirty) args.push('--force');
  args.push(plan.worktreePath);
  const result = git(repo.path, args, 30_000);
  if (result.status !== 0) {
    throw gitFailure(`删除 worktree 失败`, result);
  }
  if (fs.existsSync(plan.worktreePath)) {
    throw new Error(`git worktree remove 后目录仍存在：${plan.worktreePath}`);
  }
  pruneEmptyWorktreeDirs(repo.path, plan.worktreePath);
}

/** 删除 worktree 后清掉 aw-worktrees 下变空的 `<project>/<version>` 目录（不删 aw-worktrees 本身）。 */
export function pruneEmptyWorktreeDirs(repoPath: string, worktreePath: string): void {
  const root = path.resolve(worktreeRootForRepo(repoPath));
  let current = path.resolve(path.dirname(worktreePath));
  while (isPathInside(root, current)) {
    try {
      if (fs.readdirSync(current).length > 0) return;
      fs.rmdirSync(current);
    } catch {
      return;
    }
    current = path.dirname(current);
  }
}
