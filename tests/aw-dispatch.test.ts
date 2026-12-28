import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { isReadyForInput, isSafeIdleState, sendAgentMessage } from '../src/utils/aw/communication';
import {
  appendReportReceipt,
  cleanupHandoff,
  handoffDir,
  handoffTopicFromBrief,
  prepareHandoff,
  sanitizeHandoffTopic,
} from '../src/utils/aw/handoff';
import {
  advanceAgentLifecycle,
  deriveAgentPhase,
  isLegacyWaitAgent,
  isNotDispatchedAgent,
  isWaitableAgent,
} from '../src/utils/aw/phase';
import { buildStatusJson } from '../src/utils/aw/status';
import { loadRegistry } from '../src/utils/aw/store';
import { AgentRecord, Inspection, ProjectRecord } from '../src/utils/aw/types';
import { buildWarmupPrompt, hasWarmupDone, warmupAgent } from '../src/utils/aw/warmup';
import { parseArgs } from '../src/utils/aw/workspace';

const tmpRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tmpRoots) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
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

function makeInspection(state: string, overrides: Partial<Inspection> = {}): Inspection {
  return {
    agentId: 'demo-1.0.0-api',
    state,
    pid: '123',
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
    ...overrides,
  };
}

describe('aw parseArgs flags', () => {
  it('does not swallow positionals for --wait / --require-all and reads --timeout', () => {
    expect(parseArgs(['--wait', 'demo/1.0.0', '--require-all'])).toEqual({
      positional: ['demo/1.0.0'],
      flags: { wait: true, 'require-all': true },
    });
    expect(parseArgs(['demo/1.0.0', 'api', '--wait', '--timeout', '60'])).toEqual({
      positional: ['demo/1.0.0', 'api'],
      flags: { wait: true, timeout: '60' },
    });
  });
});

