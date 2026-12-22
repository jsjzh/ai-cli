import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  agentIdFor,
  parseProjectEntries,
  parseProjectHeading,
  renderProjectSection,
  syncProjectSections,
} from '../src/utils/aw/agents';
import { buildDoctorReport } from '../src/utils/aw/doctor';
import {
  createSplitScript,
  createTabScript,
  paneLayoutBody,
} from '../src/utils/aw/iterm';
import { buildPlist } from '../src/utils/aw/launchd';
import { summarizeRollout } from '../src/utils/aw/rollout';
import { classifyScreen } from '../src/utils/aw/screen';
import { shellQuote } from '../src/utils/aw/shell';
import { loadProjectRecord, saveProjectRecord } from '../src/utils/aw/store';
import {
  bootstrapVersionDir,
  projectTemplateRoot,
  writeProjectSkeleton,
} from '../src/utils/aw/templates';
import { displayWidth, truncateLabel } from '../src/utils/aw/text';
import { DEFAULT_WATCHDOG_CONFIG, Inspection, ProjectRecord } from '../src/utils/aw/types';
import { decide } from '../src/utils/aw/watchdog';
import { isValidVersion } from '../src/utils/aw/workspace';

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

describe('aw helpers', () => {
  it('validates version strings', () => {
    expect(isValidVersion('1.2.1')).toBe(true);
    expect(isValidVersion('1.2.1-0')).toBe(true);
    expect(isValidVersion('1.2')).toBe(false);
    expect(isValidVersion('v1.2.1')).toBe(false);
    expect(isValidVersion('')).toBe(false);
  });

  it('computes agent ids', () => {
    expect(agentIdFor('im-assistant', '1.2.0', 'main')).toBe('im-assistant-1.2.0-main');
    expect(agentIdFor('im-assistant', '1.2.0', 'backend', 'api')).toBe(
      'im-assistant-1.2.0-api',
    );
    expect(agentIdFor('im-assistant', '1.2.0', 'frontend')).toBe(
      'im-assistant-1.2.0-frontend',
    );
  });

  it('parses and renders project headings', () => {
    expect(parseProjectHeading('主 Agent')).toEqual({ role: 'main', repoId: '' });
    expect(parseProjectHeading('后端（api）')).toEqual({ role: 'backend', repoId: 'api' });
    expect(parseProjectHeading('前端(web)')).toEqual({ role: 'frontend', repoId: 'web' });
    expect(parseProjectHeading('其他')).toBeNull();
    const rendered = renderProjectSection(
      { role: 'backend', repoId: 'api', cwd: '/repo', port: 8080 },
      'thread-1',
      'uuid-1',
    );
    expect(rendered).toContain('### 后端（api）');
    expect(rendered).toContain('codex cli session: thread-1');
    expect(rendered).toContain('本地端口：8080');
    expect(rendered).toContain('iTerm2 session UUID: uuid-1');
  });

  it('syncs project sections: prune main for single repo and stay idempotent', () => {
    const base = `# 文档\n\n## 项目\n\n说明\n\n### 主 Agent\n\n1. 项目目录：\n2. codex cli session: TODO\n3. iTerm2 session UUID: 由 \`cli aw pane\` 自动登记\n\n### 其他\n\n1. 备注\n\n## 附录\n`;
    const single = syncProjectSections(
      base,
      [{ role: 'backend', repoId: 'api', cwd: '/repo/api', port: 8080 }],
      { pruneMissing: true },
    );
    expect(single).not.toContain('### 主 Agent');
    expect(single).toContain('### 后端（api）');
    expect(single).toContain('### 其他');
    expect(single).toContain('## 附录');
    expect(syncProjectSections(single, [{ role: 'backend', repoId: 'api', cwd: '/repo/api' }], { pruneMissing: true })).toBe(
      single,
    );

    const entries = parseProjectEntries(single);
    expect(entries.api?.cwd).toBe('/repo/api');
    expect(entries.api?.port).toBe(8080);

    const multi = syncProjectSections(
      base,
      [
        { role: 'main', cwd: '/versions/1.0.0' },
        { role: 'backend', repoId: 'api', cwd: '/repo/api', port: 8080 },
      ],
      { pruneMissing: true },
    );
    expect(multi).toContain('### 主 Agent');
    expect(multi).toContain('项目目录：/versions/1.0.0');
    expect(parseProjectEntries(multi).main?.cwd).toBe('/versions/1.0.0');
  });

  it('shell quotes values safely', () => {
    expect(shellQuote('abc')).toBe("'abc'");
    expect(shellQuote("a'b")).toBe("'a'\\''b'");
    expect(shellQuote('')).toBe("''");
  });
});

