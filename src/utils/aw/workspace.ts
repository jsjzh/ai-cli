import fs from 'fs';
import inquirer from 'inquirer';
import { expandHome, getConfiguredWorkspace, setConfiguredWorkspace } from './paths';

export const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z._-]+)?$/;

export interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
}

export function parseArgs(args: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        flags[arg.slice(2)] = args[++i];
      } else {
        flags[arg.slice(2)] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

export function isValidVersion(version: string): boolean {
  return VERSION_RE.test(version);
}

export async function promptWorkspacePath(): Promise<string> {
  const { workspace } = await inquirer.prompt([
    {
      type: 'input',
      name: 'workspace',
      message: '请输入 agent workspace 目录（例如 ~/Desktop/PROJECT/agent-workspace）',
      validate: (input: string) => {
        if (!input.trim()) return '不能为空';
        return fs.existsSync(expandHome(input.trim())) ? true : '目录不存在';
      },
    },
  ]);
  const resolved = expandHome(String(workspace).trim());
  setConfiguredWorkspace(resolved);
  return resolved;
}

/** 读取 ~/.aiclirc 里配置的 workspace；首次使用时交互式配置。 */
export async function requireWorkspace(): Promise<string> {
  const configured = getConfiguredWorkspace();
  if (configured && fs.existsSync(configured)) return configured;
  if (!process.stdin.isTTY) {
    throw new Error('未配置 aw workspace，请先执行：cli aw config <workspace-path>');
  }
  if (configured) {
    const { recreate } = await inquirer.prompt([
      {
        type: 'confirm',
        name: 'recreate',
        message: `配置的 workspace 不存在（${configured}），是否重新配置？`,
        default: true,
      },
    ]);
    if (!recreate) throw new Error(`workspace 不存在：${configured}`);
  }
  return promptWorkspacePath();
}
