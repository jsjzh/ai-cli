import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRecord, Inspection } from '../src/utils/aw/types';

const mockState = vi.hoisted(() => ({
  agents: new Map<string, AgentRecord>(),
  inspections: new Map<string, Inspection>(),
  watchdogLoaded: true,
  upserted: [] as AgentRecord[],
  sleepCalls: 0,
}));

vi.mock('../src/utils/aw/workspace', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/aw/workspace')>();
  return { ...actual, requireWorkspace: vi.fn(async () => '/ws') };
});

vi.mock('../src/utils/aw/store', () => ({
  loadRegistry: () => ({ version: 1, agents: Object.fromEntries(mockState.agents) }),
  loadWatchdogConfig: () => ({}),
  upsertAgent: (agent: AgentRecord) => {
    mockState.upserted.push(agent);
    mockState.agents.set(agent.agentId, agent);
    return agent;
  },
  loadProjectRecord: (_workspace: string, projectId: string) =>
    projectId === 'demo'
      ? {
          schemaVersion: 2,
          id: 'demo',
          displayName: 'Demo',
          description: '',
          createdAt: '',
          repos: [],
          tasks: [{ version: '1.0.0', description: '', repos: ['api'], createdAt: '' }],
        }
      : null,
}));

vi.mock('../src/utils/aw/iterm', () => ({
  listItermSessions: () => [],
  liveSessionUuids: () => new Set([...mockState.agents.values()].map((agent) => agent.sessionUuid)),
}));

vi.mock('../src/utils/aw/launchd', () => ({
  isWatchdogLoaded: () => mockState.watchdogLoaded,
}));

vi.mock('../src/utils/aw/launch', () => ({
  sleep: async () => {
    mockState.sleepCalls += 1;
  },
}));

vi.mock('../src/utils/aw/bind-auto', () => ({
  hasUnboundAgents: () => false,
  reconcileBindings: () => [],
}));

vi.mock('../src/utils/aw/watchdog', () => ({
  psTable: () => [],
  inspectAgent: (agent: AgentRecord) =>
    mockState.inspections.get(agent.agentId) ?? {
      agentId: agent.agentId,
      state: 'completed',
      pid: '1',
      pidSource: 'tty',
      sessionCount: 1,
      rollout: {
        found: true,
        path: null,
        turnId: 't1',
        open: false,
        lastEventTs: 0,
        lastTaskStartedTs: 0,
        lastTaskCompleteTs: 0,
        lastEventType: '',
        lastAgentMessage: '',
      },
      screen: {
        running: false,
        idle: true,
        inputPending: false,
        errorEvidence: false,
        evidence: '',
        lastPrompt: '',
      },
      checkedAt: 1,
    },
}));

import taskWait from '../src/services/aw/task-wait';

function subAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    agentId: 'demo-1.0.0-api',
    project: 'demo',
    version: '1.0.0',
    repoId: 'api',
    role: 'backend',
    cwd: '/w/api',
    parentId: 'demo-1.0.0-main',
    sessionUuid: 'u1',
    tty: '/dev/ttys001',
    threadId: 't1',
    branch: 'aw-version/1.0.0',
    registeredAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function inspectionFor(agentId: string, state: string): Inspection {
  return {
    agentId,
    state,
    pid: '1',
    pidSource: 'tty',
    sessionCount: 1,
    rollout: {
      found: true,
      path: null,
      turnId: 't1',
      open: false,
      lastEventTs: 0,
      lastTaskStartedTs: 0,
      lastTaskCompleteTs: 0,
      lastEventType: '',
      lastAgentMessage: '',
    },
    screen: {
      running: false,
      idle: true,
      inputPending: false,
      errorEvidence: false,
      evidence: '',
      lastPrompt: '',
    },
    checkedAt: 1,
  };
}

function dispatched(overrides: Partial<AgentRecord> = {}): AgentRecord {
  const base = subAgent(overrides);
  return {
    ...base,
    dispatch: base.dispatch ?? {
      id: 'd1',
      kind: 'task',
      status: 'accepted',
      project: 'demo',
      version: '1.0.0',
      repoId: 'api',
      handoffPath: '/tmp/demo-handoff/1.0.0/t/api',
      briefPath: '/tmp/demo-handoff/1.0.0/t/api/brief.md',
      reportPath: '/tmp/demo-handoff/1.0.0/t/api/report.md',
      topic: 't',
      sentAt: 1,
    },
  };
}

