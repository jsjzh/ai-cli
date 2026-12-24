import fs from 'fs';
import path from 'path';
import { expandHome } from './paths';
import { DEFAULT_RUNTIME, normalizeRuntimeId } from './runtimes';
import { AgentRole } from './types';

export const ROLE_LABELS: Record<AgentRole, string> = {
  main: '主 Agent',
  backend: '后端',
  frontend: '前端',
  fullstack: '前后端一体',
  other: '其他',
};

const LABEL_ROLES: Record<string, AgentRole> = {
  '主 Agent': 'main',
  后端: 'backend',
  前端: 'frontend',
  前后端一体: 'fullstack',
  其他: 'other',
};

const HEADING_RE = /^(主 Agent|后端|前端|前后端一体|其他)\s*(?:[（(]([^）)]+)[）)])?\s*$/;

export interface ProjectEntry {
  key: string;
  role: AgentRole;
  repoId: string;
  title: string;
  cwd: string;
  runtime: string;
  threadId: string;
  sessionUuid: string;
}

export interface SectionEntry {
  role: AgentRole;
  repoId?: string;
  cwd?: string;
  runtime?: string;
  threadId?: string;
  sessionUuid?: string;
}

export function agentIdFor(project: string, version: string, role: AgentRole, repoId = ''): string {
  if (role === 'main') return `${project}-${version}-main`;
  if (repoId) return `${project}-${version}-${repoId}`;
  return `${project}-${version}-${role}`;
}

export function parseProjectHeading(title: string): { role: AgentRole; repoId: string } | null {
  const match = HEADING_RE.exec(title.trim());
  if (!match) return null;
  const role = LABEL_ROLES[match[1]];
  if (!role) return null;
  const repoId = (match[2] ?? '').trim();
  // 「### 其他」是自由说明小节，不是 agent 小节
  if (role === 'other' && !repoId) return null;
  return { role, repoId };
}

interface SectionBlock {
  title: string;
  body: string;
}

function splitProjectArea(text: string): { before: string; body: string; after: string } | null {
  const heading = /^## 项目[ \t]*$/m.exec(text);
  if (!heading) return null;
  const start = heading.index;
  const afterStart = start + heading[0].length;
  const nextHeading = /^## /m.exec(text.slice(afterStart));
  const end = nextHeading ? afterStart + nextHeading.index : text.length;
  return {
    before: text.slice(0, start),
    body: text.slice(afterStart, end),
    after: text.slice(end),
  };
}

function splitBlocks(body: string): { preamble: string; blocks: SectionBlock[] } {
  const lines = body.split('\n');
  const preamble: string[] = [];
  const blocks: SectionBlock[] = [];
  let current: { title: string; lines: string[] } | null = null;
  for (const line of lines) {
    if (line.startsWith('### ')) {
      if (current) blocks.push({ title: current.title, body: current.lines.join('\n').trim() });
      current = { title: line.slice(4).trim(), lines: [] };
    } else if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
  }
  if (current) blocks.push({ title: current.title, body: current.lines.join('\n').trim() });
  return { preamble: preamble.join('\n').trim(), blocks };
}

function grabField(block: string, pattern: RegExp): string {
  const match = pattern.exec(block);
  return match ? match[1].trim() : '';
}

