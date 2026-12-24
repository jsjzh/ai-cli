import fs from 'fs';
import { updateAgentsThread } from './agents';
import { bindLockPath, expandHome, versionDir } from './paths';
import { agentRuntimeId, findRuntime } from './runtimes';
import { acquirePathLock, loadRegistry, logEvent, releasePathLock, upsertAgent } from './store';

export interface ReconcileOptions {
  /** workspace 路径；提供后会同时回填版本 AGENTS.md 的 codex cli session。 */
  workspace?: string | null;
  home?: string;
  codexHome?: string;
  /** 存活分屏集合；传入时只补绑仍存活的会话，null 表示未知、不做过滤。 */
  liveSessions?: Set<string> | null;
  /** 测试注入：按 cwd 反查 thread id。 */
  findThreadByCwd?: (cwd: string, minCreatedAt: number, codexHome?: string) => string | null;
}

export interface ReconcileResult {
  agentId: string;
  threadId: string;
}

const CREATED_AT_SLACK_SECONDS = 5;

/** 是否还有未绑定 threadId 的 Agent；用于跳过不必要的 cwd 反查。 */
export function hasUnboundAgents(home?: string): boolean {
  return Object.values(loadRegistry(home).agents).some((agent) => !agent.threadId);
}

/** 仍在等待 Codex thread 落库的 Agent（存活但未绑定）；用于决定 bind-watch 是否继续等。 */
export function pendingBindAgents(
  options: { home?: string; liveSessions?: Set<string> | null } = {},
): string[] {
  return Object.values(loadRegistry(options.home).agents)
    .filter((agent) => !agent.threadId)
    .filter(
      (agent) =>
        !options.liveSessions || !agent.sessionUuid || options.liveSessions.has(agent.sessionUuid),
    )
    .map((agent) => agent.agentId);
}

/**
 * 为还没绑定 threadId 的 Agent 按 cwd 反查 Codex thread 并自动补绑。
 * 只接受唯一命中且未被其他 Agent 占用的 thread；无法确定时不做任何猜测。
 */
export function reconcileBindings(options: ReconcileOptions = {}): ReconcileResult[] {
  // registry / AGENTS.md 都是读改写：拿不到锁说明别的进程正在补绑，交给它即可。
  const lockFile = bindLockPath(options.home);
  if (!acquirePathLock(lockFile, CREATED_AT_SLACK_SECONDS + 60)) return [];
  try {
    return reconcileBindingsLocked(options);
  } finally {
    releasePathLock(lockFile);
  }
}

function reconcileBindingsLocked(options: ReconcileOptions): ReconcileResult[] {
  const registry = loadRegistry(options.home);
  const injected = options.findThreadByCwd;
  const lookupSession = (runtimeId: string, cwd: string, minCreatedAt: number): string | null => {
    if (injected) return injected(cwd, minCreatedAt, options.codexHome);
    const adapter = findRuntime(runtimeId);
    return adapter ? adapter.findSessionByCwd(cwd, { minCreatedAt }) : null;
  };

  const used = new Set(
    Object.values(registry.agents)
      .map((agent) => agent.threadId)
      .filter((threadId): threadId is string => Boolean(threadId)),
  );

  const bound: ReconcileResult[] = [];
  for (const agent of Object.values(registry.agents)) {
    if (agent.threadId) continue;
    if (options.liveSessions && !options.liveSessions.has(agent.sessionUuid)) continue;
    const cwd = expandHome(agent.cwd || '');
    if (!cwd || !fs.existsSync(cwd)) continue;

    const since = Math.max(agent.registeredAt || 0, agent.bindAfter || 0);
    const minCreatedAt = Math.max(0, Math.floor(since) - CREATED_AT_SLACK_SECONDS);
    const runtimeId = agentRuntimeId(agent);
    const threadId = lookupSession(runtimeId, cwd, minCreatedAt);
    if (!threadId || used.has(threadId)) continue;

    upsertAgent({ ...agent, threadId, bindAfter: 0 }, options.home);
    used.add(threadId);

    if (options.workspace) {
      const dir = versionDir(options.workspace, agent.project, agent.version);
      if (fs.existsSync(dir)) {
        updateAgentsThread(dir, agent.role, agent.repoId, threadId, runtimeId);
      }
    }
    logEvent('bind_auto', { agentId: agent.agentId, threadId }, options.home);
    bound.push({ agentId: agent.agentId, threadId });
  }
  return bound;
}

export interface ReconcileLaunchedResult {
  bound: ReconcileResult[];
  unbound: string[];
}

/** 拉起分屏后立刻尝试补绑；返回仍未绑定的 agentId（等 thread 落库后由后续命令补绑）。 */
export function reconcileLaunched(
  options: ReconcileOptions,
  plans: { agentId: string; threadId: string }[],
): ReconcileLaunchedResult {
  const bound = reconcileBindings(options);
  const boundIds = new Set(bound.map((item) => item.agentId));
  const unbound = plans
    .filter((plan) => !plan.threadId && !boundIds.has(plan.agentId))
    .map((plan) => plan.agentId);
  return { bound, unbound };
}
