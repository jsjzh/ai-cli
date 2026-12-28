import { hasUnboundAgents, reconcileBindings } from './bind-auto';
import { listItermSessions, liveSessionUuids, sendText } from './iterm';
import { sleep } from './launch';
import { loadRegistry, loadWatchdogConfig } from './store';
import { AgentRecord, Inspection } from './types';
import { inspectAgent, psTable } from './watchdog';

/** 等待目标空闲的默认上限（秒）；0 表示不设上限。 */
export const SEND_DEFAULT_WAIT_SECONDS = 300;
/** 发送后确认 rollout 出现新轮次的默认窗口（秒）。 */
export const SEND_DEFAULT_CONFIRM_SECONDS = 30;
export const SEND_POLL_INTERVAL_MS = 500;

export type SendStatus = 'sent' | 'busy' | 'wait_timeout' | 'send_failed' | 'unconfirmed';

export interface SendAgentMessageResult {
  status: SendStatus;
  agentId: string;
  state: string;
  sentAt?: number;
  confirmedAt?: number;
  turnId?: string;
  message: string;
}

export interface CommunicationDeps {
  inspect(agent: AgentRecord): Inspection;
  /** 返回 true 只代表 AppleScript 命中，不代表 Agent 已收到。 */
  send(sessionUuid: string, text: string): boolean;
  /** 重新读取 Agent 记录（含自动补绑后的 threadId）。 */
  reload(agentId: string): AgentRecord | null;
  sleep(ms: number): Promise<void>;
  /** Unix 秒。 */
  now(): number;
}

export interface CommunicationContext {
  home?: string;
  workspace?: string | null;
}

export function defaultCommunicationDeps(context: CommunicationContext = {}): CommunicationDeps {
  const { home, workspace } = context;
  return {
    inspect(agent) {
      const cfg = loadWatchdogConfig(home);
      return inspectAgent(agent, cfg, listItermSessions(), psTable(), Date.now() / 1000);
    },
    send: (sessionUuid, text) => sendText(sessionUuid, text),
    reload(agentId) {
      if (hasUnboundAgents(home)) {
        reconcileBindings({ workspace: workspace ?? null, home, liveSessions: liveSessionUuids() });
      }
      return loadRegistry(home).agents[agentId] ?? null;
    },
    sleep,
    now: () => Date.now() / 1000,
  };
}

/** 允许发送消息的状态：新会话待首次输入、或上一轮已完成回到空闲。 */
export function isSafeIdleState(state: string): boolean {
  return state === 'awaiting_input' || state === 'completed';
}

/**
 * 发送前是否真的可以输入：
 * - 状态必须是安全空闲（awaiting_input / completed）；
 * - 屏幕不能还在执行中；
 * - 新会话首次输入（awaiting_input）必须已经出现输入框（TUI 启动完成），
 *   否则刚拉起分屏时会把内容打进未就绪的终端。
 */
export function isReadyForInput(inspection: Inspection): boolean {
  if (!isSafeIdleState(inspection.state)) return false;
  if (inspection.screen.running) return false;
  if (inspection.state === 'awaiting_input') {
    return inspection.screen.idle || inspection.screen.inputPending;
  }
  return true;
}

function notReadyLabel(inspection: Inspection): string {
  if (isSafeIdleState(inspection.state) && !inspection.screen.running) {
    return `${inspection.state}（输入框未就绪）`;
  }
  return inspection.state;
}

export interface SendAgentMessageOptions extends CommunicationContext {
  waitForIdle?: boolean;
  /** 等待空闲的上限秒数；缺省 300，0 表示不设上限。 */
  timeoutSeconds?: number;
  confirmSeconds?: number;
  pollIntervalMs?: number;
  onProgress?: (message: string) => void;
  /** 测试注入：只覆盖需要的依赖。 */
  deps?: Partial<CommunicationDeps>;
}

function resultWith(
  status: SendStatus,
  agent: AgentRecord,
  state: string,
  message: string,
  extra: Partial<SendAgentMessageResult> = {},
): SendAgentMessageResult {
  return { status, agentId: agent.agentId, state, message, ...extra };
}

