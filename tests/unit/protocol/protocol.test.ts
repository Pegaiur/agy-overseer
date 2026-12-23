// tests/unit/protocol/protocol.test.ts — @ovsr/protocol 跨平台零 Node I/O 纯单测

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  IPC_MAJOR,
  OVERSEER_VERSION,
  PLUGIN_IDENTITY,
  isContractError,
  isPluginProfile,
  resolvePluginIdentity,
} from '@ovsr/protocol';
import { isEphemeralRun } from '@ovsr/protocol/ui';
import {
  CANONICAL_TOOL_DEFINITIONS,
  CANONICAL_TOOL_NAMES,
  HOST_ONLY_TOOL_NAMES,
  isCanonicalToolName,
} from '@ovsr/protocol/tools';

test('PLUGIN_IDENTITY 严格区隔 next 与 release 双 profile', () => {
  assert.equal(OVERSEER_VERSION, '0.1.0');
  assert.equal(IPC_MAJOR, 4);

  const nextId = resolvePluginIdentity('next');
  const releaseId = resolvePluginIdentity('release');

  assert.equal(nextId.pluginName, 'agy-overseer-next');
  assert.equal(nextId.displayName, 'AGY Overseer (Next)');
  assert.equal(nextId.mcpServerName, 'overseer-next');
  assert.equal(nextId.boardResourceUri, 'ui://agy-overseer-next/board.html');
  assert.equal(nextId.worktreeDirName, 'agy-overseer-next-worktrees');

  assert.equal(releaseId.pluginName, 'agy-overseer');
  assert.equal(releaseId.displayName, 'AGY Overseer');
  assert.equal(releaseId.mcpServerName, 'overseer');
  assert.equal(releaseId.boardResourceUri, 'ui://agy-overseer/board.html');
  assert.equal(releaseId.worktreeDirName, 'agy-overseer-worktrees');

  assert.equal(PLUGIN_IDENTITY.next, nextId);
  assert.equal(isPluginProfile('next'), true);
  assert.equal(isPluginProfile('release'), true);
  assert.equal(isPluginProfile('staging'), false);
});

test('ContractError 携带稳定错误码、retryable 与 details', () => {
  const rootCause = new Error('boom');
  const err = new ContractError(ERROR_CODES.INSTANCE_MISMATCH, '实例不匹配', {
    cause: rootCause,
    retryable: false,
    details: { expected: 'a', actual: 'b' },
  });

  assert.equal(isContractError(err), true);
  assert.equal(isContractError(rootCause), false);
  assert.equal(err.code, 'INSTANCE_MISMATCH');
  assert.equal(err.retryable, false);
  assert.deepEqual(err.details, { expected: 'a', actual: 'b' });
  assert.equal(err.cause, rootCause);
});

test('isEphemeralRun 优先尊重显式三态并安全处理缺省输入', () => {
  assert.equal(isEphemeralRun(null), false);
  assert.equal(isEphemeralRun(undefined), false);
  assert.equal(isEphemeralRun({}), false);
  assert.equal(isEphemeralRun({ ephemeral: true }), true);
  assert.equal(isEphemeralRun({ ephemeral: false }), false);
  assert.equal(isEphemeralRun({ ephemeral: false, ephemeralTriState: 'ephemeral' }), true);
  assert.equal(isEphemeralRun({ ephemeral: true, ephemeralTriState: 'persistent' }), false);
  assert.equal(isEphemeralRun({ ephemeral: true, ephemeralTriState: 'unspecified' }), true);
});

test('规范工具清单精确包含 10 个工具与 5 个主持禁止泄露工具', () => {
  assert.equal(CANONICAL_TOOL_NAMES.length, 10);
  assert.equal(new Set(CANONICAL_TOOL_NAMES).size, 10);
  assert.equal(CANONICAL_TOOL_DEFINITIONS.length, 10);
  assert.deepEqual(
    CANONICAL_TOOL_DEFINITIONS.map((def) => def.name),
    [...CANONICAL_TOOL_NAMES],
  );

  for (const hostTool of HOST_ONLY_TOOL_NAMES) {
    assert.equal(isCanonicalToolName(hostTool), true);
  }
  assert.equal(isCanonicalToolName('overseer_unknown'), false);
});
