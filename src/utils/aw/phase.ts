import { AgentDispatch, AgentRecord, AgentWarmup } from './types';

export type AgentPhase = 'warming' | 'not_dispatched' | 'working' | 'completed' | 'attention';

const WORKING_STATES = new Set(['running', 'between_steps']);
const ABNORMAL_STATES = new Set([
  'process_missing',
  'session_missing',
  'session_gone',
  'uuid_ambiguous',
  'screen_unreadable',
  'rollout_missing',
  'aborted_other',
  'input_pending',
]);

export interface DeriveAgentPhaseInput {
  warmup?: AgentWarmup | null;
  dispatch?: AgentDispatch | null;
  /** watchdog / task list 推导出的状态（running / completed / awaiting_input ...）。 */
  state?: string;
  /** watchdog 是否已加载；缺省按已加载处理（乐观，用于只读展示）。 */
  watchdogLoaded?: boolean;
}

/**
 * 推导 Agent 阶段：
 * - 无 warmup / dispatch：旧记录，沿用旧语义（completed / working / attention）。
 * - 有 warmup 且无 dispatch：预热中（warming）或已预热待派发（not_dispatched），
 *   预热完成不算任务完成。
 * - 有 dispatch：按下发后的工作状态判断。
 */
export function deriveAgentPhase(input: DeriveAgentPhaseInput): AgentPhase {
  const { warmup, dispatch, state } = input;
  const watchdogLoaded = input.watchdogLoaded !== false;

  if (dispatch) {
    if (dispatch.status === 'failed') return 'attention';
    if (dispatch.status === 'completed' || state === 'completed') return 'completed';
    if (state === 'aborted_429') return watchdogLoaded ? 'working' : 'attention';
    if (state && ABNORMAL_STATES.has(state)) return 'attention';
    return 'working';
  }

  if (warmup) {
    if (warmup.status === 'failed') return 'attention';
    if (state === 'aborted_429') return watchdogLoaded ? 'working' : 'attention';
    if (state && WORKING_STATES.has(state)) return 'warming';
    if (state && ABNORMAL_STATES.has(state)) return 'attention';
    if (warmup.status === 'ready') return 'not_dispatched';
    // 预热这一轮已结束、尚未收到 task dispatch。
    if (state === 'completed') return 'not_dispatched';
    return 'warming';
  }

  // 旧记录（没有 warmup / dispatch）：保持旧语义。
  if (state === 'completed') return 'completed';
  if (state === 'aborted_429') return watchdogLoaded ? 'working' : 'attention';
  if (state && WORKING_STATES.has(state)) return 'working';
  if (state === 'awaiting_input') return 'attention';
  if (state && state !== 'unknown') return 'attention';
  return 'working';
}

/** Agent 尚未通过 task dispatch 下发工作（且不是旧记录）。 */
export function isNotDispatchedAgent(agent: {
  warmup?: AgentWarmup | null;
  dispatch?: AgentDispatch | null;
}): boolean {
  return Boolean(agent.warmup) && !agent.dispatch;
}

/** 旧记录既没有 warmup 也没有 dispatch：task wait 继续按旧逻辑等待它。 */
export function isLegacyWaitAgent(agent: {
  warmup?: AgentWarmup | null;
  dispatch?: AgentDispatch | null;
}): boolean {
  return !agent.warmup && !agent.dispatch;
}

/** task wait 需要等待（已下发工作或旧记录）的 Agent。 */
export function isWaitableAgent(agent: {
  warmup?: AgentWarmup | null;
  dispatch?: AgentDispatch | null;
}): boolean {
  return Boolean(agent.dispatch) || isLegacyWaitAgent(agent);
}

/**
 * 根据观察到的 state 推进 warmup / dispatch 生命周期（只在观察到更靠后的状态时前进）：
 * - 有 warmup 无 dispatch：预热轮次结束（completed）时 accepted → ready；
 * - 有 dispatch：accepted → working（running / between_steps）→ completed（completed）。
 * 返回 null 表示无需更新。
 */
export function advanceAgentLifecycle(agent: AgentRecord, state: string): AgentRecord | null {
  let warmup = agent.warmup;
  let dispatch = agent.dispatch;
  let changed = false;

  if (warmup && !dispatch && warmup.status === 'accepted' && state === 'completed') {
    warmup = { ...warmup, status: 'ready' };
    changed = true;
  }

  if (dispatch && (dispatch.status === 'accepted' || dispatch.status === 'working')) {
    if (state === 'completed') {
      dispatch = { ...dispatch, status: 'completed' };
      changed = true;
    } else if (WORKING_STATES.has(state) && dispatch.status === 'accepted') {
      dispatch = { ...dispatch, status: 'working' };
      changed = true;
    }
  }

  return changed ? { ...agent, warmup, dispatch } : null;
}