describe('aw templates and project records', () => {
  it('creates project skeleton from built-in template', () => {
    const workspace = makeTempDir('aw-ws-');
    const target = writeProjectSkeleton(workspace, 'demo', '演示项目');
    expect(fs.existsSync(path.join(target, 'AGENTS.md'))).toBe(true);
    expect(fs.existsSync(path.join(target, '_template', 'AGENTS.md'))).toBe(true);
    expect(fs.existsSync(path.join(target, 'versions'))).toBe(true);
    expect(fs.readFileSync(path.join(target, 'README.md'), 'utf8')).toContain('演示项目');
    expect(fs.readFileSync(path.join(target, 'AGENTS.md'), 'utf8')).toContain('demo');
  });

  it('bootstraps version dir and replaces placeholders', () => {
    const workspace = makeTempDir('aw-ws-');
    writeProjectSkeleton(workspace, 'demo', '演示项目');
    const dir = bootstrapVersionDir(workspace, 'demo', '1.2.1', '新版本目标');
    const agents = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('现在在 1.2.1 版本');
    expect(agents).not.toContain('TODO 版本');
    const readme = fs.readFileSync(path.join(dir, 'README.md'), 'utf8');
    expect(readme).toContain('新版本目标');
    expect(readme).toContain('demo 1.2.1');
    expect(readme).not.toContain('<version>');
    expect(readme).not.toContain('<description>');
    const mode = fs.statSync(path.join(dir, '任务通讯')).mode & 0o777;
    expect(mode).toBe(0o700);
  });

  it('keeps CLI tooling out of built-in templates', () => {
    const root = projectTemplateRoot();
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
    for (const file of walk(root)) {
      expect(fs.readFileSync(file, 'utf8'), file).not.toMatch(/cli aw|agent-workspace|\.aw\//);
    }
  });

  it('round-trips project records', () => {
    const workspace = makeTempDir('aw-ws-');
    const record: ProjectRecord = {
      schemaVersion: 1,
      id: 'demo',
      description: 'desc',
      createdAt: '2026-12-22T00:00:00.000Z',
      repos: [
        {
          id: 'api',
          name: 'api',
          role: 'backend',
          path: '/tmp/api',
          defaultBranch: 'main',
          port: 8080,
        },
      ],
      tasks: [],
    };
    saveProjectRecord(workspace, record);
    expect(loadProjectRecord(workspace, 'demo')).toEqual(record);
  });
});

describe('aw screen and watchdog decisions', () => {
  it('classifies running screen', () => {
    const info = classifyScreen('Working (3s) · esc to interrupt', DEFAULT_WATCHDOG_CONFIG);
    expect(info.running).toBe(true);
  });

  it('classifies idle screen', () => {
    const info = classifyScreen('Ask Codex to do anything', DEFAULT_WATCHDOG_CONFIG);
    expect(info.idle).toBe(true);
    expect(info.running).toBe(false);
  });

  it('detects input pending prompt', () => {
    const info = classifyScreen('› fix the bug\n', DEFAULT_WATCHDOG_CONFIG);
    expect(info.inputPending).toBe(true);
    expect(info.lastPrompt).toBe('fix the bug');
  });

  it('detects 429 evidence', () => {
    const info = classifyScreen(
      'stream error: 429 Too Many Requests',
      DEFAULT_WATCHDOG_CONFIG,
    );
    expect(info.errorEvidence).toBe(true);
    expect(info.evidence.toLowerCase()).toContain('429');
  });

  function abortedInspection(overrides: Partial<Inspection> = {}): Inspection {
    return {
      agentId: 'a',
      state: 'aborted_429',
      pid: '1',
      pidSource: 'tty',
      sessionCount: 1,
      rollout: {
        found: true,
        path: '/x',
        turnId: 'turn-1',
        open: true,
        lastEventTs: 100,
        lastTaskStartedTs: 90,
        lastTaskCompleteTs: 0,
        lastEventType: 'task_started',
        lastAgentMessage: '',
      },
      screen: {
        running: false,
        idle: false,
        inputPending: false,
        errorEvidence: true,
        evidence: '429',
        lastPrompt: '',
      },
      checkedAt: 100,
      ...overrides,
    };
  }

  const baseAgent = {
    agentId: 'a',
    project: 'p',
    version: '1',
    repoId: '',
    role: 'main' as const,
    cwd: '/x',
    parentId: null,
    sessionUuid: 'u',
    tty: '/dev/ttys001',
    threadId: 't',
    branch: 'main',
    registeredAt: 0,
    updatedAt: 0,
  };

  it('skips during cooldown and retries after it', () => {
    const st = {};
    const early = decide(baseAgent, abortedInspection(), st, DEFAULT_WATCHDOG_CONFIG, 120);
    expect(early.action).toBe('skip');
    expect(early.reason).toMatch(/^cooldown_/);
    const later = decide(baseAgent, abortedInspection(), st, DEFAULT_WATCHDOG_CONFIG, 200);
    expect(later.action).toBe('retry');
  });

  it('does not retry the same turn twice', () => {
    const st = {
      lastSentTurnId: 'turn-1',
      retryTurnId: 'turn-1',
      retryCountTurn: 1,
      dailyDate: new Date().toLocaleDateString('en-CA'),
      dailyCount: 1,
      abortDetectedAt: 1,
    };
    const decision = decide(baseAgent, abortedInspection(), st, DEFAULT_WATCHDOG_CONFIG, 1000);
    expect(decision).toEqual({ action: 'skip', reason: 'already_retried_this_turn' });
  });

  it('honors turn budget', () => {
    const st = {
      retryTurnId: 'turn-1',
      retryCountTurn: 3,
      abortDetectedAt: 1,
    };
    const decision = decide(baseAgent, abortedInspection(), st, DEFAULT_WATCHDOG_CONFIG, 100000);
    expect(decision.reason).toBe('turn_budget_exhausted');
  });
});

describe('aw rollout summary', () => {
  it('summarizes task events from jsonl tail', () => {
    const dir = makeTempDir('aw-rollout-');
    const file = path.join(dir, 'rollout-x.jsonl');
    const lines = [
      {
        timestamp: '2026-12-22T10:00:00Z',
        payload: { type: 'task_started', turn_id: 't1' },
      },
      {
        timestamp: '2026-12-22T10:01:00Z',
        payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'done' },
      },
    ];
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const summary = summarizeRollout(file);
    expect(summary.found).toBe(true);
    expect(summary.turnId).toBe('t1');
    expect(summary.lastEventType).toBe('task_complete');
    expect(summary.open).toBe(false);
    expect(summary.lastAgentMessage).toBe('done');
  });

  it('marks turn open when aborted after start', () => {
    const dir = makeTempDir('aw-rollout-');
    const file = path.join(dir, 'rollout-y.jsonl');
    const lines = [
      {
        timestamp: '2026-12-22T10:00:00Z',
        payload: { type: 'task_started', turn_id: 't2' },
      },
      {
        timestamp: '2026-12-22T10:00:30Z',
        payload: { type: 'turn_aborted', turn_id: 't2' },
      },
    ];
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const summary = summarizeRollout(file);
    expect(summary.open).toBe(false);
    expect(summary.lastEventType).toBe('turn_aborted');
  });
});

