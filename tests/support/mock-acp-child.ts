// tests/support/mock-acp-child.ts — 轻量 ACP Mock 子进程夹具（供驱动单元测试复用）

import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';

export class MockAcpChild extends EventEmitter {
  pid: number | undefined = undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdin: Writable;
  stdout: PassThrough;
  stderr = new PassThrough();

  constructor(stdin: Writable, stdout: PassThrough) {
    super();
    this.stdin = stdin;
    this.stdout = stdout;
  }

  exitClean(code = 0): void {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.stdout.end();
    this.stderr.end();
    this.emit('exit', code, null);
    this.emit('close', code, null);
  }
}
