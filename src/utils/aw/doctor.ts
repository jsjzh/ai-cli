import fs from 'fs';
import path from 'path';
import { run } from '../exec';
import { agentIdFor, parseProjectEntries } from './agents';
import { listItermSessions } from './iterm';
import { isWatchdogLoaded } from './launchd';
import { awRuntimeDir, projectDir, projectsDir, projectsRecordDir, versionDir } from './paths';
import { findRuntime, normalizeRuntimeId } from './runtimes';
import { listProjectRecords, loadRegistry } from './store';
import { AgentRecord } from './types';
import { getWorktreeState, isPathInsideWorktreeRoot, samePath } from './worktree';

export type DoctorStatus = 'ok' | 'warn' | 'error';

export interface DoctorCheck {
  name: string;
  status: DoctorStatus;
  detail: string;
}

export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheck[];
}

function git(args: string[], cwd?: string): { status: number | null; stdout: string } {
  try {
    const result = run('git', args, { timeout: 5000, cwd });
    return { status: result.status, stdout: result.stdout.trim() };
  } catch {
    return { status: null, stdout: '' };
  }
}

function isGitRepo(dir: string): boolean {
  const result = git(['-C', dir, 'rev-parse', '--is-inside-work-tree']);
  return result.status === 0 && result.stdout === 'true';
}

