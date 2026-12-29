// tests/unit/drivers/source-context-required.test.ts — 必需工件分级交付（64/128 KiB）与一般历史分离单元测试

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import {
  MAX_REQUIRED_ARTIFACTS_TOTAL_BYTES,
  MAX_REQUIRED_ARTIFACT_BYTES,
  REQUIRED_ARTIFACT_TOO_LARGE_REASON,
  assertRequiredArtifactsPrepared,
  prepareCaseContext,
  prepareRequiredArtifacts,
} from '@ovsr/drivers';

test('W4-D1：单件 64 KiB 精确 UTF-8 边界完整直达，65537 字节精确抛 required_artifact_too_large 并披露 ID 与字节数', () => {
  assert.equal(MAX_REQUIRED_ARTIFACT_BYTES, 65_536);
  assert.equal(MAX_REQUIRED_ARTIFACTS_TOTAL_BYTES, 131_072);
  assert.equal(REQUIRED_ARTIFACT_TOO_LARGE_REASON, 'required_artifact_too_large');

  const exact64k = `${'中'.repeat(21_845)}X`;
  assert.equal(Buffer.byteLength(exact64k, 'utf8'), 65_536);

  const ok = assertRequiredArtifactsPrepared([
    {
      dedupeKey: 'post:101',
      artifactId: 'post:#101',
      category: 'salon_prev_speech',
      label: '上一席发言 #101',
      text: exact64k,
      postId: 101,
    },
  ]);
  assert.equal(ok.totalBytes, 65_536);
  assert.ok(ok.sections[0]!.includes(exact64k), '64 KiB 必需工件必须完整直达零截断');
  assert.deepEqual(ok.deliveredReplyPostIds, [101]);

  const over64k = `${exact64k}Y`;
  assert.equal(Buffer.byteLength(over64k, 'utf8'), 65_537);
  assert.throws(
    () =>
      assertRequiredArtifactsPrepared([
        {
          dedupeKey: 'post:102',
          artifactId: 'post:#102',
          category: 'rework_gather',
          label: '锚定评审 #102',
          text: over64k,
          postId: 102,
        },
      ]),
    (err: unknown) => {
      assert.ok(err instanceof ContractError);
      assert.equal(err.code, ERROR_CODES.TOO_LARGE);
      assert.equal(err.reason, 'required_artifact_too_large');
      assert.ok(err.message.includes('post:#102'));
      assert.ok(err.message.includes('65537'));
      return true;
    },
  );
});

test('W4-D2：多件去重合计 128 KiB 完整直达（同 dedupeKey 仅计一次），超 128 KiB 拒收并披露全部工件与所需总字节', () => {
  const chunk64k = 'A'.repeat(65_536);
  const res = assertRequiredArtifactsPrepared([
    {
      dedupeKey: 'post:201',
      artifactId: 'post:#201',
      category: 'cross_case_source',
      label: '跨案来源 #201',
      text: chunk64k,
      sourceKey: 'post:201',
      postId: 201,
    },
    {
      dedupeKey: 'post:201',
      artifactId: 'post:#201',
      category: 'explicit_ref',
      label: '显式引用 #201',
      text: chunk64k,
      postId: 201,
    },
    {
      dedupeKey: 'post:202',
      artifactId: 'post:#202',
      category: 'rework_followup',
      label: '同版续谈 #202',
      text: chunk64k,
      postId: 202,
    },
  ]);
  assert.equal(res.totalBytes, 131_072);
  assert.equal(res.artifacts.length, 2);
  assert.deepEqual(res.deliveredSourceKeys, ['post:201']);

  const fail = prepareRequiredArtifacts([
    {
      dedupeKey: 'post:201',
      artifactId: 'post:#201',
      category: 'cross_case_source',
      label: '跨案来源 #201',
      text: chunk64k,
      sourceKey: 'post:201',
    },
    {
      dedupeKey: 'post:202',
      artifactId: 'post:#202',
      category: 'rework_gather',
      label: '评审 #202',
      text: chunk64k,
    },
    {
      dedupeKey: 'post:203',
      artifactId: 'post:#203',
      category: 'ask_return_qa',
      label: '答疑 #203',
      text: 'Z',
    },
  ]);
  assert.equal(fail.ok, false);
  if (!fail.ok) {
    assert.equal(fail.reason, 'required_artifact_too_large');
    assert.equal(fail.totalRequiredBytes, 131_073);
    assert.deepEqual(fail.oversizedArtifactIds, ['post:#201', 'post:#202', 'post:#203']);
    assert.ok(fail.message.includes('131073'));
    assert.ok(fail.message.includes('post:#203'));
  }
});

