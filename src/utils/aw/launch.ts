import { run } from '../exec';
import { agentIdFor, updateAgentsSessionUuid } from './agents';
import {
  createSplitScript,
  createTabScript,
  listItermSessions,
  osascript,
  readScreen,
  sendText,
} from './iterm';
import { deletePane, loadPane, loadWatchdogConfig, upsertAgent } from './store';
import { findRuntime, normalizeRuntimeId, requireRuntime } from './runtimes';
import { shellQuote } from './shell';
import { AgentRole } from './types';
import { psTable } from './watchdog';

export interface LaunchPlan {
  agentId: string;
  project: string;
  version: string;
  repoId: string;
  role: AgentRole;
  cwd: string;
  parentId: string | null;
  runtime: string;
  threadId: string;
  versionDir: string;
  command: string;
  sessionUuid?: string;
  tty?: string;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function gitBranch(cwd: string): string {
  try {
    const result = run('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      timeout: 5000,
    });
    return result.status === 0 ? result.stdout.trim() : '';
  } catch {
    return '';
  }
}

export function buildPlan(options: {
  project: string;
  version: string;
  repoId: string;
  role: AgentRole;
  cwd: string;
  parentId: string | null;
  runtime?: string;
  threadId: string;
  versionDir: string;
}): LaunchPlan {
  const agentId = agentIdFor(options.project, options.version, options.role, options.repoId);
  const runtimeId = normalizeRuntimeId(options.runtime);
  const adapter = requireRuntime(runtimeId);
  const paneParts = [
    'cli aw pane',
    `--id ${shellQuote(agentId)}`,
    `--project ${shellQuote(options.project)}`,
    `--version ${shellQuote(options.version)}`,
    `--role ${shellQuote(options.role)}`,
    `--runtime ${shellQuote(runtimeId)}`,
  ];
  if (options.repoId) paneParts.push(`--repo ${shellQuote(options.repoId)}`);
  // AW_AGENT_ID 要 export 到当前 shell，runtime 及其子进程才能读到（task wait / watchdog 识别当前 Agent）。
  const envPart = `export AW_AGENT_ID=${shellQuote(agentId)}`;
  const runtimeCmd = adapter.launchCommand(options.threadId);
  return {
    agentId,
    project: options.project,
    version: options.version,
    repoId: options.repoId,
    role: options.role,
    cwd: options.cwd,
    parentId: options.role === 'main' ? null : options.parentId,
    runtime: runtimeId,
    threadId: options.threadId,
    versionDir: options.versionDir,
    command: `cd ${shellQuote(options.cwd)} && ${envPart} && ${paneParts.join(' ')} && ${runtimeCmd}`,
  };
}

export async function waitShellReady(uuid: string, timeoutSeconds = 15): Promise<boolean> {
  const deadline = Date.now() + timeoutSeconds * 1000;
  let last: string | null = null;
  let stable = 0;
  while (Date.now() < deadline) {
    const text = readScreen(uuid);
    if (text === null) return false;
    if (text && text === last) {
      stable += 1;
      if (stable >= 3) return true;
    } else {
      stable = 0;
    }
    last = text;
    await sleep(300);
  }
  return false;
}

/** 等待 runtime TUI 进入空闲输入状态（出现输入框占位符），用于自动下发第一条任务消息。 */
export async function waitTuiIdle(
  uuid: string,
  runtimeId: string,
  timeoutSeconds = 25,
): Promise<boolean> {
  const adapter = findRuntime(runtimeId);
  if (!adapter) return false;
  const cfg = loadWatchdogConfig();
  const deadline = Date.now() + timeoutSeconds * 1000;
  while (Date.now() < deadline) {
    const screen = readScreen(uuid);
    if (screen) {
      const info = adapter.classifyScreen(screen, cfg);
      if (info.idle && !info.running) return true;
    }
    await sleep(500);
  }
  return false;
}

