import inquirer from 'inquirer';
import pc from 'picocolors';
import { liveSessionUuids } from '../../utils/aw/iterm';
import { isoNow, loadRegistry, saveProjectRecord } from '../../utils/aw/store';
import { resolveTaskTarget } from '../../utils/aw/task';
import { parseArgs, requireWorkspace } from '../../utils/aw/workspace';
import { getWorktreeState, removeWorktreeKeepingBranch } from '../../utils/aw/worktree';
import { getErrorMessage } from '../../utils/exec';

export default async function taskClean(args: string[] = []): Promise<void> {
  const workspace = await requireWorkspace();
  const { positional } = parseArgs(args);
  const target = await resolveTaskTarget(workspace, positional);
  if (!target) return;
  const { project, task } = target;

  const repoPlans = task.repoPlans ?? [];
  if (repoPlans.length === 0) {
    console.log(pc.yellow('该版本创建于 worktree 机制之前（没有 worktree 记录），无需清理。'));
    return;
  }
  const pending = repoPlans.filter((plan) => !plan.cleanedAt);
  if (pending.length === 0) {
    console.log(pc.yellow('该版本的 worktree 都已清理。'));
    return;
  }

  const registry = loadRegistry();
  const live = liveSessionUuids();
  const running = Object.values(registry.agents).filter(
    (agent) =>
      agent.project === project.id &&
      agent.version === task.version &&
      agent.sessionUuid &&
      (live ? live.has(agent.sessionUuid) : false),
  );
  if (running.length > 0) {
    console.log(
      pc.yellow(`⚠ 该版本仍有 ${running.length} 个存活分屏，请确认对应 Agent 已停止工作。`),
    );
  }

  const rows = pending.map((plan) => {
    const repo = project.repos.find((item) => item.id === plan.repoId);
    const state = getWorktreeState(plan.worktreePath);
    return { plan, repo, state };
  });

  console.log(
    pc.cyan(`\n将清理 ${project.id}/${task.version} 的 worktree（保留本地分支与版本文档）：`),
  );
  for (const { plan, state } of rows) {
    const status = !state.exists
      ? '目录不存在'
      : state.dirty
        ? `有 ${state.changedFiles.length} 个未提交变更`
        : '干净';
    console.log(`  - ${plan.repoId}  ${plan.branch}`);
    console.log(pc.dim(`    ${plan.worktreePath}  ·  ${status}`));
  }

  const { confirmed } = await inquirer.prompt([
    {
      type: 'confirm',
      name: 'confirmed',
      message: '确认清理以上 worktree？本地分支会保留。',
      default: false,
    },
  ]);
  if (!confirmed) {
    console.log(pc.yellow('已取消。'));
    return;
  }

  const dirtyRows = rows.filter((row) => row.state.dirty);
  if (dirtyRows.length > 0) {
    console.log(pc.yellow('\n以下 worktree 有未提交的改动：'));
    for (const { plan, state } of dirtyRows) {
      console.log(
        pc.yellow(
          `  - ${plan.repoId}（${plan.worktreePath}）：${state.changedFiles.length} 个文件`,
        ),
      );
      for (const file of state.changedFiles.slice(0, 10)) console.log(pc.dim(`      ${file}`));
      if (state.changedFiles.length > 10) {
        console.log(pc.dim(`      …还有 ${state.changedFiles.length - 10} 个`));
      }
    }
    const { force } = await inquirer.prompt([
      {
        type: 'confirm',
        name: 'force',
        message: '确认强制删除这些未提交的改动？此操作不可恢复。',
        default: false,
      },
    ]);
    if (!force) {
      console.log(pc.yellow('已取消。'));
      return;
    }
  }

  const errors: string[] = [];
  let cleaned = 0;
  for (const { plan, repo, state } of rows) {
    if (!repo) {
      errors.push(`找不到仓库 ${plan.repoId}`);
      continue;
    }
    try {
      removeWorktreeKeepingBranch(repo, plan, state.dirty);
      plan.cleanedAt = isoNow();
      cleaned += 1;
    } catch (error) {
      errors.push(`${plan.repoId}：${getErrorMessage(error)}`);
    }
  }
  if (cleaned > 0) saveProjectRecord(workspace, project);

  if (errors.length > 0) {
    console.log(pc.red('✖ 部分 worktree 清理失败：'));
    for (const error of errors) console.log(pc.red(`  - ${error}`));
    process.exitCode = 1;
  }
  if (cleaned > 0) {
    console.log(pc.green(`✔ 已清理 ${cleaned} 个 worktree，本地分支与版本文档已保留。`));
  }
}
