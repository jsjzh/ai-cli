import inquirer from 'inquirer';
import { DEFAULT_RUNTIME, runtimeChoices, runtimeLabel } from './runtimes';

/** 只有一个可用 runtime 时不打扰用户；有多个时让用户分别选择主 / 子 Agent 默认 runtime。 */
export async function chooseRuntimes(): Promise<{ main: string; sub: string }> {
  const choices = runtimeChoices();
  if (choices.length <= 1) {
    const only = choices[0]?.value ?? DEFAULT_RUNTIME;
    return { main: only, sub: only };
  }
  const { mainRuntime } = await inquirer.prompt([
    {
      type: 'search-list',
      name: 'mainRuntime',
      message: '主 Agent 默认 runtime',
      choices,
    },
  ]);
  const { subRuntime } = await inquirer.prompt([
    {
      type: 'search-list',
      name: 'subRuntime',
      message: '子 Agent 默认 runtime',
      choices,
      default: String(mainRuntime),
    },
  ]);
  return { main: String(mainRuntime), sub: String(subRuntime) };
}

/** 每个仓库的子 Agent 可单独覆盖 runtime；未覆盖时继承任务的子 Agent 默认 runtime。 */
export async function chooseRepoRuntimes(
  repoIds: string[],
  subRuntime: string,
): Promise<Record<string, string>> {
  const choices = runtimeChoices();
  if (choices.length <= 1) return {};
  const overrides: Record<string, string> = {};
  for (const repoId of repoIds) {
    const { runtime } = await inquirer.prompt([
      {
        type: 'search-list',
        name: 'runtime',
        message: `${repoId}：子 Agent runtime（默认继承 ${runtimeLabel(subRuntime)}）`,
        choices: [
          { name: `继承默认（${runtimeLabel(subRuntime)}）`, value: '', short: '继承默认' },
          ...choices,
        ],
      },
    ]);
    if (runtime) overrides[repoId] = String(runtime);
  }
  return overrides;
}
