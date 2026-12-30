// tests/integration/wave3-stdio-cli-rework.test.ts — Wave 3 盲审 P0/P1/P2 回归：CLI 入口 EOF 不丢在途回包、跨分片临界分隔符、关闭后异步写错安全吸收与无可查 requestId 冲突动作收敛

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import { attachStdioTransport, projectErrorToMcpBranch } from '@ovsr/mcp';
import { killAndWaitChild, waitForChildExit } from '../support/test-process.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

test('Wave 3 盲审 P0 回归：真实 bin.ts CLI 入口在 stdin EOF 后仍等待在途写请求完成回包', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/v1/peer-ask' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        setTimeout(() => {
          res.writeHead(200, {
            'content-type': 'application/json',
            'x-ovsr-instance-id': 'sc-p0-eof',
            'x-ovsr-profile': 'next',
          });
          res.end(
            JSON.stringify({
              ok: true,
              instanceId: 'sc-p0-eof',
              profile: 'next',
              ipcMajor: 4,
              data: {
                answer: 'delayed peer answer',
                fromMember: 'm2',
                truncated: false,
                totalBytes: 19,
              },
            }),
          );
        }, 120);
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');

  try {
    const binPath = path.join(REPO_ROOT, 'packages', 'mcp', 'src', 'bin.ts');
    const child = spawn(
      process.execPath,
      [
        binPath,
        '--mode=peer',
        `--port=${addr.port}`,
        '--instance-id=sc-p0-eof',
        '--parent-run-id=run-p0-eof',
        '--token=tok-p0-eof',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));

    try {
      const pingReq = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} });
      const askReq = JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'ask_peer', arguments: { to: 'm2', question: 'in-flight before eof' } },
      });
      child.stdin.write(`${pingReq}\n${askReq}\n`);
      child.stdin.end();

      let onSpawnError: ((err: Error) => void) | undefined;
      try {
        // 等待 close 确保 stdout 排空收齐尾帧后再拼接解析 outChunks
        await Promise.race([
          waitForChildExit(child, 8_000, {
            kind: 'business',
            waitForClose: true,
            destroyStreamsOnExit: false,
            label: 'bin.ts EOF 回归子进程 close 与 stdout 排空',
          }),
          new Promise<never>((_, reject) => {
            onSpawnError = (err: Error) => reject(err);
            child.once('error', onSpawnError);
          }),
        ]);
      } finally {
        if (onSpawnError) child.off('error', onSpawnError);
      }

      const stderrText = Buffer.concat(errChunks).toString('utf8').trim();
      const lines = Buffer.concat(outChunks)
        .toString('utf8')
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { id?: number; result?: Record<string, unknown> });

      assert.equal(
        lines.length,
        2,
        `期望收到 ping 与延迟 ask_peer 两条完整响应，实际 ${lines.length}${stderrText ? `（stderr: ${stderrText}）` : ''}`,
      );
      assert.ok(lines.some((m) => m.id === 1));
      const askResp = lines.find((m) => m.id === 2);
      assert.ok(askResp && askResp.result && askResp.result['isError'] !== true);
    } finally {
      await killAndWaitChild(child);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Wave 3 盲审 P1/P2 回归：跨分片临界分隔符不误拒、超限关闭后异步写错不崩进程与无可查 requestId 冲突收敛', async () => {
  // 1. 恰好等于 maxFrameBytes 的 NDJSON 正文，将 \r 与 \n 拆分到两个分片仍正常受理
  {
    const input = new PassThrough();
    const output = new PassThrough();
    const received: unknown[] = [];
    const transport = attachStdioTransport(
      {
        async handleMessage(msg) {
          received.push(msg);
          return { jsonrpc: '2.0', id: (msg as { id?: number }).id ?? null, result: { ok: true } };
        },
        setClientRequestSender() {},
      },
      input,
      output,
      { maxFrameBytes: 64, maxHeaderBytes: 40 },
    );

    const base = '{"jsonrpc":"2.0","id":7,"method":"ping","params":{"p":"';
    const suffix = '"}}';
    const padLen = 64 - Buffer.byteLength(base + suffix, 'utf8');
    const exactBody = `${base}${'x'.repeat(padLen)}${suffix}`;
    assert.equal(Buffer.byteLength(exactBody, 'utf8'), 64);

    input.write(Buffer.from(`${exactBody}\r`, 'utf8'));
    input.write(Buffer.from('\n', 'utf8'));
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(received.length, 1);
    const resp = JSON.parse(output.read().toString('utf8').trim()) as { id: number; result?: unknown };
    assert.equal(resp.id, 7);
    assert.deepEqual(resp.result, { ok: true });
    transport.close();
  }

  // 2. 恰好等于 maxHeaderBytes 的 Content-Length 帧头，\r\n\r\n 跨分片不误判超限
  {
    const input = new PassThrough();
    const output = new PassThrough();
    const received: unknown[] = [];
    const transport = attachStdioTransport(
      {
        async handleMessage(msg) {
          received.push(msg);
          return { jsonrpc: '2.0', id: (msg as { id?: number }).id ?? null, result: { ok: true } };
        },
        setClientRequestSender() {},
      },
      input,
      output,
      { maxFrameBytes: 256, maxHeaderBytes: 32 },
    );

    const body = '{"jsonrpc":"2.0","id":8,"method":"ping"}';
    const header = `Content-Length: ${Buffer.byteLength(body, 'utf8')}`;
    const paddedHeader = `${header}\r\nX-Pad: ${'a'.repeat(32 - Buffer.byteLength(`${header}\r\nX-Pad: `, 'utf8'))}`;
    assert.equal(Buffer.byteLength(paddedHeader, 'utf8'), 32);

    input.write(Buffer.from(`${paddedHeader}\r\n\r`, 'utf8'));
    input.write(Buffer.from(`\n${body}`, 'utf8'));
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(received.length, 1);
    transport.close();
  }

  // 3. 超限帧头写错误响应并立即 close() 后，output 异步抛出 broken pipe 不得触发 uncaughtException
  {
    const input = new PassThrough();
    const output = new Writable({
      write(_chunk, _enc, cb) {
        setTimeout(() => cb(new Error('broken pipe')), 10);
      },
    });
    attachStdioTransport(
      {
        async handleMessage() {
          return null;
        },
        setClientRequestSender() {},
      },
      input,
      output,
      { maxFrameBytes: 256, maxHeaderBytes: 24 },
    );

    input.write(Buffer.from(`Content-Length: 10\r\nX-Oversize: ${'z'.repeat(40)}`, 'utf8'));
    await new Promise((r) => setTimeout(r, 40));
  }

  // 4. 无可查 requestId 的操作遇到 REQUEST_CONFLICT 亦不得输出 next: 'query_request'
  {
    const branch = projectErrorToMcpBranch(
      new ContractError(ERROR_CODES.REQUEST_CONFLICT, 'conflict'),
      { hasQueryableRequestId: false },
    );
    assert.equal(branch.code, 'REQUEST_CONFLICT');
    assert.equal(branch.next, 'query_status');
  }
});
