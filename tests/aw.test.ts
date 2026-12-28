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
import { findRepoProjectRefs } from '../src/services/aw/project-add';
import { AW_JSON_SCHEMA_VERSION, taskSummaryJson } from '../src/utils/aw/json';
import { buildPlan } from '../src/utils/aw/launch';
import {
  DEFAULT_RUNTIME,
  RuntimeAdapter,
  agentRuntimeId,
  findRuntime,
  listRuntimes,
  registerRuntime,
  runtimeChoices,
  taskMainRuntime,
  taskSubRuntime,
  unregisterRuntime,
} from '../src/utils/aw/runtimes';
import {
  buildSendTextScript,
  createSplitScript,
  createTabScript,
  paneLayoutBody,
} from '../src/utils/aw/iterm';
import { buildPlist } from '../src/utils/aw/launchd';
import { pendingBindAgents, reconcileBindings } from '../src/utils/aw/bind-auto';
import { findThreadByCwd, summarizeRollout } from '../src/utils/aw/rollout';
import { classifyScreen } from '../src/utils/aw/screen';
import { shellQuote } from '../src/utils/aw/shell';
import { bindLockPath, registryPath } from '../src/utils/aw/paths';
import {
  acquirePathLock,
  listPanes,
  loadProjectRecord,
  loadRegistry,
  loadState,
  releasePathLock,
  savePane,
  saveProjectRecord,
  saveRegistry,
  saveState,
  writeJsonFile,
} from '../src/utils/aw/store';
import { applyTaskDone, preflightTaskDone } from '../src/utils/aw/task-done';
import {
  buildKickoffPrompt,
  buildTaskPlans,
  filterLaunchSections,
  recentTaskVersions,
  sectionsForRepoIds,
} from '../src/utils/aw/task';
import {
  bootstrapVersionDir,
  projectTemplateRoot,
  writeProjectSkeleton,
} from '../src/utils/aw/templates';
import { displayWidth, truncateLabel } from '../src/utils/aw/text';
import {
  AgentRecord,
  DEFAULT_WATCHDOG_CONFIG,
  Inspection,
  ProjectRecord,
  RepoRecord,
  TaskRecord,
} from '../src/utils/aw/types';
import { decide, inspectAgent } from '../src/utils/aw/watchdog';
import {
  decideWait,
  findCurrentMainAgent,
  isAgentWorkingState,
  parseSecondsFlag,
  selectWaitAgents,
} from '../src/utils/aw/wait';
import { isValidVersion, parseArgs } from '../src/utils/aw/workspace';
import {
  baselineBranchPickerChoices,
  branchPickerChoices,
  buildRepoPlan,
  createWorktreesAtomically,
  expectedWorktreePath,
  getWorktreeState,
  isForbiddenBaselineBranch,
  isPathInsideWorktreeRoot,
  listRegisteredWorktrees,
  mergeBranchNoFf,
  orderedBranches,
  pushBranch,
  removeWorktreeKeepingBranch,
  rollbackWorktrees,
  taskBranchName,
  validateWorktreePlan,
  worktreeRootForRepo,
} from '../src/utils/aw/worktree';
import {
  agentStatusState,
  buildStatusJson,
  collectTaskAgentRows,
  collectTaskWorktreeRows,
  summarizeTaskWorktrees,
} from '../src/utils/aw/status';
import { commitWorkspaceDocs } from '../src/utils/aw/workspace-git';

const tmpRoots: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

function makeGitRepo(prefix: string, branch = 'main'): string {
  const parent = makeTempDir(prefix);
  const repo = path.join(parent, 'repo');
  execFileSync('git', ['init', '-b', branch, repo], { stdio: 'ignore' });
  execFileSync(
    'git',
    [
      '-C',
      repo,
      '-c',
      'user.email=a@b.c',
      '-c',
      'user.name=t',
      'commit',
      '--allow-empty',
      '-m',
      'init',
    ],
    { stdio: 'ignore' },
  );
  return repo;
}

function localBranches(repo: string): string[] {
  return execFileSync(
    'git',
    ['-C', repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads'],
    {
      encoding: 'utf8',
    },
  )
    .split(/\r?\n/)
    .filter(Boolean);
}

function makeRepo(id: string, repoPath: string, role: RepoRecord['role'] = 'backend'): RepoRecord {
  return { id, name: id, role, path: repoPath, defaultBranch: 'main' };
}

function gitBranch(dir: string): string {
  return execFileSync('git', ['-C', dir, 'branch', '--show-current'], {
    encoding: 'utf8',
  }).trim();
}

function gitTip(dir: string, ref: string): string {
  return execFileSync('git', ['-C', dir, 'rev-parse', ref], { encoding: 'utf8' }).trim();
}

function commitFile(dir: string, file: string, content: string, message: string): string {
  fs.writeFileSync(path.join(dir, file), content, 'utf8');
  execFileSync('git', ['-C', dir, 'add', file], { stdio: 'ignore' });
  execFileSync(
    'git',
    ['-C', dir, '-c', 'user.email=a@b.c', '-c', 'user.name=t', 'commit', '-m', message],
    { stdio: 'ignore' },
  );
  return gitTip(dir, 'HEAD');
}

function commitOnBranch(
  repoDir: string,
  branch: string,
  file: string,
  content: string,
  message: string,
): string {
  const origin = gitBranch(repoDir);
  execFileSync('git', ['-C', repoDir, 'switch', branch], { stdio: 'ignore' });
  const commit = commitFile(repoDir, file, content, message);
  execFileSync('git', ['-C', repoDir, 'switch', origin], { stdio: 'ignore' });
  return commit;
}

function addBareRemote(repoDir: string): string {
  const bare = path.join(makeTempDir('aw-bare-'), 'remote.git');
  execFileSync('git', ['init', '--bare', bare], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'remote', 'add', 'origin', bare], { stdio: 'ignore' });
  return bare;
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

  it('lists recent task versions for the task new hint', () => {
    const makeProject = (
      tasks: Array<Pick<TaskRecord, 'version' | 'createdAt'>>,
    ): ProjectRecord => ({
      schemaVersion: 2,
      id: 'demo',
      displayName: 'Demo',
      description: '',
      createdAt: '',
      repos: [],
      tasks: tasks.map((task) => ({ ...task, description: '', repos: [] })),
    });

    expect(recentTaskVersions(makeProject([]))).toEqual([]);
    expect(
      recentTaskVersions(
        makeProject([
          { version: '1.2.0', createdAt: '2026-12-24T04:59:58.190Z' },
          { version: '1.2.1', createdAt: '2026-12-24T08:45:52.549Z' },
          { version: '1.2.2', createdAt: '2026-12-28T02:22:08.775Z' },
          { version: '1.1.0', createdAt: '2026-12-01T00:00:00.000Z' },
        ]),
      ),
    ).toEqual(['1.2.2', '1.2.1', '1.2.0']);
    expect(
      recentTaskVersions(
        makeProject([
          { version: '1.0.0', createdAt: '' },
          { version: '1.0.1', createdAt: '' },
        ]),
      ),
    ).toEqual(['1.0.1', '1.0.0']);
  });

  it('keeps boolean flags from swallowing positional targets', () => {
    expect(parseArgs(['--json', 'demo/1.0.0'])).toEqual({
      positional: ['demo/1.0.0'],
      flags: { json: true },
    });
    expect(parseArgs(['demo/1.0.0', '--json', '--timeout', '60'])).toEqual({
      positional: ['demo/1.0.0'],
      flags: { json: true, timeout: '60' },
    });
    expect(parseArgs(['--timeout=60', 'demo/1.0.0', '--force'])).toEqual({
      positional: ['demo/1.0.0'],
      flags: { timeout: '60', force: true },
    });
  });

  it('computes agent ids', () => {
    expect(agentIdFor('im-assistant', '1.2.0', 'main')).toBe('im-assistant-1.2.0-main');
    expect(agentIdFor('im-assistant', '1.2.0', 'backend', 'api')).toBe('im-assistant-1.2.0-api');
    expect(agentIdFor('im-assistant', '1.2.0', 'frontend')).toBe('im-assistant-1.2.0-frontend');
  });

  it('parses and renders project headings', () => {
    expect(parseProjectHeading('主 Agent')).toEqual({ role: 'main', repoId: '' });
    expect(parseProjectHeading('后端（api）')).toEqual({ role: 'backend', repoId: 'api' });
    expect(parseProjectHeading('前端(web)')).toEqual({ role: 'frontend', repoId: 'web' });
    expect(parseProjectHeading('其他')).toBeNull();
    const rendered = renderProjectSection(
      { role: 'backend', repoId: 'api', cwd: '/repo' },
      'thread-1',
      'uuid-1',
    );
    expect(rendered).toContain('### 后端（api）');
    expect(rendered).toContain('codex cli session: thread-1');
    expect(rendered).toContain('iTerm2 session UUID: uuid-1');
    expect(rendered).toContain('改完代码自动 commit push：是');
    expect(rendered).not.toContain('端口');
    expect(rendered).not.toContain('后台启动服务');

    const main = renderProjectSection({ role: 'main', cwd: '/versions/1.0.0' });
    expect(main).not.toContain('改完代码自动 commit push');
  });

  it('syncs project sections and prunes stale agents idempotently', () => {
    const base = `# 文档\n\n## 项目\n\n说明\n\n### 主 Agent\n\n1. 项目目录：\n2. codex cli session: TODO\n3. iTerm2 session UUID: 由 \`cli aw pane\` 自动登记\n\n### 前端（old-web）\n\n1. 项目目录：/repo/old\n\n### 其他\n\n1. 备注\n\n## 附录\n`;
    const sections = [
      { role: 'main' as const, cwd: '/versions/1.0.0' },
      { role: 'backend' as const, repoId: 'api', cwd: '/repo/api' },
    ];
    const synced = syncProjectSections(base, sections, { pruneMissing: true });
    expect(synced).toContain('### 主 Agent');
    expect(synced).toContain('项目目录：/versions/1.0.0');
    expect(synced).toContain('### 后端（api）');
    expect(synced).not.toContain('### 前端（old-web）');
    expect(synced).toContain('### 其他');
    expect(synced).toContain('## 附录');
    expect(synced).toContain('改完代码自动 commit push：是');
    expect(synced).not.toContain('本地端口');
    expect(syncProjectSections(synced, sections, { pruneMissing: true })).toBe(synced);

    const entries = parseProjectEntries(synced);
    expect(entries.main?.cwd).toBe('/versions/1.0.0');
    expect(entries.api?.cwd).toBe('/repo/api');
  });

  it('always creates a main agent and parents single-repo worktrees to it', () => {
    const project: ProjectRecord = {
      schemaVersion: 2,
      id: 'demo',
      displayName: 'Demo',
      description: 'desc',
      createdAt: '',
      repos: [makeRepo('api', '/repo/api')],
      tasks: [],
    };
    const sections = sectionsForRepoIds(project, ['api'], '/versions/1.0.0', [
      {
        repoId: 'api',
        baselineBranch: 'stable',
        branch: 'aw-version/1.0.0',
        worktreePath: '/worktrees/api',
        createdAt: '',
      },
    ]);
    expect(sections.map((section) => section.repoId || section.role)).toEqual(['main', 'api']);
    expect(sections[0].cwd).toBe('/versions/1.0.0');
    expect(sections[1].cwd).toBe('/worktrees/api');

    const plans = buildTaskPlans(project, '1.0.0', '/versions/1.0.0', sections);
    expect(plans.map((plan) => plan.role)).toEqual(['main', 'backend']);
    expect(plans[0].parentId).toBeNull();
    expect(plans[1].parentId).toBe('demo-1.0.0-main');
  });

  it('drops legacy port and service fields when syncing an existing section', () => {
    const legacy = `# 文档\n\n## 项目\n\n### 后端（api）\n\n1. 项目目录：/repo/api\n2. codex cli session: TODO\n3. iTerm2 session UUID: TODO\n4. 本地端口：8080\n5. 是否要改完代码后在后台启动服务：否\n6. 改完代码自动 commit push：否\n`;
    const synced = syncProjectSections(
      legacy,
      [{ role: 'backend', repoId: 'api', cwd: '/repo/api' }],
      { pruneMissing: true },
    );
    expect(synced).not.toContain('本地端口');
    expect(synced).not.toContain('后台启动服务');
    expect(synced).toContain('4. 改完代码自动 commit push：是');
  });

  it('builds a single-line kickoff prompt for the main agent', () => {
    const prompt = buildKickoffPrompt('demo', '1.2.0', '  补齐客户画像  ');
    expect(prompt).toContain('demo/1.2.0');
    expect(prompt).toContain('版本目标：补齐客户画像。');
    expect(prompt).toContain('cli aw task list --json');
    expect(prompt).toContain('cli aw task wait demo/1.2.0 --json');
    expect(prompt).not.toContain('\n');
    expect(buildKickoffPrompt('demo', '1.2.0', '   ')).toContain(
      '版本目标：见版本目录 README / 需求文档。',
    );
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
    expect(agents.match(/cli aw task wait/g)).toHaveLength(1);
    const readme = fs.readFileSync(path.join(dir, 'README.md'), 'utf8');
    expect(readme).toContain('新版本目标');
    expect(readme).toContain('demo 1.2.1');
    expect(readme).not.toContain('<version>');
    expect(readme).not.toContain('<description>');
    const mode = fs.statSync(path.join(dir, '任务通讯')).mode & 0o777;
    expect(mode).toBe(0o700);
  });

  it('injects task wait guidance into versions created from older templates', () => {
    const workspace = makeTempDir('aw-ws-');
    const projectRoot = writeProjectSkeleton(workspace, 'demo', '演示项目');
    const templateFile = path.join(projectRoot, '_template', 'AGENTS.md');
    fs.writeFileSync(
      templateFile,
      '# <project> <version> 协作约定\n\n## 任务编排\n\n- 下发后必须确认子 Agent 真正进入执行。\n\n## iTerm2 会话协作\n',
      'utf8',
    );
    const dir = bootstrapVersionDir(workspace, 'demo', '1.2.2', '旧模板');
    const agents = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('cli aw task wait');
    expect(agents).toContain('## iTerm2 会话协作');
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
      schemaVersion: 2,
      id: 'demo',
      displayName: 'Demo',
      description: 'desc',
      createdAt: '2026-12-22T00:00:00.000Z',
      repos: [
        {
          id: 'api',
          name: 'api',
          role: 'backend',
          path: '/tmp/api',
          defaultBranch: 'main',
        },
      ],
      tasks: [],
    };
    saveProjectRecord(workspace, record);
    expect(loadProjectRecord(workspace, 'demo')).toEqual(record);
  });

  it('normalizes legacy project records (schema 1, missing displayName, legacy port)', () => {
    const workspace = makeTempDir('aw-ws-');
    const dir = path.join(workspace, '.aw', 'projects');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'legacy.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'legacy',
        description: '旧项目',
        createdAt: '2026-12-01T00:00:00.000Z',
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
        tasks: [
          {
            version: '1.0.0',
            description: '旧任务',
            repos: ['api'],
            createdAt: '2026-12-01T00:00:00.000Z',
          },
        ],
      }),
    );
    const record = loadProjectRecord(workspace, 'legacy');
    expect(record?.schemaVersion).toBe(1);
    expect(record?.displayName).toBe('legacy');
    expect(record?.repos[0].port).toBe(8080);
    expect(record?.tasks[0].repoPlans).toBeUndefined();
  });

  it('finds a shared repo across projects', () => {
    const project = (id: string, repoId: string, repoPath: string): ProjectRecord => ({
      schemaVersion: 2,
      id,
      displayName: id,
      description: '',
      createdAt: '',
      repos: [
        {
          id: repoId,
          name: repoId,
          role: 'backend',
          path: repoPath,
          defaultBranch: 'main',
        },
      ],
      tasks: [],
    });
    const projects = [
      project('alpha', 'api', '/tmp/shared/api'),
      project('beta', 'api', '/tmp/shared/api'),
      project('gamma', 'other', '/tmp/other'),
    ];
    expect(findRepoProjectRefs(projects, '/tmp/shared/api')).toEqual([
      { projectId: 'alpha', repoId: 'api' },
      { projectId: 'beta', repoId: 'api' },
    ]);
    expect(findRepoProjectRefs(projects, '/tmp/other')).toEqual([
      { projectId: 'gamma', repoId: 'other' },
    ]);
  });
});