describe('aw iTerm layout and launchd plist', () => {
  it('builds main-top layouts', () => {
    expect(paneLayoutBody(0)).toBeNull();
    expect(paneLayoutBody(9)).toBeNull();
    expect(paneLayoutBody(1)).toContain('current session of w');
    expect(paneLayoutBody(2)).toContain('split horizontally');
    expect(paneLayoutBody(3)).toContain('split vertically');
    expect(createTabScript(0)).toBeNull();
    expect(createTabScript(2)).toContain('create tab');
    expect(createSplitScript('EEBE6EF0-C2B7-456E-9722-FA4BE458A219')).toContain(
      'split vertically',
    );
  });

  it('builds a launchd plist', () => {
    const plist = buildPlist({
      label: 'com.wireless.agent-watchdog',
      programArguments: ['/usr/bin/node', '/x/dist/index.js', 'aw', 'check'],
      intervalSeconds: 60,
      outPath: '/tmp/out.log',
      errPath: '/tmp/err.log',
    });
    expect(plist).toContain('<key>RunAtLoad</key><true/>');
    expect(plist).toContain('<key>StartInterval</key><integer>60</integer>');
    expect(plist).toContain('<string>/x/dist/index.js</string>');
    expect(plist).toContain('<string>aw</string>');
  });
});