describe('aw handoff', () => {
  it('copies the brief into a 700 dir and creates an empty report without copying README', () => {
    const root = makeTempDir('aw-handoff-');
    const briefDir = path.join(root, 'src', '支付改版');
    fs.mkdirSync(briefDir, { recursive: true });
    fs.writeFileSync(path.join(briefDir, 'README.md'), 'internal readme\n', 'utf8');
    const brief = path.join(briefDir, 'brief.md');
    fs.writeFileSync(brief, '# brief\n', 'utf8');

    const paths = prepareHandoff({
      project: 'demo',
      version: '1.2.0',
      repoId: 'api',
      briefSource: brief,
      tmpRoot: root,
    });
    expect(paths.topic).toBe('支付改版');
    expect(paths.handoffPath).toBe(path.join(root, 'demo-handoff', '1.2.0', '支付改版', 'api'));
    expect(fs.statSync(paths.handoffPath).mode & 0o777).toBe(0o700);
    expect(fs.readFileSync(paths.briefPath, 'utf8')).toBe('# brief\n');
    expect(fs.readFileSync(paths.reportPath, 'utf8')).toBe('');
    expect(fs.existsSync(path.join(paths.handoffPath, 'README.md'))).toBe(false);
    expect(fs.readdirSync(paths.handoffPath).sort()).toEqual(['brief.md', 'report.md']);
  });

  it('keeps an existing non-empty report and rejects unsafe segments', () => {
    const root = makeTempDir('aw-handoff-');
    const briefDir = path.join(root, 'work');
    fs.mkdirSync(briefDir, { recursive: true });
    const brief = path.join(briefDir, 'brief.md');
    fs.writeFileSync(brief, '# brief\n', 'utf8');
    const first = prepareHandoff({
      project: 'demo',
      version: '1.2.0',
      repoId: 'api',
      briefSource: brief,
      tmpRoot: root,
    });
    fs.writeFileSync(first.reportPath, 'existing receipt\n', 'utf8');
    const second = prepareHandoff({
      project: 'demo',
      version: '1.2.0',
      repoId: 'api',
      briefSource: brief,
      tmpRoot: root,
    });
    expect(fs.readFileSync(second.reportPath, 'utf8')).toBe('existing receipt\n');

    expect(() =>
      prepareHandoff({
        project: 'demo',
        version: '../1.2.0',
        repoId: 'api',
        briefSource: brief,
        tmpRoot: root,
      }),
    ).toThrow();
    expect(() => handoffDir('demo', '1.2.0', 'work', '../api', root)).toThrow();
  });

  it('sanitizes topics and derives topic from the brief parent dir', () => {
    expect(sanitizeHandoffTopic('../evil')).toBe('evil');
    expect(sanitizeHandoffTopic('a/b')).toBe('a-b');
    expect(sanitizeHandoffTopic('a..b')).toBe('a.b');
    expect(sanitizeHandoffTopic('')).toBe('task');
    expect(sanitizeHandoffTopic('..')).toBe('task');
    expect(handoffTopicFromBrief('/tmp/src/需求 1/brief.md')).toBe('需求-1');
  });

  it('appends receipts without overwriting and cleans up on demand', () => {
    const root = makeTempDir('aw-handoff-');
    const briefDir = path.join(root, 'work');
    fs.mkdirSync(briefDir, { recursive: true });
    const brief = path.join(briefDir, 'brief.md');
    fs.writeFileSync(brief, '# brief\n', 'utf8');
    const paths = prepareHandoff({
      project: 'demo',
      version: '1.2.0',
      repoId: 'api',
      briefSource: brief,
      tmpRoot: root,
    });
    appendReportReceipt(paths.reportPath, 'first');
    appendReportReceipt(paths.reportPath, 'second');
    expect(fs.readFileSync(paths.reportPath, 'utf8')).toBe('first\n\nsecond\n');

    expect(cleanupHandoff('demo', '1.2.0', root)).toEqual({
      removed: true,
      path: path.join(root, 'demo-handoff', '1.2.0'),
    });
    expect(fs.existsSync(path.join(root, 'demo-handoff'))).toBe(false);
    expect(cleanupHandoff('demo', '1.2.0', root).removed).toBe(false);
    const invalid = cleanupHandoff('../demo', '1.2.0', root);
    expect(invalid.removed).toBe(false);
    expect(invalid.error).toBeTruthy();
  });
});