describe('aw worktree naming and validation', () => {
  it('builds fixed branch names and worktree paths', () => {
    expect(taskBranchName('demo', '1.2.0')).toBe('aw-version/demo/1.2.0');
    expect(taskBranchName('other', '1.2.0')).toBe('aw-version/other/1.2.0');
    expect(worktreeRootForRepo('/work/project/api')).toBe('/work/project/aw-worktrees');
    expect(expectedWorktreePath('/work/project/api', 'demo', '1.2.0', 'api')).toBe(
      '/work/project/aw-worktrees/demo/1.2.0/api',
    );
    expect(
      isPathInsideWorktreeRoot('/work/project/api', '/work/project/aw-worktrees/demo/1.2.0/api'),
    ).toBe(true);
    expect(isPathInsideWorktreeRoot('/work/project/api', '/work/project/aw-worktrees')).toBe(false);
    expect(
      isPathInsideWorktreeRoot('/work/project/api', '/work/project/aw-worktrees-other/demo'),
    ).toBe(false);
    expect(isPathInsideWorktreeRoot('/work/project/api', '/work/other/aw-worktrees/demo')).toBe(
      false,
    );
  });

  it('isolates task branches per project for a shared repo', () => {
    const repoDir = makeGitRepo('aw-shared-');
    execFileSync('git', ['-C', repoDir, 'branch', 'stable'], { stdio: 'ignore' });
    const repo = makeRepo('api', repoDir);

    const alphaPlan = buildRepoPlan(repo, 'alpha', '1.2.0', 'stable');
    const betaPlan = buildRepoPlan(repo, 'beta', '1.2.0', 'stable');
    expect(alphaPlan.branch).toBe('aw-version/alpha/1.2.0');
    expect(betaPlan.branch).toBe('aw-version/beta/1.2.0');
    expect(alphaPlan.worktreePath).not.toBe(betaPlan.worktreePath);

    createWorktreesAtomically(new Map([['api', repo]]), [alphaPlan]);
    expect(validateWorktreePlan(repo, 'beta', '1.2.0', 'stable')).toEqual([]);
  });

  it('orders branch choices with default and current markers', () => {
    expect(orderedBranches(['main', 'stable'], 'stable')).toEqual(['stable', 'main']);
    expect(orderedBranches(['main', 'stable'], 'missing')).toEqual(['main', 'stable']);
    const choices = branchPickerChoices(['main', 'stable'], 'main', 'stable');
    expect(choices.map((c) => c.name)).toEqual(['main（默认）', 'stable（当前）']);
    expect(choices[0].value).toBe('main');
  });

  it('validates a worktree plan before creation', () => {
    const repoDir = makeGitRepo('aw-plan-');
    execFileSync('git', ['-C', repoDir, 'branch', 'stable'], { stdio: 'ignore' });
    const repo = makeRepo('api', repoDir);

    const plan = buildRepoPlan(repo, 'demo', '1.2.0', 'stable');
    expect(plan.branch).toBe('aw-version/demo/1.2.0');
    expect(plan.baselineBranch).toBe('stable');
    expect(plan.worktreePath).toBe(expectedWorktreePath(repoDir, 'demo', '1.2.0', 'api'));
    expect(validateWorktreePlan(repo, 'demo', '1.2.0', 'stable')).toEqual([]);

    expect(validateWorktreePlan(repo, 'demo', '1.2.0', 'nope')).toEqual(['基线分支不存在：nope']);

    execFileSync('git', ['-C', repoDir, 'branch', 'aw-version/demo/1.2.0'], { stdio: 'ignore' });
    expect(validateWorktreePlan(repo, 'demo', '1.2.0', 'stable')).toEqual([
      '任务分支已存在：aw-version/demo/1.2.0',
    ]);
  });

  it('rejects an occupied worktree path', () => {
    const repoDir = makeGitRepo('aw-plan-path-');
    execFileSync('git', ['-C', repoDir, 'branch', 'stable'], { stdio: 'ignore' });
    const repo = makeRepo('api', repoDir);
    const worktreePath = expectedWorktreePath(repoDir, 'demo', '1.2.0', 'api');
    fs.mkdirSync(worktreePath, { recursive: true });
    expect(validateWorktreePlan(repo, 'demo', '1.2.0', 'stable')).toEqual([
      `worktree 路径已存在或已登记：${worktreePath}`,
    ]);
  });

  it('forbids main and master as task baselines', () => {
    expect(isForbiddenBaselineBranch('main')).toBe(true);
    expect(isForbiddenBaselineBranch('master')).toBe(true);
    expect(isForbiddenBaselineBranch('stable')).toBe(false);
    expect(isForbiddenBaselineBranch('develop')).toBe(false);

    const choices = baselineBranchPickerChoices(
      ['main', 'master', 'develop', 'stable'],
      'develop',
      'main',
    );
    expect(choices.map((c) => c.value)).toEqual(['develop', 'stable']);
    expect(choices[0].name).toBe('develop（默认）');

    const mainRepoDir = makeGitRepo('aw-plan-main-');
    const mainRepo = makeRepo('api', mainRepoDir);
    expect(validateWorktreePlan(mainRepo, 'demo', '1.2.0', 'main')).toEqual([
      '基线分支不能使用 main，请选择 stable、develop 等集成分支',
    ]);

    const masterRepoDir = makeGitRepo('aw-plan-master-', 'master');
    const masterRepo = makeRepo('api', masterRepoDir);
    expect(validateWorktreePlan(masterRepo, 'demo', '1.2.0', 'master')).toEqual([
      '基线分支不能使用 master，请选择 stable、develop 等集成分支',
    ]);
  });
});

