import fs from 'fs';
import path from 'path';
import inquirer from 'inquirer';
import pc from 'picocolors';
import { syncProjectSectionsFile } from '../../utils/aw/agents';
import { isWatchdogLoaded } from '../../utils/aw/launchd';
import { launchWithScript, newTabScriptFor } from '../../utils/aw/launch';
import { versionDir } from '../../utils/aw/paths';
import {
  isoNow,
  listProjectRecords,
  loadProjectRecord,
  saveProjectRecord,
} from '../../utils/aw/store';
import { buildTaskPlans, sectionsForRepoIds } from '../../utils/aw/task';
import { bootstrapVersionDir } from '../../utils/aw/templates';
import { truncateLabel } from '../../utils/aw/text';
import { REPO_ROLE_LABELS } from '../../utils/aw/types';
import { isValidVersion, requireWorkspace } from '../../utils/aw/workspace';

export default async function taskNew(): Promise<void> {
  const workspace = await requireWorkspace();
  const projects = listProjectRecords(workspace);
  if (projects.length === 0) {
    console.log(pc.yellow('还没有项目，先执行 cli aw project init 和 cli aw project add。'));
    return;
  }

  const { projectId } = await inquirer.prompt([
    {
      type: 'search-list',
      name: 'projectId',
      message: '选择项目',
      choices: projects.map((p) => ({
        name: truncateLabel(`${p.id} - ${p.description}`),
        value: p.id,
        short: p.id,
      })),
    },
  ]);
  const project = loadProjectRecord(workspace, String(projectId));
  if (!project) {
    console.log(pc.red(`✖ 找不到项目记录：${projectId}`));
    process.exitCode = 1;
    return;
  }
  if (project.repos.length === 0) {
    console.log(pc.yellow('该项目还没有登记仓库，先执行 cli aw project add。'));
    return;
  }

  const { version } = await inquirer.prompt([
    {
      type: 'input',
      name: 'version',
      message: '版本号（如 1.2.1 或 1.2.1-0）',
      validate: (input: string) => {
        const value = input.trim();
        if (!isValidVersion(value)) return '版本号格式不对，应形如 1.2.1 或 1.2.1-0';
        if (project.tasks.some((t) => t.version === value))
          return `版本 ${value} 已存在，请重新输入`;
        if (fs.existsSync(versionDir(workspace, project.id, value))) {
          return `版本目录 ${value} 已存在，请重新输入`;
        }
        return true;
      },
    },
  ]);
  const versionValue = String(version).trim();

  const { repoIds } = await inquirer.prompt([
    {
      type: 'checkbox',
      name: 'repoIds',
      message: '选择本版本参与的仓库',
      pageSize: 10,
      choices: project.repos.map((repo) => ({
        name: `${repo.id}（${REPO_ROLE_LABELS[repo.role]}）`,
        value: repo.id,
        checked: true,
      })),
      validate: (selected: string[]) => (selected.length > 0 ? true : '至少选择一个仓库'),
    },
  ]);
  const selectedRepoIds = repoIds as string[];

  const { description } = await inquirer.prompt([
    {
      type: 'input',
      name: 'description',
      message: '这次版本要做什么（写入 README 与 aw 记录）',
      validate: (input: string) => (input.trim() ? true : '不能为空'),
    },
  ]);
  const descriptionValue = String(description).trim();

  const dir = bootstrapVersionDir(workspace, project.id, versionValue, descriptionValue);
  const sections = sectionsForRepoIds(project, selectedRepoIds, dir);
  const agentsFile = path.join(dir, 'AGENTS.md');
  syncProjectSectionsFile(agentsFile, sections, { pruneMissing: true });

  project.tasks.push({
    version: versionValue,
    description: descriptionValue,
    repos: selectedRepoIds,
    createdAt: isoNow(),
  });
  saveProjectRecord(workspace, project);

  console.log(pc.cyan(`▶ 版本目录已就绪：${dir}`));
  const plans = buildTaskPlans(project, versionValue, dir, sections, {
    isMultiRepo: selectedRepoIds.length > 1,
  });
  try {
    const result = await launchWithScript(plans, newTabScriptFor(plans));
    console.log(pc.green(`✔ 已在当前 iTerm 窗口新 tab 拉起 ${result.plans.length} 个分屏`));
    for (const plan of result.plans) {
      console.log(pc.dim(`  - ${plan.agentId}  session=${plan.sessionUuid}  cwd=${plan.cwd}`));
    }
    if (result.pending.length > 0) {
      console.log(
        pc.yellow(`⚠ 以下分屏未在超时时间内检测到 codex 进程：${result.pending.join(', ')}`),
      );
    }
    console.log(pc.cyan('\n请在每个 Codex 会话里执行一次：'));
    for (const plan of result.plans) {
      console.log(`  cli aw bind --id ${plan.agentId}`);
    }
    if (!isWatchdogLoaded()) {
      console.log(pc.dim('\n看护服务尚未启动，需要 429 自动续跑时执行：cli aw start'));
    }
  } catch (error) {
    console.log(
      pc.red(`✖ 启动 iTerm 分屏失败：${error instanceof Error ? error.message : String(error)}`),
    );
    process.exitCode = 1;
  }
}