export function parseProjectEntries(text: string): Record<string, ProjectEntry> {
  const area = splitProjectArea(text);
  if (!area) return {};
  const { blocks } = splitBlocks(area.body);
  const result: Record<string, ProjectEntry> = {};
  for (const block of blocks) {
    const parsed = parseProjectHeading(block.title);
    if (!parsed) continue;
    const { role, repoId } = parsed;
    const key = repoId || role;
    const cwdRaw = grabField(block.body, /项目目录[：:]\s*(.+)$/m);
    const cwd = cwdRaw && !cwdRaw.includes('<') ? expandHome(cwdRaw) : '';
    // 兼容旧字段 `codex cli session`、通用 `<runtime> session` 与模板占位 `session`。
    const sessionMatch = /^\s*\d+\.\s*(?:(codex cli|[A-Za-z0-9_-]+) )?session[：:]\s*(.+)$/m.exec(
      block.body,
    );
    const runtimePrefix = sessionMatch?.[1];
    const runtime = normalizeRuntimeId(
      runtimePrefix === 'codex cli' ? DEFAULT_RUNTIME : runtimePrefix,
    );
    const threadRaw = (sessionMatch?.[2] ?? '').trim();
    const uuidRaw = grabField(block.body, /iTerm2? session UUID[：:]\s*(.+)$/m);
    const validThread =
      threadRaw && threadRaw.toUpperCase() !== 'TODO' && !threadRaw.includes('<')
        ? threadRaw.split(/\s+/)[0]
        : '';
    const validUuid = uuidRaw && !/TODO|自动|<|由/i.test(uuidRaw) ? uuidRaw.split(/\s+/)[0] : '';
    result[key] = {
      key,
      role,
      repoId,
      title: block.title,
      cwd,
      runtime,
      threadId: validThread,
      sessionUuid: validUuid,
    };
  }
  return result;
}

function sessionFieldLabel(runtime?: string): string {
  const id = normalizeRuntimeId(runtime);
  return id === DEFAULT_RUNTIME ? 'codex cli session' : `${id} session`;
}

export function renderProjectSection(entry: SectionEntry, threadId = '', sessionUuid = ''): string {
  const role = entry.role;
  const repoId = entry.repoId ?? '';
  let title = ROLE_LABELS[role];
  if (repoId) title += `（${repoId}）`;
  const lines = [
    `### ${title}`,
    '',
    `1. 项目目录：${entry.cwd ?? ''}`,
    `2. ${sessionFieldLabel(entry.runtime)}: ${threadId || entry.threadId || 'TODO'}`,
    `3. iTerm2 session UUID: ${sessionUuid || entry.sessionUuid || 'TODO'}`,
  ];
  if (role !== 'main') {
    lines.push('4. 改完代码自动 commit push：是');
  }
  return lines.join('\n');
}

function removeNumberedLines(body: string, pattern: RegExp): string {
  return body
    .split('\n')
    .filter((line) => !pattern.test(line))
    .join('\n');
}

function renumberNumberedLines(body: string): string {
  let index = 1;
  return body
    .split('\n')
    .map((line) => {
      const match = /^(\s*)\d+\.(\s+)(.*)$/.exec(line);
      if (!match) return line;
      return `${match[1]}${index++}.${match[2]}${match[3]}`;
    })
    .join('\n');
}

function ensureRepoPolicyFields(body: string): string {
  let next = removeNumberedLines(
    body,
    /^\s*\d+\.\s*(?:本地端口|是否要改完代码后在后台启动服务|是否后台启动服务)[：:]/,
  );
  const policyLine = /^(\s*\d+\.\s*)改完代码自动 commit push[：:]\s*.*$/m;
  if (policyLine.test(next)) {
    next = next.replace(policyLine, '$1改完代码自动 commit push：是');
  } else {
    next = `${next.trimEnd()}\n4. 改完代码自动 commit push：是`;
  }
  return renumberNumberedLines(next);
}

function setSessionField(body: string, runtime: string | undefined, sessionId: string): string {
  const lines = body.split('\n');
  const pattern = /^(\s*\d+\.\s*)(?:(?:codex cli|[A-Za-z0-9_-]+) )?session[：:]\s*.*$/;
  for (let i = 0; i < lines.length; i++) {
    if (pattern.test(lines[i])) {
      lines[i] = lines[i].replace(pattern, `$1${sessionFieldLabel(runtime)}: ${sessionId}`);
      return lines.join('\n');
    }
  }
  return body;
}

function setBlockField(body: string, label: string, value: string): string {
  const lines = body.split('\n');
  const pattern = new RegExp(`^(\\s*\\d+\\.\\s*)${label}[：:]\\s*.*$`);
  for (let i = 0; i < lines.length; i++) {
    if (pattern.test(lines[i])) {
      lines[i] = lines[i].replace(pattern, `$1${value}`);
      return lines.join('\n');
    }
  }
  return body;
}