describe('aw doctor', () => {
  it('reports a healthy workspace and errors for missing repo path', () => {
    const workspace = makeTempDir('aw-ws-');
    const repo = makeTempDir('aw-repo-');
    const record: ProjectRecord = {
      schemaVersion: 1,
      id: 'demo',
      description: 'desc',
      createdAt: '',
      repos: [
        {
          id: 'api',
          name: 'api',
          role: 'backend',
          path: repo,
          defaultBranch: 'main',
          port: 8080,
        },
      ],
      tasks: [{ version: '1.0.0', description: 'x', repos: ['api'], createdAt: '' }],
    };
    saveProjectRecord(workspace, record);
    writeProjectSkeleton(workspace, 'demo', 'desc');
    execFileSync('git', ['init', '-b', 'main', repo], { stdio: 'ignore' });
    execFileSync(
      'git',
      ['-C', repo, '-c', 'user.email=a@b.c', '-c', 'user.name=t', 'commit', '--allow-empty', '-m', 'init'],
      { stdio: 'ignore' },
    );
    const dir = bootstrapVersionDir(workspace, 'demo', '1.0.0', 'x');
    fs.writeFileSync(
      path.join(dir, 'AGENTS.md'),
      syncProjectSections(
        fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'),
        [{ role: 'backend', repoId: 'api', cwd: repo, port: 8080 }],
        { pruneMissing: true },
      ),
    );

    const report = buildDoctorReport({
      workspace,
      sessions: [],
      launchdLoaded: true,
      registry: { version: 1, agents: {} },
    });
    const repoCheck = report.checks.find((c) => c.name === 'repo:api');
    expect(repoCheck?.status).toBe('ok');
    expect(
      report.checks.filter((c) => c.name.startsWith('task_section') && c.status === 'error'),
    ).toEqual([]);

    record.repos[0].path = '/definitely/missing/path';
    saveProjectRecord(workspace, record);
    const broken = buildDoctorReport({
      workspace,
      sessions: [],
      launchdLoaded: true,
      registry: { version: 1, agents: {} },
    });
    expect(broken.ok).toBe(false);
    expect(broken.checks.find((c) => c.name === 'repo_path:api')?.status).toBe('error');
  });
});

describe('aw option label truncation', () => {
  it('computes display width for ascii and full-width chars', () => {
    expect(displayWidth('abc')).toBe(3);
    expect(displayWidth('中文')).toBe(4);
    expect(displayWidth('a中b')).toBe(4);
  });

  it('truncates labels to the given display width', () => {
    expect(truncateLabel('abcdef', 10)).toBe('abcdef');
    expect(truncateLabel('abcdef', 4)).toBe('abc…');
    expect(truncateLabel('中文中文中文', 5)).toBe('中文…');
    expect(truncateLabel('中文中文中文', 4)).toBe('中…');
    expect(truncateLabel('abc', 1)).toBe('…');
  });
});
