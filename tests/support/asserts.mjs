// 领域测试断言：ContractError、敏感/盲审零泄漏与 stopEvidence 诚实停稳证据校验。
import assert from 'node:assert/strict';
import { ContractError } from '../../src/shared/contract.mjs';
import { detectUnverifiedStop, isPlainObject } from '../../src/shared/primitives.mjs';

export function isContractError(err, expectedCode = undefined, messageRe = undefined) {
  if (!(err instanceof ContractError)) return false;
  if (expectedCode !== undefined && err.code !== expectedCode) return false;
  if (messageRe instanceof RegExp && !messageRe.test(err.message)) return false;
  return true;
}

export function throwsContractError(fn, expectedCode, messageRe = undefined, msg = undefined) {
  assert.throws(fn, (err) => isContractError(err, expectedCode, messageRe), msg);
}

export async function rejectsContractError(fn, expectedCode, messageRe = undefined, msg = undefined) {
  await assert.rejects(fn, (err) => isContractError(err, expectedCode, messageRe), msg);
}

/**
 * 断言文本或对象序列化结果不包含任何禁止出现的敏感串或未公开盲审原文。
 */
export function assertNoLeaks(target, forbiddenTokens = [], label = '输出') {
  const haystack = typeof target === 'string' ? target : JSON.stringify(target ?? '');
  for (const token of forbiddenTokens) {
    if (typeof token !== 'string' || token.length === 0) continue;
    assert.equal(haystack.includes(token), false, `${label} 不得泄露 forbidden 文本：${token}`);
  }
}

/**
 * 断言未公开盲审记录（post 或 run）已剥离正文/预览/报告路径且零秘密泄漏。
 */
export function assertBlindPendingHidden(record, forbiddenTokens = [], label = '盲审记录') {
  assert.ok(isPlainObject(record), `${label} 必须为对象`);
  assert.equal(record.hidden, true, `${label} 必须标记 hidden=true`);
  for (const field of ['text', 'body', 'preview', 'reportPreview', 'reportPath', 'diffPath', 'filesPath']) {
    if (Object.hasOwn(record, field)) {
      const value = record[field];
      assert.ok(value === null || value === undefined || value === '', `${label} 不得暴露 ${field}`);
    }
  }
  if (isPlainObject(record.payload)) {
    for (const field of ['text', 'body', 'preview', 'reportPreview', 'reportPath', 'diffPath', 'filesPath']) {
      if (Object.hasOwn(record.payload, field)) {
        const value = record.payload[field];
        assert.ok(value === null || value === undefined || value === '', `${label}.payload 不得暴露 ${field}`);
      }
    }
  }
  if (forbiddenTokens.length > 0) {
    assertNoLeaks(record, forbiddenTokens, label);
  }
}

/**
 * 断言 stopEvidence 结构合法且与 detectUnverifiedStop 诚实判定一致。
 * 同时兼容完整 outcome（含缺省 stopEvidence 仅凭 status/reason/warnings/stopVerified 判定的场景）与裸 stopEvidence 对象。
 */
export function assertStopEvidence(
  outcomeOrEvidence,
  {
    expectedUnverified = undefined,
    expectedResidualRisk = undefined,
    expectedKeys = undefined,
  } = {},
) {
  assert.ok(isPlainObject(outcomeOrEvidence), 'stopEvidence/outcome 必须为普通对象');
  const isOutcome = (
    Object.hasOwn(outcomeOrEvidence, 'status')
    || Object.hasOwn(outcomeOrEvidence, 'reason')
    || Object.hasOwn(outcomeOrEvidence, 'result')
    || Object.hasOwn(outcomeOrEvidence, 'warnings')
    || Object.hasOwn(outcomeOrEvidence, 'stopVerified')
    || Object.hasOwn(outcomeOrEvidence, 'stopEvidence')
  );
  const evidence = isOutcome
    ? (isPlainObject(outcomeOrEvidence.stopEvidence)
      ? outcomeOrEvidence.stopEvidence
      : (isPlainObject(outcomeOrEvidence.result?.stopEvidence) ? outcomeOrEvidence.result.stopEvidence : null))
    : outcomeOrEvidence;

  const requireEvidenceObj = !isOutcome || Array.isArray(expectedKeys) || expectedResidualRisk !== undefined;
  if (requireEvidenceObj) {
    assert.ok(isPlainObject(evidence), 'stopEvidence 必须为普通对象');
  }
  if (Array.isArray(expectedKeys)) {
    assert.deepEqual(Object.keys(evidence).sort(), [...expectedKeys].sort());
  }
  if (expectedResidualRisk !== undefined) {
    assert.equal(evidence.residualRisk, expectedResidualRisk);
  }
  if (expectedUnverified !== undefined) {
    const checkTarget = isOutcome ? outcomeOrEvidence : { stopEvidence: evidence };
    const verdict = detectUnverifiedStop(checkTarget, checkTarget.status, checkTarget.reason);
    assert.equal(verdict.unverified, expectedUnverified, `stopEvidence 未停稳判定不符：${JSON.stringify(verdict)}`);
  }
  return evidence;
}