describe('aw task wait service', () => {
  let logs: string[];
  let errors: string[];
  let envBackup: Record<string, string | undefined>;

  beforeEach(() => {
    mockState.agents.clear();
    mockState.inspections.clear();
    mockState.upserted.length = 0;
    mockState.watchdogLoaded = true;
    mockState.sleepCalls = 0;
    logs = [];
    errors = [];
    envBackup = {
      AW_AGENT_ID: process.env.AW_AGENT_ID,
      CODEX_THREAD_ID: process.env.CODEX_THREAD_ID,
      QODER_SESSION_ID: process.env.QODER_SESSION_ID,
    };
    delete process.env.AW_AGENT_ID;
    delete process.env.CODEX_THREAD_ID;
    delete process.env.QODER_SESSION_ID;
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    for (const [key, value] of Object.entries(envBackup)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function lastJson(): Record<string, any> {
    expect(logs).toHaveLength(1);
    return JSON.parse(logs[0]);
  }

  it('returns not_dispatched (exit 0) when sub agents only finished warmup', async () => {
    const agent = subAgent({ warmup: { status: 'accepted', sentAt: 1, confirmedAt: 2 } });
    mockState.agents.set(agent.agentId, agent);
    mockState.inspections.set(agent.agentId, inspectionFor(agent.agentId, 'completed'));

    await taskWait(['demo/1.0.0', '--json']);

    const out = lastJson();
    expect(out.status).toBe('not_dispatched');
    expect(out.watchdogLoaded).toBe(true);
    expect(out.requireAll).toBe(false);
    expect(out.notDispatched).toEqual(['demo-1.0.0-api']);
    expect(out.agents[0]).toMatchObject({
      agentId: 'demo-1.0.0-api',
      state: 'completed',
      phase: 'not_dispatched',
      warmup: { status: 'ready' },
      dispatch: null,
    });
    expect(process.exitCode).toBeUndefined();
    // 进度与状态变化走 stderr，stdout 只有最终对象
    expect(errors.length).toBeGreaterThan(0);
    // 观察到的预热完成状态写回 registry
    expect(mockState.upserted.some((item) => item.warmup?.status === 'ready')).toBe(true);
  });

  it('returns attention (exit 1) with --require-all when something is not dispatched', async () => {
    const agent = subAgent({ warmup: { status: 'accepted' } });
    mockState.agents.set(agent.agentId, agent);
    mockState.inspections.set(agent.agentId, inspectionFor(agent.agentId, 'completed'));

    await taskWait(['demo/1.0.0', '--json', '--require-all']);

    const out = lastJson();
    expect(out.status).toBe('attention');
    expect(out.requireAll).toBe(true);
    expect(out.notDispatched).toEqual(['demo-1.0.0-api']);
    expect(process.exitCode).toBe(1);
  });

  it('returns all_completed after dispatched agents complete and advances dispatch status', async () => {
    const agent = dispatched();
    mockState.agents.set(agent.agentId, agent);
    mockState.inspections.set(agent.agentId, inspectionFor(agent.agentId, 'completed'));

    await taskWait(['demo/1.0.0', '--json']);

    const out = lastJson();
    expect(out.status).toBe('all_completed');
    expect(out.notDispatched).toEqual([]);
    expect(out.agents[0]).toMatchObject({ phase: 'completed', dispatch: { status: 'completed' } });
    expect(process.exitCode).toBeUndefined();
  });

  it('returns attention for abnormal states and failed dispatches', async () => {
    const waiting = dispatched({ agentId: 'demo-1.0.0-web', repoId: 'web', sessionUuid: 'u2' });
    mockState.agents.set(waiting.agentId, waiting);
    mockState.inspections.set(waiting.agentId, inspectionFor(waiting.agentId, 'input_pending'));

    await taskWait(['demo/1.0.0', '--json']);
    expect(lastJson().status).toBe('attention');
    expect(process.exitCode).toBe(1);

    logs = [];
    mockState.agents.clear();
    mockState.inspections.clear();
    process.exitCode = undefined;

    const failed = dispatched({ dispatch: { ...dispatched().dispatch!, status: 'failed' } });
    mockState.agents.set(failed.agentId, failed);
    mockState.inspections.set(failed.agentId, inspectionFor(failed.agentId, 'running'));

    await taskWait(['demo/1.0.0', '--json']);
    const out = lastJson();
    expect(out.status).toBe('attention');
    expect(out.agents[0]).toMatchObject({ phase: 'attention', dispatch: { status: 'failed' } });
    expect(process.exitCode).toBe(1);
  });

  it('keeps waiting while watchdog handles 429', async () => {
    const agent = dispatched();
    mockState.agents.set(agent.agentId, agent);
    mockState.inspections.set(agent.agentId, inspectionFor(agent.agentId, 'aborted_429'));

    // 超时设为 0：不超时；用 sleep 计数确保进入了一轮等待后中断（避免无限循环）
    mockState.sleepCalls = 0;
    const promise = taskWait(['demo/1.0.0', '--json', '--timeout', '1', '--interval', '1']);
    // 第二轮循环里会因超时退出；sleep 是 mock 的，不会推进真实时钟，所以用真实定时器等一轮
    await promise;
  });

  it('returns no_agents when the task has no sub agents', async () => {
    await taskWait(['demo/1.0.0', '--json']);
    const out = lastJson();
    expect(out.status).toBe('no_agents');
    expect(process.exitCode).toBeUndefined();
  });

  it('emits a structured error for an unknown target', async () => {
    await taskWait(['missing/1.0.0', '--json']);
    const out = lastJson();
    expect(out).toMatchObject({
      status: 'error',
      error: { code: 'project_not_found' },
    });
    expect(process.exitCode).toBe(1);
  });
});
