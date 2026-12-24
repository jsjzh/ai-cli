import os from 'os';
import path from 'path';
import { readAiclirc, writeAiclirc } from '../gs-config';

export const PROJECTS_DIR = 'projects';
export const AW_DIR = '.aw';
export const LAUNCHD_LABEL = 'com.wireless.agent-watchdog';

export function homeDir(): string {
  return os.homedir();
}

export function expandHome(input: string): string {
  const expanded = input.startsWith('~') ? path.join(homeDir(), input.slice(1)) : input;
  return path.resolve(expanded);
}

export function awRuntimeDir(home: string = homeDir()): string {
  return path.join(home, '.aw');
}

export function registryPath(home: string = homeDir()): string {
  return path.join(awRuntimeDir(home), 'registry.json');
}

export function statePath(home: string = homeDir()): string {
  return path.join(awRuntimeDir(home), 'state.json');
}

export function watchdogConfigPath(home: string = homeDir()): string {
  return path.join(awRuntimeDir(home), 'config.json');
}

export function lockPath(home: string = homeDir()): string {
  return path.join(awRuntimeDir(home), 'lock');
}

/** 短锁：避免多个进程同时按 cwd 补绑（registry / AGENTS.md 都是读改写）。 */
export function bindLockPath(home: string = homeDir()): string {
  return path.join(awRuntimeDir(home), 'bind.lock');
}

/** 长锁：后台监听进程互斥，避免一次拉起多个 bind-watch。 */
export function bindWatchLockPath(home: string = homeDir()): string {
  return path.join(awRuntimeDir(home), 'bind-watch.lock');
}

export function logsDir(home: string = homeDir()): string {
  return path.join(awRuntimeDir(home), 'logs');
}

export function panesDir(home: string = homeDir()): string {
  return path.join(awRuntimeDir(home), 'panes');
}

export function watchdogLogPath(home: string = homeDir()): string {
  return path.join(logsDir(home), 'watchdog.log');
}

export function launchdOutPath(home: string = homeDir()): string {
  return path.join(logsDir(home), 'launchd.out.log');
}

export function launchdErrPath(home: string = homeDir()): string {
  return path.join(logsDir(home), 'launchd.err.log');
}

export function plistPath(home: string = homeDir()): string {
  return path.join(home, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
}

export function codexHomeDir(): string {
  return process.env.CODEX_HOME || path.join(homeDir(), '.codex');
}

interface AwAiclirc {
  workspace?: string;
}

export function getConfiguredWorkspace(): string | null {
  const aiclirc = readAiclirc() as { aw?: AwAiclirc };
  const workspace = aiclirc?.aw?.workspace;
  return typeof workspace === 'string' && workspace.trim() ? workspace : null;
}

export function setConfiguredWorkspace(workspace: string): void {
  const aiclirc = readAiclirc() as Record<string, unknown>;
  const aw = (aiclirc.aw as Record<string, unknown> | undefined) ?? {};
  aw.workspace = workspace;
  aiclirc.aw = aw;
  writeAiclirc(aiclirc);
}

export function workspaceDataDir(workspace: string): string {
  return path.join(workspace, AW_DIR);
}

export function projectsDir(workspace: string): string {
  return path.join(workspace, PROJECTS_DIR);
}

export function projectDir(workspace: string, project: string): string {
  return path.join(projectsDir(workspace), project);
}

export function projectsRecordDir(workspace: string): string {
  return path.join(workspaceDataDir(workspace), 'projects');
}

export function projectRecordPath(workspace: string, project: string): string {
  return path.join(projectsRecordDir(workspace), `${project}.json`);
}

export function projectVersionsDir(workspace: string, project: string): string {
  return path.join(projectDir(workspace, project), 'versions');
}

export function versionDir(workspace: string, project: string, version: string): string {
  return path.join(projectVersionsDir(workspace, project), version);
}

export function versionTemplateDir(workspace: string, project: string): string {
  return path.join(projectDir(workspace, project), '_template');
}
