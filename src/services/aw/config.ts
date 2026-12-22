import fs from 'fs';
import pc from 'picocolors';
import { expandHome, getConfiguredWorkspace, setConfiguredWorkspace } from '../../utils/aw/paths';
import { promptWorkspacePath } from '../../utils/aw/workspace';

export default async function config(args: string[] = []): Promise<void> {
  const target = args.find((arg) => !arg.startsWith('-'));
  if (target) {
    const resolved = expandHome(target);
    if (!fs.existsSync(resolved)) {
      console.log(pc.red(`✖ 目录不存在：${resolved}`));
      process.exitCode = 1;
      return;
    }
    setConfiguredWorkspace(resolved);
    console.log(pc.green(`✔ aw workspace 已设置为 ${resolved}`));
    return;
  }

  const current = getConfiguredWorkspace();
  if (!current) {
    console.log(pc.yellow('尚未配置 aw workspace。'));
    if (process.stdin.isTTY) {
      const picked = await promptWorkspacePath();
      console.log(pc.green(`✔ aw workspace 已设置为 ${picked}`));
    } else {
      console.log(pc.dim('执行 cli aw config <workspace-path> 完成配置'));
    }
    return;
  }
  console.log(`workspace: ${current}`);
  if (fs.existsSync(current)) console.log(pc.green('✔ 目录存在'));
  else {
    console.log(pc.red('✖ 目录不存在，请重新执行 cli aw config <workspace-path>'));
    process.exitCode = 1;
  }
}