export async function sendCommandVerified(
  agentId: string,
  uuid: string,
  command: string,
  timeoutSeconds = 12,
  attempts = 3,
): Promise<boolean> {
  deletePane(agentId);
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) {
      sendText(uuid, '\u0003');
      await sleep(500);
    }
    if (!sendText(uuid, command)) continue;
    const deadline = Date.now() + timeoutSeconds * 1000;
    while (Date.now() < deadline) {
      const record = loadPane(agentId);
      if (record?.sessionUuid === uuid) return true;
      await sleep(300);
    }
  }
  return false;
}

async function waitForRuntime(plans: LaunchPlan[], timeoutSeconds = 20): Promise<string[]> {
  const pending = new Map(plans.map((p) => [p.agentId, p]));
  const deadline = Date.now() + timeoutSeconds * 1000;
  while (pending.size > 0 && Date.now() < deadline) {
    const table = psTable();
    for (const [agentId, plan] of [...pending.entries()]) {
      const adapter = findRuntime(plan.runtime);
      if (!adapter) {
        pending.delete(agentId);
        continue;
      }
      const { pid } = adapter.findPid({ tty: plan.tty, threadId: '' }, table);
      if (pid) pending.delete(agentId);
    }
    if (pending.size > 0) await sleep(500);
  }
  return [...pending.keys()];
}

export interface LaunchResult {
  plans: LaunchPlan[];
  pending: string[];
}

function registerPlan(plan: LaunchPlan): void {
  upsertAgent({
    agentId: plan.agentId,
    project: plan.project,
    version: plan.version,
    repoId: plan.repoId,
    role: plan.role,
    cwd: plan.cwd,
    parentId: plan.parentId,
    runtime: plan.runtime,
    sessionUuid: plan.sessionUuid ?? '',
    tty: plan.tty ?? '',
    threadId: plan.threadId,
    // 新会话启动后还没有 threadId，记录补绑起点，避免误绑同 cwd 的历史 thread。
    bindAfter: plan.threadId ? 0 : Math.floor(Date.now() / 1000),
    branch: gitBranch(plan.cwd),
    registeredAt: 0,
    updatedAt: 0,
  });
  updateAgentsSessionUuid(plan.versionDir, plan.role, plan.repoId, plan.sessionUuid ?? '');
}

/** 在 script 创建出来的分屏里下发启动命令，并登记 agent。 */
export async function launchWithScript(plans: LaunchPlan[], script: string): Promise<LaunchResult> {
  const out = osascript(script, 30);
  const sessionIds = out
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (sessionIds.length < plans.length) {
    throw new Error(`预期 ${plans.length} 个 iTerm session，实际 ${sessionIds.length} 个`);
  }
  const sessionMap = new Map(listItermSessions().map((s) => [s.uuid, s]));

  for (let i = 0; i < plans.length; i++) {
    const plan = plans[i];
    const uuid = sessionIds[i];
    plan.sessionUuid = uuid;
    plan.tty = sessionMap.get(uuid)?.tty ?? '';
    const ready = await waitShellReady(uuid);
    if (!ready) {
      console.warn(`WARN: session ${uuid} 的 shell 未在 15s 内稳定，仍尝试下发。`);
    }
    const ok = await sendCommandVerified(plan.agentId, uuid, plan.command);
    if (!ok) {
      throw new Error(`向 session ${uuid} 下发启动命令后没有收到 pane 注册（已重试 3 次）`);
    }
    registerPlan(plan);
  }

  const pending = await waitForRuntime(plans);
  return { plans, pending };
}

export function newTabScriptFor(plans: LaunchPlan[]): string {
  const script = createTabScript(plans.length);
  if (script === null) {
    throw new Error(`当前布局最多支持 8 个分屏，本次需要 ${plans.length} 个`);
  }
  return script;
}

export function splitScriptFor(anchorUuid: string): string {
  return createSplitScript(anchorUuid);
}
