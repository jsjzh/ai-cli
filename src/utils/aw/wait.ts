import { expandHome } from './paths';
import { AgentRecord } from './types';

export const WAIT_DEFAULT_TIMEOUT_SECONDS = 1800;
export const WAIT_DEFAULT_INTERVAL_SECONDS = 5;

export interface WaitTarget {
  project: string;
  version: string;
  parentId?: string | null;
}

export interface WaitDecision {
  done: boolean;
  reason: 'waiting' | 'all_completed' | 'attention';
}

export function parseSecondsFlag(
  value: string | boolean | undefined,
  fallback: number,
  minSeconds: number,
): number | null {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minSeconds) return null;
  return parsed;
}

export function isAgentWorkingState(state: string | undefined): boolean {
  return state === 'running' || state === 'between_steps';
}

export function findCurrentMainAgent(
  agents: AgentRecord[],
  options: { agentId?: string; threadId?: string; cwd?: string },
): AgentRecord | null {
  // 注入的 AW_AGENT_ID 是最可靠的身份：不依赖任何 runtime 专属环境变量。
  const agentId = options.agentId?.trim() ?? '';
  if (agentId) {
    const matched = agents.find((agent) => agent.role === 'main' && agent.agentId === agentId);
    if (matched) return matched;
  }

  const threadId = options.threadId?.trim() ?? '';
  if (threadId) {
    const matched = agents.filter((agent) => agent.role === 'main' && agent.threadId === threadId);
    if (matched.length === 1) return matched[0];
  }

  const cwd = options.cwd ? expandHome(options.cwd) : '';
  if (!cwd) return null;
  const matched = agents.filter(
    (agent) => agent.role === 'main' && agent.cwd && expandHome(agent.cwd) === cwd,
  );
  return matched.length === 1 ? matched[0] : null;
}

export function selectWaitAgents(agents: AgentRecord[], target: WaitTarget): AgentRecord[] {
  return agents
    .filter(
      (agent) =>
        agent.project === target.project &&
        agent.version === target.version &&
        agent.role !== 'main',
    )
    .filter((agent) => !target.parentId || agent.parentId === target.parentId)
    .sort((a, b) => a.agentId.localeCompare(b.agentId));
}

/**
 * 等待子 Agent 全部完成；任一子 Agent 需要主 Agent 处理时提前返回。
 * 429 在 watchdog 已加载时继续等待自动续跑，不把中断状态交给主 Agent 手工处理。
 */
export function decideWait(states: string[], watchdogLoaded: boolean): WaitDecision {
  if (states.length === 0) return { done: true, reason: 'all_completed' };

  const attention = states.some((state) => {
    if (state === 'completed' || isAgentWorkingState(state)) return false;
    if (state === 'aborted_429') return !watchdogLoaded;
    return true;
  });
  if (attention) return { done: true, reason: 'attention' };
  if (states.every((state) => state === 'completed')) {
    return { done: true, reason: 'all_completed' };
  }
  return { done: false, reason: 'waiting' };
}
