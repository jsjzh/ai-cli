import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { reconcileBindings } from '../src/utils/aw/bind-auto';
import { registryPath } from '../src/utils/aw/paths';
import {
  findQoderSessionByCwd,
  findQoderSessionState,
  findQoderTranscript,
  inspectQoderAgent,
  locateQoderCli,
  qoderCliCommand,
  qoderFindPid,
  qoderHasSessionEvidence,
  qoderHomeDir,
  qoderLaunchCommand,
  summarizeQoderTranscript,
} from '../src/utils/aw/qoder';
import { QoderInspectContext, QoderInspectDeps } from '../src/utils/aw/qoder';
import { findRuntime, listRuntimes } from '../src/utils/aw/runtimes';
import { classifyQoderScreen } from '../src/utils/aw/screen';
import { loadRegistry, writeJsonFile } from '../src/utils/aw/store';
import { AgentRecord, DEFAULT_WATCHDOG_CONFIG, ItermSession, PsRow } from '../src/utils/aw/types';

const SID = '4fc3d6fb-0373-4f7c-ac17-68f6db6f8c2d';
const OLD_SID = '11111111-2222-3333-4444-555555555555';
const NEW_SID = '66666666-7777-8888-9999-aaaaaaaaaaaa';
const T0 = '2026-12-24T07:30:39.804Z';
const T0_SEC = Date.parse(T0) / 1000;
const ORIGINAL_QODER_DIR = process.env.QODERCN_CONFIG_DIR;

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function useQoderHome(qoderHome: string): void {
  process.env.QODERCN_CONFIG_DIR = qoderHome;
}

function writeTranscript(
  qoderHome: string,
  dirName: string,
  sessionId: string,
  records: unknown[],
): string {
  const dir = path.join(qoderHome, 'projects', dirName);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  return file;
}

function writeState(
  qoderHome: string,
  dirName: string,
  sessionId: string,
  cwd: string,
  times: { createdAt: string; updatedAt?: string },
): string {
  const dir = path.join(qoderHome, 'projects', dirName, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      sessionId,
      createdAt: times.createdAt,
      updatedAt: times.updatedAt ?? times.createdAt,
      workspaceDirectories: [cwd],
    }),
  );
  return file;
}

function humanPrompt(text: string, promptId = 'prompt-1', timestamp = T0) {
  return {
    type: 'user',
    origin: { kind: 'human' },
    promptId,
    timestamp,
    humanInput: { text, mode: 'prompt' },
    message: { role: 'user', content: text },
  };
}

function toolResult(timestamp = T0) {
  return {
    type: 'user',
    timestamp,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 't-1', content: 'ok' }],
    },
  };
}

function assistantToolUse(timestamp = T0) {
  return {
    type: 'assistant',
    timestamp,
    message: {
      role: 'assistant',
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 't-1', name: 'bash' }],
    },
  };
}

function assistantEndTurn(text = 'done', timestamp = T0) {
  return {
    type: 'assistant',
    timestamp,
    message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] },
  };
}

function syntheticApiError(extra: Record<string, unknown> = {}, timestamp = T0) {
  return {
    type: 'assistant',
    timestamp,
    isApiErrorMessage: true,
    message: {
      role: 'assistant',
      model: '<synthetic>',
      stop_reason: null,
      content: [{ type: 'text', text: 'API Error: 429 rate limit exceeded' }],
    },
    error: 'rate limit exceeded',
    errorDetails: '429 Too Many Requests',
    ...extra,
  };
}

function makeAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    agentId: 'demo-1.0.0-api',
    project: 'demo',
    version: '1.0.0',
    repoId: 'api',
    role: 'backend',
    cwd: '/w/api',
    parentId: 'demo-1.0.0-main',
    sessionUuid: 'U1',
    tty: '/dev/ttys001',
    threadId: SID,
    runtime: 'qodercn',
    branch: 'aw-version/1.0.0',
    registeredAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

const SESSIONS: ItermSession[] = [{ uuid: 'U1', tty: '/dev/ttys001' }];
const PS_ROWS: PsRow[] = [
  { pid: '100', tty: 'ttys001', command: 'qoderclicn --permission-mode bypass_permissions' },
];

function makeContext(overrides: Partial<QoderInspectContext> = {}): QoderInspectContext {
  return {
    agent: makeAgent(),
    cfg: DEFAULT_WATCHDOG_CONFIG,
    sessions: SESSIONS,
    psRows: PS_ROWS,
    now: T0_SEC,
    ...overrides,
  };
}

