import Table from 'cli-table3';
import pc from 'picocolors';
import { reconcileBindings } from '../../utils/aw/bind-auto';
import { liveSessionUuids } from '../../utils/aw/iterm';
import { projectDir, projectRecordPath, versionDir } from '../../utils/aw/paths';
import { isWatchdogLoaded } from '../../utils/aw/launchd';
import { deriveAgentPhase } from '../../utils/aw/phase';
import { AW_JSON_SCHEMA_VERSION, emitJson } from '../../utils/aw/json';
import {
  buildStatusJson,
  collectTaskAgentRows,
  collectTaskWorktreeRows,
  summarizeTaskWorktrees,
  TaskWorktreeSummary,
} from '../../utils/aw/status';
import {
  listProjectRecords,
  loadProjectRecord,
  loadRegistry,
  loadState,
} from '../../utils/aw/store';
import { runtimeLabel, taskMainRuntime, taskSubRuntime } from '../../utils/aw/runtimes';
import { truncateLabel } from '../../utils/aw/text';
import {
  AGENT_ROLE_LABELS,
  ProjectRecord,
  REPO_ROLE_LABELS,
  TaskRecord,
} from '../../utils/aw/types';
import { parseArgs, requireWorkspace } from '../../utils/aw/workspace';

const TABLE_STYLE: { head: string[]; border: string[] } = {
  head: ['cyan', 'bold'],
  border: ['gray'],
};

function shortTime(value: string): string {
  return value ? value.replace('T', ' ').slice(0, 19) : '-';
}

function worktreeSummaryLabel(summary: TaskWorktreeSummary): string {
  if (summary.legacy) return '旧任务（仓库目录）';
  const parts = [`${summary.ready}/${summary.total} 就绪`];
  if (summary.dirty > 0) parts.push(`脏 ${summary.dirty}`);
  if (summary.missing > 0) parts.push(`缺失 ${summary.missing}`);
  if (summary.cleaned > 0) parts.push(`已清理 ${summary.cleaned}`);
  return parts.join(' · ');
}

function projectTitle(project: ProjectRecord): string {
  return project.displayName && project.displayName !== project.id
    ? `${project.displayName}（${project.id}）`
    : project.id;
}

function renderOverview(workspace: string): void {
  const projects = listProjectRecords(workspace);
  console.log(pc.bold(pc.cyan(`\naw status · ${workspace}\n`)));
  if (projects.length === 0) {
    console.log(pc.yellow('还没有项目。先执行 cli aw project init。'));
    return;
  }

  const projectsTable = new Table({
    head: ['项目', 'ID', '仓库', '版本', '描述'],
    style: TABLE_STYLE,
  });
  for (const project of projects) {
    projectsTable.push([
      project.displayName || project.id,
      project.id,
      String(project.repos.length),
      String(project.tasks.length),
      truncateLabel(project.description || '-', 40),
    ]);
  }
  console.log(projectsTable.toString());

  for (const project of projects) {
    if (project.tasks.length === 0) continue;
    console.log(pc.bold(pc.cyan(`\n${projectTitle(project)} 版本`)));
    const taskTable = new Table({
      head: ['版本', '仓库', '状态', 'Worktree', '描述'],
      style: TABLE_STYLE,
    });
    for (const task of project.tasks) {
      const summary = summarizeTaskWorktrees(collectTaskWorktreeRows(project, task));
      taskTable.push([
        task.version,
        task.repos.join(', ') || '-',
        task.doneAt ? '已完成' : '进行中',
        worktreeSummaryLabel(summary),
        truncateLabel(task.description || '-', 40),
      ]);
    }
    console.log(taskTable.toString());
  }
}