describe('aw communication', () => {
  it('sends when idle and confirms a new rollout turn', async () => {
    const agent = makeAgent();
    let now = 1000;
    let calls = 0;
    let sentText = '';
    const inspections = [
      makeInspection('completed', {
        rollout: { ...makeInspection('completed').rollout, turnId: 't1' },
      }),
      makeInspection('running', {
        rollout: { ...makeInspection('completed').rollout, turnId: 't2' },
      }),
    ];
    const result = await sendAgentMessage(agent, 'hello', {
      confirmSeconds: 5,
      pollIntervalMs: 100,
      deps: {
        inspect: () => inspections[Math.min(calls++, inspections.length - 1)],
        send: (_uuid, text) => {
          sentText = text;
          return true;
        },
        reload: () => null,
        sleep: async (ms) => {
          now += ms / 1000;
        },
        now: () => now,
      },
    });
    expect(sentText).toBe('hello');
    expect(result).toMatchObject({
      status: 'sent',
      agentId: agent.agentId,
      state: 'running',
      sentAt: 1000,
      confirmedAt: 1000,
      turnId: 't2',
    });
  });

  it('returns busy without sending when the agent is working', async () => {
    const agent = makeAgent();
    let sent = false;
    const result = await sendAgentMessage(agent, 'hello', {
      deps: {
        inspect: () => makeInspection('running'),
        send: () => {
          sent = true;
          return true;
        },
        reload: () => null,
        sleep: async () => undefined,
        now: () => 1000,
      },
    });
    expect(sent).toBe(false);
    expect(result.status).toBe('busy');
  });

  it('waits for the input box before sending to an awaiting_input agent', async () => {
    const agent = makeAgent();
    const notReady = makeInspection('awaiting_input', {
      screen: {
        running: false,
        idle: false,
        inputPending: false,
        errorEvidence: false,
        evidence: '',
        lastPrompt: '',
      },
    });
    let sent = false;
    const result = await sendAgentMessage(agent, 'hello', {
      deps: {
        inspect: () => notReady,
        send: () => {
          sent = true;
          return true;
        },
        reload: () => null,
        sleep: async () => undefined,
        now: () => 1000,
      },
    });
    expect(sent).toBe(false);
    expect(result.status).toBe('busy');
    expect(result.message).toContain('输入框未就绪');

    const ready = makeInspection('awaiting_input', {
      screen: {
        running: false,
        idle: true,
        inputPending: false,
        errorEvidence: false,
        evidence: '',
        lastPrompt: '',
      },
    });
    const afterSend = makeInspection('awaiting_input', {
      rollout: { ...makeInspection('awaiting_input').rollout, turnId: 't9' },
    });
    let calls = 0;
    const sentResult = await sendAgentMessage(agent, 'hello', {
      deps: {
        inspect: () => (calls++ === 0 ? ready : afterSend),
        send: () => true,
        reload: () => null,
        sleep: async () => undefined,
        now: () => 1000,
      },
    });
    expect(sentResult.status).toBe('sent');
  });

  it('waits for idle with --wait and times out with wait_timeout', async () => {
    const agent = makeAgent();
    let now = 1000;
    let calls = 0;
    const running = makeInspection('running');
    const idle = makeInspection('completed', {
      rollout: { ...makeInspection('completed').rollout, turnId: 't1' },
    });
    const started = makeInspection('running', {
      rollout: { ...makeInspection('completed').rollout, turnId: 't2' },
    });
    const waited = await sendAgentMessage(agent, 'hello', {
      waitForIdle: true,
      timeoutSeconds: 5,
      confirmSeconds: 5,
      pollIntervalMs: 1000,
      deps: {
        inspect: () => {
          const index = calls++;
          if (index === 0) return running;
          if (index === 1) return idle;
          return started;
        },
        send: () => true,
        reload: () => null,
        sleep: async (ms) => {
          now += ms / 1000;
        },
        now: () => now,
      },
    });
    expect(waited.status).toBe('sent');

    const timedOut = await sendAgentMessage(agent, 'hello', {
      waitForIdle: true,
      timeoutSeconds: 2,
      pollIntervalMs: 1000,
      deps: {
        inspect: () => running,
        send: () => true,
        reload: () => null,
        sleep: async (ms) => {
          now += ms / 1000;
        },
        now: () => now,
      },
    });
    expect(timedOut.status).toBe('wait_timeout');
  });

  it('reports send_failed and unconfirmed distinctly', async () => {
    const agent = makeAgent();
    const failed = await sendAgentMessage(agent, 'hello', {
      deps: {
        inspect: () => makeInspection('completed'),
        send: () => false,
        reload: () => null,
        sleep: async () => undefined,
        now: () => 1000,
      },
    });
    expect(failed.status).toBe('send_failed');
    expect(failed.sentAt).toBe(1000);

    let now = 1000;
    const unconfirmed = await sendAgentMessage(agent, 'hello', {
      confirmSeconds: 2,
      pollIntervalMs: 1000,
      deps: {
        inspect: () => makeInspection('completed'),
        send: () => true,
        reload: () => null,
        sleep: async (ms) => {
          now += ms / 1000;
        },
        now: () => now,
      },
    });
    expect(unconfirmed.status).toBe('unconfirmed');
    expect(unconfirmed.sentAt).toBe(1000);
  });

  it('classifies safe idle states and input readiness', () => {
    expect(isSafeIdleState('awaiting_input')).toBe(true);
    expect(isSafeIdleState('completed')).toBe(true);
    expect(isSafeIdleState('running')).toBe(false);
    expect(isReadyForInput(makeInspection('running'))).toBe(false);
    expect(isReadyForInput(makeInspection('completed'))).toBe(true);
    expect(
      isReadyForInput(
        makeInspection('completed', {
          screen: {
            running: true,
            idle: false,
            inputPending: false,
            errorEvidence: false,
            evidence: '',
            lastPrompt: '',
          },
        }),
      ),
    ).toBe(false);
  });
});