function inspectWith(
  qoderHome: string,
  overrides: Partial<QoderInspectContext> = {},
  deps: QoderInspectDeps = { readScreen: () => '' },
) {
  useQoderHome(qoderHome);
  return inspectQoderAgent(makeContext(overrides), deps);
}

afterEach(() => {
  if (ORIGINAL_QODER_DIR === undefined) delete process.env.QODERCN_CONFIG_DIR;
  else process.env.QODERCN_CONFIG_DIR = ORIGINAL_QODER_DIR;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('aw qodercn runtime adapter', () => {
  it('registers qodercn with bypass launch and resume commands', () => {
    const adapter = findRuntime('qodercn');
    expect(adapter).not.toBeNull();
    expect(adapter?.label).toContain('Qoder');
    expect(adapter?.sessionEnvVar).toBe('QODER_SESSION_ID');
    expect(adapter?.selfRetries).toBe(false);
    expect(listRuntimes().map((item) => item.id)).toEqual(['codex', 'qodercn']);

    const fresh = qoderLaunchCommand('');
    expect(fresh).toMatch(/(?:^|\s)--permission-mode bypass_permissions$/);
    expect(fresh).not.toContain('--resume');

    const resumed = qoderLaunchCommand(SID);
    expect(resumed).toContain(`--resume '${SID}'`);
    expect(resumed).toContain('--permission-mode bypass_permissions');

    useQoderHome(makeTempDir('aw-qoder-env-'));
    expect(qoderHomeDir()).toBe(process.env.QODERCN_CONFIG_DIR);
  });

  it('locates qodercn from PATH before known install paths', () => {
    const binDir = makeTempDir('aw-qoder-bin-');
    const home = makeTempDir('aw-qoder-home-');
    expect(locateQoderCli(binDir, home)).toBeNull();

    const entry = path.join(home, '.qoder-cn', 'entry', 'qodercn');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(entry, 0o755);
    expect(locateQoderCli(binDir, home)).toBe(entry);

    const pathCli = path.join(binDir, 'qoderclicn');
    fs.writeFileSync(pathCli, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(pathCli, 0o755);
    expect(locateQoderCli(binDir, home)).toBe('qoderclicn');

    const qoderCn = path.join(binDir, 'qodercn');
    fs.writeFileSync(qoderCn, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(qoderCn, 0o755);
    expect(locateQoderCli(binDir, home)).toBe('qodercn');
    expect(qoderCliCommand(binDir)).toBe('qodercn');
  });
});

describe('aw qoder session discovery', () => {
  it('picks the newest state.json session for a cwd and honors minCreatedAt', () => {
    const qoderHome = makeTempDir('aw-qoder-home-');
    const cwd = makeTempDir('aw-qoder-cwd-');
    writeState(qoderHome, '-cwd', OLD_SID, cwd, { createdAt: '2026-12-24T06:00:00.000Z' });
    const newer = writeState(qoderHome, '-cwd', NEW_SID, cwd, {
      createdAt: '2026-12-24T07:00:00.000Z',
    });

    expect(findQoderSessionByCwd(cwd, { qoderHome })).toBe(NEW_SID);
    const between = Date.parse('2026-12-24T06:30:00.000Z') / 1000;
    expect(findQoderSessionByCwd(cwd, { qoderHome, minCreatedAt: between })).toBe(NEW_SID);
    const after = Date.parse('2026-12-24T08:00:00.000Z') / 1000;
    expect(findQoderSessionByCwd(cwd, { qoderHome, minCreatedAt: after })).toBeNull();
    expect(findQoderSessionByCwd('/somewhere/else', { qoderHome })).toBeNull();

    expect(findQoderSessionState(NEW_SID, qoderHome)).toBe(newer);
    expect(findQoderTranscript(NEW_SID, qoderHome)).toBeNull();
    expect(qoderHasSessionEvidence(NEW_SID)).toBe(false);
    useQoderHome(qoderHome);
    expect(qoderHasSessionEvidence(NEW_SID)).toBe(true);
    expect(qoderHasSessionEvidence(OLD_SID)).toBe(true);
    expect(qoderHasSessionEvidence('../escape')).toBe(false);
  });

  it('falls back to transcript workspace metadata when state.json is absent', () => {
    const qoderHome = makeTempDir('aw-qoder-home-');
    const cwd = makeTempDir('aw-qoder-cwd-');
    const file = writeTranscript(qoderHome, '-cwd-transcript', SID, [
      {
        type: 'workspace-directories',
        sessionId: SID,
        directories: [cwd],
        timestamp: '2026-12-24T07:00:00.000Z',
      },
      assistantEndTurn('ok', '2026-12-24T07:00:01.000Z'),
    ]);

    expect(findQoderTranscript(SID, qoderHome)).toBe(file);
    expect(findQoderSessionByCwd(cwd, { qoderHome })).toBe(SID);
    const after = Date.parse('2026-12-24T08:00:00.000Z') / 1000;
    expect(findQoderSessionByCwd(cwd, { qoderHome, minCreatedAt: after })).toBeNull();
  });
});

describe('aw qoder transcript summary', () => {
  it('treats human prompt + end_turn as a completed turn', () => {
    const qoderHome = makeTempDir('aw-qoder-home-');
    const file = writeTranscript(qoderHome, '-cwd', SID, [
      humanPrompt('只回复OK'),
      assistantToolUse('2026-12-24T07:30:40.000Z'),
      toolResult('2026-12-24T07:30:41.000Z'),
      assistantEndTurn('OK', '2026-12-24T07:30:42.000Z'),
    ]);

    const summary = summarizeQoderTranscript(file);
    expect(summary.found).toBe(true);
    expect(summary.turnId).toBe('prompt-1');
    expect(summary.open).toBe(false);
    expect(summary.lastEventType).toBe('task_complete');
    expect(summary.lastTaskStartedTs).toBeCloseTo(T0_SEC, 3);
    expect(summary.lastTaskCompleteTs).toBeCloseTo(T0_SEC + 2.196, 2);
    expect(summary.lastAgentMessage).toBe('OK');
    expect(summary.apiError).toBe(false);
  });

  it('ignores tool_result user records and keeps an open turn alive', () => {
    const qoderHome = makeTempDir('aw-qoder-home-');
    const file = writeTranscript(qoderHome, '-cwd', SID, [
      humanPrompt('修一下登录'),
      assistantToolUse('2026-12-24T07:30:40.000Z'),
      toolResult('2026-12-24T07:30:41.000Z'),
    ]);

    const summary = summarizeQoderTranscript(file);
    expect(summary.turnId).toBe('prompt-1');
    expect(summary.open).toBe(true);
    expect(summary.lastEventType).toBe('tool_use');
    expect(summary.apiError).toBe(false);
  });

  it('detects synthetic API errors and clears them after later progress', () => {
    const qoderHome = makeTempDir('aw-qoder-home-');
    const errored = writeTranscript(qoderHome, '-cwd', 'sess-error', [
      humanPrompt('跑测试'),
      syntheticApiError({}, '2026-12-24T07:30:45.000Z'),
    ]);
    const errorSummary = summarizeQoderTranscript(errored);
    expect(errorSummary.open).toBe(true);
    expect(errorSummary.apiError).toBe(true);
    expect(errorSummary.apiErrorEvidence).toContain('429');

    const recovered = writeTranscript(qoderHome, '-cwd', 'sess-recovered', [
      humanPrompt('跑测试'),
      syntheticApiError({ error: 'request failed', errorDetails: 'HTTP 429' }),
      assistantEndTurn('完成', '2026-12-24T07:30:46.000Z'),
    ]);
    expect(summarizeQoderTranscript(recovered).apiError).toBe(false);
    expect(summarizeQoderTranscript(recovered).open).toBe(false);

    const nextTurn = writeTranscript(qoderHome, '-cwd', 'sess-next', [
      humanPrompt('跑测试', 'prompt-1'),
      syntheticApiError(),
      humanPrompt('继续', 'prompt-2', '2026-12-24T07:31:00.000Z'),
    ]);
    const nextSummary = summarizeQoderTranscript(nextTurn);
    expect(nextSummary.turnId).toBe('prompt-2');
    expect(nextSummary.apiError).toBe(false);
    expect(nextSummary.open).toBe(true);
  });

  it('detects meta user API error messages without treating them as prompts', () => {
    const qoderHome = makeTempDir('aw-qoder-home-');
    const file = writeTranscript(qoderHome, '-cwd', SID, [
      humanPrompt('跑测试'),
      {
        type: 'user',
        origin: { kind: 'system' },
        timestamp: '2026-12-24T07:30:45.000Z',
        message: {
          role: 'user',
          content: [{ type: 'text', text: '[API Error: 429 Too Many Requests]' }],
        },
      },
    ]);

    const summary = summarizeQoderTranscript(file);
    expect(summary.turnId).toBe('prompt-1');
    expect(summary.open).toBe(true);
    expect(summary.apiError).toBe(true);
    expect(summary.apiErrorEvidence).toContain('429');
  });
});

describe('aw qoder process and screen detection', () => {
  it('matches qoder CLI processes by resume flag or tty', () => {
    const table: PsRow[] = [
      {
        pid: '200',
        tty: 'ttys005',
        command: '/Users/x/.qoder-cn/entry/qodercn --permission-mode bypass_permissions',
      },
      {
        pid: '201',
        tty: 'ttys005',
        command: '/Users/x/.local/bin/qoderclicn --permission-mode bypass_permissions',
      },
      { pid: '101', tty: 'ttys002', command: 'node /x/qodercn --resume abc-123' },
      { pid: '102', tty: 'ttys003', command: 'qoderclicn -r abc-123' },
      { pid: '103', tty: 'ttys004', command: '/usr/bin/qoderclicn --session-id=abc-123' },
      { pid: '104', tty: 'ttys006', command: '/Applications/Qoder CN.app/Contents/MacOS/Qoder CN' },
      { pid: '105', tty: 'ttys007', command: '/x/crashpad_handler --database=/x' },
    ];

    expect(qoderFindPid({ threadId: 'abc-123' }, table)).toEqual({
      pid: '101',
      source: 'resume-cmdline',
    });
    expect(qoderFindPid({ threadId: 'missing' }, table)).toEqual({
      pid: null,
      source: 'not-found',
    });
    expect(qoderFindPid({ tty: '/dev/ttys005' }, table)).toEqual({ pid: '201', source: 'tty' });
    expect(qoderFindPid({ tty: '/dev/ttys006' }, table)).toEqual({
      pid: null,
      source: 'not-found',
    });
  });

  it('classifies Qoder screen running, idle, pending input and 429 evidence', () => {
    const cfg = DEFAULT_WATCHDOG_CONFIG;
    expect(classifyQoderScreen('', cfg)).toEqual({
      running: false,
      idle: false,
      inputPending: false,
      errorEvidence: false,
      evidence: '',
      lastPrompt: '',
    });

    for (const text of [
      'Generating...',
      'Thinking...',
      'esc to cancel',
      'Waiting for model availability',
      '| Working',
    ]) {
      expect(classifyQoderScreen(text, cfg).running).toBe(true);
    }

    const idle = classifyQoderScreen('> Type your message or @path/to/file', cfg);
    expect(idle.idle).toBe(true);
    expect(idle.inputPending).toBe(false);

    const pending = classifyQoderScreen('│ > 帮我修一下登录', cfg);
    expect(pending.inputPending).toBe(true);
    expect(pending.lastPrompt).toBe('帮我修一下登录');

    const bypassPending = classifyQoderScreen('* 继续处理', cfg);
    expect(bypassPending.inputPending).toBe(true);
    expect(bypassPending.lastPrompt).toBe('继续处理');

    const placeholderBelowHistory = classifyQoderScreen(
      '> 上一轮输入\n> Type your message or @path/to/file',
      cfg,
    );
    expect(placeholderBelowHistory.inputPending).toBe(false);

    const errored = classifyQoderScreen('API Error: 429 Too Many Requests', cfg);
    expect(errored.errorEvidence).toBe(true);
    expect(errored.evidence).toContain('429');
  });
});

describe('aw qoder inspection states', () => {
  it('reports process, session, screen and binding anomalies in order', () => {
    const qoderHome = makeTempDir('aw-qoder-home-');
    expect(inspectWith(qoderHome, { psRows: [] }).state).toBe('process_missing');
    expect(inspectWith(qoderHome, { sessions: [] }).state).toBe('session_missing');
    expect(
      inspectWith(qoderHome, {
        sessions: [
          { uuid: 'U1', tty: '/dev/ttys001' },
          { uuid: 'U1', tty: '/dev/ttys002' },
        ],
      }).state,
    ).toBe('uuid_ambiguous');
    expect(inspectQoderAgent(makeContext(), {}).state).toBe('screen_unreadable');
    expect(inspectWith(qoderHome, { agent: makeAgent({ threadId: '' }) }).state).toBe(
      'awaiting_input',
    );
  });

  it('treats a state.json only session as awaiting input and missing evidence as rollout_missing', () => {
    const qoderHome = makeTempDir('aw-qoder-home-');
    const stateFile = writeState(qoderHome, '-cwd', SID, '/w/api', { createdAt: T0 });
    expect(fs.existsSync(stateFile)).toBe(true);
    expect(inspectWith(qoderHome).state).toBe('awaiting_input');
    expect(inspectWith(qoderHome, { agent: makeAgent({ threadId: OLD_SID }) }).state).toBe(
      'rollout_missing',
    );
  });

  it('reports running, input_pending, between_steps, aborted and completed states', () => {
    const qoderHome = makeTempDir('aw-qoder-home-');
    writeState(qoderHome, '-cwd', SID, '/w/api', { createdAt: T0 });
    writeTranscript(qoderHome, '-cwd', SID, [humanPrompt('开始')]);

    expect(inspectWith(qoderHome, {}, { readScreen: () => 'Generating...' }).state).toBe('running');

    const completedTranscript = writeTranscript(qoderHome, '-cwd', SID, [
      humanPrompt('开始'),
      assistantEndTurn('完成', '2026-12-24T07:30:45.000Z'),
    ]);
    expect(completedTranscript).toBeTruthy();
    expect(
      inspectWith(qoderHome, { now: T0_SEC + 20 }, { readScreen: () => '│ > 下一句草稿' }).state,
    ).toBe('input_pending');
    expect(
      inspectWith(
        qoderHome,
        { now: T0_SEC + 20 },
        { readScreen: () => '> Type your message or @path/to/file' },
      ).state,
    ).toBe('completed');

    writeTranscript(qoderHome, '-cwd', SID, [
      humanPrompt('开始'),
      assistantToolUse('2026-12-24T07:30:45.000Z'),
    ]);
    expect(inspectWith(qoderHome, { now: T0_SEC + 50 }).state).toBe('between_steps');
    expect(
      inspectWith(qoderHome, { now: T0_SEC + 45 + DEFAULT_WATCHDOG_CONFIG.idleStallSeconds + 1 })
        .state,
    ).toBe('aborted_other');

    writeTranscript(qoderHome, '-cwd', SID, [
      humanPrompt('开始'),
      syntheticApiError({}, '2026-12-24T07:30:45.000Z'),
    ]);
    expect(
      inspectWith(
        qoderHome,
        { now: T0_SEC + 60 },
        { readScreen: () => 'API Error: 429 Too Many Requests' },
      ).state,
    ).toBe('aborted_429');
    // 仅凭 transcript 的 API error 也能判定 429
    expect(
      inspectWith(
        qoderHome,
        { now: T0_SEC + 60 },
        { readScreen: () => '> Type your message or @path/to/file' },
      ).state,
    ).toBe('aborted_429');
    // 超过最大重试判定窗口后不再当作 429，按长时间无进展处理
    expect(
      inspectWith(
        qoderHome,
        { now: T0_SEC + 45 + DEFAULT_WATCHDOG_CONFIG.maxAbortAgeSeconds + 5 },
        { readScreen: () => '> Type your message or @path/to/file' },
      ).state,
    ).toBe('aborted_other');
  });
});

describe('aw qoder auto bind', () => {
  it('binds an unbound qodercn agent from state.json and writes qodercn session', () => {
    const home = makeTempDir('aw-home-');
    const qoderHome = makeTempDir('aw-qoder-home-');
    const workspace = makeTempDir('aw-ws-');
    const cwd = makeTempDir('aw-qoder-worktree-');
    const versionPath = path.join(workspace, 'projects', 'demo', 'versions', '1.0.0');
    fs.mkdirSync(versionPath, { recursive: true });
    const agentsFile = path.join(versionPath, 'AGENTS.md');
    fs.writeFileSync(
      agentsFile,
      [
        '# demo 1.0.0 协作约定',
        '',
        '## 项目',
        '',
        '### 后端（api）',
        '',
        '1. 项目目录：/tmp/demo',
        '2. qodercn session: TODO',
        '3. iTerm2 session UUID: TODO',
        '',
      ].join('\n'),
    );
    const createdAt = '2026-12-24T07:00:00.000Z';
    writeState(qoderHome, '-cwd', SID, cwd, { createdAt });
    useQoderHome(qoderHome);
    const registeredAt = Math.floor(Date.parse(createdAt) / 1000) + 2;
    writeJsonFile(registryPath(home), {
      version: 1,
      agents: {
        'demo-1.0.0-api': {
          agentId: 'demo-1.0.0-api',
          project: 'demo',
          version: '1.0.0',
          repoId: 'api',
          role: 'backend',
          cwd,
          parentId: 'demo-1.0.0-main',
          sessionUuid: 'U1',
          tty: 'ttys001',
          threadId: '',
          runtime: 'qodercn',
          branch: 'aw-version/1.0.0',
          registeredAt,
          updatedAt: 0,
        },
      },
    });

    const bound = reconcileBindings({
      workspace,
      home,
      liveSessions: new Set(['U1']),
    });

    expect(bound).toEqual([{ agentId: 'demo-1.0.0-api', threadId: SID }]);
    expect(loadRegistry(home).agents['demo-1.0.0-api'].threadId).toBe(SID);
    expect(fs.readFileSync(agentsFile, 'utf8')).toContain(`qodercn session: ${SID}`);
  });
});
