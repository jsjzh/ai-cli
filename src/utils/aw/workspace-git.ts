import fs from 'fs';
import path from 'path';
import { getErrorMessage, run } from '../exec';

export type WorkspaceCommitSkipReason = 'not_git_repo' | 'no_changes';

export interface WorkspaceCommitResult {
  committed: boolean;
  commit?: string;
  files?: number;
  skippedReason?: WorkspaceCommitSkipReason;
  error?: string;
}

export interface WorkspaceCommitOptions {
  workspace: string;
  projectId: string;
  version: string;
  message?: string;
}

function git(workspace: string, args: string[], timeout = 15_000) {
  return run('git', ['-C', workspace, ...args], { timeout });
}

/** 任务收尾提交涉及的 workspace 路径：项目文档目录 + 项目元数据。 */
export function workspaceDocsPaths(projectId: string): string[] {
  return [`projects/${projectId}`, `.aw/projects/${projectId}.json`];
}

export function defaultWorkspaceCommitMessage(projectId: string, version: string): string {
  return `chore(aw): 完成 ${projectId}/${version}`;
}

/**
 * 把本次任务相关的 workspace 文档提交到 workspace 的本地 git：
 * 只提交 projects/<project>/ 与 .aw/projects/<project>.json，不碰其他并行任务的改动；
 * workspace 不是 git 仓库或没有改动时跳过；只做本地提交，绝不 push。
 */
export function commitWorkspaceDocs(options: WorkspaceCommitOptions): WorkspaceCommitResult {
  const { workspace, projectId, version } = options;
  try {
    const inside = git(workspace, ['rev-parse', '--is-inside-work-tree'], 5000);
    if (inside.status !== 0 || inside.stdout.trim() !== 'true') {
      return { committed: false, skippedReason: 'not_git_repo' };
    }
    const targets = workspaceDocsPaths(projectId).filter((rel) =>
      fs.existsSync(path.join(workspace, rel)),
    );
    if (targets.length === 0) return { committed: false, skippedReason: 'no_changes' };

    const added = git(workspace, ['add', '-A', '--', ...targets]);
    if (added.status !== 0) {
      return { committed: false, error: added.stderr.trim() || 'git add 失败' };
    }
    const status = git(workspace, ['status', '--porcelain', '--', ...targets]);
    if (status.status !== 0) {
      return { committed: false, error: status.stderr.trim() || 'git status 失败' };
    }
    const files = status.stdout.split('\n').filter((line) => line.trim() !== '').length;
    if (files === 0) return { committed: false, skippedReason: 'no_changes' };

    const message = options.message ?? defaultWorkspaceCommitMessage(projectId, version);
    // 带 pathspec 提交（--only 语义）：只提交本次任务相关路径，不带走并行任务已暂存的改动。
    const commit = git(workspace, ['commit', '-m', message, '--', ...targets]);
    if (commit.status !== 0) {
      return {
        committed: false,
        error: (commit.stderr || commit.stdout).trim() || 'git commit 失败',
      };
    }
    const head = git(workspace, ['rev-parse', 'HEAD'], 5000);
    return {
      committed: true,
      commit: head.status === 0 ? head.stdout.trim() : undefined,
      files,
    };
  } catch (error) {
    return { committed: false, error: getErrorMessage(error) };
  }
}