describe('aw warmup', () => {
  it('builds a read-only prompt and knows done statuses', () => {
    const prompt = buildWarmupPrompt('/w/p/1.0.0');
    expect(prompt).toContain('不要修改任何文件');
    expect(prompt).toContain('/w/p/1.0.0');
    expect(hasWarmupDone(makeAgent({ warmup: { status: 'accepted' } }))).toBe(true);
    expect(hasWarmupDone(makeAgent({ warmup: { status: 'ready' } }))).toBe(true);
    expect(hasWarmupDone(makeAgent({ warmup: { status: 'failed' } }))).toBe(false);
    expect(hasWarmupDone(makeAgent())).toBe(false);
  });

  it('warms new sessions serially, records accepted, and skips repeated runs', async () => {
    const home = makeTempDir('aw-warmup-home-');
    const agent = makeAgent({ threadId: '' });
    const sent: string[] = [];
    const sendMessage = async (_agent: AgentRecord, text: string) => {
      sent.push(text);
      return {
        status: 'sent' as const,
        agentId: agent.agentId,
        state: 'running',
        sentAt: 10,
        confirmedAt: 12,
        message: 'sent',
      };
    };
    const first = await warmupAgent({
      workspace: '/w',
      versionDir: '/w/p/1.0.0',
      agent,
      isNewSession: true,
      home,
      sendMessage,
    });
    expect(first.outcome).toBe('sent');
    expect(sent).toHaveLength(1);
    expect(loadRegistry(home).agents[agent.agentId].warmup).toMatchObject({
      status: 'accepted',
      sentAt: 10,
      confirmedAt: 12,
    });

    const second = await warmupAgent({
      workspace: '/w',
      versionDir: '/w/p/1.0.0',
      agent: loadRegistry(home).agents[agent.agentId],
      isNewSession: true,
      home,
      sendMessage,
    });
    expect(second.outcome).toBe('skipped');
    expect(sent).toHaveLength(1);
  });

  it('skips restored sessions and main agents, but warms Qoder new sessions with a thread', async () => {
    const home = makeTempDir('aw-warmup-home-');
    const sendMessage = async (target: AgentRecord) => ({
      status: 'sent' as const,
      agentId: target.agentId,
      state: 'running',
      sentAt: 1,
      confirmedAt: 2,
      message: 'sent',
    });
    const main = await warmupAgent({
      workspace: '/w',
      versionDir: '/w/p/1.0.0',
      agent: makeAgent({ agentId: 'demo-1.0.0-main', role: 'main', repoId: '' }),
      isNewSession: true,
      home,
      sendMessage,
    });
    expect(main.outcome).toBe('skipped');

    const restored = await warmupAgent({
      workspace: '/w',
      versionDir: '/w/p/1.0.0',
      agent: makeAgent({ threadId: 'existing-thread' }),
      isNewSession: false,
      home,
      sendMessage,
    });
    expect(restored.outcome).toBe('skipped');

    const qoderNew = await warmupAgent({
      workspace: '/w',
      versionDir: '/w/p/1.0.0',
      agent: makeAgent({ threadId: 'qoder-thread' }),
      isNewSession: true,
      home,
      sendMessage,
    });
    expect(qoderNew.outcome).toBe('sent');
  });

  it('records failed without throwing when sending fails', async () => {
    const home = makeTempDir('aw-warmup-home-');
    const agent = makeAgent({ threadId: '' });
    const busy = await warmupAgent({
      workspace: '/w',
      versionDir: '/w/p/1.0.0',
      agent,
      isNewSession: true,
      home,
      sendMessage: async (target) => ({
        status: 'busy',
        agentId: target.agentId,
        state: 'running',
        message: 'busy',
      }),
    });
    expect(busy.outcome).toBe('failed');
    expect(loadRegistry(home).agents[agent.agentId].warmup?.status).toBe('failed');

    const thrown = await warmupAgent({
      workspace: '/w',
      versionDir: '/w/p/1.0.0',
      agent: makeAgent({ agentId: 'demo-1.0.0-web', threadId: '' }),
      isNewSession: true,
      home,
      sendMessage: async () => {
        throw new Error('boom');
      },
    });
    expect(thrown.outcome).toBe('failed');
    expect(thrown.detail).toContain('boom');
  });
});

