import fs from 'fs';
import path from 'path';
import inquirer from 'inquirer';
import pc from 'picocolors';
import { expandHome } from '../../utils/aw/paths';
import { listProjectRecords, loadProjectRecord, saveProjectRecord } from '../../utils/aw/store';
import { truncateLabel } from '../../utils/aw/text';
import {
  ProjectRecord,
  REPO_ROLES,
  REPO_ROLE_LABELS,
  RepoRecord,
  RepoRole,
} from '../../utils/aw/types';
import { requireWorkspace } from '../../utils/aw/workspace';
import {
  branchPickerChoices,
  getCurrentBranch,
  isGitRepository,
  listLocalBranches,
  samePath,
} from '../../utils/aw/worktree';

function projectChoice(project: { id: string; displayName: string; description: string }): {
  name: string;
  value: string;
  short: string;
} {
  const label =
    project.displayName && project.displayName !== project.id
      ? `${project.displayName} (${project.id})`
      : project.id;
  return {
    name: truncateLabel(`${label} - ${project.description}`),
    value: project.id,
    short: project.displayName || project.id,
  };
}

export function findRepoProjectRefs(
  projects: ProjectRecord[],
  repoPath: string,
): Array<{ projectId: string; repoId: string }> {
  return projects.flatMap((project) =>
    project.repos
      .filter((repo) => samePath(repo.path, repoPath))
      .map((repo) => ({ projectId: project.id, repoId: repo.id })),
  );
}

export default async function projectAdd(): Promise<void> {
  const workspace = await requireWorkspace();
  const projects = listProjectRecords(workspace);
  if (projects.length === 0) {
    console.log(pc.yellow('还没有项目，先执行 cli aw project init。'));
    return;
  }

  const { projectId } = await inquirer.prompt([
    {
      type: 'search-list',
      name: 'projectId',
      message: '选择要添加仓库的项目',
      choices: projects.map(projectChoice),
    },
  ]);
  const record = loadProjectRecord(workspace, String(projectId));
  if (!record) {
    console.log(pc.red(`✖ 找不到项目记录：${projectId}`));
    process.exitCode = 1;
    return;
  }

  const { repoPathInput } = await inquirer.prompt([
    {
      type: 'input',
      name: 'repoPathInput',
      message: '仓库路径',
      validate: (input: string) => {
        const value = input.trim();
        if (!value) return '不能为空';
        const resolved = expandHome(value);
        if (!fs.existsSync(resolved)) return '目录不存在';
        if (!fs.statSync(resolved).isDirectory()) return '不是目录';
        const existing = record.repos.find((repo) => samePath(repo.path, resolved));
        if (existing) return `当前项目已登记该仓库：${existing.id}`;
        if (!isGitRepository(resolved)) return '不是 git 仓库';
        if (listLocalBranches(resolved).length === 0) return '仓库没有本地分支，至少需要一个提交';
        return true;
      },
    },
  ]);
  const repoPath = expandHome(String(repoPathInput).trim());
  const sharedRefs = findRepoProjectRefs(projects, repoPath).filter(
    (ref) => ref.projectId !== record.id,
  );
  if (sharedRefs.length > 0) {
    console.log(
      pc.dim(
        `ℹ 该仓库已登记到 ${sharedRefs.map((ref) => `${ref.projectId}（${ref.repoId}）`).join('、')}，本次作为独立登记加入 ${record.id}，任务分支按项目隔离`,
      ),
    );
  }

  const { role } = await inquirer.prompt([
    {
      type: 'search-list',
      name: 'role',
      message: '仓库角色',
      choices: REPO_ROLES.map((value) => ({ name: REPO_ROLE_LABELS[value], value })),
    },
  ]);

  const { repoId } = await inquirer.prompt([
    {
      type: 'input',
      name: 'repoId',
      message: '仓库 ID（项目内唯一，用作 agent id 后缀）',
      default: path.basename(repoPath),
      validate: (input: string) => {
        const value = input.trim();
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value))
          return '只能包含字母、数字、点、下划线和连字符';
        if (value === 'main') return '不能使用保留字 main';
        if (record.repos.some((r) => r.id === value)) return '仓库 ID 已存在';
        return true;
      },
    },
  ]);

  const branches = listLocalBranches(repoPath);
  if (branches.length === 0) {
    console.log(pc.red(`✖ 仓库没有本地分支，无法登记：${repoPath}`));
    process.exitCode = 1;
    return;
  }
  const currentBranch = getCurrentBranch(repoPath);
  const { defaultBranch } = await inquirer.prompt([
    {
      type: 'search-list',
      name: 'defaultBranch',
      message: '选择默认分支（后续创建 worktree 的默认基线）',
      choices: branchPickerChoices(branches, currentBranch, currentBranch),
    },
  ]);

  const repo: RepoRecord = {
    id: String(repoId).trim(),
    name: path.basename(repoPath),
    role: role as RepoRole,
    path: repoPath,
    defaultBranch: String(defaultBranch).trim(),
  };
  record.repos.push(repo);
  saveProjectRecord(workspace, record);

  console.log(
    pc.green(
      `✔ 已登记仓库 ${repo.id}（${REPO_ROLE_LABELS[repo.role]}）到 ${record.displayName || record.id}，默认分支 ${repo.defaultBranch}`,
    ),
  );
}