test('W4-D3：磁盘报告缺失或越界 Fail-Closed（绝不拿截断预览冒充必需工件），一般历史保持 16 KiB/24K 摘录', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-req-unit-'));
  try {
    const runsDir = path.join(tmpDir, 'runs');
    const outsideFile = path.join(tmpDir, 'outside.md');
    fs.mkdirSync(path.join(runsDir, 'run-1'), { recursive: true });
    fs.writeFileSync(outsideFile, 'SECRET_OUTSIDE_REPORT', 'utf8');

    const missing = prepareRequiredArtifacts(
      [
        {
          dedupeKey: 'post:301',
          artifactId: 'post:#301',
          category: 'rework_gather',
          label: '缺失归档 #301',
          reportPath: path.join(runsDir, 'run-1', 'report.md'),
        },
      ],
      { runsDir },
    );
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.equal(missing.reason, 'required_artifact_missing');
    }

    const escaped = prepareRequiredArtifacts(
      [
        {
          dedupeKey: 'post:302',
          artifactId: 'post:#302',
          category: 'cross_case_source',
          label: '越界归档 #302',
          reportPath: outsideFile,
        },
      ],
      { runsDir },
    );
    assert.equal(escaped.ok, false);
    if (!escaped.ok) {
      assert.equal(escaped.reason, 'required_artifact_escape');
    }

    const bigGeneralReport = path.join(runsDir, 'run-1', 'general.md');
    fs.writeFileSync(bigGeneralReport, `HEAD_MARKER_${'G'.repeat(30_000)}_TAIL_MARKER`, 'utf8');
    const general = prepareCaseContext({
      caseRecord: { caseId: 'case-gen', template: 'salon', segment: 1, brief: '一般历史测试' },
      runsDir,
      replies: [
        {
          id: 401,
          fromMember: 'm1',
          reportPath: bigGeneralReport,
        },
      ],
    });
    const joined = general.sections.join('\n');
    assert.ok(joined.includes('HEAD_MARKER_'));
    assert.ok(joined.includes('_TAIL_MARKER'));
    assert.ok(joined.includes('中间已省略') || joined.includes('[材料缺口]') || joined.includes('省略'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('W4-D4（P1-1 & P1-7）：mode="changes" 20 KiB 合法补丁完整直达、70 KiB 超限与不完整归档 Fail-Closed 且零记账；禁缺档必需工件过关', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-req-changes-'));
  try {
    const runsDir = path.join(tmpDir, 'runs');

    // 1. 合法 20 KiB 文本补丁 + 新增文件：绝不截断到 16 KiB，100% 完整直达并记账
    const okRunDir = path.join(runsDir, 'run-ok-20k');
    const okAddedDir = path.join(okRunDir, 'added');
    fs.mkdirSync(okAddedDir, { recursive: true });
    const addedBody = `ADDED_FULL_BODY_${'N'.repeat(4096)}_ADDED_END`;
    const addedFile = path.join(okAddedDir, 'new-file.ts');
    fs.writeFileSync(addedFile, addedBody, 'utf8');
    const diffBody20k = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1 +1 @@',
      '-old',
      `+PATCH_20K_HEAD_${'P'.repeat(20_000)}_PATCH_20K_TAIL`,
    ].join('\n');
    fs.writeFileSync(path.join(okRunDir, 'diff.patch'), diffBody20k, 'utf8');
    fs.writeFileSync(
      path.join(okRunDir, 'files.json'),
      JSON.stringify({
        changed: ['src/a.ts'],
        added: ['new-file.ts'],
        deleted: [],
        outOfScope: [],
        addedFiles: [{ path: 'new-file.ts', frozenPath: addedFile, bytes: Buffer.byteLength(addedBody, 'utf8'), truncated: false }],
        diffTruncated: false,
      }),
      'utf8',
    );

    const okRes = assertRequiredArtifactsPrepared(
      [
        {
          dedupeKey: 'run:run-ok-20k:changes',
          artifactId: 'run:run-ok-20k:changes',
          category: 'cross_case_source',
          label: '### 上游代码变更 (run-ok-20k)',
          sourceKey: 'run:run-ok-20k:changes',
          changesRunId: 'run-ok-20k',
        },
      ],
      { runsDir },
    );
    const okText = okRes.sections.join('\n');
    assert.ok(okText.includes('PATCH_20K_HEAD_') && okText.includes('_PATCH_20K_TAIL'), '20 KiB 补丁必须 100% 完整直达');
    assert.ok(okText.includes('ADDED_FULL_BODY_') && okText.includes('_ADDED_END'), '新增文件正文必须完整直达');
    assert.ok(okRes.totalBytes > 24_000 && okRes.totalBytes <= 65_536);
    assert.deepEqual(okRes.deliveredSourceKeys, ['run:run-ok-20k:changes']);

    // 2. 70 KiB 文本补丁：必须报 required_artifact_too_large 且绝不记账
    const bigRunDir = path.join(runsDir, 'run-big-70k');
    fs.mkdirSync(bigRunDir, { recursive: true });
    const diff70k = [
      'diff --git a/src/big.ts b/src/big.ts',
      '--- a/src/big.ts',
      '+++ b/src/big.ts',
      '@@ -1 +1 @@',
      '-old',
      `+${'B'.repeat(70_000)}`,
    ].join('\n');
    fs.writeFileSync(path.join(bigRunDir, 'diff.patch'), diff70k, 'utf8');
    fs.writeFileSync(
      path.join(bigRunDir, 'files.json'),
      JSON.stringify({ changed: ['src/big.ts'], added: [], deleted: [], outOfScope: [], addedFiles: [], diffTruncated: false }),
      'utf8',
    );
    const bigRes = prepareRequiredArtifacts(
      [
        {
          dedupeKey: 'run:run-big-70k:changes',
          artifactId: 'run:run-big-70k:changes',
          category: 'cross_case_source',
          label: '### 上游超大变更',
          sourceKey: 'run:run-big-70k:changes',
          changesRunId: 'run-big-70k',
        },
      ],
      { runsDir },
    );
    assert.equal(bigRes.ok, false);
    if (!bigRes.ok) {
      assert.equal(bigRes.reason, 'required_artifact_too_large');
      assert.ok(bigRes.requiredBytes > 65_536);
    }

    // 3. 含 diffTruncated / scopeGaps / 二进制省略的归档一律 Fail-Closed 报 required_artifact_incomplete
    for (const [name, patch, manifestExtra] of [
      ['run-trunc', diffBody20k, { diffTruncated: true }],
      ['run-gap', diffBody20k, { scopeGaps: [{ kind: 'rename', oldPath: 'src/a.ts', newPath: 'out/a.ts', direction: 'in_to_out', oldInScope: true, newInScope: false, reason: 'rename_left_scope' }] }],
      ['run-bin', 'diff --git a/src/a.ts b/src/a.ts\nBinary files a/src/a.ts and b/src/a.ts differ\n', {}],
    ] as const) {
      const rDir = path.join(runsDir, name);
      fs.mkdirSync(rDir, { recursive: true });
      fs.writeFileSync(path.join(rDir, 'diff.patch'), patch, 'utf8');
      fs.writeFileSync(
        path.join(rDir, 'files.json'),
        JSON.stringify({ changed: ['src/a.ts'], added: [], deleted: [], outOfScope: [], addedFiles: [], ...manifestExtra }),
        'utf8',
      );
      const res = prepareRequiredArtifacts(
        [
          {
            dedupeKey: `run:${name}:changes`,
            artifactId: `run:${name}:changes`,
            category: 'cross_case_source',
            label: `### ${name}`,
            sourceKey: `run:${name}:changes`,
            changesRunId: name,
          },
        ],
        { runsDir },
      );
      assert.equal(res.ok, false, `${name} 不完整归档必须 Fail-Closed 拒收`);
      if (!res.ok) assert.equal(res.reason, 'required_artifact_incomplete');
    }

    // 4. P1-7：无正文且无归档路径的必需工件必须 Fail-Closed 报 required_artifact_missing
    const noContentRes = prepareRequiredArtifacts([
      {
        dedupeKey: 'post:999',
        artifactId: 'post:#999',
        category: 'rework_gather',
        label: '仅预览历史记录 #999',
        postId: 999,
      },
    ]);
    assert.equal(noContentRes.ok, false);
    if (!noContentRes.ok) {
      assert.equal(noContentRes.reason, 'required_artifact_missing');
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