function renderProject(workspace: string, project: ProjectRecord): void {
  console.log(pc.bold(pc.cyan(`\n${projectTitle(project)}\n`)));
  console.log(project.description || pc.dim('(无描述)'));
  console.log(pc.dim(`目录：${projectDir(workspace, project.id)}`));
  console.log(pc.dim(`元数据：${projectRecordPath(workspace, project.id)}`));
  console.log(pc.dim(`创建：${shortTime(project.createdAt)}`));

  console.log(pc.bold('\n仓库'));
  if (project.repos.length === 0) {
    console.log(pc.yellow('  (尚未登记仓库，执行 cli aw project add 添加)'));
  } else {
    const repoTable = new Table({
      head: ['仓库', '角色', '默认分支', '路径'],
      style: TABLE_STYLE,
    });
    for (const repo of project.repos) {
      repoTable.push([
        repo.id,
        REPO_ROLE_LABELS[repo.role] ?? repo.role,
        repo.defaultBranch || '-',
        repo.path,
      ]);
    }
    console.log(repoTable.toString());
  }

  console.log(pc.bold('\n版本'));
  if (project.tasks.length === 0) {
    console.log(pc.yellow('  (还没有版本，执行 cli aw task new 创建)'));
    return;
  }
  const registry = loadRegistry();
  const live = liveSessionUuids();
  const agents = Object.values(registry.agents);
  const taskTable = new Table({
    head: ['版本', '仓库', '状态', 'Worktree', 'Agent', '描述'],
    style: TABLE_STYLE,
  });
  for (const task of project.tasks) {
    const summary = summarizeTaskWorktrees(collectTaskWorktreeRows(project, task));
    const taskAgents = collectTaskAgentRows(project, task, agents, live);
    const aliveCount = taskAgents.filter((agent) => agent.alive === true).length;
    taskTable.push([
      task.version,
      task.repos.join(', ') || '-',
      task.doneAt ? '已完成' : '进行中',
      worktreeSummaryLabel(summary),
      taskAgents.length > 0 ? `${taskAgents.length} 登记 · ${aliveCount} 存活` : '-',
      truncateLabel(task.description || '-', 40),
    ]);
  }
  console.log(taskTable.toString());
}

function renderTask(workspace: string, project: ProjectRecord, task: TaskRecord): void {
  console.log(pc.bold(pc.cyan(`\n${projectTitle(project)} / ${task.version}\n`)));
  console.log(task.description || pc.dim('(无描述)'));
  console.log(pc.dim(`目录：${versionDir(workspace, project.id, task.version)}`));
  console.log(
    pc.dim(
      `Runtime：主 Agent ${runtimeLabel(taskMainRuntime(task))}，子 Agent 默认 ${runtimeLabel(taskSubRuntime(task))}`,
    ),
  );
  console.log(pc.dim(`创建：${shortTime(task.createdAt)}`));
  if (task.doneAt) console.log(pc.dim(`完成：${shortTime(task.doneAt)}`));

  console.log(pc.bold('\nWorktree'));
  const rows = collectTaskWorktreeRows(project, task);
  if (rows.length === 0) {
    console.log(pc.yellow('  (该版本没有仓库)'));
  } else {
    const worktreeTable = new Table({
      head: ['仓库', '角色', '基线分支', '任务分支', '路径', '存在', '脏', '合并', '推送', '清理'],
      style: TABLE_STYLE,
    });
    for (const row of rows) {
      const exists = row.cleaned ? '已清理' : row.state.exists ? '是' : '否';
      const dirty = row.cleaned
        ? '-'
        : row.state.dirty
          ? `是（${row.state.changedFiles.length}）`
          : '否';
      const merged = row.mergedAt
        ? row.mergeCommit
          ? `是（${row.mergeCommit.slice(0, 8)}）`
          : '是'
        : '-';
      worktreeTable.push([
        row.repoId,
        row.role ? (REPO_ROLE_LABELS[row.role] ?? row.role) : '-',
        row.legacy ? '-' : row.baselineBranch,
        row.legacy ? '-' : row.branch,
        row.worktreePath || '-',
        exists,
        dirty,
        merged,
        row.pushedAt ? '是' : '-',
        row.cleaned ? '是' : '否',
      ]);
    }
    console.log(worktreeTable.toString());
  }

  console.log(pc.bold('\nAgent'));
  const registry = loadRegistry();
  const state = loadState();
  const live = liveSessionUuids();
  const agents = collectTaskAgentRows(project, task, Object.values(registry.agents), live);
  if (agents.length === 0) {
    console.log(
      pc.yellow(task.doneAt ? '  (任务已完成，Agent 已注销)' : '  (还没有登记的 Agent 会话)'),
    );
    return;
  }
  if (!task.doneAt && !agents.some((agent) => agent.role === 'main')) {
    console.log(
      pc.yellow(
        `  ⚠ 主 Agent 尚未登记；执行 cli aw task open ${project.id}/${task.version} 自动补齐。`,
      ),
    );
  }
  const watchdogLoaded = isWatchdogLoaded();
  const agentTable = new Table({
    head: [
      'Agent',
      '角色',
      'Runtime',
      '状态',
      '阶段',
      '预热',
      '下发',
      '存活',
      'bind',
      'iTerm UUID',
      'cwd',
      '分支',
    ],
    style: TABLE_STYLE,
  });
  for (const agent of agents) {
    const aliveLabel = agent.alive === null ? '未知' : agent.alive ? '是' : '否';
    const agentState =
      agent.alive === false
        ? 'session_gone'
        : (state.agents[agent.agentId]?.lastState ?? 'unknown');
    const phase = deriveAgentPhase({
      warmup: agent.warmup,
      dispatch: agent.dispatch,
      state: agentState,
      watchdogLoaded,
    });
    agentTable.push([
      agent.agentId,
      AGENT_ROLE_LABELS[agent.role] ?? agent.role,
      agent.runtime,
      agentState,
      phase,
      agent.warmup?.status ?? '-',
      agent.dispatch ? `${agent.dispatch.status}（${agent.dispatch.topic}）` : '-',
      aliveLabel,
      agent.bound ? agent.threadId : agent.alive === true ? '待绑定' : '未 bind',
      agent.sessionUuid || '-',
      agent.cwd || '-',
      agent.branch || '-',
    ]);
  }
  console.log(agentTable.toString());
  if (agents.some((agent) => !agent.bound && agent.alive === true)) {
    console.log(
      pc.dim(
        '待绑定：新会话尚未绑定会话 ID。Codex 需发送第一条消息后才产生 thread；Qoder CN 启动后写入 state.json；自动补绑会接管（无需手动 bind）。',
      ),
    );
  }
}

