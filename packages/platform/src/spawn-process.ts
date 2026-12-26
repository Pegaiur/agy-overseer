// packages/platform/src/spawn-process.ts — 中性受管子进程拉起原语（保留 Windows .cmd/.bat 与 POSIX 独立进程组语义）

import { spawn, type ChildProcess } from 'node:child_process';

export interface ManagedSpawnOptions {
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly windowsHide: boolean;
  readonly platform?: NodeJS.Platform;
}

function quoteWinCmdArg(arg: string): string {
  if (/[\x00\r\n]/.test(arg)) {
    throw new Error('Windows 批处理启动参数禁止包含 NUL/CR/LF 控制字符。');
  }
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`;
}

/**
 * 中性受管子进程拉起原语：
 * - Windows Node 22+ 针对 .cmd/.bat 目标经 cmd.exe /d /s /c 与 windowsVerbatimArguments 拉起，兼容 taskkill /T /F；
 * - POSIX 建立独立进程组（detached: true），确保 process-tree.ts 的 kill(-pid, ...) 可精准强杀整个进程树。
 */
export function spawnManagedProcess(
  command: string,
  args: readonly string[],
  options: ManagedSpawnOptions,
): ChildProcess {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(command)) {
    const comspec = options.env['ComSpec'] ?? options.env['COMSPEC'] ?? 'cmd.exe';
    const cmdLine = `"${quoteWinCmdArg(command)}${args.length > 0 ? ` ${args.map(quoteWinCmdArg).join(' ')}` : ''}"`;
    return spawn(comspec, ['/d', '/s', '/c', cmdLine], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: options.windowsHide,
      windowsVerbatimArguments: true,
    });
  }

  return spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: options.windowsHide,
    // POSIX 建立独立进程组，确保 process-tree.ts 的 kill(-pid, ...) 可精准强杀整个进程树
    detached: platform !== 'win32',
  });
}
