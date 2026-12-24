// tests/architecture/workers-config-doc.test.ts — 守卫 plugin/skills/overseer/workers-config.md v2 示例可被权威解析器零告警解析

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseWorkersConfig } from '@ovsr/protocol';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DOC_PATH = path.join(REPO_ROOT, 'plugin', 'skills', 'overseer', 'workers-config.md');

test('plugin/skills/overseer/workers-config.md 中 JSON 示例必须严格符合 v2 权威结构且零告警', () => {
  const md = fs.readFileSync(DOC_PATH, 'utf8');
  const jsonBlocks = [...md.matchAll(/```json\r?\n([\s\S]*?)```/g)];
  assert.ok(jsonBlocks.length >= 1, 'workers-config.md 必须至少包含一个 ```json 示例块');

  for (const [idx, match] of jsonBlocks.entries()) {
    const raw = JSON.parse(match[1]!) as unknown;
    const parsed = parseWorkersConfig(raw);
    assert.equal(parsed.schemaVersion, 2, `示例 #${idx + 1} schemaVersion 必须为 2`);
    assert.equal(parsed.normalizedFromV1, false, `示例 #${idx + 1} 不得退化为 v1`);
    assert.ok(parsed.revision >= 1, `示例 #${idx + 1} revision 必须 >= 1`);
    assert.deepEqual(
      parsed.workerWarnings,
      [],
      `示例 #${idx + 1} 存在 workers.json 解析告警：${parsed.workerWarnings.join(', ')}`,
    );
  }
});
