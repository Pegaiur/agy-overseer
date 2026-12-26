// tests/support/in-process-child.ts — 进程内伪子进程管道夹具（供驱动集成测试复用）

import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

export interface InProcessChildApi {
  readonly proc: ChildProcess;
  readonly send: (msg: Record<string, unknown>) => void;
  readonly sendRaw: (raw: string) => void;
  readonly exitClean: (code?: number) => void;
}

export function createInProcessChild(
  onMessage: (msg: Record<string, unknown>, api: InProcessChildApi) => void,
): InProcessChildApi {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const ee = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    pid: number | undefined;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    killed: boolean;
    kill: () => boolean;
  };
  ee.stdin = stdin;
  ee.stdout = stdout;
  ee.stderr = stderr;
  ee.pid = undefined;
  ee.exitCode = null;
  ee.signalCode = null;
  ee.killed = false;

  let closed = false;
  const exitClean = (code = 0) => {
    if (closed) return;
    closed = true;
    ee.exitCode = code;
    stdout.end();
    stderr.end();
    queueMicrotask(() => {
      ee.emit('exit', code, null);
      ee.emit('close', code, null);
    });
  };
  ee.kill = () => {
    ee.killed = true;
    exitClean(0);
    return true;
  };

  const api: InProcessChildApi = {
    proc: ee as unknown as ChildProcess,
    send(msg) {
      if (!closed) stdout.write(`${JSON.stringify(msg)}\n`);
    },
    sendRaw(raw) {
      if (!closed) stdout.write(raw);
    },
    exitClean,
  };

  let buf = '';
  stdin.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    let nl = buf.indexOf('\n');
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line.length > 0) {
        onMessage(JSON.parse(line) as Record<string, unknown>, api);
      }
      nl = buf.indexOf('\n');
    }
  });
  stdin.on('end', () => exitClean(0));
  return api;
}