describe('aw worktree creation and cleanup', () => {
  it('creates worktrees for multiple repos and rolls back on failure', () => {
    const apiDir = makeGitRepo('aw-create-api-');
    const webDir = makeGitRepo('aw-create-web-');
    execFileSync('git', ['-C', apiDir, 'branch', 'stable'], { stdio: 'ignore' });
    execFileSync('git', ['-C', webDir, 'branch', 'stable'], { stdio: 'ignore' });
    const api = makeRepo('api', apiDir);
    const web = makeRepo('web', webDir, 'frontend');
    const repos = new Map<string, RepoRecord>([
      ['api', api],
      ['web', web],
    ]);
    const plans = [
      buildRepoPlan(api, 'demo', '1.2.0', 'stable'),
      buildRepoPlan(web, 'demo', '1.2.0', 'stable'),
    ];

    createWorktreesAtomically(repos, plans);
    const apiState = getWorktreeState(plans[0].worktreePath);
    expect(apiState.exists).toBe(true);
    expect(apiState.isGit).toBe(true);
    expect(apiState.branch).toBe('aw-version/demo/1.2.0');
    expect(apiState.dirty).toBe(false);
    expect(localBranches(apiDir)).toContain('aw-version/demo/1.2.0');
    expect(localBranches(webDir)).toContain('aw-version/demo/1.2.0');

    const freshApiPlan = buildRepoPlan(api, 'demo', '1.3.0', 'stable');
    const badWebPlan = {
      ...buildRepoPlan(web, 'demo', '1.3.0', 'stable'),
      worktreePath: path.join(path.dirname(webDir), 'outside', 'aw-version', 'web'),
    };
    expect(() => createWorktreesAtomically(repos, [freshApiPlan, badWebPlan])).toThrow(
      'aw-worktrees',
    );
    expect(fs.existsSync(freshApiPlan.worktreePath)).toBe(false);
    expect(localBranches(apiDir)).not.toContain('aw-version/demo/1.3.0');
    expect(localBranches(webDir)).not.toContain('aw-version/demo/1.3.0');
    expect(
      listRegisteredWorktrees(apiDir).some((entry) => entry.branch === 'aw-version/demo/1.3.0'),
    ).toBe(false);
  });

  it('keeps a pre-existing branch when creation fails', () => {
    const apiDir = makeGitRepo('aw-existing-branch-api-');
    const webDir = makeGitRepo('aw-existing-branch-web-');
    execFileSync('git', ['-C', webDir, 'branch', 'aw-version/demo/1.2.0'], { stdio: 'ignore' });
    const api = makeRepo('api', apiDir);
    const web = makeRepo('web', webDir, 'frontend');
    const repos = new Map<string, RepoRecord>([
      ['api', api],
      ['web', web],
    ]);
    const plans = [
      buildRepoPlan(api, 'demo', '1.2.0', 'main'),
      buildRepoPlan(web, 'demo', '1.2.0', 'main'),
    ];

    expect(() => createWorktreesAtomically(repos, plans)).toThrow();
    expect(fs.existsSync(plans[0].worktreePath)).toBe(false);
    expect(localBranches(apiDir)).not.toContain('aw-version/demo/1.2.0');
    expect(localBranches(webDir)).toContain('aw-version/demo/1.2.0');
  });

  it('rolls back worktrees after a later step fails', () => {
    const repoDir = makeGitRepo('aw-rollback-');
    const repo = makeRepo('api', repoDir);
    const plan = buildRepoPlan(repo, 'demo', '1.2.0', 'main');
    const repos = new Map([['api', repo]]);

    createWorktreesAtomically(repos, [plan]);
    expect(fs.existsSync(plan.worktreePath)).toBe(true);
    expect(rollbackWorktrees(repos, [plan], { deleteBranch: () => false })).toEqual([]);
    expect(fs.existsSync(plan.worktreePath)).toBe(false);
    expect(localBranches(repoDir)).toContain(plan.branch);
    expect(listRegisteredWorktrees(repoDir).some((entry) => entry.branch === plan.branch)).toBe(
      false,
    );

    execFileSync('git', ['-C', repoDir, 'branch', '-D', plan.branch], { stdio: 'ignore' });
    createWorktreesAtomically(repos, [plan]);
    expect(rollbackWorktrees(repos, [plan])).toEqual([]);
    expect(fs.existsSync(plan.worktreePath)).toBe(false);
    expect(localBranches(repoDir)).not.toContain(plan.branch);
  });

  it('removes a worktree while keeping its branch', () => {
    const repoDir = makeGitRepo('aw-remove-');
    const repo = makeRepo('api', repoDir);
    const plan = buildRepoPlan(repo, 'demo', '1.2.0', 'main');
    createWorktreesAtomically(new Map([['api', repo]]), [plan]);

    fs.writeFileSync(path.join(plan.worktreePath, 'dirty.txt'), 'x');
    expect(() => removeWorktreeKeepingBranch(repo, plan)).toThrow();
    expect(fs.existsSync(plan.worktreePath)).toBe(true);

    removeWorktreeKeepingBranch(repo, plan, true);
    expect(fs.existsSync(plan.worktreePath)).toBe(false);
    expect(listRegisteredWorktrees(repoDir).some((entry) => entry.branch === plan.branch)).toBe(
      false,
    );
    expect(localBranches(repoDir)).toContain(plan.branch);
    expect(getWorktreeState(plan.worktreePath).exists).toBe(false);
    // 只剩空目录的 <project>/<version> 一并清掉；aw-worktrees 根目录保留
    expect(fs.existsSync(path.dirname(plan.worktreePath))).toBe(false);
    expect(fs.existsSync(path.dirname(path.dirname(plan.worktreePath)))).toBe(false);
    expect(fs.existsSync(worktreeRootForRepo(repoDir))).toBe(true);
  });

  it('keeps the version directory while another repo worktree is still inside', () => {
    const parent = makeTempDir('aw-prune-shared-');
    const dirs = ['api', 'web'].map((name) => path.join(parent, name));
    for (const dir of dirs) {
      execFileSync('git', ['init', '-b', 'main', dir], { stdio: 'ignore' });
      execFileSync(
        'git',
        [
          '-C',
          dir,
          '-c',
          'user.email=a@b.c',
          '-c',
          'user.name=t',
          'commit',
          '--allow-empty',
          '-m',
          'init',
        ],
        { stdio: 'ignore' },
      );
    }
    const [apiDir, webDir] = dirs;
    const api = makeRepo('api', apiDir);
    const web = makeRepo('web', webDir, 'frontend');
    const apiPlan = buildRepoPlan(api, 'demo', '1.2.0', 'main');
    const webPlan = buildRepoPlan(web, 'demo', '1.2.0', 'main');
    createWorktreesAtomically(
      new Map([
        ['api', api],
        ['web', web],
      ]),
      [apiPlan, webPlan],
    );

    removeWorktreeKeepingBranch(api, apiPlan);
    expect(fs.existsSync(path.dirname(apiPlan.worktreePath))).toBe(true);
    removeWorktreeKeepingBranch(web, webPlan);
    expect(fs.existsSync(path.dirname(apiPlan.worktreePath))).toBe(false);
    expect(fs.existsSync(path.dirname(path.dirname(apiPlan.worktreePath)))).toBe(false);
  });

  it('pushes a new task branch to the remote and sets its upstream', () => {
    const repoDir = makeGitRepo('aw-push-branch-');
    const repo = makeRepo('api', repoDir);
    const plan = buildRepoPlan(repo, 'demo', '1.2.0', 'main');
    createWorktreesAtomically(new Map([['api', repo]]), [plan]);
    const bare = addBareRemote(repoDir);

    const first = pushBranch(repoDir, plan.branch);
    expect(first).toEqual({ remote: 'origin', branch: plan.branch });
    expect(gitTip(bare, `refs/heads/${plan.branch}`)).toBe(gitTip(repoDir, plan.branch));
    const remoteConfig = execFileSync(
      'git',
      ['-C', repoDir, 'config', '--get', `branch.${plan.branch}.remote`],
      { encoding: 'utf8' },
    ).trim();
    const mergeConfig = execFileSync(
      'git',
      ['-C', repoDir, 'config', '--get', `branch.${plan.branch}.merge`],
      { encoding: 'utf8' },
    ).trim();
    expect(remoteConfig).toBe('origin');
    expect(mergeConfig).toBe(`refs/heads/${plan.branch}`);

    // 重复推送幂等
    expect(pushBranch(repoDir, plan.branch).remote).toBe('origin');
    expect(gitTip(bare, `refs/heads/${plan.branch}`)).toBe(gitTip(repoDir, plan.branch));
  });

  it('reports a clear error when pushing a branch without a remote', () => {
    const repoDir = makeGitRepo('aw-push-no-remote-');
    const repo = makeRepo('api', repoDir);
    const plan = buildRepoPlan(repo, 'demo', '1.2.0', 'main');
    createWorktreesAtomically(new Map([['api', repo]]), [plan]);

    expect(() => pushBranch(repoDir, plan.branch)).toThrow('未配置 remote');
  });

  it('refuses paths outside the aw-worktrees root and unregistered directories', () => {
    const repoDir = makeGitRepo('aw-remove-guard-');
    const repo = makeRepo('api', repoDir);

    const outside = {
      ...buildRepoPlan(repo, 'demo', '1.2.0', 'main'),
      worktreePath: path.join(path.dirname(repoDir), 'elsewhere', 'api'),
    };
    fs.mkdirSync(outside.worktreePath, { recursive: true });
    expect(() => removeWorktreeKeepingBranch(repo, outside)).toThrow('aw-worktrees');
    expect(fs.existsSync(outside.worktreePath)).toBe(true);

    const unregistered = buildRepoPlan(repo, 'demo', '1.3.0', 'main');
    fs.mkdirSync(unregistered.worktreePath, { recursive: true });
    expect(() => removeWorktreeKeepingBranch(repo, unregistered)).toThrow(
      '不是该仓库登记的 worktree',
    );
    expect(fs.existsSync(unregistered.worktreePath)).toBe(true);
  });
});