export default async function status(args: string[] = []): Promise<void> {
  const workspace = await requireWorkspace();
  const { positional, flags } = parseArgs(args);
  const json = Boolean(flags.json);
  const live = liveSessionUuids();
  const bound = reconcileBindings({ workspace, liveSessions: live });
  const autoBound = bound.map((item) => item.agentId);
  if (bound.length > 0 && !json) {
    console.log(pc.dim(`已自动补绑 ${bound.length} 个会话：${autoBound.join(', ')}`));
  }
  const raw = positional[0];

  const fail = (code: string, message: string): void => {
    if (json) {
      emitJson({
        schemaVersion: AW_JSON_SCHEMA_VERSION,
        scope: 'error',
        target: raw ?? null,
        error: { code, message },
      });
    } else {
      console.log(pc.red(`✖ ${message}`));
    }
    process.exitCode = 1;
  };

  const emit = (scope: 'overview' | 'project' | 'task', projects: ProjectRecord[]): void => {
    emitJson(
      buildStatusJson({
        workspace,
        scope,
        target: raw ?? null,
        autoBound,
        projects,
        agents: Object.values(loadRegistry().agents),
        state: loadState(),
        live,
        watchdogLoaded: isWatchdogLoaded(),
      }),
    );
  };

  if (!raw) {
    if (json) {
      emit('overview', listProjectRecords(workspace));
      return;
    }
    renderOverview(workspace);
    return;
  }

  const parts = raw.split('/');
  if (parts.length > 2 || !parts[0]) {
    fail('invalid_target', '目标格式应为 <project> 或 <project>/<version>');
    return;
  }
  const projectId = parts[0];
  const version = parts[1];
  const project = loadProjectRecord(workspace, projectId);
  if (!project) {
    fail('project_not_found', `找不到项目记录：${projectId}`);
    return;
  }
  if (!version) {
    if (json) {
      emit('project', [project]);
      return;
    }
    renderProject(workspace, project);
    return;
  }
  const task = project.tasks.find((item) => item.version === version);
  if (!task) {
    fail('version_not_found', `找不到版本记录：${projectId}/${version}`);
    return;
  }
  if (json) {
    emit('task', [{ ...project, tasks: [task] }]);
    return;
  }
  renderTask(workspace, project, task);
}