/**
 * 向指定 Agent 的 iTerm 分屏发送一条消息。
 * - 忙时默认立即返回 busy（不发送）；显式 waitForIdle 才等待安全空闲。
 * - sendText 成功只代表 AppleScript 命中，必须确认 rollout 的 turnId / lastTaskStartedTs 发生变化。
 */
export async function sendAgentMessage(
  agent: AgentRecord,
  text: string,
  options: SendAgentMessageOptions = {},
): Promise<SendAgentMessageResult> {
  const deps: CommunicationDeps = {
    ...defaultCommunicationDeps({ home: options.home, workspace: options.workspace }),
    ...options.deps,
  };
  const pollMs = options.pollIntervalMs ?? SEND_POLL_INTERVAL_MS;
  const waitTimeout = options.timeoutSeconds ?? SEND_DEFAULT_WAIT_SECONDS;
  const confirmSeconds = options.confirmSeconds ?? SEND_DEFAULT_CONFIRM_SECONDS;

  let current = agent;
  let inspection = deps.inspect(current);

  if (!isReadyForInput(inspection)) {
    if (!options.waitForIdle) {
      return resultWith(
        'busy',
        agent,
        inspection.state,
        `Agent ${agent.agentId} 当前不可发送（${notReadyLabel(inspection)}），未发送消息；可加 --wait 等待空闲。`,
      );
    }
    const deadline = waitTimeout > 0 ? deps.now() + waitTimeout : Number.POSITIVE_INFINITY;
    while (!isReadyForInput(inspection)) {
      if (deps.now() >= deadline) {
        return resultWith(
          'wait_timeout',
          agent,
          inspection.state,
          `等待 Agent ${agent.agentId} 空闲超时（${waitTimeout}s，当前 ${notReadyLabel(inspection)}），未发送消息。`,
        );
      }
      options.onProgress?.(`等待 ${agent.agentId} 空闲（当前 ${notReadyLabel(inspection)}）...`);
      await deps.sleep(pollMs);
      const reloaded = deps.reload(agent.agentId);
      if (reloaded) current = reloaded;
      inspection = deps.inspect(current);
    }
  }

  const beforeTurnId = inspection.rollout.turnId || '';
  const beforeStartedTs = inspection.rollout.lastTaskStartedTs || 0;
  const sentAt = deps.now();

  let sent: boolean;
  try {
    sent = deps.send(current.sessionUuid, text);
  } catch {
    sent = false;
  }
  if (!sent) {
    return resultWith(
      'send_failed',
      agent,
      inspection.state,
      `向 Agent ${agent.agentId} 的 iTerm session 发送失败（${current.sessionUuid || '无 session'}）。`,
      { sentAt },
    );
  }

  const confirmDeadline =
    confirmSeconds > 0 ? deps.now() + confirmSeconds : deps.now() + Number.EPSILON;

  const confirmNewTurn = async (): Promise<{
    state: string;
    turnId: string;
    confirmed: boolean;
  }> => {
    for (;;) {
      const reloaded = deps.reload(agent.agentId);
      if (reloaded) current = reloaded;
      const next = deps.inspect(current);
      const turnId = next.rollout.turnId || '';
      if ((turnId && turnId !== beforeTurnId) || next.rollout.lastTaskStartedTs > beforeStartedTs) {
        return { state: next.state, turnId, confirmed: true };
      }
      if (deps.now() >= confirmDeadline) {
        return { state: next.state, turnId, confirmed: false };
      }
      await deps.sleep(pollMs);
    }
  };

  const confirmation = await confirmNewTurn();
  if (confirmation.confirmed) {
    return resultWith(
      'sent',
      agent,
      confirmation.state,
      `消息已发送并确认进入新轮次（${agent.agentId}）。`,
      {
        sentAt,
        confirmedAt: deps.now(),
        turnId: confirmation.turnId || undefined,
      },
    );
  }

  return resultWith(
    'unconfirmed',
    agent,
    confirmation.state,
    `消息已写入 Agent ${agent.agentId} 的终端，但未在 ${confirmSeconds}s 内确认新轮次（可能仍在输入框）。`,
    { sentAt, turnId: confirmation.turnId || undefined },
  );
}