describe('aw phase derivation', () => {
  it('treats a completed warmup without dispatch as not_dispatched, never completed', () => {
    const warmup = { status: 'accepted' as const };
    expect(deriveAgentPhase({ warmup, state: 'completed' })).toBe('not_dispatched');
    expect(deriveAgentPhase({ warmup, state: 'running' })).toBe('warming');
    expect(deriveAgentPhase({ warmup, state: 'between_steps' })).toBe('warming');
    expect(deriveAgentPhase({ warmup: { status: 'ready' }, state: 'completed' })).toBe(
      'not_dispatched',
    );
    expect(deriveAgentPhase({ warmup: { status: 'failed' }, state: 'completed' })).toBe(
      'attention',
    );
  });

  it('derives working / completed / attention for dispatched agents', () => {
    const dispatch = {
      id: 'd1',
      kind: 'task' as const,
      status: 'accepted' as const,
      project: 'demo',
      version: '1.0.0',
      repoId: 'api',
      handoffPath: '/tmp/h',
      briefPath: '/tmp/h/brief.md',
      reportPath: '/tmp/h/report.md',
      topic: 't',
      sentAt: 1,
    };
    expect(deriveAgentPhase({ dispatch, state: 'running' })).toBe('working');
    expect(deriveAgentPhase({ dispatch, state: 'completed' })).toBe('completed');
    expect(deriveAgentPhase({ dispatch, state: 'aborted_429' })).toBe('working');
    expect(deriveAgentPhase({ dispatch, state: 'aborted_429', watchdogLoaded: false })).toBe(
      'attention',
    );
    expect(deriveAgentPhase({ dispatch, state: 'input_pending' })).toBe('attention');
    expect(
      deriveAgentPhase({ dispatch: { ...dispatch, status: 'failed' }, state: 'completed' }),
    ).toBe('attention');
  });

  it('keeps legacy semantics when neither warmup nor dispatch exists', () => {
    expect(deriveAgentPhase({ state: 'completed' })).toBe('completed');
    expect(deriveAgentPhase({ state: 'running' })).toBe('working');
    expect(deriveAgentPhase({ state: 'awaiting_input' })).toBe('attention');
    expect(deriveAgentPhase({ state: 'aborted_429' })).toBe('working');
    expect(deriveAgentPhase({ state: 'aborted_429', watchdogLoaded: false })).toBe('attention');

    expect(isNotDispatchedAgent({ warmup: { status: 'accepted' } })).toBe(true);
    expect(isNotDispatchedAgent({ warmup: { status: 'accepted' }, dispatch: undefined })).toBe(
      true,
    );
    expect(isLegacyWaitAgent({})).toBe(true);
    expect(isWaitableAgent({ warmup: { status: 'accepted' } })).toBe(false);
    expect(isWaitableAgent({})).toBe(true);
    expect(
      isWaitableAgent({
        dispatch: {
          id: 'd1',
          kind: 'task',
          status: 'accepted',
          project: 'demo',
          version: '1.0.0',
          repoId: 'api',
          handoffPath: '/tmp/h',
          briefPath: '/tmp/h/brief.md',
          reportPath: '/tmp/h/report.md',
          topic: 't',
          sentAt: 1,
        },
      }),
    ).toBe(true);
  });

  it('advances warmup / dispatch lifecycle only forward', () => {
    const warmupAgent = makeAgent({ warmup: { status: 'accepted', sentAt: 1, confirmedAt: 2 } });
    expect(advanceAgentLifecycle(warmupAgent, 'running')).toBeNull();
    expect(advanceAgentLifecycle(warmupAgent, 'completed')?.warmup?.status).toBe('ready');

    const dispatch = {
      id: 'd1',
      kind: 'task' as const,
      status: 'accepted' as const,
      project: 'demo',
      version: '1.0.0',
      repoId: 'api',
      handoffPath: '/tmp/h',
      briefPath: '/tmp/h/brief.md',
      reportPath: '/tmp/h/report.md',
      topic: 't',
      sentAt: 1,
    };
    const dispatched = makeAgent({ dispatch });
    expect(advanceAgentLifecycle(dispatched, 'running')?.dispatch?.status).toBe('working');
    expect(advanceAgentLifecycle(dispatched, 'between_steps')?.dispatch?.status).toBe('working');
    expect(advanceAgentLifecycle(dispatched, 'completed')?.dispatch?.status).toBe('completed');

    const working = makeAgent({ dispatch: { ...dispatch, status: 'working' } });
    expect(advanceAgentLifecycle(working, 'running')).toBeNull();
    expect(advanceAgentLifecycle(working, 'completed')?.dispatch?.status).toBe('completed');

    const completed = makeAgent({ dispatch: { ...dispatch, status: 'completed' } });
    expect(advanceAgentLifecycle(completed, 'running')).toBeNull();
  });
});