describe('aw task done', () => {
  function makeAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
    return {
      agentId: 'demo-1.2.0-api',
      project: 'demo',
      version: '1.2.0',
      repoId: 'api',
      role: 'backend',
      cwd: '/x',
      parentId: null,
      sessionUuid: 'u1',
      tty: 'ttys001',
      threadId: 't1',
      branch: 'aw-version/1.2.0',
      registeredAt: 0,
      updatedAt: 0,
      ...overrides,
    };
  }

  function setupDoneTask() {
    const workspace = makeTempDir('aw-done-ws-');
    const home = makeTempDir('aw-done-home-');
    const handoffTmpRoot = makeTempDir('aw-done-handoff-');
    fs.mkdirSync(path.join(handoffTmpRoot, 'demo-handoff', '1.2.0', 'topic', 'api'), {
      recursive: true,
    });
    const repoDir = makeGitRepo('aw-done-repo-');
    execFileSync('git', ['-C', repoDir, 'branch', 'develop'], { stdio: 'ignore' });
    const repo: RepoRecord = { ...makeRepo('api', repoDir), defaultBranch: 'develop' };
    const plan = buildRepoPlan(repo, 'demo', '1.2.0', 'develop');
    createWorktreesAtomically(new Map([['api', repo]]), [plan]);
    commitFile(plan.worktreePath, 'feature.txt', 'hello\n', 'feat: add feature');
    const task: ProjectRecord['tasks'][number] = {
      version: '1.2.0',
      description: 'x',
      repos: ['api'],
      createdAt: '',
      repoPlans: [plan],
    };
    const project: ProjectRecord = {
      schemaVersion: 2,
      id: 'demo',
      displayName: 'Demo',
      description: '',
      createdAt: '',
      repos: [repo],
      tasks: [task],
    };
    saveProjectRecord(workspace, project);
    return { workspace, home, handoffTmpRoot, repoDir, repo, plan, task, project };
  }

  it('merges with --no-ff, pushes, cleans up and unregisters agents', () => {
    const ctx = setupDoneTask();
    saveRegistry(
      {
        version: 1,
        agents: {
          'demo-1.2.0-api': makeAgent(),
          'other-1.0.0-api': makeAgent({
            agentId: 'other-1.0.0-api',
            project: 'other',
            version: '1.0.0',
            sessionUuid: 'u-other',
          }),
        },
      },
      ctx.home,
    );
    saveState(
      {
        version: 1,
        agents: {
          'demo-1.2.0-api': { lastState: 'completed' },
          'other-1.0.0-api': { lastState: 'running' },
        },
      },
      ctx.home,
    );
    savePane(
      {
        agentId: 'demo-1.2.0-api',
        project: 'demo',
        version: '1.2.0',
        repoId: 'api',
        role: 'backend',
        sessionUuid: 'u1',
        tty: 'ttys001',
        cwd: ctx.plan.worktreePath,
        updatedAt: 0,
      },
      ctx.home,
    );
    savePane(
      {
        agentId: 'other-1.0.0-api',
        project: 'other',
        version: '1.0.0',
        repoId: 'api',
        role: 'backend',
        sessionUuid: 'u-other',
        tty: 'ttys002',
        cwd: '/other',
        updatedAt: 0,
      },
      ctx.home,
    );

    const preflight = preflightTaskDone({
      project: ctx.project,
      task: ctx.task,
      liveSessions: new Set(),
    });
    expect(preflight.errors).toEqual([]);

    const bare = addBareRemote(ctx.repoDir);
    const result = applyTaskDone({
      workspace: ctx.workspace,
      project: ctx.project,
      task: ctx.task,
      rows: preflight.rows,
      push: true,
      home: ctx.home,
      handoffTmpRoot: ctx.handoffTmpRoot,
    });
    expect(result).toEqual({ ok: true, errors: [], processedRepos: 1, removedAgents: 1 });
    expect(fs.existsSync(path.join(ctx.handoffTmpRoot, 'demo-handoff'))).toBe(false);

    // --no-ff 合并提交有两个父提交，且主仓库切回原分支
    const parents = execFileSync(
      'git',
      ['-C', ctx.repoDir, 'rev-list', '--parents', '-n', '1', 'develop'],
      { encoding: 'utf8' },
    )
      .trim()
      .split(' ');
    expect(parents).toHaveLength(3);
    expect(ctx.plan.mergeCommit).toBe(parents[0]);
    expect(gitBranch(ctx.repoDir)).toBe('main');

    // 远端 develop 已更新
    expect(gitTip(bare, 'refs/heads/develop')).toBe(gitTip(ctx.repoDir, 'develop'));

    // worktree、本地任务分支已删除
    expect(fs.existsSync(ctx.plan.worktreePath)).toBe(false);
    expect(localBranches(ctx.repoDir)).not.toContain('aw-version/demo/1.2.0');
    expect(
      listRegisteredWorktrees(ctx.repoDir).some(
        (entry) => entry.branch === 'aw-version/demo/1.2.0',
      ),
    ).toBe(false);

    // 元数据保留版本目录并写入合并/推送/清理字段
    expect(ctx.plan.mergedAt).toBeTruthy();
    expect(ctx.plan.pushedAt).toBeTruthy();
    expect(ctx.plan.cleanedAt).toBeTruthy();
    expect(ctx.task.doneAt).toBeTruthy();
    const saved = loadProjectRecord(ctx.workspace, 'demo');
    expect(saved?.tasks[0].doneAt).toBeTruthy();
    expect(saved?.tasks[0].repoPlans?.[0].mergeCommit).toBe(ctx.plan.mergeCommit);

    // 只注销该任务的 Agent，其他任务不受影响
    expect(Object.keys(loadRegistry(ctx.home).agents)).toEqual(['other-1.0.0-api']);
    expect(Object.keys(loadState(ctx.home).agents)).toEqual(['other-1.0.0-api']);
    expect(listPanes(ctx.home).map((pane) => pane.agentId)).toEqual(['other-1.0.0-api']);

    // status 行带出合并/推送状态
    const rows = collectTaskWorktreeRows(ctx.project, ctx.task);
    expect(rows[0].cleaned).toBe(true);
    expect(rows[0].mergedAt).toBe(ctx.plan.mergedAt);
    expect(rows[0].mergeCommit).toBe(ctx.plan.mergeCommit);
    expect(rows[0].pushedAt).toBe(ctx.plan.pushedAt);
  });

  it('records the merge before a failed push and only retries the push on re-run', () => {
    const ctx = setupDoneTask();
    const preflight = preflightTaskDone({
      project: ctx.project,
      task: ctx.task,
      liveSessions: new Set(),
    });
    expect(preflight.errors).toEqual([]);

    const first = applyTaskDone({
      workspace: ctx.workspace,
      project: ctx.project,
      task: ctx.task,
      rows: preflight.rows,
      push: true,
      home: ctx.home,
      handoffTmpRoot: ctx.handoffTmpRoot,
    });
    expect(first.ok).toBe(false);
    expect(first.errors[0]).toContain('remote');
    expect(ctx.plan.mergedAt).toBeTruthy();
    expect(ctx.plan.pushedAt).toBeUndefined();
    expect(ctx.plan.cleanedAt).toBeUndefined();
    expect(ctx.task.doneAt).toBeUndefined();
    expect(fs.existsSync(ctx.plan.worktreePath)).toBe(true);
    // 失败路径保留 handoff 现场
    expect(fs.existsSync(path.join(ctx.handoffTmpRoot, 'demo-handoff', '1.2.0'))).toBe(true);
    const mergeTip = gitTip(ctx.repoDir, 'develop');

    addBareRemote(ctx.repoDir);
    const secondPreflight = preflightTaskDone({
      project: ctx.project,
      task: ctx.task,
      liveSessions: new Set(),
    });
    expect(secondPreflight.errors).toEqual([]);
    const second = applyTaskDone({
      workspace: ctx.workspace,
      project: ctx.project,
      task: ctx.task,
      rows: secondPreflight.rows,
      push: true,
      home: ctx.home,
      handoffTmpRoot: ctx.handoffTmpRoot,
    });
    expect(second.ok).toBe(true);
    expect(gitTip(ctx.repoDir, 'develop')).toBe(mergeTip);
    expect(ctx.plan.pushedAt).toBeTruthy();
    expect(ctx.task.doneAt).toBeTruthy();
    expect(fs.existsSync(ctx.plan.worktreePath)).toBe(false);
    expect(fs.existsSync(path.join(ctx.handoffTmpRoot, 'demo-handoff'))).toBe(false);
  });

  it('aborts a conflicted merge and keeps the worktree for a later retry', () => {
    const ctx = setupDoneTask();
    commitOnBranch(ctx.repoDir, 'develop', 'feature.txt', 'develop\n', 'develop change');
    const developBefore = gitTip(ctx.repoDir, 'develop');

    const preflight = preflightTaskDone({
      project: ctx.project,
      task: ctx.task,
      liveSessions: new Set(),
    });
    expect(preflight.errors).toEqual([]);

    const result = applyTaskDone({
      workspace: ctx.workspace,
      project: ctx.project,
      task: ctx.task,
      rows: preflight.rows,
      push: false,
      home: ctx.home,
      handoffTmpRoot: ctx.handoffTmpRoot,
    });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toContain('合并');
    expect(fs.existsSync(path.join(ctx.handoffTmpRoot, 'demo-handoff', '1.2.0'))).toBe(true);
    expect(ctx.plan.mergedAt).toBeUndefined();
    expect(ctx.task.doneAt).toBeUndefined();
    expect(fs.existsSync(ctx.plan.worktreePath)).toBe(true);
    expect(gitBranch(ctx.repoDir)).toBe('main');
    expect(gitTip(ctx.repoDir, 'develop')).toBe(developBefore);
    expect(fs.existsSync(path.join(ctx.repoDir, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(
      execFileSync('git', ['-C', ctx.repoDir, 'status', '--porcelain'], {
        encoding: 'utf8',
      }).trim(),
    ).toBe('');
  });

  it('preflight blocks live sessions, dirty trees, legacy tasks and forbidden baselines', () => {
    const ctx = setupDoneTask();
    const input = { project: ctx.project, task: ctx.task };

    const offline = preflightTaskDone({ ...input, liveSessions: null });
    expect(offline.errors.join('')).toContain('iTerm');

    const alive = preflightTaskDone({
      ...input,
      liveSessions: new Set(['u-live']),
      agents: [makeAgent({ sessionUuid: 'u-live' })],
    });
    expect(alive.errors.join('')).toContain('存活 iTerm 分屏');

    const dirtyFile = path.join(ctx.plan.worktreePath, 'dirty.txt');
    fs.writeFileSync(dirtyFile, 'x');
    expect(preflightTaskDone({ ...input, liveSessions: new Set() }).errors.join('')).toContain(
      '未提交变更',
    );
    fs.rmSync(dirtyFile);

    const mainDirty = path.join(ctx.repoDir, 'main-dirty.txt');
    fs.writeFileSync(mainDirty, 'x');
    expect(preflightTaskDone({ ...input, liveSessions: new Set() }).errors.join('')).toContain(
      '主仓库有',
    );
    fs.rmSync(mainDirty);

    const legacy = { ...ctx.task, repoPlans: undefined };
    expect(
      preflightTaskDone({
        project: ctx.project,
        task: legacy,
        liveSessions: new Set(),
      }).errors.join(''),
    ).toContain('没有 worktree 记录');

    const forbidden = {
      ...ctx.task,
      repoPlans: [{ ...ctx.plan, baselineBranch: 'main' }],
    };
    expect(
      preflightTaskDone({
        project: ctx.project,
        task: forbidden,
        liveSessions: new Set(),
      }).errors.join(''),
    ).toContain('基线分支不能使用 main');

    const missingDir = {
      ...ctx.task,
      repoPlans: [{ ...ctx.plan, worktreePath: path.join(ctx.plan.worktreePath, 'nope') }],
    };
    expect(
      preflightTaskDone({
        project: ctx.project,
        task: missingDir,
        liveSessions: new Set(),
      }).errors.join(''),
    ).toContain('aw-worktrees');
  });

  it('stops at the first failing repo and resumes without repeating finished merges', () => {
    const workspace = makeTempDir('aw-done-multi-ws-');
    const home = makeTempDir('aw-done-multi-home-');
    const handoffTmpRoot = makeTempDir('aw-done-multi-handoff-');
    fs.mkdirSync(path.join(handoffTmpRoot, 'demo-handoff', '1.2.0', 'topic', 'api'), {
      recursive: true,
    });
    const apiDir = makeGitRepo('aw-done-multi-api-');
    const webDir = makeGitRepo('aw-done-multi-web-');
    for (const dir of [apiDir, webDir]) {
      execFileSync('git', ['-C', dir, 'branch', 'develop'], { stdio: 'ignore' });
    }
    const apiRepo: RepoRecord = { ...makeRepo('api', apiDir), defaultBranch: 'develop' };
    const webRepo: RepoRecord = {
      ...makeRepo('web', webDir, 'frontend'),
      defaultBranch: 'develop',
    };
    const apiPlan = buildRepoPlan(apiRepo, 'demo', '1.2.0', 'develop');
    const webPlan = buildRepoPlan(webRepo, 'demo', '1.2.0', 'develop');
    createWorktreesAtomically(
      new Map([
        ['api', apiRepo],
        ['web', webRepo],
      ]),
      [apiPlan, webPlan],
    );
    commitFile(apiPlan.worktreePath, 'api.txt', 'api\n', 'api change');
    commitFile(webPlan.worktreePath, 'web.txt', 'web\n', 'web change');
    const webBase = gitTip(webDir, 'develop');
    commitOnBranch(webDir, 'develop', 'web.txt', 'conflict\n', 'web develop change');

    const task: ProjectRecord['tasks'][number] = {
      version: '1.2.0',
      description: 'x',
      repos: ['api', 'web'],
      createdAt: '',
      repoPlans: [apiPlan, webPlan],
    };
    const project: ProjectRecord = {
      schemaVersion: 2,
      id: 'demo',
      displayName: 'Demo',
      description: '',
      createdAt: '',
      repos: [apiRepo, webRepo],
      tasks: [task],
    };
    saveProjectRecord(workspace, project);

    const firstPreflight = preflightTaskDone({ project, task, liveSessions: new Set() });
    expect(firstPreflight.errors).toEqual([]);
    const first = applyTaskDone({
      workspace,
      project,
      task,
      rows: firstPreflight.rows,
      push: false,
      home,
      handoffTmpRoot,
    });
    expect(first.ok).toBe(false);
    expect(first.processedRepos).toBe(1);
    expect(apiPlan.mergedAt).toBeTruthy();
    expect(apiPlan.cleanedAt).toBeTruthy();
    expect(webPlan.mergedAt).toBeUndefined();
    expect(webPlan.cleanedAt).toBeUndefined();
    expect(fs.existsSync(apiPlan.worktreePath)).toBe(false);
    expect(fs.existsSync(webPlan.worktreePath)).toBe(true);
    expect(task.doneAt).toBeUndefined();
    const apiMergeCommit = apiPlan.mergeCommit;

    // 修复 web 冲突后重跑：api 不重复 merge，web 继续完成
    execFileSync('git', ['-C', webDir, 'branch', '-f', 'develop', webBase], { stdio: 'ignore' });
    const secondPreflight = preflightTaskDone({ project, task, liveSessions: new Set() });
    expect(secondPreflight.errors).toEqual([]);
    expect(secondPreflight.rows).toHaveLength(2);
    expect(secondPreflight.rows[0].alreadyMerged).toBe(true);
    expect(secondPreflight.rows[1].alreadyMerged).toBe(false);
    const second = applyTaskDone({
      workspace,
      project,
      task,
      rows: secondPreflight.rows,
      push: false,
      home,
      handoffTmpRoot,
    });
    expect(second.ok).toBe(true);
    expect(second.processedRepos).toBe(2);
    expect(apiPlan.mergeCommit).toBe(apiMergeCommit);
    expect(webPlan.mergedAt).toBeTruthy();
    expect(webPlan.cleanedAt).toBeTruthy();
    expect(task.doneAt).toBeTruthy();
    expect(fs.existsSync(path.join(handoffTmpRoot, 'demo-handoff'))).toBe(false);
    expect(fs.existsSync(webPlan.worktreePath)).toBe(false);
    expect(localBranches(apiDir)).not.toContain('aw-version/demo/1.2.0');
    expect(localBranches(webDir)).not.toContain('aw-version/demo/1.2.0');
  });

  it('can finish a task whose worktree was already cleaned by task clean', () => {
    const ctx = setupDoneTask();
    removeWorktreeKeepingBranch(ctx.repo, ctx.plan);
    ctx.plan.cleanedAt = new Date().toISOString();
    saveProjectRecord(ctx.workspace, ctx.project);

    const preflight = preflightTaskDone({
      project: ctx.project,
      task: ctx.task,
      liveSessions: new Set(),
    });
    expect(preflight.errors).toEqual([]);
    const result = applyTaskDone({
      workspace: ctx.workspace,
      project: ctx.project,
      task: ctx.task,
      rows: preflight.rows,
      push: false,
      home: ctx.home,
      handoffTmpRoot: ctx.handoffTmpRoot,
    });
    expect(result.ok).toBe(true);
    expect(localBranches(ctx.repoDir)).not.toContain('aw-version/demo/1.2.0');
    expect(localBranches(ctx.repoDir)).toContain('develop');
    expect(ctx.task.doneAt).toBeTruthy();
  });

  it('mergeBranchNoFf reports an already merged branch without new commits', () => {
    const repoDir = makeGitRepo('aw-merge-ancestor-');
    execFileSync('git', ['-C', repoDir, 'branch', 'develop'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'branch', 'aw-version/1.2.0'], { stdio: 'ignore' });
    const tip = gitTip(repoDir, 'develop');
    expect(mergeBranchNoFf(repoDir, 'develop', 'aw-version/1.2.0')).toEqual({
      commit: tip,
      alreadyMerged: true,
    });
    expect(gitTip(repoDir, 'develop')).toBe(tip);
  });
});

describe('aw workspace docs auto commit', () => {
  it('skips when workspace is not a git repo', () => {
    const workspace = makeTempDir('aw-ws-nogit-');
    expect(commitWorkspaceDocs({ workspace, projectId: 'demo', version: '1.0.0' })).toEqual({
      committed: false,
      skippedReason: 'not_git_repo',
    });
  });

  it('commits only task paths and leaves other staged changes alone', () => {
    const workspace = makeTempDir('aw-ws-git-');
    execFileSync('git', ['init', '-b', 'main', workspace], { stdio: 'ignore' });
    execFileSync('git', ['-C', workspace, 'config', 'user.email', 'a@b.c'], { stdio: 'ignore' });
    execFileSync('git', ['-C', workspace, 'config', 'user.name', 't'], { stdio: 'ignore' });
    fs.mkdirSync(path.join(workspace, 'projects/demo/versions/1.0.0'), { recursive: true });
    fs.mkdirSync(path.join(workspace, '.aw/projects'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.aw/projects/demo.json'), '{}\n', 'utf8');
    fs.writeFileSync(path.join(workspace, 'README.md'), 'ws\n', 'utf8');
    execFileSync('git', ['-C', workspace, 'add', '-A'], { stdio: 'ignore' });
    execFileSync('git', ['-C', workspace, 'commit', '-m', 'init'], { stdio: 'ignore' });

    // 任务文档改动 + 并行任务已 staged 的无关文件
    fs.writeFileSync(
      path.join(workspace, 'projects/demo/versions/1.0.0/验收结论.md'),
      'ok\n',
      'utf8',
    );
    fs.writeFileSync(path.join(workspace, '.aw/projects/demo.json'), '{"done":true}\n', 'utf8');
    fs.writeFileSync(path.join(workspace, 'unrelated.md'), 'wip\n', 'utf8');
    execFileSync('git', ['-C', workspace, 'add', 'unrelated.md'], { stdio: 'ignore' });

    const result = commitWorkspaceDocs({ workspace, projectId: 'demo', version: '1.0.0' });
    expect(result.committed).toBe(true);
    expect(result.files).toBe(2);
    expect(result.commit).toBe(gitTip(workspace, 'HEAD'));
    expect(
      execFileSync('git', ['-C', workspace, 'log', '-1', '--format=%s'], {
        encoding: 'utf8',
      }).trim(),
    ).toBe('chore(aw): 完成 demo/1.0.0');
    const committedFiles = execFileSync(
      'git',
      ['-c', 'core.quotepath=false', '-C', workspace, 'show', '--name-only', '--format=', 'HEAD'],
      { encoding: 'utf8' },
    )
      .split('\n')
      .filter(Boolean)
      .sort();
    expect(committedFiles).toEqual([
      '.aw/projects/demo.json',
      'projects/demo/versions/1.0.0/验收结论.md',
    ]);
    // 其他路径的 staged 改动不被本次提交带走
    expect(
      execFileSync('git', ['-C', workspace, 'status', '--porcelain'], { encoding: 'utf8' }).trim(),
    ).toBe('A  unrelated.md');

    expect(commitWorkspaceDocs({ workspace, projectId: 'demo', version: '1.0.0' })).toEqual({
      committed: false,
      skippedReason: 'no_changes',
    });
  });
});

describe('aw status helpers', () => {
  function statusTask(plans?: ProjectRecord['tasks'][number]['repoPlans']) {
    return { version: '1.2.0', description: 'x', repos: ['api'], createdAt: '', repoPlans: plans };
  }

  it('summarizes worktree states for v2 tasks', () => {
    const repoDir = makeGitRepo('aw-status-');
    const repo = makeRepo('api', repoDir);
    const plan = buildRepoPlan(repo, 'demo', '1.2.0', 'main');
    const task = statusTask([plan]);
    const project: ProjectRecord = {
      schemaVersion: 2,
      id: 'demo',
      displayName: 'Demo',
      description: '',
      createdAt: '',
      repos: [repo],
      tasks: [task],
    };
    createWorktreesAtomically(new Map([['api', repo]]), [plan]);

    let rows = collectTaskWorktreeRows(project, task);
    expect(rows).toHaveLength(1);
    expect(rows[0].legacy).toBe(false);
    expect(rows[0].branch).toBe('aw-version/demo/1.2.0');
    expect(rows[0].baselineBranch).toBe('main');
    expect(summarizeTaskWorktrees(rows)).toEqual({
      total: 1,
      ready: 1,
      dirty: 0,
      missing: 0,
      cleaned: 0,
      legacy: false,
    });

    fs.writeFileSync(path.join(plan.worktreePath, 'wip.txt'), 'x');
    rows = collectTaskWorktreeRows(project, task);
    expect(summarizeTaskWorktrees(rows).dirty).toBe(1);

    plan.cleanedAt = '2026-12-23T00:00:00.000Z';
    rows = collectTaskWorktreeRows(project, task);
    expect(rows[0].cleaned).toBe(true);
    expect(summarizeTaskWorktrees(rows)).toEqual({
      total: 1,
      ready: 0,
      dirty: 0,
      missing: 0,
      cleaned: 1,
      legacy: false,
    });
  });

  it('falls back to repo directories for legacy tasks', () => {
    const repoDir = makeGitRepo('aw-status-legacy-');
    const repo = makeRepo('api', repoDir);
    const task = statusTask(undefined);
    const project: ProjectRecord = {
      schemaVersion: 1,
      id: 'legacy',
      displayName: 'legacy',
      description: '',
      createdAt: '',
      repos: [repo],
      tasks: [task],
    };

    const rows = collectTaskWorktreeRows(project, task);
    expect(rows[0].legacy).toBe(true);
    expect(rows[0].worktreePath).toBe(repoDir);
    expect(rows[0].state.branch).toBe('main');
    expect(summarizeTaskWorktrees(rows).legacy).toBe(true);
  });

  it('drops cleaned worktree sections before launching', () => {
    const sections = [
      { role: 'main' as const, cwd: '/versions/1.2.0' },
      { role: 'backend' as const, repoId: 'api', cwd: '/wt/api' },
      { role: 'frontend' as const, repoId: 'web', cwd: '/wt/web' },
    ];
    const plans = [
      buildRepoPlan(makeRepo('api', '/w/api'), 'demo', '1.2.0', 'main'),
      { ...buildRepoPlan(makeRepo('web', '/w/web'), 'demo', '1.2.0', 'main'), cleanedAt: 'x' },
    ];
    const launch = filterLaunchSections(sections, plans);
    expect(launch.map((section) => section.repoId || section.role)).toEqual(['main', 'api']);
  });

  it('normalizes agent state and builds stable status JSON', () => {
    expect(agentStatusState({ alive: true, bound: false }, 'rollout_missing')).toBe(
      'awaiting_input',
    );
    expect(agentStatusState({ alive: false, bound: true }, 'completed')).toBe('session_gone');
    expect(agentStatusState({ alive: true, bound: true }, 'running')).toBe('running');
    expect(agentStatusState({ alive: true, bound: true }, undefined)).toBe('unknown');

    const project: ProjectRecord = {
      schemaVersion: 2,
      id: 'demo',
      displayName: 'Demo',
      description: '完整项目描述',
      createdAt: '2026-12-24T00:00:00.000Z',
      repos: [],
      tasks: [
        {
          version: '1.0.0',
          description: '版本目标',
          repos: [],
          createdAt: '2026-12-24T01:00:00.000Z',
        },
      ],
    };
    const agent: AgentRecord = {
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
      registeredAt: 1700000000,
      updatedAt: 1700000001,
    };
    const json = buildStatusJson({
      workspace: '/ws',
      scope: 'task',
      target: 'demo/1.0.0',
      autoBound: ['demo-1.0.0-api'],
      projects: [project],
      agents: [agent],
      state: {
        version: 1,
        agents: { 'demo-1.0.0-api': { lastState: 'running', lastCheckAt: 1700000002 } },
      },
      live: new Set(['u1']),
    });
    expect(json.schemaVersion).toBe(AW_JSON_SCHEMA_VERSION);
    expect(json.scope).toBe('task');
    expect(json.autoBound).toEqual(['demo-1.0.0-api']);
    expect(json.projects[0].description).toBe('完整项目描述');
    const task = json.projects[0].tasks[0];
    expect(task.status).toBe('in_progress');
    expect(task.agents[0]).toMatchObject({
      agentId: 'demo-1.0.0-api',
      parentId: 'demo-1.0.0-main',
      bound: true,
      alive: true,
      state: 'running',
      lastCheckAt: '2023-11-14T22:13:22.000Z',
    });
  });

  it('collects agent rows with bind and liveness', () => {
    const project: ProjectRecord = {
      schemaVersion: 2,
      id: 'demo',
      displayName: 'Demo',
      description: '',
      createdAt: '',
      repos: [],
      tasks: [statusTask([])],
    };
    const agent = (overrides: Partial<AgentRecord>): AgentRecord => ({
      agentId: 'demo-1.2.0-api',
      project: 'demo',
      version: '1.2.0',
      repoId: 'api',
      role: 'backend',
      cwd: '/w',
      parentId: null,
      sessionUuid: 'u1',
      tty: '',
      threadId: 't1',
      branch: 'aw-version/1.2.0',
      registeredAt: 0,
      updatedAt: 0,
      ...overrides,
    });
    const agents = [
      agent({}),
      agent({
        agentId: 'demo-1.2.0-web',
        repoId: 'web',
        role: 'frontend',
        sessionUuid: 'u2',
        threadId: '',
      }),
      agent({ agentId: 'other-1.0.0-api', project: 'other', version: '1.0.0', sessionUuid: 'u3' }),
    ];

    const rows = collectTaskAgentRows(project, project.tasks[0], agents, new Set(['u1']));
    expect(rows.map((row) => row.agentId)).toEqual(['demo-1.2.0-api', 'demo-1.2.0-web']);
    expect(rows[0].bound).toBe(true);
    expect(rows[0].alive).toBe(true);
    expect(rows[1].bound).toBe(false);
    expect(rows[1].alive).toBe(false);

    const unknown = collectTaskAgentRows(project, project.tasks[0], agents, null);
    expect(unknown[0].alive).toBeNull();
  });
});

describe('aw doctor worktree checks', () => {
  function setupWorkspace() {
    const workspace = makeTempDir('aw-doctor-ws-');
    const repoDir = makeGitRepo('aw-doctor-repo-');
    const repo = makeRepo('api', repoDir);
    const plan = buildRepoPlan(repo, 'demo', '1.0.0', 'main');
    saveProjectRecord(workspace, {
      schemaVersion: 2,
      id: 'demo',
      displayName: 'Demo',
      description: 'desc',
      createdAt: '',
      repos: [repo],
      tasks: [
        { version: '1.0.0', description: 'x', repos: ['api'], createdAt: '', repoPlans: [plan] },
      ],
    });
    writeProjectSkeleton(workspace, 'demo', 'desc', 'Demo');
    const dir = bootstrapVersionDir(workspace, 'demo', '1.0.0', 'x', 'Demo');
    fs.writeFileSync(
      path.join(dir, 'AGENTS.md'),
      syncProjectSections(
        fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'),
        [
          { role: 'main', cwd: dir },
          { role: 'backend', repoId: 'api', cwd: plan.worktreePath },
        ],
        { pruneMissing: true },
      ),
    );
    return { workspace, repoDir, repo, plan };
  }

  it('reports healthy v2 worktrees and flags missing ones', () => {
    const { workspace, repo, plan } = setupWorkspace();
    createWorktreesAtomically(new Map([['api', repo]]), [plan]);
    const report = buildDoctorReport({
      workspace,
      sessions: [],
      launchdLoaded: true,
      registry: { version: 1, agents: {} },
    });
    expect(report.checks.find((c) => c.name === 'task_worktree:demo/1.0.0/api')?.status).toBe('ok');
    expect(report.checks.some((c) => c.status === 'error')).toBe(false);

    fs.rmSync(plan.worktreePath, { recursive: true, force: true });
    const broken = buildDoctorReport({
      workspace,
      sessions: [],
      launchdLoaded: true,
      registry: { version: 1, agents: {} },
    });
    expect(broken.ok).toBe(false);
    expect(broken.checks.find((c) => c.name === 'task_worktree:demo/1.0.0/api')?.status).toBe(
      'error',
    );
  });

  it('requires a main agent section for every task', () => {
    const { workspace, repo, plan } = setupWorkspace();
    createWorktreesAtomically(new Map([['api', repo]]), [plan]);
    const agentsFile = path.join(workspace, 'projects', 'demo', 'versions', '1.0.0', 'AGENTS.md');
    fs.writeFileSync(
      agentsFile,
      syncProjectSections(
        fs.readFileSync(agentsFile, 'utf8'),
        [{ role: 'backend', repoId: 'api', cwd: plan.worktreePath }],
        { pruneMissing: true },
      ),
    );
    const report = buildDoctorReport({
      workspace,
      sessions: [],
      launchdLoaded: true,
      registry: { version: 1, agents: {} },
    });
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.name === 'task_section:1.0.0/main')?.status).toBe('error');
  });

  it('expects single-repo child agents to be parented to main', () => {
    const { workspace, repo, plan } = setupWorkspace();
    createWorktreesAtomically(new Map([['api', repo]]), [plan]);
    const report = buildDoctorReport({
      workspace,
      sessions: [],
      launchdLoaded: true,
      registry: {
        version: 1,
        agents: {
          'demo-1.0.0-api': {
            agentId: 'demo-1.0.0-api',
            project: 'demo',
            version: '1.0.0',
            repoId: 'api',
            role: 'backend',
            cwd: plan.worktreePath,
            parentId: null,
            sessionUuid: '',
            tty: '',
            threadId: '',
            branch: '',
            registeredAt: 0,
            updatedAt: 0,
          },
        },
      },
    });
    expect(report.checks.find((c) => c.name === 'agent_parent:demo-1.0.0-api')?.status).toBe(
      'warn',
    );
    expect(report.checks.find((c) => c.name === 'agent_parent:demo-1.0.0-api')?.detail).toContain(
      'demo-1.0.0-main',
    );
  });

  it('accepts cleaned worktrees and warns on legacy tasks', () => {
    const { workspace, repo, plan } = setupWorkspace();
    createWorktreesAtomically(new Map([['api', repo]]), [plan]);
    const record = loadProjectRecord(workspace, 'demo')!;
    record.tasks[0].repoPlans![0].cleanedAt = '2026-12-23T00:00:00.000Z';
    saveProjectRecord(workspace, record);
    const cleaned = buildDoctorReport({
      workspace,
      sessions: [],
      launchdLoaded: true,
      registry: { version: 1, agents: {} },
    });
    expect(cleaned.ok).toBe(true);
    expect(cleaned.checks.some((c) => c.name === 'task_worktree:demo/1.0.0/api')).toBe(false);

    record.tasks[0].repoPlans = undefined;
    saveProjectRecord(workspace, record);
    const legacy = buildDoctorReport({
      workspace,
      sessions: [],
      launchdLoaded: true,
      registry: { version: 1, agents: {} },
    });
    expect(legacy.checks.find((c) => c.name === 'task_worktree:demo/1.0.0')?.status).toBe('warn');
    expect(legacy.ok).toBe(true);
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
    const info = classifyScreen('stream error: 429 Too Many Requests', DEFAULT_WATCHDOG_CONFIG);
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

  it('reports a live unbound session as awaiting_input instead of rollout_missing', () => {
    const sessions = [{ uuid: 'u', tty: '/dev/ttys001' }];
    const psRows = [{ pid: '1', tty: 'ttys001', command: 'codex' }];
    const deps = {
      readScreen: () => 'Ask Codex to do anything',
      findRollout: () => null,
    };

    const unbound = inspectAgent(
      { ...baseAgent, threadId: '' },
      DEFAULT_WATCHDOG_CONFIG,
      sessions,
      psRows,
      100,
      deps,
    );
    expect(unbound.state).toBe('awaiting_input');

    const bound = inspectAgent(baseAgent, DEFAULT_WATCHDOG_CONFIG, sessions, psRows, 100, deps);
    expect(bound.state).toBe('rollout_missing');
  });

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
    expect(createSplitScript('EEBE6EF0-C2B7-456E-9722-FA4BE458A219')).toContain('split vertically');
  });

  it('submits Codex TUI text with a separate newline', () => {
    const uuid = 'EEBE6EF0-C2B7-456E-9722-FA4BE458A219';
    const script = buildSendTextScript(uuid, '收到 "任务"\n第二行');
    expect(script).toContain(
      'tell s to write text "收到 \\"任务\\"" & (character id 10) & "第二行"',
    );
    expect(script).toContain('delay 0.3');
    expect(script).toContain('tell s to write text "" newline yes');
    expect(script).not.toContain('第二行" newline yes');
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
      displayName: 'demo',
      description: 'desc',
      createdAt: '',
      repos: [
        {
          id: 'api',
          name: 'api',
          role: 'backend',
          path: repo,
          defaultBranch: 'main',
        },
      ],
      tasks: [{ version: '1.0.0', description: 'x', repos: ['api'], createdAt: '' }],
    };
    saveProjectRecord(workspace, record);
    writeProjectSkeleton(workspace, 'demo', 'desc');
    execFileSync('git', ['init', '-b', 'main', repo], { stdio: 'ignore' });
    execFileSync(
      'git',
      [
        '-C',
        repo,
        '-c',
        'user.email=a@b.c',
        '-c',
        'user.name=t',
        'commit',
        '--allow-empty',
        '-m',
        'init',
      ],
      { stdio: 'ignore' },
    );
    const dir = bootstrapVersionDir(workspace, 'demo', '1.0.0', 'x');
    fs.writeFileSync(
      path.join(dir, 'AGENTS.md'),
      syncProjectSections(
        fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'),
        [
          { role: 'main', cwd: dir },
          { role: 'backend', repoId: 'api', cwd: repo },
        ],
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

describe('aw task wait helpers', () => {
  function makeAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
    return {
      agentId: 'demo-1.0.0-main',
      project: 'demo',
      version: '1.0.0',
      repoId: '',
      role: 'main',
      cwd: '/tmp/demo/versions/1.0.0',
      parentId: null,
      sessionUuid: 'uuid-main',
      tty: '/dev/ttys001',
      threadId: 'thread-main',
      branch: '',
      registeredAt: 1,
      updatedAt: 1,
      ...overrides,
    };
  }

  it('parses integer second flags with bounds', () => {
    expect(parseSecondsFlag(undefined, 1800, 0)).toBe(1800);
    expect(parseSecondsFlag('60', 1800, 0)).toBe(60);
    expect(parseSecondsFlag('0', 1800, 0)).toBe(0);
    expect(parseSecondsFlag('-1', 1800, 0)).toBeNull();
    expect(parseSecondsFlag('abc', 1800, 0)).toBeNull();
    expect(parseSecondsFlag(true, 1800, 0)).toBeNull();
    expect(parseSecondsFlag('0', 5, 1)).toBeNull();
  });

  it('identifies the current main agent by thread or cwd', () => {
    const main = makeAgent();
    const sub = makeAgent({
      agentId: 'demo-1.0.0-api',
      role: 'backend',
      repoId: 'api',
      threadId: 'thread-sub',
      cwd: '/tmp/demo/aw-worktrees/demo/1.0.0/api',
      parentId: main.agentId,
    });
    expect(findCurrentMainAgent([main, sub], { threadId: 'thread-main' })?.agentId).toBe(
      main.agentId,
    );
    expect(findCurrentMainAgent([main, sub], { cwd: main.cwd })?.agentId).toBe(main.agentId);
    expect(findCurrentMainAgent([main, sub], { threadId: 'thread-sub' })).toBeNull();
  });

  it('selects child agents of one task and excludes main', () => {
    const main = makeAgent();
    const api = makeAgent({
      agentId: 'demo-1.0.0-api',
      role: 'backend',
      repoId: 'api',
      threadId: 'thread-api',
      parentId: main.agentId,
    });
    const web = makeAgent({
      agentId: 'demo-1.0.0-web',
      role: 'frontend',
      repoId: 'web',
      threadId: 'thread-web',
      parentId: main.agentId,
    });
    const other = makeAgent({
      agentId: 'demo-1.0.0-other',
      role: 'backend',
      repoId: 'other',
      threadId: 'thread-other',
      parentId: 'another-main',
    });
    expect(selectWaitAgents([main, web, api, other], { ...main, parentId: main.agentId })).toEqual([
      api,
      web,
    ]);
  });

  it('decides when to return from wait', () => {
    expect(isAgentWorkingState('running')).toBe(true);
    expect(isAgentWorkingState('between_steps')).toBe(true);
    expect(isAgentWorkingState('completed')).toBe(false);

    expect(decideWait(['running', 'between_steps'], true)).toEqual({
      done: false,
      reason: 'waiting',
    });
    expect(decideWait(['completed', 'running'], true)).toEqual({
      done: false,
      reason: 'waiting',
    });
    expect(decideWait(['completed', 'completed'], true)).toEqual({
      done: true,
      reason: 'all_completed',
    });
    expect(decideWait(['completed', 'input_pending'], true)).toEqual({
      done: true,
      reason: 'attention',
    });
    expect(decideWait(['aborted_429', 'running'], true)).toEqual({
      done: false,
      reason: 'waiting',
    });
    expect(decideWait(['aborted_429', 'running'], false)).toEqual({
      done: true,
      reason: 'attention',
    });
    expect(decideWait(['aborted_other'], true)).toEqual({ done: true, reason: 'attention' });
    expect(decideWait([], true)).toEqual({ done: true, reason: 'all_completed' });
  });
});

describe('aw auto bind by cwd', () => {
  const THREAD_A = '01a2a252-d07c-77f1-af03-8355b24084b8';

  it('finds the newest usable thread for a cwd', () => {
    const codexHome = makeTempDir('aw-codex-');
    const db = path.join(codexHome, 'state_5.sqlite');
    const sql = [
      "create table threads (id text primary key, cwd text not null, created_at integer not null, updated_at integer not null, archived integer not null default 0, source text not null default 'vscode');",
      "insert into threads values ('aaaaaaaa-1111-1111-1111-111111111111', '/w/a', 1000, 1000, 0, 'vscode');",
      "insert into threads values ('bbbbbbbb-1111-1111-1111-111111111111', '/w/a', 4000, 4000, 0, 'vscode');",
      "insert into threads values ('cccccccc-1111-1111-1111-111111111111', '/w/a', 5000, 5000, 0, '{\"subagent\":{\"thread_spawn\":{}}}');",
      "insert into threads values ('dddddddd-1111-1111-1111-111111111111', '/w/a', 6000, 6000, 1, 'vscode');",
      "insert into threads values ('eeeeeeee-1111-1111-1111-111111111111', '/w/b', 7000, 7000, 0, 'vscode');",
    ].join('\n');
    execFileSync('sqlite3', [db], { input: sql });

    expect(findThreadByCwd('/w/a', { codexHome, minCreatedAt: 2000 })).toBe(
      'bbbbbbbb-1111-1111-1111-111111111111',
    );
    expect(findThreadByCwd('/w/a', { codexHome, minCreatedAt: 4500 })).toBeNull();
    expect(findThreadByCwd('/w/missing', { codexHome })).toBeNull();
  });

  it('binds an unbound agent and writes the version AGENTS.md', () => {
    const home = makeTempDir('aw-home-');
    const workspace = makeTempDir('aw-ws-');
    const cwd = makeTempDir('aw-worktree-');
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
        '### 前端（web-demo）',
        '',
        '1. 项目目录：/tmp/demo',
        '2. codex cli session: TODO',
        '3. iTerm2 session UUID: TODO',
        '',
      ].join('\n'),
    );
    writeJsonFile(registryPath(home), {
      version: 1,
      agents: {
        'demo-1.0.0-web-demo': {
          agentId: 'demo-1.0.0-web-demo',
          project: 'demo',
          version: '1.0.0',
          repoId: 'web-demo',
          role: 'frontend',
          cwd,
          parentId: null,
          sessionUuid: 'S1',
          tty: 'ttys001',
          threadId: '',
          branch: 'aw-version/1.0.0',
          bindAfter: 5000,
          registeredAt: 4000,
          updatedAt: 0,
        },
      },
    });

    const mins: number[] = [];
    const bound = reconcileBindings({
      workspace,
      home,
      liveSessions: new Set(['S1']),
      findThreadByCwd: (lookupCwd, minCreatedAt) => {
        mins.push(minCreatedAt);
        return lookupCwd === cwd ? THREAD_A : null;
      },
    });

    expect(mins).toEqual([4995]);
    expect(bound).toEqual([{ agentId: 'demo-1.0.0-web-demo', threadId: THREAD_A }]);
    const registry = loadRegistry(home);
    expect(registry.agents['demo-1.0.0-web-demo'].threadId).toBe(THREAD_A);
    expect(registry.agents['demo-1.0.0-web-demo'].bindAfter).toBe(0);
    expect(fs.readFileSync(agentsFile, 'utf8')).toContain(`codex cli session: ${THREAD_A}`);
  });

  it('skips used threads, dead sessions and bound agents', () => {
    const home = makeTempDir('aw-home-');
    const liveCwd = makeTempDir('aw-worktree-live-');
    const deadCwd = makeTempDir('aw-worktree-dead-');
    const boundCwd = makeTempDir('aw-worktree-bound-');
    const base = {
      project: 'demo',
      version: '1.0.0',
      repoId: 'web-demo',
      role: 'frontend' as const,
      parentId: null,
      tty: 'ttys001',
      branch: 'aw-version/1.0.0',
      registeredAt: 4000,
      updatedAt: 0,
    };
    writeJsonFile(registryPath(home), {
      version: 1,
      agents: {
        taken: {
          ...base,
          agentId: 'taken',
          cwd: boundCwd,
          sessionUuid: 'S-bound',
          threadId: THREAD_A,
        },
        live: {
          ...base,
          agentId: 'live',
          cwd: liveCwd,
          sessionUuid: 'S-live',
          threadId: '',
        },
        dead: {
          ...base,
          agentId: 'dead',
          cwd: deadCwd,
          sessionUuid: 'S-dead',
          threadId: '',
        },
      },
    });

    const lookedUp: string[] = [];
    const bound = reconcileBindings({
      home,
      liveSessions: new Set(['S-bound', 'S-live']),
      findThreadByCwd: (lookupCwd) => {
        lookedUp.push(lookupCwd);
        // 两个未绑定会话都命中已被占用的 thread，必须拒绝
        return THREAD_A;
      },
    });

    expect(lookedUp).toEqual([liveCwd]);
    expect(bound).toEqual([]);
    expect(loadRegistry(home).agents.live.threadId).toBe('');
    expect(loadRegistry(home).agents.dead.threadId).toBe('');
  });

  it('keeps only live unbound agents in the pending bind list', () => {
    const home = makeTempDir('aw-home-');
    writeJsonFile(registryPath(home), {
      version: 1,
      agents: {
        live: { agentId: 'live', sessionUuid: 'S1', threadId: '', cwd: '/w/live' },
        dead: { agentId: 'dead', sessionUuid: 'S2', threadId: '', cwd: '/w/dead' },
        bound: { agentId: 'bound', sessionUuid: 'S3', threadId: THREAD_A, cwd: '/w/bound' },
      },
    });

    expect(pendingBindAgents({ home, liveSessions: new Set(['S1', 'S3']) })).toEqual(['live']);
    expect(pendingBindAgents({ home }).sort()).toEqual(['dead', 'live']);
  });

  it('skips reconcile while another live process holds the bind lock', () => {
    const home = makeTempDir('aw-home-');
    const cwd = makeTempDir('aw-worktree-lock-');
    writeJsonFile(registryPath(home), {
      version: 1,
      agents: {
        demo: {
          agentId: 'demo',
          project: 'demo',
          version: '1.0.0',
          repoId: 'web-demo',
          role: 'frontend',
          cwd,
          parentId: null,
          sessionUuid: 'S1',
          tty: 'ttys001',
          threadId: '',
          branch: 'aw-version/1.0.0',
          registeredAt: 4000,
          updatedAt: 0,
        },
      },
    });

    expect(acquirePathLock(bindLockPath(home))).toBe(true);
    try {
      expect(reconcileBindings({ home, findThreadByCwd: () => THREAD_A })).toEqual([]);
    } finally {
      releasePathLock(bindLockPath(home));
    }
    expect(reconcileBindings({ home, findThreadByCwd: () => THREAD_A })).toEqual([
      { agentId: 'demo', threadId: THREAD_A },
    ]);
  });
});

describe('aw agent runtime abstraction', () => {
  function fakeRuntime(id: string, overrides: Partial<RuntimeAdapter> = {}): RuntimeAdapter {
    return {
      id,
      label: `${id} CLI`,
      description: `${id} runtime`,
      sessionEnvVar: `${id.toUpperCase()}_SESSION_ID`,
      selfRetries: false,
      isAvailable: () => true,
      sessionIdFromEnv: (env) => (env[`${id.toUpperCase()}_SESSION_ID`] ?? '').trim(),
      launchCommand: (sessionId) => (sessionId ? `${id} resume ${shellQuote(sessionId)}` : id),
      findPid: (_agent, table) => {
        const row = table.find((item) => item.command.includes(id));
        return row ? { pid: row.pid, source: 'fake-cmdline' } : { pid: null, source: 'not-found' };
      },
      findSessionByCwd: () => null,
      inspect: () => ({
        state: 'completed',
        pid: '99',
        pidSource: 'fake',
        sessionCount: 1,
        rollout: {
          found: true,
          path: null,
          turnId: 'turn-9',
          open: false,
          lastEventTs: 100,
          lastTaskStartedTs: 90,
          lastTaskCompleteTs: 95,
          lastEventType: 'task_complete',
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
        checkedAt: 100,
      }),
      retryPrompt: () => 'resume from checkpoint',
      sendPrompt: () => true,
      classifyScreen: () => ({
        running: false,
        idle: true,
        inputPending: false,
        errorEvidence: false,
        evidence: '',
        lastPrompt: '',
      }),
      hasSessionEvidence: (sessionId) => Boolean(sessionId),
      ...overrides,
    };
  }

  it('defaults to codex and only offers available runtimes in choices', () => {
    expect(DEFAULT_RUNTIME).toBe('codex');
    expect(findRuntime()?.id).toBe('codex');
    expect(findRuntime('codex')?.launchCommand('t-1')).toBe("codex resume 't-1'");
    expect(runtimeChoices().map((choice) => choice.value)).toContain('codex');

    registerRuntime(fakeRuntime('broken', { isAvailable: () => false }));
    try {
      expect(listRuntimes().map((adapter) => adapter.id)).toContain('broken');
      expect(listRuntimes({ availableOnly: true }).map((adapter) => adapter.id)).not.toContain(
        'broken',
      );
      expect(runtimeChoices().map((choice) => choice.value)).not.toContain('broken');
    } finally {
      unregisterRuntime('broken');
    }
    expect(findRuntime('broken')).toBeNull();
  });

  it('treats legacy records without runtime as codex', () => {
    expect(agentRuntimeId({})).toBe('codex');
    expect(agentRuntimeId(null)).toBe('codex');
    expect(taskMainRuntime({ version: '1.0.0', description: '', repos: [], createdAt: '' })).toBe(
      'codex',
    );
    expect(taskSubRuntime({ mainRuntime: 'claude' })).toBe('claude');
    expect(taskSubRuntime({ mainRuntime: 'claude', subRuntime: 'qoder' })).toBe('qoder');

    const legacyPlan = buildPlan({
      project: 'demo',
      version: '1.0.0',
      repoId: 'api',
      role: 'backend',
      cwd: '/w/api',
      parentId: 'demo-1.0.0-main',
      threadId: 'thread-1',
      versionDir: '/versions/1.0.0',
    });
    expect(legacyPlan.runtime).toBe('codex');
    expect(legacyPlan.command).toContain('export AW_AGENT_ID=');
    expect(legacyPlan.command).toContain(`--runtime 'codex'`);
    expect(legacyPlan.command).toContain("codex resume 'thread-1'");
  });

  it('builds task plans from task runtime defaults plus per-repo overrides', () => {
    registerRuntime(fakeRuntime('claude'));
    try {
      const project: ProjectRecord = {
        schemaVersion: 2,
        id: 'demo',
        displayName: 'Demo',
        description: 'desc',
        createdAt: '',
        repos: [makeRepo('api', '/repo/api'), makeRepo('web', '/repo/web', 'frontend')],
        tasks: [],
      };
      const plans: RepoPlan[] = [
        {
          repoId: 'api',
          baselineBranch: 'stable',
          branch: 'aw-version/1.0.0',
          worktreePath: '/worktrees/api',
          runtime: 'claude',
          createdAt: '',
        },
        {
          repoId: 'web',
          baselineBranch: 'stable',
          branch: 'aw-version/1.0.0',
          worktreePath: '/worktrees/web',
          createdAt: '',
        },
      ];
      const sections = sectionsForRepoIds(project, ['api', 'web'], '/versions/1.0.0', plans, {
        main: 'codex',
        sub: 'claude',
      });
      expect(sections.map((section) => section.runtime)).toEqual(['codex', 'claude', 'claude']);

      const launchPlans = buildTaskPlans(project, '1.0.0', '/versions/1.0.0', sections, {
        runtimeByKey: { web: 'codex' },
        threadIdByKey: { web: 't-web' },
      });
      expect(launchPlans.map((plan) => plan.runtime)).toEqual(['codex', 'claude', 'codex']);
      expect(launchPlans[1].command).toContain('claude');
      expect(launchPlans[1].command).toContain('export AW_AGENT_ID=');
      expect(launchPlans[2].command).toContain("codex resume 't-web'");
    } finally {
      unregisterRuntime('claude');
    }
  });

  it('dispatches inspection and retries through the runtime adapter', () => {
    registerRuntime(fakeRuntime('claude'));
    try {
      const agent: AgentRecord = {
        agentId: 'demo-1.0.0-api',
        project: 'demo',
        version: '1.0.0',
        repoId: 'api',
        role: 'backend',
        cwd: '/w/api',
        parentId: 'demo-1.0.0-main',
        sessionUuid: 'u1',
        tty: '/dev/ttys001',
        threadId: 'sess-1',
        runtime: 'claude',
        branch: 'aw-version/1.0.0',
        registeredAt: 0,
        updatedAt: 0,
      };
      const inspection = inspectAgent(
        agent,
        DEFAULT_WATCHDOG_CONFIG,
        [{ uuid: 'u1', tty: '/dev/ttys001' }],
        [{ pid: '7', tty: 'ttys001', command: 'claude' }],
        100,
      );
      expect(inspection.runtime).toBe('claude');
      expect(inspection.state).toBe('completed');
      expect(inspection.pidSource).toBe('fake');

      const unknown = inspectAgent(
        { ...agent, runtime: 'ghost' },
        DEFAULT_WATCHDOG_CONFIG,
        [{ uuid: 'u1', tty: '/dev/ttys001' }],
        [{ pid: '7', tty: 'ttys001', command: 'ghost' }],
        100,
      );
      expect(unknown.state).toBe('unknown');
      expect(unknown.pidSource).toBe('unknown_runtime');

      // runtime 自身会重试 429：watchdog 不得重复续跑。
      const selfRetrying = fakeRuntime('qoder', { selfRetries: true });
      registerRuntime(selfRetrying);
      try {
        const decision = decide(
          { ...agent, runtime: 'qoder' },
          {
            agentId: agent.agentId,
            runtime: 'qoder',
            state: 'aborted_429',
            pid: '1',
            pidSource: 'fake',
            sessionCount: 1,
            rollout: {
              found: true,
              path: null,
              turnId: 't1',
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
          },
          {},
          DEFAULT_WATCHDOG_CONFIG,
          1000,
        );
        expect(decision).toEqual({ action: 'skip', reason: 'runtime_handles_retries' });
      } finally {
        unregisterRuntime('qoder');
      }
    } finally {
      unregisterRuntime('claude');
    }
  });

  it('writes and parses runtime-specific session fields in AGENTS.md', () => {
    const rendered = renderProjectSection(
      { role: 'backend', repoId: 'api', cwd: '/repo', runtime: 'claude' },
      'sess-1',
      'uuid-1',
    );
    expect(rendered).toContain('claude session: sess-1');

    const claudeDoc = `## 项目\n\n### 后端（api）\n\n1. 项目目录：/repo\n2. claude session: sess-1\n3. iTerm2 session UUID: uuid-1\n`;
    expect(parseProjectEntries(claudeDoc).api).toMatchObject({
      runtime: 'claude',
      threadId: 'sess-1',
    });

    const legacyDoc = `## 项目\n\n### 主 Agent\n\n1. 项目目录：/v\n2. codex cli session: thread-1\n3. iTerm2 session UUID: uuid-1\n`;
    expect(parseProjectEntries(legacyDoc).main).toMatchObject({
      runtime: 'codex',
      threadId: 'thread-1',
    });

    const templateDoc = `## 项目\n\n### 主 Agent\n\n1. 项目目录：\n2. session: TODO\n3. iTerm2 session UUID: TODO\n`;
    expect(parseProjectEntries(templateDoc).main).toMatchObject({
      runtime: 'codex',
      threadId: '',
    });

    const synced = syncProjectSections(templateDoc, [
      { role: 'main', cwd: '/v', threadId: 'thread-2', runtime: 'codex' },
    ]);
    expect(synced).toContain('2. codex cli session: thread-2');
  });

  it('exposes runtimes in task summary and status JSON', () => {
    const summary = taskSummaryJson({
      version: '1.0.0',
      description: 'x',
      repos: ['api'],
      createdAt: '2026-12-24T00:00:00.000Z',
    });
    expect(summary.mainRuntime).toBe('codex');
    expect(summary.subRuntime).toBe('codex');

    const project: ProjectRecord = {
      schemaVersion: 2,
      id: 'demo',
      displayName: 'Demo',
      description: 'desc',
      createdAt: '',
      repos: [makeRepo('api', '/repo/api')],
      tasks: [
        {
          version: '1.0.0',
          description: 'x',
          repos: ['api'],
          mainRuntime: 'codex',
          subRuntime: 'claude',
          createdAt: '',
          repoPlans: [
            {
              repoId: 'api',
              baselineBranch: 'stable',
              branch: 'aw-version/1.0.0',
              worktreePath: '/worktrees/api',
              runtime: 'claude',
              createdAt: '',
            },
          ],
        },
      ],
    };
    const agent: AgentRecord = {
      agentId: 'demo-1.0.0-api',
      project: 'demo',
      version: '1.0.0',
      repoId: 'api',
      role: 'backend',
      cwd: '/worktrees/api',
      parentId: 'demo-1.0.0-main',
      sessionUuid: 'u1',
      tty: '/dev/ttys001',
      threadId: 'sess-1',
      runtime: 'claude',
      branch: 'aw-version/1.0.0',
      registeredAt: 0,
      updatedAt: 0,
    };
    const json = buildStatusJson({
      workspace: '/ws',
      scope: 'task',
      target: 'demo/1.0.0',
      autoBound: [],
      projects: [project],
      agents: [agent],
      state: { version: 1, agents: {} },
      live: new Set(['u1']),
    });
    const task = json.projects[0].tasks[0];
    expect(task.mainRuntime).toBe('codex');
    expect(task.subRuntime).toBe('claude');
    expect(task.agents[0].runtime).toBe('claude');
    expect(task.worktrees[0].runtime).toBe('claude');
  });

  it('finds the current main agent by injected AW_AGENT_ID', () => {
    const main: AgentRecord = {
      agentId: 'demo-1.0.0-main',
      project: 'demo',
      version: '1.0.0',
      repoId: '',
      role: 'main',
      cwd: '/versions/1.0.0',
      parentId: null,
      sessionUuid: 'u-main',
      tty: '/dev/ttys001',
      threadId: '',
      branch: '',
      registeredAt: 0,
      updatedAt: 0,
    };
    const child: AgentRecord = {
      ...main,
      agentId: 'demo-1.0.0-api',
      repoId: 'api',
      role: 'backend',
      parentId: 'demo-1.0.0-main',
      sessionUuid: 'u-api',
    };
    expect(findCurrentMainAgent([child, main], { agentId: 'demo-1.0.0-main' })).toBe(main);
    expect(findCurrentMainAgent([child, main], { agentId: 'demo-1.0.0-api' })).toBeNull();
    expect(findCurrentMainAgent([child, main], { threadId: 'sess-1' })).toBeNull();
  });

  it('reports unknown agent runtimes in doctor', () => {
    const workspace = makeTempDir('aw-runtime-doctor-');
    const repoDir = makeGitRepo('aw-runtime-repo-');
    const repo = makeRepo('api', repoDir);
    const plan = buildRepoPlan(repo, 'demo', '1.0.0', 'main');
    saveProjectRecord(workspace, {
      schemaVersion: 2,
      id: 'demo',
      displayName: 'Demo',
      description: 'desc',
      createdAt: '',
      repos: [repo],
      tasks: [
        { version: '1.0.0', description: 'x', repos: ['api'], createdAt: '', repoPlans: [plan] },
      ],
    });
    writeProjectSkeleton(workspace, 'demo', 'desc', 'Demo');
    const dir = bootstrapVersionDir(workspace, 'demo', '1.0.0', 'x', 'Demo');
    fs.writeFileSync(
      path.join(dir, 'AGENTS.md'),
      syncProjectSections(
        fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'),
        [
          { role: 'main', cwd: dir },
          { role: 'backend', repoId: 'api', cwd: plan.worktreePath },
        ],
        { pruneMissing: true },
      ),
    );
    const agent: AgentRecord = {
      agentId: 'demo-1.0.0-api',
      project: 'demo',
      version: '1.0.0',
      repoId: 'api',
      role: 'backend',
      cwd: plan.worktreePath,
      parentId: 'demo-1.0.0-main',
      sessionUuid: '',
      tty: '',
      threadId: 'ghost-1',
      runtime: 'ghost',
      branch: plan.branch,
      registeredAt: 0,
      updatedAt: 0,
    };
    const report = buildDoctorReport({
      workspace,
      sessions: [],
      launchdLoaded: true,
      registry: { version: 1, agents: { [agent.agentId]: agent } },
    });
    expect(report.checks.find((c) => c.name === 'agent_runtime:demo-1.0.0-api')?.status).toBe(
      'error',
    );
    expect(report.ok).toBe(false);
  });
});
