import fs from 'fs';
import path from 'path';
import inquirer from 'inquirer';
import pc from 'picocolors';
import { run } from '../../utils/exec';
import { expandHome } from '../../utils/aw/paths';
import { listProjectRecords, loadProjectRecord, saveProjectRecord } from '../../utils/aw/store';
import { truncateLabel } from '../../utils/aw/text';
import { REPO_ROLES, REPO_ROLE_LABELS, RepoRecord, RepoRole } from '../../utils/aw/types';
import { requireWorkspace } from '../../utils/aw/workspace';

function detectBranch(repoPath: string): string {
  try {
    const result = run('git', ['-C', repoPath, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      timeout: 5000,
    });
    const branch = result.status === 0 ? result.stdout.trim() : '';
    return branch && branch !== 'HEAD' ? branch : 'main';
  } catch {
    return 'main';
  }
}

function isGitRepo(repoPath: string): boolean {
  try {
    return (
      run('git', ['-C', repoPath, 'rev-parse', '--is-inside-work-tree'], {
        timeout: 5000,
      }).stdout.trim() === 'true'
    );
  } catch {
    return false;
  }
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
      choices: projects.map((p) => ({
        name: truncateLabel(`${p.id} - ${p.description}`),
        value: p.id,
        short: p.id,
      })),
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
        if (record.repos.some((r) => r.path === resolved)) return '该仓库已登记';
        if (!isGitRepo(resolved)) return '不是 git 仓库';
        return true;
      },
    },
  ]);
  const repoPath = expandHome(String(repoPathInput).trim());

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

  const defaultBranchDetected = detectBranch(repoPath);
  const { defaultBranch } = await inquirer.prompt([
    {
      type: 'input',
      name: 'defaultBranch',
      message: '默认分支（新建分支的基线）',
      default: defaultBranchDetected,
      validate: (input: string) => (input.trim() ? true : '不能为空'),
    },
  ]);

  const { portInput } = await inquirer.prompt([
    {
      type: 'input',
      name: 'portInput',
      message: '本地端口（可留空）',
      validate: (input: string) => {
        const value = input.trim();
        if (!value) return true;
        const num = Number(value);
        if (!Number.isInteger(num) || num < 1 || num > 65535) return '请输入 1-65535 的整数或留空';
        return true;
      },
    },
  ]);

  const repo: RepoRecord = {
    id: String(repoId).trim(),
    name: path.basename(repoPath),
    role: role as RepoRole,
    path: repoPath,
    defaultBranch: String(defaultBranch).trim(),
    port: String(portInput).trim() ? Number(String(portInput).trim()) : null,
  };
  record.repos.push(repo);
  saveProjectRecord(workspace, record);

  console.log(pc.green(`✔ 已登记仓库 ${repo.id}（${REPO_ROLE_LABELS[repo.role]}）到 ${record.id}`));
}