describe('aw status JSON phase fields', () => {
  it('includes top-level watchdogLoaded and per-agent phase / warmup / dispatch', () => {
    const project: ProjectRecord = {
      schemaVersion: 2,
      id: 'demo',
      displayName: 'Demo',
      description: 'desc',
      createdAt: '2026-12-24T00:00:00.000Z',
      repos: [],
      tasks: [
        {
          version: '1.0.0',
          description: 'goal',
          repos: ['api'],
          createdAt: '2026-12-24T01:00:00.000Z',
        },
      ],
    };
    const agent = makeAgent({
      warmup: { status: 'accepted', sentAt: 10, confirmedAt: 12 },
      dispatch: {
        id: 'd1',
        kind: 'task',
        status: 'working',
        project: 'demo',
        version: '1.0.0',
        repoId: 'api',
        handoffPath: '/tmp/demo-handoff/1.0.0/t/api',
        briefPath: '/tmp/demo-handoff/1.0.0/t/api/brief.md',
        reportPath: '/tmp/demo-handoff/1.0.0/t/api/report.md',
        topic: 't',
        sentAt: 100,
        confirmedAt: 110,
      },
    });
    const json = buildStatusJson({
      workspace: '/ws',
      scope: 'task',
      target: 'demo/1.0.0',
      autoBound: [],
      projects: [project],
      agents: [agent],
      state: { version: 1, agents: { [agent.agentId]: { lastState: 'running' } } },
      live: new Set([agent.sessionUuid]),
      watchdogLoaded: false,
    });
    expect(json.schemaVersion).toBe(1);
    expect(json.watchdogLoaded).toBe(false);
    const row = json.projects[0].tasks[0].agents[0];
    expect(row).toMatchObject({
      agentId: 'demo-1.0.0-api',
      state: 'running',
      phase: 'working',
      warmup: {
        status: 'accepted',
        sentAt: '1970-01-01T00:00:10.000Z',
        confirmedAt: '1970-01-01T00:00:12.000Z',
        error: null,
      },
      dispatch: { id: 'd1', status: 'working', topic: 't' },
    });

    const defaulted = buildStatusJson({
      workspace: '/ws',
      scope: 'overview',
      target: null,
      autoBound: [],
      projects: [],
      agents: [],
      state: { version: 1, agents: {} },
      live: null,
    });
    expect(defaulted.watchdogLoaded).toBe(true);
  });
});
