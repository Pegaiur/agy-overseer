// packages/platform/src/spawn-process.ts — 中性受管子进程拉起原语与统一 Windows .cmd/.bat 安全参数构造

import { spawn, type ChildProcess } from 'node:child_process';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import { readEnvCaseInsensitive } from './env.ts';

export interface ManagedSpawnOptions {
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly windowsHide: boolean;
  readonly platform?: NodeJS.Platform;
}

export interface WinCmdSpawnSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly windowsVerbatimArguments: boolean;
}

function quoteWinCmdArg(arg: string): string {
  // cmd.exe 无法无损表达 NUL/CR/LF/%/"，统一 Fail-Closed 拒收，不造 %% / ^% 双层转义器
  if (/[\x00\r\n%"]/.test(arg)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'Windows 批处理（.cmd/.bat）启动命令与参数禁止包含 NUL/CR/LF/%/" 字符。',
      { reason: 'unsafe_win_cmd_arg' },
    );
  }
  const escaped = arg.replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`;
}

/**
 * 统一构建 Windows .cmd/.bat 启动规范（原生 .exe 与 POSIX 二进制原样直连不受任何字符限制）：
 * - 仅针对 platform === 'win32' && /\.(?:cmd|bat)$/i.test(command) 生效；
 * - 大小写无关读取 ComSpec，参数固定 ['/v:off', '/d', '/s', '/c', cmdLine] 并启用 windowsVerbatimArguments；
 * - 禁延迟变量展开，安全透传空格/中文/()/&/^/!，对 [\x00\r\n%"] Fail-Closed 抛 INVALID_INPUT。
 */
export function buildWinCmdSpawnSpec(
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, unknown>> = process.env,
  platform: NodeJS.Platform = process.platform,
): WinCmdSpawnSpec {
  if (!(platform === 'win32' && /\.(?:cmd|bat)$/i.test(command))) {
    return {
      command,
      args: [...args],
      windowsVerbatimArguments: false,
    };
  }
  const rawComspec = readEnvCaseInsensitive(env, 'ComSpec')?.trim();
  const comspec = rawComspec && rawComspec.length > 0 ? rawComspec : 'cmd.exe';
  const quotedCommand = quoteWinCmdArg(command);
  const quotedArgs = args.map(quoteWinCmdArg);
  const cmdLine = `"${quotedCommand}${quotedArgs.length > 0 ? ` ${quotedArgs.join(' ')}` : ''}"`;
  return {
    command: comspec,
    args: ['/v:off', '/d', '/s', '/c', cmdLine],
    windowsVerbatimArguments: true,
  };
}

/**
 * 中性受管子进程拉起原语：
 * - Windows Node 22+ 针对 .cmd/.bat 目标复用 buildWinCmdSpawnSpec，兼容 taskkill /T /F；
 * - 原生 .exe 直连；POSIX 建立独立进程组（detached: true），确保 process-tree.ts 的 kill(-pid, ...) 可精准强杀整个进程树。
 */
export function spawnManagedProcess(
  command: string,
  args: readonly string[],
  options: ManagedSpawnOptions,
): ChildProcess {
  const platform = options.platform ?? process.platform;
  const spec = buildWinCmdSpawnSpec(command, args, options.env, platform);
  if (spec.windowsVerbatimArguments) {
    return spawn(spec.command, [...spec.args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: options.windowsHide,
      windowsVerbatimArguments: true,
    });
  }

  return spawn(spec.command, [...spec.args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: options.windowsHide,
    // POSIX 建立独立进程组，确保 process-tree.ts 的 kill(-pid, ...) 可精准强杀整个进程树
    detached: platform !== 'win32',
  });
}