export interface SyncOptions {
  /** 删除不在 entries 里的角色小节（用于清理已移除仓库的过期 Agent 小节）。 */
  pruneMissing?: boolean;
}

/** 更新 ## 项目 小节；已存在的块只更新已知字段，缺失块按 entries 追加。 */
export function syncProjectSections(
  text: string,
  entries: SectionEntry[],
  options: SyncOptions = {},
): string {
  const area = splitProjectArea(text);
  if (!area) throw new Error('AGENTS.md 缺少 ## 项目 小节');
  const { preamble, blocks } = splitBlocks(area.body);

  const wanted = new Map<string, SectionEntry>();
  for (const entry of entries) {
    wanted.set(entry.repoId || entry.role, entry);
  }

  const updated: SectionBlock[] = [];
  const placed = new Set<string>();
  for (const block of blocks) {
    const parsed = parseProjectHeading(block.title);
    if (!parsed) {
      updated.push(block);
      continue;
    }
    const key = parsed.repoId || parsed.role;
    if (!wanted.has(key)) {
      if (!options.pruneMissing) updated.push(block);
      continue;
    }
    if (placed.has(key)) continue;
    const entry = wanted.get(key)!;
    let body = block.body;
    if (entry.cwd) body = setBlockField(body, '项目目录', `项目目录：${entry.cwd}`);
    if (entry.threadId) {
      body = setSessionField(body, entry.runtime, entry.threadId);
    }
    if (entry.sessionUuid) {
      body = setBlockField(
        body,
        'iTerm2 session UUID',
        `iTerm2 session UUID: ${entry.sessionUuid}`,
      );
    }
    if (entry.role !== 'main') body = ensureRepoPolicyFields(body);
    updated.push({ title: block.title, body });
    placed.add(key);
  }

  const added = [...wanted.entries()]
    .filter(([key]) => !placed.has(key))
    .map(([, entry]) => {
      const rendered = renderProjectSection(entry, entry.threadId, entry.sessionUuid);
      const [first, ...rest] = rendered.split('\n');
      return { title: first.slice(4).trim(), body: rest.join('\n').trim() };
    });

  if (added.length > 0) {
    let insertAt = updated.length;
    for (let i = 0; i < updated.length; i++) {
      if (updated[i].title.trim() === '其他') {
        insertAt = i;
        break;
      }
    }
    updated.splice(insertAt, 0, ...added);
  }

  const chunks: string[] = [];
  if (preamble) chunks.push(preamble);
  for (const block of updated) {
    chunks.push(`### ${block.title}\n\n${block.body.trim()}`);
  }
  const section = '## 项目\n\n' + chunks.join('\n\n') + '\n\n';
  return area.before + section + area.after.replace(/^\n+/, '');
}

export function syncProjectSectionsFile(
  file: string,
  entries: SectionEntry[],
  options: SyncOptions = {},
): void {
  const text = fs.readFileSync(file, 'utf8');
  const next = syncProjectSections(text, entries, options);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, next, 'utf8');
  fs.renameSync(tmp, file);
}

/** aw bind 时把 thread id 回填到版本 AGENTS.md 的项目小节。 */
export function updateAgentsThread(
  versionDir: string,
  role: AgentRole,
  repoId: string,
  threadId: string,
  runtime?: string,
): boolean {
  const file = path.join(versionDir, 'AGENTS.md');
  if (!fs.existsSync(file)) return false;
  try {
    syncProjectSectionsFile(file, [{ role, repoId, threadId, runtime }]);
    return true;
  } catch {
    return false;
  }
}

export function updateAgentsSessionUuid(
  versionDir: string,
  role: AgentRole,
  repoId: string,
  sessionUuid: string,
): boolean {
  const file = path.join(versionDir, 'AGENTS.md');
  if (!fs.existsSync(file)) return false;
  try {
    syncProjectSectionsFile(file, [{ role, repoId, sessionUuid }]);
    return true;
  } catch {
    return false;
  }
}