function hasBranch(repo: string, branch: string): boolean {
  const result = git(['-C', repo, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
  return result.status === 0;
}

export interface DoctorDeps {
  workspace: string;
  home?: string;
  sessions?: { uuid: string; tty: string }[] | null;
  launchdLoaded?: boolean;
  registry?: ReturnType<typeof loadRegistry>;
  projects?: ReturnType<typeof listProjectRecords>;
}

export function buildDoctorReport(deps: DoctorDeps): DoctorReport {
  const workspace = deps.workspace;
  const checks: DoctorCheck[] = [];
  const push = (name: string, status: DoctorStatus, detail: string): void => {
    checks.push({ name, status, detail });
  };

  push('workspace', fs.existsSync(workspace) ? 'ok' : 'error', workspace);
  push(
    'workspace_records',
    fs.existsSync(projectsRecordDir(workspace)) ? 'ok' : 'error',
    projectsRecordDir(workspace),
  );
  push(
    'runtime_dir',
    fs.existsSync(awRuntimeDir(deps.home)) ? 'ok' : 'warn',
    awRuntimeDir(deps.home),
  );

  const sessions = deps.sessions ?? safeSessions();
  if (sessions === null) push('iterm_reachable', 'error', '无法读取 iTerm session 列表');
  else push('iterm_reachable', 'ok', `${sessions.length} 个 session`);

  push(
    'watchdog_launchd',
    (deps.launchdLoaded ?? isWatchdogLoaded()) ? 'ok' : 'warn',
    (deps.launchdLoaded ?? isWatchdogLoaded()) ? '已加载' : '未加载（cli aw start 启动）',
  );

  const projects = deps.projects ?? listProjectRecords(workspace);
  const knownProjects = new Set(projects.map((p) => p.id));

  if (fs.existsSync(projectsDir(workspace))) {
    for (const entry of fs.readdirSync(projectsDir(workspace), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (!knownProjects.has(entry.name)) {
        push(`project_record:${entry.name}`, 'warn', '项目目录存在但 .aw/projects 没有记录');
      }
    }
  }

  for (const project of projects) {
    const dir = projectDir(workspace, project.id);
    push(`project_dir:${project.id}`, fs.existsSync(dir) ? 'ok' : 'error', dir);

    const repoIds = new Set<string>();
    for (const repo of project.repos) {
      if (repoIds.has(repo.id)) {
        push(`repo_duplicate:${project.id}/${repo.id}`, 'error', '仓库 ID 重复');
      }
      repoIds.add(repo.id);
      if (!fs.existsSync(repo.path)) {
        push(`repo_path:${repo.id}`, 'error', `仓库目录不存在：${repo.path}`);
        continue;
      }
      if (!isGitRepo(repo.path)) {
        push(`repo_git:${repo.id}`, 'warn', `不是 git 仓库：${repo.path}`);
      } else if (repo.defaultBranch && !hasBranch(repo.path, repo.defaultBranch)) {
        push(`repo_branch:${repo.id}`, 'warn', `默认分支 ${repo.defaultBranch} 在仓库中不存在`);
      } else {
        push(`repo:${repo.id}`, 'ok', repo.path);
      }
    }

    for (const task of project.tasks) {
      const vdir = versionDir(workspace, project.id, task.version);
      if (!fs.existsSync(vdir)) {
        push(`task_dir:${project.id}/${task.version}`, 'error', `版本目录不存在：${vdir}`);
        continue;
      }
      const agentsFile = path.join(vdir, 'AGENTS.md');
      if (!fs.existsSync(agentsFile)) {
        push(`task_agents:${project.id}/${task.version}`, 'error', `缺少 AGENTS.md：${agentsFile}`);
        continue;
      }
      const entries = parseProjectEntries(fs.readFileSync(agentsFile, 'utf8'));
      const expected = ['main', ...task.repos];
      const actual = Object.keys(entries);
      const repoPlans = task.repoPlans ?? [];

      if (repoPlans.length === 0) {
        push(
          `task_worktree:${project.id}/${task.version}`,
          'warn',
          '旧任务未记录 worktree，使用仓库原目录',
        );
      } else {
        for (const repoId of task.repos) {
          if (!repoPlans.some((plan) => plan.repoId === repoId)) {
            push(
              `task_plan:${project.id}/${task.version}/${repoId}`,
              'error',
              '缺少 worktree 记录',
            );
          }
        }
        for (const plan of repoPlans) {
          const prefix = `${project.id}/${task.version}/${plan.repoId}`;
          if (!task.repos.includes(plan.repoId)) {
            push(`task_plan:${prefix}`, 'warn', 'worktree 记录不在 task.repos 中');
          }
          const repo = project.repos.find((item) => item.id === plan.repoId);
          if (!repo) {
            push(`task_plan:${prefix}`, 'error', '仓库登记不存在');
            continue;
          }
          if (!isPathInsideWorktreeRoot(repo.path, plan.worktreePath)) {
            push(
              `task_worktree_path:${prefix}`,
              'error',
              `worktree 不在约定的 aw-worktrees 目录下：${plan.worktreePath}`,
            );
          }
          if (plan.cleanedAt) continue;
          const state = getWorktreeState(plan.worktreePath);
          if (!state.exists) {
            push(`task_worktree:${prefix}`, 'error', `worktree 不存在：${plan.worktreePath}`);
          } else if (!state.isGit) {
            push(`task_worktree:${prefix}`, 'error', `不是 git worktree：${plan.worktreePath}`);
          } else if (state.branch !== plan.branch) {
            push(
              `task_worktree:${prefix}`,
              'error',
              `worktree 分支 ${state.branch || '(detached)'} 与任务分支 ${plan.branch} 不一致`,
            );
          } else if (state.dirty) {
            push(
              `task_worktree:${prefix}`,
              'warn',
              `worktree 有 ${state.changedFiles.length} 个未提交变更`,
            );
          } else {
            push(`task_worktree:${prefix}`, 'ok', plan.worktreePath);
          }
        }
      }

      for (const key of expected) {
        if (!actual.includes(key)) {
          push(
            `task_section:${task.version}/${key}`,
            'error',
            `AGENTS.md 缺少 ${key} 小节（或仓库已不在 task.repos 中）`,
          );
        }
      }
      for (const key of actual) {
        if (!expected.includes(key)) {
          push(
            `task_section_extra:${task.version}/${key}`,
            'warn',
            'AGENTS.md 有该小节但不在 task.repos 里',
          );
        }
      }
      for (const [key, entry] of Object.entries(entries)) {
        if (!findRuntime(entry.runtime)) {
          push(
            `task_runtime:${task.version}/${key}`,
            'error',
            `未知 Agent runtime：${entry.runtime}`,
          );
        }
        const entryPlan = repoPlans.find((plan) => plan.repoId === entry.repoId);
        if (entry.role !== 'main' && entryPlan?.cleanedAt) continue;
        if (!entry.cwd) {
          push(`task_cwd:${task.version}/${key}`, 'warn', '项目目录为空');
        } else if (!fs.existsSync(entry.cwd)) {
          push(`task_cwd:${task.version}/${key}`, 'error', `项目目录不存在：${entry.cwd}`);
        } else if (entry.role === 'main' && !samePath(entry.cwd, vdir)) {
          push(
            `task_main_cwd:${task.version}`,
            'warn',
            `主 Agent 目录 ${entry.cwd} 与版本目录 ${vdir} 不一致`,
          );
        } else if (
          entryPlan &&
          entry.role !== 'main' &&
          !samePath(entry.cwd, entryPlan.worktreePath)
        ) {
          push(
            `task_cwd:${task.version}/${key}`,
            'warn',
            `AGENTS.md 目录 ${entry.cwd} 与 worktree 记录 ${entryPlan.worktreePath} 不一致`,
          );
        }
        if (entry.role !== 'main') {
          const repo = project.repos.find((r) => r.id === entry.repoId);
          if (repo && repo.role !== entry.role) {
            push(
              `task_role:${task.version}/${key}`,
              'warn',
              `AGENTS.md 角色 ${entry.role} 与仓库登记 ${repo.role} 不一致`,
            );
          }
        }
      }
    }
  }

  const registry = deps.registry ?? loadRegistry();
  const seenUuids = new Map<string, string>();
  for (const agent of Object.values(registry.agents)) {
    const project = projects.find((p) => p.id === agent.project);
    if (!project) {
      push(`agent_project:${agent.agentId}`, 'warn', `项目记录不存在：${agent.project}`);
      continue;
    }
    const task = project.tasks.find((t) => t.version === agent.version);
    if (!task) {
      push(`agent_task:${agent.agentId}`, 'warn', `版本记录不存在：${agent.version}`);
    } else if (agent.role !== 'main' && !task.repos.includes(agent.repoId)) {
      push(`agent_repo:${agent.agentId}`, 'warn', `仓库 ${agent.repoId} 不在该版本 task.repos 中`);
    }

    if (agent.sessionUuid) {
      const prev = seenUuids.get(agent.sessionUuid);
      if (prev) {
        push(
          `agent_uuid_duplicate:${agent.sessionUuid}`,
          'error',
          `${prev} 与 ${agent.agentId} 重复`,
        );
      }
      seenUuids.set(agent.sessionUuid, agent.agentId);
    }
    if (sessions !== null && agent.sessionUuid) {
      const matches = sessions.filter((s) => s.uuid === agent.sessionUuid);
      if (matches.length === 0) {
        push(`agent_session:${agent.agentId}`, 'warn', 'iTerm session 已关闭（session_gone）');
      } else if (matches.length > 1) {
        push(`agent_session:${agent.agentId}`, 'error', `UUID 命中 ${matches.length} 个 session`);
      } else {
        if (agent.tty && matches[0].tty && agent.tty !== matches[0].tty) {
          push(
            `agent_tty:${agent.agentId}`,
            'warn',
            `tty 记录 ${agent.tty} 与 iTerm ${matches[0].tty} 不一致`,
          );
        }
        const plan = task?.repoPlans?.find((item) => item.repoId === agent.repoId);
        if (task && agent.role !== 'main' && plan && !plan.cleanedAt) {
          if (agent.cwd && !samePath(agent.cwd, plan.worktreePath)) {
            push(
              `agent_cwd:${agent.agentId}`,
              'warn',
              `cwd ${agent.cwd} 与 worktree ${plan.worktreePath} 不一致`,
            );
          }
          if (agent.branch && agent.branch !== plan.branch) {
            push(
              `agent_branch:${agent.agentId}`,
              'warn',
              `分支 ${agent.branch} 与任务分支 ${plan.branch} 不一致`,
            );
          }
        }
      }
    }
    const runtimeId = normalizeRuntimeId(agent.runtime);
    const adapter = findRuntime(runtimeId);
    if (!adapter) {
      push(`agent_runtime:${agent.agentId}`, 'error', `未知 Agent runtime：${runtimeId}`);
    } else if (!adapter.isAvailable()) {
      push(
        `agent_runtime_available:${agent.agentId}`,
        'warn',
        `未检测到 ${adapter.label} 可执行命令（PATH / 已知安装路径）`,
      );
    }
    if (!agent.threadId) {
      const alive = Boolean(
        agent.sessionUuid && sessions?.some((s) => s.uuid === agent.sessionUuid),
      );
      push(
        `agent_thread:${agent.agentId}`,
        'warn',
        alive
          ? '新会话尚未绑定会话 ID（Codex 需首次输入产生 thread，Qoder CN 启动后写入 state.json；自动补绑会接管）'
          : '尚未 cli aw bind 绑定会话',
      );
    } else if (adapter && !adapter.hasSessionEvidence(agent.threadId)) {
      push(
        `agent_session_evidence:${agent.agentId}`,
        'warn',
        `找不到 ${adapter.label} 会话证据：${agent.threadId}`,
      );
    }

    const expectedParent =
      agent.role === 'main' ? null : agentIdFor(agent.project, agent.version, 'main');
    if ((agent.parentId ?? null) !== expectedParent) {
      push(
        `agent_parent:${agent.agentId}`,
        'warn',
        `parentId=${agent.parentId ?? 'null'}，期望 ${expectedParent ?? 'null'}`,
      );
    }
  }

  return { ok: !checks.some((c) => c.status === 'error'), checks };
}

function safeSessions(): { uuid: string; tty: string }[] | null {
  try {
    return listItermSessions();
  } catch {
    return null;
  }
}

export function registryAgents(registry: ReturnType<typeof loadRegistry>): AgentRecord[] {
  return Object.values(registry.agents);
}
