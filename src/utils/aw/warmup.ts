import { CommunicationDeps, SendAgentMessageResult, sendAgentMessage } from './communication';
import { getErrorMessage } from '../exec';
import { loadRegistry, upsertAgent } from './store';
import { AgentRecord, AgentWarmup } from './types';

export const WARMUP_WAIT_SECONDS = 60;
export const WARMUP_CONFIRM_SECONDS = 30;

/** 空白子 Agent 预热消息：只读约定文档，不开始实现。 */
export function buildWarmupPrompt(versionDir: string): string {
  return (
    '这是任务预热（不是任务派发）。请只做以下只读准备：不要扫描源码、不要修改任何文件、不要 commit、不要开始实现。' +
    '1) 读本仓库 AGENTS.md；' +
    `2) 读版本目录 ${versionDir} 下的 AGENTS.md 与 README.md；` +
    '3) 读本仓库 README.md。' +
    '完成后只输出：预热完成，等待后续 dispatch。'
  );
}

export type WarmupOutcome = 'sent' | 'skipped' | 'failed';

export interface WarmupResult {
  agentId: string;
  outcome: WarmupOutcome;
  detail: string;
}

export interface WarmupAgentOptions {
  workspace: string;
  versionDir: string;
  agent: AgentRecord;
  /** 本次拉起的是全新空白会话（Qoder 启动即绑定 threadId，但仍需预热）。 */
  isNewSession?: boolean;
  home?: string;
  onProgress?: (message: string) => void;
  deps?: Partial<CommunicationDeps>;
  /** 测试注入：替换 sendAgentMessage。 */
  sendMessage?: typeof sendAgentMessage;
  waitSeconds?: number;
  confirmSeconds?: number;
}

function reloadAgent(agent: AgentRecord, home?: string): AgentRecord {
  return loadRegistry(home).agents[agent.agentId] ?? agent;
}

function saveWarmup(agent: AgentRecord, warmup: AgentWarmup, home?: string): void {
  const latest = reloadAgent(agent, home);
  upsertAgent({ ...latest, warmup }, home);
}

/** 该 Agent 是否已经预热过（已发送/已就绪），避免重复发送预热消息。 */
export function hasWarmupDone(agent: Pick<AgentRecord, 'warmup'>): boolean {
  const status = agent.warmup?.status;
  return status === 'accepted' || status === 'ready';
}

/**
 * 给新空白子 Agent 发送预热消息。
 * - 恢复会话（非新会话且已有 threadId）不重复预热；
 * - 已预热（accepted / ready）不重复预热；
 * - Qoder CN 新会话启动即绑定 threadId，按 isNewSession 仍会预热；
 * - 预热失败只返回 failed（调用方告警），不抛错、不阻断任务创建。
 */
export async function warmupAgent(options: WarmupAgentOptions): Promise<WarmupResult> {
  const { agent } = options;
  if (agent.role === 'main') {
    return { agentId: agent.agentId, outcome: 'skipped', detail: '主 Agent 不走子 Agent 预热' };
  }
  if (hasWarmupDone(agent)) {
    return { agentId: agent.agentId, outcome: 'skipped', detail: '已完成预热，不重复发送' };
  }
  if (!options.isNewSession && agent.threadId) {
    return { agentId: agent.agentId, outcome: 'skipped', detail: '已有 threadId，不重复预热' };
  }

  saveWarmup(agent, { status: 'pending' }, options.home);
  const send = options.sendMessage ?? sendAgentMessage;
  let result: SendAgentMessageResult;
  try {
    result = await send(agent, buildWarmupPrompt(options.versionDir), {
      waitForIdle: true,
      timeoutSeconds: options.waitSeconds ?? WARMUP_WAIT_SECONDS,
      confirmSeconds: options.confirmSeconds ?? WARMUP_CONFIRM_SECONDS,
      workspace: options.workspace,
      home: options.home,
      onProgress: options.onProgress,
      deps: options.deps,
    });
  } catch (error) {
    const message = getErrorMessage(error);
    saveWarmup(agent, { status: 'failed', error: message }, options.home);
    return { agentId: agent.agentId, outcome: 'failed', detail: message };
  }

  if (result.status === 'sent') {
    saveWarmup(
      agent,
      { status: 'accepted', sentAt: result.sentAt, confirmedAt: result.confirmedAt },
      options.home,
    );
    return { agentId: agent.agentId, outcome: 'sent', detail: result.message };
  }

  saveWarmup(
    agent,
    {
      status: 'failed',
      ...(result.sentAt ? { sentAt: result.sentAt } : {}),
      error: result.message,
    },
    options.home,
  );
  return { agentId: agent.agentId, outcome: 'failed', detail: result.message };
}

export interface WarmupBatchOptions {
  workspace: string;
  versionDir: string;
  agents: AgentRecord[];
  /** 判定某个 Agent 本次是否全新空白会话。 */
  isNewSession: (agent: AgentRecord) => boolean;
  home?: string;
  onProgress?: (message: string) => void;
  deps?: Partial<CommunicationDeps>;
  sendMessage?: typeof sendAgentMessage;
  waitSeconds?: number;
  confirmSeconds?: number;
  /** 每处理完一个 Agent 回调（用于即时告警）。 */
  onResult?: (result: WarmupResult) => void;
}

/** 串行预热多个子 Agent，避免同时向多个新分屏输入。 */
export async function warmupAgents(options: WarmupBatchOptions): Promise<WarmupResult[]> {
  const results: WarmupResult[] = [];
  for (const agent of options.agents) {
    if (agent.role === 'main') continue;
    const result = await warmupAgent({
      workspace: options.workspace,
      versionDir: options.versionDir,
      agent,
      isNewSession: options.isNewSession(agent),
      home: options.home,
      onProgress: options.onProgress,
      deps: options.deps,
      sendMessage: options.sendMessage,
      waitSeconds: options.waitSeconds,
      confirmSeconds: options.confirmSeconds,
    });
    results.push(result);
    options.onResult?.(result);
  }
  return results;
}
