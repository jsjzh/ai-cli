import inquirer from 'inquirer';
import pc from 'picocolors';
import { liveSessionUuids } from '../../utils/aw/iterm';
import {
  listPanes,
  listProjectRecords,
  loadProjectRecord,
  loadRegistry,
} from '../../utils/aw/store';
import { applyTaskDone, preflightTaskDone } from '../../utils/aw/task-done';
import { truncateLabel } from '../../utils/aw/text';
import { commitWorkspaceDocs } from '../../utils/aw/workspace-git';
import { parseArgs, requireWorkspace } from '../../utils/aw/workspace';

async function resolveDoneTarget(
  workspace: string,
  positional: string[],
): Promise<{ projectId: string; version: string } | null> {
  const raw = positional[0];
  if (raw) {
    const parts = raw.split('/');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      console.log(pc.red('✖ 目标格式应为 <project>/<version>'));
      process.exitCode = 1;
      return null;
    }
    return { projectId: parts[0], version: parts[1] };
  }

  const choices = listProjectRecords(workspace).flatMap((project) =>
    project.tasks
      .filter((task) => !task.doneAt)
      .map((task) => ({
        name: truncateLabel(`${project.id}/${task.version} - ${task.description || '（无描述）'}`),
        value: `${project.id}/${task.version}`,
        short: `${project.id}/${task.version}`,
      })),
  );
  if (choices.length === 0) {
    console.log(pc.yellow('没有尚未完成的任务。'));
    return null;
  }
  const { target } = await inquirer.prompt([
    {
      type: 'search-list',
      name: 'target',
      message: '选择要结束的任务',
      choices,
    },
  ]);
  const [projectId, version] = String(target).split('/');
  return { projectId, version };
}

export default async function taskDone(args: string[] = []): Promise<void> {
  const workspace = await requireWorkspace();
  const { positional } = parseArgs(args);
  const target = await resolveDoneTarget(workspace, positional);
  if (!target) return;
  const project = loadProjectRecord(workspace, target.projectId);
  if (!project) {
    console.log(pc.red(`✖ 找不到项目记录：${target.projectId}`));
    process.exitCode = 1;
    return;
  }
  const task = project.tasks.find((item) => item.version === target.version);
  if (!task) {
    console.log(pc.red(`✖ 找不到版本记录：${target.projectId}/${target.version}`));
    process.exitCode = 1;
    return;
  }
  if (task.doneAt) {
    console.log(pc.yellow(`任务 ${project.id}/${task.version} 已完成（${task.doneAt}）。`));
    return;
  }

  const preflight = preflightTaskDone({
    project,
    task,
    liveSessions: liveSessionUuids(),
    agents: Object.values(loadRegistry().agents),
    panes: listPanes(),
  });
  if (preflight.errors.length > 0) {
    console.log(pc.red('✖ 任务结束预检未通过：'));
    for (const error of preflight.errors) console.log(pc.red(`  - ${error}`));
    process.exitCode = 1;
    return;
  }

  console.log(pc.cyan(`\n将结束任务 ${project.id}/${task.version}：`));
  for (const { plan, alreadyMerged } of preflight.rows) {
    const mergeLabel = plan.mergedAt
      ? '已合并（继续后续步骤）'
      : alreadyMerged
        ? '任务分支已包含在基线中'
        : '将用 --no-ff 合入基线';
    const cleanupLabel = plan.cleanedAt ? 'worktree 已清理' : '将删除 worktree 与本地任务分支';
    console.log(`  - ${plan.repoId}：${plan.baselineBranch} ← ${plan.branch}`);
    console.log(pc.dim(`    ${mergeLabel} · ${cleanupLabel}`));
  }

  const { push } = await inquirer.prompt([
    {
      type: 'confirm',
      name: 'push',
      message: '合并完成后是否推送基线分支到远端？',
      default: true,
    },
  ]);

  const { confirmed } = await inquirer.prompt([
    {
      type: 'confirm',
      name: 'confirmed',
      message: push
        ? '确认执行合并、推送基线分支、清理 worktree/分支并注销任务 Agent？'
        : '确认执行合并、清理 worktree/分支并注销任务 Agent（不推送）？',
      default: false,
    },
  ]);
  if (!confirmed) {
    console.log(pc.yellow('已取消。'));
    return;
  }

  const result = applyTaskDone({
    workspace,
    project,
    task,
    rows: preflight.rows,
    push: Boolean(push),
    onProgress: (message) => console.log(pc.dim(`  ${message}`)),
  });
  if (!result.ok) {
    console.log(
      pc.red(
        `✖ 任务结束失败，已处理 ${result.processedRepos} 个仓库；现场已保留，可修复后重跑 task done：`,
      ),
    );
    for (const error of result.errors) console.log(pc.red(`  - ${error}`));
    process.exitCode = 1;
    return;
  }
  console.log(
    pc.green(
      `✔ 任务 ${project.id}/${task.version} 已完成并清理（注销 ${result.removedAgents} 个 Agent）。`,
    ),
  );

  // 任务收尾后把本次任务相关的 workspace 文档提交到 workspace 本地 git（不 push）。
  const commit = commitWorkspaceDocs({
    workspace,
    projectId: project.id,
    version: task.version,
  });
  if (commit.committed) {
    const hash = (commit.commit ?? '').slice(0, 8);
    console.log(
      pc.green(`✔ 已提交 workspace 文档：${hash}（${commit.files} 个文件；仅本地，未 push）。`),
    );
  } else if (commit.error) {
    console.log(pc.yellow(`⚠ workspace 文档自动提交失败：${commit.error}`));
    console.log(
      pc.dim(
        `  可稍后在 workspace 手工提交：git -C ${workspace} add -A -- projects/${project.id} .aw/projects/${project.id}.json && git -C ${workspace} commit -m "chore(aw): 完成 ${project.id}/${task.version}"`,
      ),
    );
  } else if (commit.skippedReason === 'no_changes') {
    console.log(pc.dim('workspace 文档无变更，跳过自动提交。'));
  }
}
