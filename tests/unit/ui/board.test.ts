// tests/unit/ui/board.test.ts — @ovsr/ui 无头纯内存单测（零 Node I/O、零原始 HTML 注入）

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createEmptyBoardSnapshot,
  mountBoard,
  parseBoardSnapshot,
  type BoardDocumentLike,
  type BoardElementLike,
} from '@ovsr/ui';

class FakeElement implements BoardElementLike {
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  textContent: string | null = null;

  constructor(tagName: string) {
    this.tagName = tagName;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  appendChild(child: BoardElementLike): BoardElementLike {
    this.children.push(child as FakeElement);
    return child;
  }

  replaceChildren(...nodes: BoardElementLike[]): void {
    this.children.length = 0;
    for (const node of nodes) {
      this.children.push(node as FakeElement);
    }
  }
}

class FakeDocument implements BoardDocumentLike {
  createElement(tagName: string): BoardElementLike {
    return new FakeElement(tagName);
  }
}

function findByAttr(root: FakeElement, attr: string, value: string): FakeElement | undefined {
  if (root.attributes.get(attr) === value) return root;
  for (const child of root.children) {
    const found = findByAttr(child, attr, value);
    if (found) return found;
  }
  return undefined;
}

test('mountBoard 使用纯 DOM API 渲染空看板、运行状态、ephemeral 标记与安全文本', () => {
  const doc = new FakeDocument();
  const root = new FakeElement('main');
  const initial = createEmptyBoardSnapshot('next');

  const handle = mountBoard(root, initial, doc);
  assert.equal(root.children.length, 1);
  assert.equal(root.children[0]?.attributes.get('data-profile'), 'next');
  assert.equal(root.children[0]?.attributes.get('data-unresolved-count'), '0');

  const unsafeSummary = '<img src=x onerror=alert(1)>';
  handle.update({
    profile: 'next',
    version: '0.1.0',
    title: 'Wave 0 看板测试',
    runs: [
      {
        runId: 'run-1',
        workerId: 'w1',
        status: 'completed',
        ephemeralTriState: 'ephemeral',
        summary: unsafeSummary,
      },
      {
        runId: 'run-2',
        workerId: 'w2',
        status: 'unknown',
        ephemeral: false,
      },
    ],
    unresolvedRunIds: ['run-2'],
    generatedAt: '2026-01-01T00:00:00.000Z',
  });

  const board = root.children[0];
  assert.ok(board);
  assert.equal(board.attributes.get('data-unresolved-count'), '1');

  const run1 = findByAttr(board, 'data-run-id', 'run-1');
  assert.ok(run1);
  assert.equal(run1.attributes.get('data-ephemeral'), 'true');
  assert.equal(run1.attributes.get('data-exit-class'), 'completed');
  assert.equal(run1.children[1]?.textContent, unsafeSummary);

  const run2 = findByAttr(board, 'data-run-id', 'run-2');
  assert.ok(run2);
  assert.equal(run2.attributes.get('data-ephemeral'), 'false');
  assert.equal(run2.attributes.get('data-exit-class'), 'unknown');
});

test('parseBoardSnapshot 拒绝结构非法的快照输入', () => {
  assert.throws(() => {
    parseBoardSnapshot({ profile: 'invalid', runs: [] });
  });
});
