// v4.0 实况观测面板单元测试：纯浏览器 DAG/禁词守卫、Case 三态四模板、blind_review 屏蔽、single 自然折叠、Hermes 不可用披露、stopEvidence 与 920px 双栏。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { mountBoard } from '../../src/ui/board.mjs';
import { renderMarkdownDocument, renderPreviewMarkdown } from '../../src/ui/markdown.mjs';
import {
  CASE_STATUS_META,
  CASE_TEMPLATE_META,
  WARNING_LABELS,
  createSummaryTimeSlot,
  formatDurationReadable,
  formatFullTimestamp,
  formatSummaryTime,
  formatTimestampSmart,
  resolveRunModelAndEffort,
  resolveRunRoleLabel,
} from '../../src/ui/primitives.mjs';
import { applySnapshotToState, createBoardState, snapshotSignature } from '../../src/ui/state-store.mjs';

function makeFakeDom() {
  const focusCalls = [];

  class FakeTextNode {
    constructor(text) {
      this.nodeType = 3;
      this.tagName = '#TEXT';
      this.textContent = String(text ?? '');
      this.parentNode = null;
      this.childNodes = [];
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
  }

  function matchSimpleSelector(node, sel) {
    if (!(node instanceof FakeEl)) return false;
    const s = sel.trim();
    if (!s) return false;
    if (s.startsWith('.')) return node.className.split(/\s+/).includes(s.slice(1));
    if (s.startsWith('[') && s.endsWith(']')) {
      const inner = s.slice(1, -1);
      const eq = inner.indexOf('=');
      if (eq === -1) return node.attributes.has(inner);
      const k = inner.slice(0, eq).trim();
      const v = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      return node.getAttribute(k) === v;
    }
    return node.tagName.toLowerCase() === s.toLowerCase();
  }

  function resetSubtreeOnMove(node) {
    if (!(node instanceof FakeEl)) return;
    if (node.scrollTop > 0) node.scrollTop = 0;
    if (doc.activeElement === node) doc.activeElement = null;
    for (const c of node.childNodes) {
      if (c instanceof FakeEl) resetSubtreeOnMove(c);
    }
  }

  class FakeEl {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.nodeType = 1;
      this.className = '';
      this.textContent = '';
      this.attributes = new Map();
      this.listeners = new Map();
      this.childNodes = [];
      this.parentNode = null;
      this.disabled = false;
      this.hidden = false;
      this.open = false;
      this.value = '';
      this.id = '';
      this.scrollTop = 0;
      this.style = { setProperty() {} };
      this.classList = {
        add: (c) => {
          if (!this.className.split(/\s+/).includes(c)) this.className = `${this.className} ${c}`.trim();
        },
        remove: (c) => {
          this.className = this.className.split(/\s+/).filter((x) => x && x !== c).join(' ');
        },
      };
    }
    setAttribute(k, v) {
      const str = String(v);
      this.attributes.set(k, str);
      if (k === 'id') this.id = str;
      if (k === 'hidden') this.hidden = true;
      if (k === 'open') this.open = true;
    }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    removeAttribute(k) {
      this.attributes.delete(k);
      if (k === 'id') this.id = '';
      if (k === 'hidden') this.hidden = false;
      if (k === 'open') this.open = false;
    }
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, []);
      this.listeners.get(ev).push(fn);
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    _attach(node, beforeNode = null) {
      if (!node) return;
      if (node.parentNode) {
        node.parentNode.removeChild(node);
        resetSubtreeOnMove(node);
      }
      node.parentNode = this;
      if (beforeNode) {
        const idx = this.childNodes.indexOf(beforeNode);
        if (idx >= 0) {
          this.childNodes.splice(idx, 0, node);
          return;
        }
      }
      this.childNodes.push(node);
    }
    append(...nodes) {
      for (const n of nodes) if (n) this._attach(n, null);
    }
    insertBefore(newNode, refNode) {
      if (refNode === newNode) return newNode;
      this._attach(newNode, refNode);
      return newNode;
    }
    replaceChildren(...nodes) {
      for (const old of [...this.childNodes]) old.parentNode = null;
      this.childNodes = [];
      this.append(...nodes);
    }
    contains(target) {
      if (this === target) return true;
      for (const c of this.childNodes) {
        if (c === target) return true;
        if (c instanceof FakeEl && c.contains(target)) return true;
      }
      return false;
    }
    closest(selector) {
      const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
      let cur = this;
      while (cur) {
        if (parts.some((p) => matchSimpleSelector(cur, p))) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    focus(opts = undefined) {
      doc.activeElement = this;
      focusCalls.push({ node: this, opts });
    }
    dispatchEvent(type, extra = {}) {
      let stopped = false;
      const ev = {
        type,
        target: this,
        currentTarget: this,
        stopPropagation() { stopped = true; },
        preventDefault() {},
        ...extra,
      };
      let cur = this;
      while (cur && !stopped) {
        ev.currentTarget = cur;
        for (const fn of cur.listeners.get(type) || []) fn(ev);
        cur = cur.parentNode;
      }
    }
    click() {
      if (this.disabled) return;
      this.dispatchEvent('click');
    }
    findAll(pred, out = []) {
      if (pred(this)) out.push(this);
      for (const c of this.childNodes) {
        if (c instanceof FakeEl) c.findAll(pred, out);
      }
      return out;
    }
    querySelectorAll(sel) {
      if (sel === '[data-live-start]') return this.findAll((n) => n.getAttribute('data-live-start') !== null);
      if (sel === '[data-time-ts]') return this.findAll((n) => n.getAttribute('data-time-ts') !== null);
      return [];
    }
  }

  const root = new FakeEl('div');
  const doc = {
    visibilityState: 'visible',
    activeElement: null,
    documentElement: new FakeEl('html'),
    scrollingElement: new FakeEl('html'),
    createElement: (tag) => new FakeEl(tag),
    createTextNode: (text) => new FakeTextNode(text),
    addEventListener() {},
    removeEventListener() {},
  };
  doc.scrollingElement.scrollTop = 0;
  return { root, doc, focusCalls };
}

function makeResizableWin(initialWidth, extra = {}) {
  const listeners = new Map();
  const win = {
    innerWidth: initialWidth,
    innerHeight: 800,
    setInterval: () => 1,
    clearInterval() {},
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    resizeTo(width) {
      win.innerWidth = width;
      for (const fn of [...(listeners.get('resize') || [])]) fn({ type: 'resize' });
    },
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
    ...extra,
  };
  return win;
}

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function nodeText(node) {
  if (!node) return '';
  return [node.textContent || '', ...(node.childNodes || []).map(nodeText)].filter(Boolean).join(' ');
}

function ok(data) {
  return { structuredContent: { ok: true, data } };
}

function errRes(code, message) {
  return { structuredContent: { ok: false, error: { code, message, next: 'none' } } };
}

function findRunCard(root, runId) {
  return root.findAll((n) => n.tagName === 'ARTICLE' && n.getAttribute('data-run-id') === runId)[0];
}

function findCaseCard(root, caseId) {
  return root.findAll((n) => n.tagName === 'ARTICLE' && n.getAttribute('data-case-id') === caseId)[0];
}

function findTrigger(card) {
  return card.findAll(
    (n) =>
      n.tagName === 'BUTTON' &&
      (n.getAttribute('data-action') === 'toggle-detail' ||
        n.getAttribute('data-action') === 'toggle-case-detail'),
  )[0];
}

function makeRun(overrides = {}) {
  return {
    runId: 'r1',
    caseId: 'case-single-1',
    projectId: 'agy-overseer',
    conversationId: 'conv-12345678',
    adapter: 'agy-acp',
    profile: 'worker',
    role: 'acp',
    isolation: 'direct',
    title: '示例运行',
    status: 'completed',
    canStop: false,
    canOpenScene: false,
    warnings: [],
    createdAt: 1700000000000,
    startedAt: 1700000000100,
    updatedAt: 1700000005000,
    endedAt: 1700000005000,
    ...overrides,
  };
}

function makeCase(overrides = {}) {
  return {
    caseId: 'c1',
    template: 'review_loop',
    projectId: 'agy-overseer',
    projectRoot: 'W:\\demo',
    conversationId: 'conv-12345678',
    title: '原树返工盲审委托',
    state: 'running',
    reason: 'started',
    revision: 2,
    segment: 1,
    waitId: 'c1.s1',
    remainingRuns: 4,
    blindReviewPending: false,
    activeRunCount: 0,
    currentV: 11,
    currentQ: 12,
    members: [
      { id: 'author', alias: '作者', role: 'author', workerId: 'worker', adapter: 'agy-acp', purpose: 'implement', access: 'write' },
      { id: 'rev-a', alias: '盲审A', role: 'reviewer', workerId: 'gpt-expert', adapter: 'codex-gpt', purpose: 'review', access: 'read' },
    ],
    createdAt: 1700000000000,
    updatedAt: 1700000004000,
    closedAt: null,
    ...overrides,
  };
}

function makeCaseDetail(c, overrides = {}) {
  return {
    ...c,
    brief: '完成缺陷修复并接受独立盲审。',
    returnHolds: {},
    workspaces: [
      {
        id: 'ws-1',
        kind: 'worktree',
        checkoutRoot: 'C:\\wt\\demo-1',
        baseCommit: 'abcdef0123456789',
        ownerCaseId: c.caseId,
        writerRunId: null,
      },
    ],
    posts: [],
    runs: [],
    ...overrides,
  };
}

function makeSnapshot(runs = [], cases = [], overrides = {}) {
  return {
    instanceId: 'inst-v4',
    asOf: 1700000005000,
    conversationId: 'conv-12345678',
    projects: ['agy-overseer'],
    workspaces: [
      {
        projectId: 'agy-overseer',
        checkoutRoot: 'W:\\demo',
        displayName: 'demo',
        isFocused: true,
        activeRuns: runs.filter((r) => ['starting', 'running', 'stopping'].includes(r.status)).length,
        activeCases: cases.filter((c) => c.state === 'running').length,
        waitingCases: cases.filter((c) => c.state === 'waiting').length,
        lastActiveAt: 1700000005000,
        available: true,
      },
    ],
    nextCursor: null,
    blockedBy: [],
    runs,
    cases,
    ...overrides,
  };
}

function makeServerToolsApp({ snapshot, detailByRun = {}, detailByCase = {}, extra = {} } = {}) {
  const toolCalls = [];
  const app = {
    async connect() {},
    getHostCapabilities() {
      return extra.capabilities ?? { serverTools: {}, extensions: { 'com.google.antigravity/ui': { toggleAuxPane: true } } };
    },
    getHostContext() {
      return extra.hostContext ?? { theme: 'dark' };
    },
    ...(extra.onRequest ? { async request(req) { return extra.onRequest(req); } } : {}),
    async callServerTool(req) {
      toolCalls.push(req);
      if (extra.onCall) return extra.onCall(req, toolCalls);
      if (req.name === 'overseer_board_list') {
        if (extra.onList) return extra.onList(req, toolCalls);
        return ok(snapshot);
      }
      if (req.name === 'overseer_board_detail') {
        if (extra.onDetail) return extra.onDetail(req, toolCalls);
        if (req.arguments.caseId && detailByCase[req.arguments.caseId]) {
          return ok(detailByCase[req.arguments.caseId]);
        }
        if (req.arguments.runId && detailByRun[req.arguments.runId]) {
          return ok(detailByRun[req.arguments.runId]);
        }
      }
      if (req.name === 'overseer_stop') {
        if (extra.onStop) return extra.onStop(req, toolCalls);
        return ok({ stopped: true });
      }
      if (req.name === 'overseer_open_scene') {
        if (extra.onOpenScene) return extra.onOpenScene(req, toolCalls);
        return ok({ scene: { kind: 'project', opened: true, label: '工作现场', copyId: 'W:\\demo' } });
      }
      return ok({});
    },
  };
  return { app, toolCalls };
}

test('1. 静态纯度与安全守卫：8 个纯浏览器无环模块、case-card 替代 salon-card、零禁词与零禁用后端导入', async () => {
  const boardMod = await import('../../src/ui/board.mjs');
  const mdMod = await import('../../src/ui/markdown.mjs');

  assert.deepEqual(
    Object.keys(boardMod).sort(),
    ['applyHostThemeAndStyles', 'canUseAuxPane', 'mountBoard', 'toFileUri'],
  );
  assert.deepEqual(
    Object.keys(mdMod).sort(),
    ['renderMarkdownDocument', 'renderPreviewMarkdown'],
  );

  const uiDir = new URL('../../src/ui/', import.meta.url);
  const uiFiles = fs.readdirSync(uiDir).filter((name) => name.endsWith('.mjs')).sort();
  assert.deepEqual(uiFiles, [
    'board.mjs',
    'case-card.mjs',
    'controller.mjs',
    'markdown.mjs',
    'primitives.mjs',
    'run-card.mjs',
    'shell.mjs',
    'state-store.mjs',
  ]);
  assert.equal(fs.existsSync(new URL('salon-card.mjs', uiDir)), false);

  const allowedExternal = new Set([
    '@modelcontextprotocol/ext-apps',
    'zod/v4',
    '../shared/primitives.mjs',
    '../shared/workers.mjs',
    '../shared/worktree-retention.mjs',
  ]);
  const forbiddenTokens = [
    'overseer_dispatch',
    'overseer_salon',
    'overseer_case',
    'overseer_wait',
    'overseer_submit_wait',
    'shared/contract.mjs',
    'shared/tool-defs.mjs',
    'shared/case.mjs',
    'shared/peer.mjs',
    'shared/paths.mjs',
  ];
  const importFromRe = /^\s*(?:import|export)\s+(?:[^;{}'"]|\{[^}]*\})*?\bfrom\s+['"]([^'"]+)['"]/gm;
  const sideEffectImportRe = /^\s*import\s+['"]([^'"]+)['"]/gm;
  const dynamicImportRe = /\bimport\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g;
  const graph = new Map();

  for (const name of uiFiles) {
    const src = fs.readFileSync(new URL(name, uiDir), 'utf8');
    assert.equal(/['"]node:/.test(src), false, `${name} 严禁导入 node:*`);
    assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(src), false, `${name} 严禁 innerHTML`);
    for (const tok of forbiddenTokens) {
      assert.equal(src.includes(tok), false, `${name} 严禁包含 ${tok}`);
    }
    const deps = [];
    for (const re of [importFromRe, sideEffectImportRe, dynamicImportRe]) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(src)) !== null) {
        const spec = m[1];
        if (spec.startsWith('./') && spec.endsWith('.mjs')) {
          const target = spec.slice(2);
          assert.ok(uiFiles.includes(target), `${name} 引用了未知模块 ${spec}`);
          deps.push(target);
        } else {
          assert.ok(allowedExternal.has(spec), `${name} 包含非白名单依赖 ${spec}`);
        }
      }
    }
    graph.set(name, deps);
    if (name !== 'board.mjs') {
      assert.equal(/\bdocument\.getElementById\s*\(\s*['"]overseer-root['"]/.test(src), false);
      assert.equal(/\bsetInterval\s*\(/.test(src), false);
    }
  }

  const color = new Map();
  const dfs = (node) => {
    assert.notEqual(color.get(node), 1, `循环依赖: ${node}`);
    if (color.get(node) === 2) return;
    color.set(node, 1);
    for (const next of graph.get(node) || []) dfs(next);
    color.set(node, 2);
  };
  for (const name of uiFiles) dfs(name);

  const css = fs.readFileSync(new URL('board.css', uiDir), 'utf8');
  assert.ok(css.includes('.ov-case-waiting'));
  assert.ok(css.includes('.ov-case-occupancy'));
  assert.ok(css.includes('.ov-case-post-list'));
  assert.ok(css.includes('@container ov-summary (min-width: 460px)'));
  assert.equal(css.includes('.ov-salon-'), false);
});

test('2. 委托三态四模板、额度、current_v/current_q、waiting 暂停原因与下一步、遗留未核实占用与操作契约', async () => {
  const { root, doc } = makeFakeDom();
  const win = makeResizableWin(1200);
  const cWaiting = makeCase({
    caseId: 'case-wait-1',
    template: 'review_loop',
    state: 'waiting',
    reason: 'ask_human',
    revision: 4,
    segment: 2,
    remainingRuns: 1,
    currentV: 15,
    currentQ: 16,
  });
  const detailWaiting = makeCaseDetail(cWaiting, {
    workspaces: [
      { id: 'ws-stale', kind: 'worktree', checkoutRoot: 'C:\\wt\\stale', baseCommit: '112233445566', ownerCaseId: 'case-wait-1', writerRunId: 'run-lost-1' },
    ],
    runs: [
      { runId: 'run-lost-1', status: 'unknown', reason: 'handle_lost', memberId: 'author', adapter: 'agy-acp', purpose: 'implement', access: 'write', releasedAt: null, updatedAt: 1700000004000 },
    ],
    posts: [
      { id: 15, segment: 1, kind: 'delivery', fromMember: 'author', toMembers: [], payload: { summary: '完成初稿 V1' }, createdAt: 1700000002000 },
      { id: 16, segment: 2, kind: 'control', payload: { action: 'pause' }, createdAt: 1700000004000 },
      { id: 17, segment: 2, kind: 'reply', fromMember: 'reviewer', payload: { action: { action: 'ask_human', question: '是否确认继续执行后端动作？' } }, createdAt: 1700000005000 },
    ],
  });

  const cSalonDone = makeCase({
    caseId: 'case-salon-done',
    template: 'salon',
    title: '规则瘦身研讨',
    state: 'waiting',
    reason: 'salon_completed',
    revision: 2,
    segment: 1,
    remainingRuns: 2,
    activeRunCount: 0,
  });
  const detailSalonDone = makeCaseDetail(cSalonDone, { runs: [], posts: [] });
  const cDraining = makeCase({
    caseId: 'case-draining-1',
    template: 'review_loop',
    title: '收尾中委托',
    state: 'waiting',
    reason: 'stopped',
    revision: 4,
    segment: 2,
    remainingRuns: 1,
    activeRunCount: 1,
  });
  const detailDraining = makeCaseDetail(cDraining, {
    runs: [{ runId: 'run-stopping-1', status: 'stopping', memberId: 'author', adapter: 'agy-acp', purpose: 'implement', access: 'write', updatedAt: 1700000004000 }],
    posts: [],
  });

  const snapshot = makeSnapshot([], [cWaiting, cSalonDone, cDraining]);
  let stopCall = null;
  let sceneCall = null;
  const { app, toolCalls } = makeServerToolsApp({
    snapshot,
    detailByCase: {
      'case-wait-1': detailWaiting,
      'case-salon-done': detailSalonDone,
      'case-draining-1': detailDraining,
    },
    extra: {
      onStop: (req) => {
        stopCall = req.arguments;
        return errRes('STALE_CONTROL', 'revision expired');
      },
      onOpenScene: (req) => {
        sceneCall = req.arguments;
        return ok({ caseId: 'case-wait-1', scene: { kind: 'worktree', opened: true, label: 'C:\\wt\\stale', copyId: 'C:\\wt\\stale' } });
      },
    },
  });

  const cleanup = await mountBoard({ app, root, doc, win });
  await tick();

  const headerText = nodeText(root.findAll((n) => n.tagName === 'HEADER')[0]);
  assert.ok(headerText.includes('3 项待决策'), `顶栏应显示待决策计数，实际：${headerText}`);

  const caseCard = findCaseCard(root, 'case-wait-1');
  assert.ok(caseCard);
  const summaryText = nodeText(caseCard);
  assert.ok(summaryText.includes('待决策'));
  assert.ok(summaryText.includes('返工盲审'));
  assert.ok(summaryText.includes('额度 1'));
  assert.ok(summaryText.includes('r4 · s2'));
  assert.ok(summaryText.includes('V:#15'));
  assert.ok(summaryText.includes('Q:#16'));
  assert.equal(caseCard.findAll((n) => n.getAttribute('data-live-start') !== null).length, 0, 'waiting 绝不挂 live-start');
  assert.equal(caseCard.findAll((n) => n.getAttribute('data-action') === 'stop-case').length, 0, '无活跃 Run 的 waiting 卡片不应显示空转停止按钮');

  // 研讨自然收敛卡片：中文原因、时间标「收敛」、无「暂停原因」与无停止按钮
  const salonCard = findCaseCard(root, 'case-salon-done');
  assert.ok(salonCard);
  const salonSummary = nodeText(salonCard);
  assert.ok(salonSummary.includes('研讨已收敛，待确认结案'));
  assert.ok(salonSummary.includes('收敛'));
  assert.equal(salonSummary.includes('暂停原因'), false, '自然收敛不应硬拼暂停原因');
  assert.equal(salonSummary.includes('salon_completed'), false, '不应裸露英文枚举码');
  assert.equal(salonCard.findAll((n) => n.getAttribute('data-action') === 'stop-case').length, 0, '已收敛沙龙不应显示停止按钮');
  findTrigger(salonCard).click();
  await tick();
  const salonPanel = root.findAll((n) => n.getAttribute('data-case-detail') === 'case-salon-done')[0];
  assert.ok(nodeText(salonPanel).includes('阶段已收敛，等待主对话决策'));
  assert.ok(nodeText(salonPanel).includes('通知协调者'));
  assert.equal(salonPanel.findAll((n) => n.getAttribute('data-action') === 'stop-case').length, 0);

  // 展开委托详情（调用 overseer_board_detail({ caseId })）
  findTrigger(caseCard).click();
  await tick();

  const detailReq = toolCalls.find((c) => c.name === 'overseer_board_detail' && c.arguments?.caseId === 'case-wait-1');
  assert.deepEqual(detailReq.arguments, { caseId: 'case-wait-1' });

  const panel = root.findAll((n) => n.getAttribute('data-case-detail') === 'case-wait-1')[0];
  assert.ok(panel);
  const panelText = nodeText(panel);
  assert.ok(panelText.includes('current_v: #15 ｜ current_q: #16'));
  assert.ok(panelText.includes('暂停等待人工决策'));
  assert.ok(panelText.includes('是否确认继续执行后端动作？'), '应优先读取后端写入的 payload.action.question');
  assert.ok(panelText.includes('遗留未核实占用'));
  assert.ok(panelText.includes('run-lost-1'));
  assert.ok(panelText.includes('release'));
  assert.equal(panel.findAll((n) => n.tagName === 'INPUT' || n.tagName === 'TEXTAREA').length, 0, 'waiting 区零输入框');
  assert.equal(panel.findAll((n) => n.getAttribute('data-action') === 'stop-case').length, 0, '无活跃 Run 的 waiting 详情不应显示停止按钮');

  // 点击打开现场 -> overseer_open_scene({ caseId })
  const openBtn = panel.findAll((n) => n.getAttribute('data-action') === 'open-case-scene')[0];
  openBtn.click();
  await tick();
  assert.deepEqual(sceneCall, { caseId: 'case-wait-1' });

  // 仍有活跃子 Run（stopping）的 waiting 委托保留停止按钮 -> overseer_stop({ requestId, caseId, expectedRevision: 4 })，STALE_CONTROL 仅刷新不重发
  const drainingCard = findCaseCard(root, 'case-draining-1');
  assert.equal(drainingCard.findAll((n) => n.getAttribute('data-action') === 'stop-case').length, 1);
  findTrigger(drainingCard).click();
  await tick();
  const drainingPanel = root.findAll((n) => n.getAttribute('data-case-detail') === 'case-draining-1')[0];
  const stopBtn = drainingPanel.findAll((n) => n.getAttribute('data-action') === 'stop-case')[0];
  stopBtn.click();
  await tick(20);
  assert.equal(typeof stopCall?.requestId, 'string');
  assert.ok(stopCall.requestId.length > 0, 'stop 必须自动携带稳定唯一 requestId');
  assert.equal(stopCall.caseId, 'case-draining-1');
  assert.equal(stopCall.expectedRevision, 4);
  assert.equal(toolCalls.filter((c) => c.name === 'overseer_stop').length, 1, 'STALE_CONTROL 不自动重发');
  assert.ok(nodeText(root).includes('未自动重发停止指令'));

  cleanup();
});

test('3. single 模板自然折叠减轻负担，点击顶部「委托」按钮展示全部模板委托（含 single）', async () => {
  const { root, doc } = makeFakeDom();
  const win = makeResizableWin(1200);
  const singleRun = makeRun({ runId: 'r-single', caseId: 'c-single', title: '单发修复任务' });
  const singleCase = makeCase({
    caseId: 'c-single',
    template: 'single',
    state: 'closed',
    title: '单发修复任务',
    closedAt: 1700000005000,
  });
  const consultCase = makeCase({
    caseId: 'c-consult',
    template: 'consult',
    state: 'running',
    title: '方案征询',
  });
  const snapshot = makeSnapshot([singleRun], [singleCase, consultCase]);
  const { app } = makeServerToolsApp({ snapshot });
  const cleanup = await mountBoard({ app, root, doc, win });
  await tick();

  assert.ok(findRunCard(root, 'r-single'), '默认视图应展示单发 Run 卡片');
  assert.equal(findCaseCard(root, 'c-single'), undefined, '默认视图应自然折叠已由 Run 卡片承载的 single Case');
  assert.ok(findCaseCard(root, 'c-consult'), '默认视图应展示协作模板 Case');

  const caseFilterBtn = root.findAll((n) => n.tagName === 'BUTTON' && n.getAttribute('data-kind') === 'case')[0];
  assert.ok(caseFilterBtn);
  assert.equal(nodeText(caseFilterBtn).trim(), '委托');
  caseFilterBtn.click();
  await tick();

  assert.equal(findRunCard(root, 'r-single'), undefined, '「委托」视图下隐藏独立 Run 卡片');
  assert.ok(findCaseCard(root, 'c-single'), '「委托」视图下展示 single Case');
  assert.ok(findCaseCard(root, 'c-consult'), '「委托」视图下展示 consult Case');

  cleanup();
});

test('4. 未公开独立盲审严格屏蔽：Run 卡片不渲染 preview/reportPreview/报告按钮，Case posts 不渲染正文/预览', async () => {
  const { root, doc } = makeFakeDom();
  const win = makeResizableWin(1200);
  const SECRET_LEAK = 'TOP_SECRET_BLIND_REVIEW_FINDING_XYZ';
  const blindRun = makeRun({
    runId: 'r-blind',
    caseId: 'c-blind',
    title: '盲审席位 A',
    status: 'completed',
    blindPending: true,
    hidden: true,
    preview: SECRET_LEAK,
    activityText: '盲审进行中（齐卷广播前已屏蔽内容）',
    changedCount: 2,
    addedCount: 1,
    deletedCount: 0,
  });
  const blindRunDetail = {
    ...blindRun,
    reportPreview: SECRET_LEAK,
    reportTruncated: true,
    reportBytes: 1200,
    hasDiff: true,
    diffBytes: 300,
    result: { changed: ['secret.mjs'], added: [], deleted: [] },
    events: [],
    evidence: [],
    toolEvents: [],
    hidden: true,
    blindPending: true,
  };
  const blindCase = makeCase({
    caseId: 'c-blind',
    template: 'review_loop',
    blindReviewPending: true,
  });
  const blindCaseDetail = makeCaseDetail(blindCase, {
    posts: [
      {
        id: 21,
        segment: 1,
        kind: 'reply',
        fromMember: 'rev-a',
        refPostId: 20,
        sourceRunId: 'r-blind',
        hidden: true,
        blindPending: true,
        payload: { text: SECRET_LEAK, preview: SECRET_LEAK, reportPreview: SECRET_LEAK },
        createdAt: 1700000003000,
      },
    ],
  });

  const snapshot = makeSnapshot([blindRun], [blindCase]);
  const { app } = makeServerToolsApp({
    snapshot,
    detailByRun: { 'r-blind': blindRunDetail },
    detailByCase: { 'c-blind': blindCaseDetail },
  });
  const cleanup = await mountBoard({ app, root, doc, win });
  await tick();

  // Run 摘要零泄漏
  const runCard = findRunCard(root, 'r-blind');
  assert.ok(runCard);
  assert.equal(nodeText(runCard).includes(SECRET_LEAK), false, '盲审 Run 摘要严禁渲染 preview');
  assert.ok(nodeText(runCard).includes('盲审进行中'));
  assert.equal(nodeText(runCard).includes('改 2'), false, '盲审 Run 摘要严禁渲染文件计数');

  // 展开 Run 详情零泄漏
  findTrigger(runCard).click();
  await tick();
  const runPanel = root.findAll((n) => n.getAttribute('data-testid') === 'detail-drawer')[0];
  assert.equal(nodeText(runPanel).includes(SECRET_LEAK), false, '盲审 Run 详情严禁渲染 reportPreview');
  assert.equal(runPanel.findAll((n) => n.getAttribute('data-action') === 'load-report-chunk').length, 0);
  assert.equal(runPanel.findAll((n) => n.getAttribute('data-action') === 'copy-report').length, 0);
  assert.equal(runPanel.findAll((n) => n.getAttribute('data-action') === 'load-diff-chunk').length, 0);
  assert.ok(nodeText(runPanel).includes('独立盲审答卷尚未齐卷公开'));

  // 切换展开 Case 详情：posts 零泄漏且无查看 report.md 按钮
  findTrigger(findCaseCard(root, 'c-blind')).click();
  await tick();
  const casePanel = root.findAll((n) => n.getAttribute('data-case-detail') === 'c-blind')[0];
  assert.equal(nodeText(casePanel).includes(SECRET_LEAK), false, '盲审 Case 帖严禁渲染正文/预览');
  assert.equal(casePanel.findAll((n) => n.getAttribute('data-action') === 'toggle-post-report').length, 0);
  assert.ok(casePanel.findAll((n) => n.getAttribute('data-testid') === 'post-blind-masked').length === 1);

  cleanup();
});

test('5. Hermes 可用性诚实披露、stopEvidence 6 键与 requested/observed、扁平 v4 board_detail 归一化及 920px 双栏迁移', async () => {
  const { root, doc } = makeFakeDom();
  const win = makeResizableWin(1200);
  const hermesRun = makeRun({
    runId: 'r-hermes',
    adapter: 'hermes-acp',
    role: 'hermes',
    workerId: 'custom-hermes',
    title: 'Hermes 协作分析',
    status: 'unknown',
    reason: 'executable_not_found',
    execution: {
      workerId: 'custom-hermes',
      label: 'Hermes 专家',
      adapter: 'hermes-acp',
      memoryScope: 'case',
      requested: { model: 'h-model', effort: 'high' },
      observed: { model: null, effort: null },
    },
    result: {
      stopEvidence: {
        protocolStop: false,
        forced: true,
        killExit: 0,
        exitSeen: true,
        closeSeen: false,
        residualRisk: true,
      },
    },
  });
  const flatDetail = {
    ...hermesRun,
    id: hermesRun.runId,
    projectId: 'agy-overseer',
    projectRoot: 'W:\\demo',
    caseState: 'waiting',
    workspace: null,
  };
  const snapshot = makeSnapshot([hermesRun], [], {
    workers: [
      { id: 'worker', adapter: 'agy-acp', enabled: true },
      { id: 'custom-hermes', adapter: 'hermes-acp', enabled: true, available: false, memoryScope: 'case' },
    ],
    workerWarnings: ['custom-preset-warn'],
  });

  const { app } = makeServerToolsApp({
    snapshot,
    detailByRun: { 'r-hermes': flatDetail },
  });
  const cleanup = await mountBoard({ app, root, doc, win });
  await tick();

  const hermesNotices = root.findAll((n) => n.getAttribute('data-testid') === 'hermes-worker-notice');
  assert.equal(hermesNotices.length, 1);
  assert.ok(nodeText(hermesNotices[0]).includes('未检测到 Hermes CLI'));
  assert.equal(nodeText(hermesNotices[0]).includes('实机联通待装机验证'), false, '看板不应保留过时的 Hermes 待装机验证文案');
  assert.ok(root.findAll((n) => n.getAttribute('data-testid') === 'worker-warnings').length === 1);
  assert.ok(root.findAll((n) => n.tagName === 'BUTTON' && n.getAttribute('data-adapter') === 'hermes-acp').length === 1);

  const card = findRunCard(root, 'r-hermes');
  assert.ok(card.findAll((n) => n.getAttribute('data-testid') === 'run-hermes-unavailable').length === 1);

  findTrigger(card).click();
  await tick();
  const splitPane = root.findAll((n) => n.getAttribute('data-testid') === 'split-detail-pane')[0];
  const panel = splitPane.findAll((n) => n.getAttribute('data-testid') === 'detail-drawer')[0];
  assert.ok(panel, '920px+ 应将详情挂入右栏');
  const text = nodeText(panel);
  assert.ok(text.includes('未观察到'));
  assert.ok(text.includes('memoryScope=case'));
  assert.ok(text.includes('executable_not_found'));
  assert.ok(text.includes('protocolStop=false'));
  assert.ok(text.includes('residualRisk=true'));

  // 缩窄至 <920px 时同一 panelEl 迁移回卡内
  win.resizeTo(700);
  await tick();
  assert.equal(splitPane.childNodes.length, 0);
  assert.ok(card.contains(panel));

  cleanup();
  assert.equal(win.listenerCount('resize'), 0);
});

test('6. Case 时间原语、告警文案映射、Safe Markdown 与 workspaces[] 排序/bootstrapOnly 静态只读降级', async () => {
  assert.equal(CASE_STATUS_META.running.label, '进行中');
  assert.equal(CASE_STATUS_META.waiting.label, '待决策');
  assert.equal(CASE_STATUS_META.closed.label, '已结案');
  assert.equal(CASE_TEMPLATE_META.review_loop.label, '返工盲审');
  assert.ok(WARNING_LABELS.hermes_not_installed);
  assert.ok(WARNING_LABELS.blind_review_pending);
  assert.ok(WARNING_LABELS.handle_lost);
  assert.ok(WARNING_LABELS.active_case_overlap);

  assert.equal(formatDurationReadable(1000, 46000), '45秒');
  assert.equal(formatDurationReadable(1000, 66000), '1分05秒');
  assert.ok(formatFullTimestamp(1700000000000));
  assert.ok(formatTimestampSmart(1700000000000, 1700000001000));

  const waitTime = formatSummaryTime(
    { createdAt: 1000, updatedAt: 6000, state: 'waiting' },
    { kind: 'case', isLive: false, nowMs: 999999 },
  );
  assert.equal(waitTime.liveStart, null);
  assert.equal(waitTime.timePrefix, '暂停');

  const closedTime = formatSummaryTime(
    { createdAt: 1000, updatedAt: 4000, closedAt: 8000, state: 'closed' },
    { kind: 'case', isLive: false, nowMs: 999999 },
  );
  assert.equal(closedTime.timePrefix, '结案');

  const { doc, root } = makeFakeDom();
  const slot = createSummaryTimeSlot(doc, waitTime);
  assert.ok(nodeText(slot).includes('暂停'));
  const md = renderMarkdownDocument(doc, '[bad](javascript:alert(1)) **ok**');
  assert.equal(md.findAll((n) => n.tagName === 'A').length, 0);
  const pv = renderPreviewMarkdown(doc, '### 标题 [file.mjs](file:///C:/a/file.mjs)');
  assert.ok(nodeText(pv).includes('file.mjs'));

  assert.equal(resolveRunRoleLabel({ adapter: 'hermes-acp' }), 'Hermes');
  assert.equal(resolveRunModelAndEffort({ adapter: 'hermes-acp', model: null, effort: null }).modelLabel, 'Hermes');

  // 静态只读 bootstrapOnly
  const state = createBoardState();
  applySnapshotToState(state, { instanceId: 'i1', runs: [], cases: [] }, 1, { isFullReplace: true });
  assert.ok(snapshotSignature(state.snapshot));

  const staticApp = {
    async connect() {},
    getHostCapabilities() { return {}; },
    getHostContext() { return {}; },
    async callServerTool() { throw new Error('no server tools'); },
  };
  const win = makeResizableWin(800);
  const cleanup = await mountBoard({ app: staticApp, root, doc, win });
  await tick();
  assert.ok(nodeText(root).includes('静态只读'));
  cleanup();
});

test('7. 筛选切换失败自动回退原筛选与 Case/Run 切换互斥及 NOT_FOUND 驱逐', async () => {
  const { root, doc } = makeFakeDom();
  const win = makeResizableWin(1200);
  const r1 = makeRun({ runId: 'r-1', status: 'running', canStop: true });
  const c1 = makeCase({ caseId: 'c-1', template: 'salon', state: 'running' });
  const snapshot = makeSnapshot([r1], [c1]);
  let listCount = 0;

  const { app } = makeServerToolsApp({
    snapshot,
    extra: {
      onList: () => {
        listCount += 1;
        if (listCount === 2) return errRes('SIDECAR_OFFLINE', 'offline');
        return ok(snapshot);
      },
      onDetail: (req) => {
        if (req.arguments.caseId === 'c-1') return errRes('NOT_FOUND', 'missing case');
        return ok({ ...r1, binding: {}, events: [], evidence: [], toolEvents: [] });
      },
    },
  });

  const cleanup = await mountBoard({ app, root, doc, win });
  await tick();

  // 切到「委托」失败 -> 回退至非 caseOnly
  const caseBtn = root.findAll((n) => n.tagName === 'BUTTON' && n.getAttribute('data-kind') === 'case')[0];
  caseBtn.click();
  await tick(20);
  assert.ok(nodeText(root).includes('切换筛选失败'));
  assert.ok(findRunCard(root, 'r-1'), '失败回退后应保留原 Run 列表');

  // 展开 c-1 遇到 NOT_FOUND -> 自动驱逐
  findTrigger(findCaseCard(root, 'c-1')).click();
  await tick(20);
  assert.equal(findCaseCard(root, 'c-1'), undefined);
  assert.ok(nodeText(root).includes('NOT_FOUND'));

  cleanup();
});

test('8. P2-2 与 P2-3：已公开 Run 报告预览/全文读取按钮与 offset=0、caseOnly 独立 casesNextCursor 翻页及 ask_human 兼容', async () => {
  const { root, doc } = makeFakeDom();
  const win = makeResizableWin(1200);
  const pubRun = makeRun({
    runId: 'r-pub-1',
    status: 'completed',
    canStop: false,
    canOpenScene: true,
    hasReport: true,
    reportPreview: '已公开报告预览片段…',
    reportTruncated: true,
    reportBytes: 1200,
    updatedAt: 1700000010000,
  });
  const cNew = makeCase({ caseId: 'c-new', template: 'consult', state: 'closed', title: '较新委托', updatedAt: 1700000020000 });
  const cOld = makeCase({ caseId: 'c-old', template: 'salon', state: 'closed', title: '较早委托', updatedAt: 1700000010000 });
  const page1Snap = {
    ...makeSnapshot([pubRun], [cNew]),
    nextCursor: 'run-cur-2',
    casesNextCursor: 'case-cur-2',
  };
  const page2CaseSnap = {
    ...makeSnapshot([pubRun], [cOld]),
    nextCursor: 'run-cur-2',
    casesNextCursor: null,
  };
  const listArgsSeen = [];
  const detailArgsSeen = [];

  const { app } = makeServerToolsApp({
    snapshot: page1Snap,
    extra: {
      onList: (req) => {
        listArgsSeen.push(req.arguments);
        if (req.arguments.casesCursor === 'case-cur-2') {
          return ok(page2CaseSnap);
        }
        return ok(page1Snap);
      },
      onDetail: (req) => {
        detailArgsSeen.push(req.arguments);
        if (req.arguments.artifactKind === 'report') {
          return ok({
            kind: 'report',
            runId: 'r-pub-1',
            offset: req.arguments.offset,
            nextOffset: null,
            totalBytes: 24,
            hasMore: false,
            content: '完整报告原文内容',
          });
        }
        return ok({
          ...pubRun,
          binding: { threadId: 'thr-pub' },
          hasReport: true,
          reportPreview: '已公开报告预览片段…',
          reportTruncated: true,
          reportBytes: 24,
        });
      },
    },
  });

  const cleanup = await mountBoard({ app, root, doc, win });
  await tick();

  // 展开已公开 Run 并点击加载更多正文，确认首次从 offset=0 拉取
  findTrigger(findRunCard(root, 'r-pub-1')).click();
  await tick();
  const runPanel = root.findAll((n) => n.getAttribute('data-testid') === 'detail-drawer')[0];
  assert.ok(nodeText(runPanel).includes('已公开报告预览片段…'));
  const loadReportBtn = runPanel.findAll((n) => n.getAttribute('data-action') === 'load-report-chunk')[0];
  assert.ok(loadReportBtn, '已公开且截断的 Run 必须显示加载正文按钮');
  loadReportBtn.click();
  await tick();
  assert.deepEqual(detailArgsSeen.at(-1), { runId: 'r-pub-1', artifactKind: 'report', offset: 0, limit: 32768 });
  assert.ok(nodeText(runPanel).includes('完整报告原文内容'));

  // 切换到「委托」（caseOnly）模式，应基于 casesNextCursor 显示「加载更多委托记录」并独立翻页
  const caseBtn = root.findAll((n) => n.tagName === 'BUTTON' && n.getAttribute('data-kind') === 'case')[0];
  caseBtn.click();
  await tick();
  const loadMoreBtn = root.findAll((n) => n.getAttribute('data-action') === 'load-more')[0];
  assert.ok(loadMoreBtn, 'caseOnly 模式在 casesNextCursor 非空时必须展示加载更多按钮');
  assert.ok(nodeText(loadMoreBtn).includes('委托'));
  loadMoreBtn.click();
  await tick();
  const lastListArg = listArgsSeen.at(-1);
  assert.equal(lastListArg.casesCursor, 'case-cur-2');
  assert.equal(lastListArg.cursor, undefined, 'caseOnly 翻页不应携带 Run cursor');
  assert.ok(findCaseCard(root, 'c-new'), '翻页后保留首页委托');
  assert.ok(findCaseCard(root, 'c-old'), '翻页后追加较早委托');
  assert.equal(root.findAll((n) => n.getAttribute('data-action') === 'load-more').length, 0, 'casesNextCursor 为空后隐藏按钮');

  cleanup();
});

test('9. 回归 Batch B #5：case-card 准确展示 member.inlinePeer 三态、inlinePeerActive 与 end_turn/盲审/canAsk=[] 门禁', async () => {
  const { root, doc } = makeFakeDom();
  const win = makeResizableWin(1200);
  const cInline = makeCase({
    caseId: 'case-inline-ui',
    template: 'consult',
    state: 'running',
    config: { peerMode: 'inline' },
    members: [
      { id: 'disabled-m', alias: '显式禁用', role: 'advisor', workerId: 'worker', adapter: 'agy-acp', purpose: 'research', access: 'read', inlinePeer: false, canAsk: ['active-on'] },
      { id: 'req-no-run', alias: '待启动请求', role: 'advisor', workerId: 'worker', adapter: 'agy-acp', purpose: 'research', access: 'read', inlinePeer: true, canAsk: ['active-on'] },
      { id: 'inherit-no-run', alias: '默认未运行', role: 'advisor', workerId: 'worker', adapter: 'agy-acp', purpose: 'research', access: 'read', inlinePeer: null, canAsk: ['active-on'] },
      { id: 'active-on', alias: '最近已开启', role: 'advisor', workerId: 'worker', adapter: 'agy-acp', purpose: 'research', access: 'read', inlinePeer: null, canAsk: ['active-off'] },
      { id: 'active-off', alias: '最近已关闭', role: 'advisor', workerId: 'gpt-expert', adapter: 'codex-gpt', purpose: 'research', access: 'read', inlinePeer: null, canAsk: ['active-on'] },
      { id: 'active-override-off', alias: '快照开实测关', role: 'advisor', workerId: 'worker', adapter: 'agy-acp', purpose: 'research', access: 'read', inlinePeer: true, canAsk: ['active-on'] },
      { id: 'precheck-blocked', alias: '预检失败未启动', role: 'advisor', workerId: 'worker', adapter: 'agy-acp', purpose: 'research', access: 'read', inlinePeer: null, canAsk: ['active-on'] },
      { id: 'no-can-ask', alias: '空权限名单', role: 'advisor', workerId: 'worker', adapter: 'agy-acp', purpose: 'research', access: 'read', inlinePeer: true, canAsk: [] },
    ],
  });
  const detailInline = makeCaseDetail(cInline, {
    runs: [
      { runId: 'r-dis', memberId: 'disabled-m', status: 'completed', updatedAt: 1000, execution: { inlinePeer: true, inlinePeerActive: true } },
      { runId: 'r-on-old', memberId: 'active-on', status: 'completed', updatedAt: 1000, execution: { inlinePeer: false, inlinePeerActive: false } },
      { runId: 'r-on-new', memberId: 'active-on', status: 'completed', updatedAt: 2000, execution: { inlinePeer: true, inlinePeerActive: true } },
      { runId: 'r-off', memberId: 'active-off', status: 'completed', updatedAt: 1500, execution: { inlinePeer: false } },
      { runId: 'r-ovr', memberId: 'active-override-off', status: 'completed', updatedAt: 2500, execution: { inlinePeer: true, inlinePeerActive: false } },
      { runId: 'r-preblock', memberId: 'precheck-blocked', status: 'blocked', updatedAt: 2500, execution: { inlinePeer: true } },
      { runId: 'r-noask', memberId: 'no-can-ask', status: 'completed', updatedAt: 2500, execution: { inlinePeer: true } },
    ],
  });

  // end_turn 场景：即使预设 execution.inlinePeer=true 且 canAsk 非空，也绝不误报开启
  const cEndTurn = makeCase({
    caseId: 'case-endturn-ui',
    template: 'consult',
    state: 'running',
    config: { peerMode: 'end_turn' },
    members: [
      { id: 'et-m', alias: '回末模式席', role: 'advisor', workerId: 'worker', adapter: 'agy-acp', purpose: 'research', access: 'read', inlinePeer: true, canAsk: ['et-peer'] },
      { id: 'et-peer', alias: '同伴席', role: 'advisor', workerId: 'worker', adapter: 'agy-acp', purpose: 'research', access: 'read', inlinePeer: null, canAsk: [] },
    ],
  });
  const detailEndTurn = makeCaseDetail(cEndTurn, {
    runs: [
      { runId: 'r-et', memberId: 'et-m', status: 'completed', updatedAt: 1000, execution: { inlinePeer: true } },
    ],
  });

  // 盲审中且历史 Run 无 inlinePeerActive 场景：绝不误报开启
  const cBlind = makeCase({
    caseId: 'case-blind-inline-ui',
    template: 'review_loop',
    state: 'running',
    blindReviewPending: true,
    config: { peerMode: 'inline' },
    members: [
      { id: 'br-m', alias: '盲审席', role: 'reviewer', workerId: 'worker', adapter: 'agy-acp', purpose: 'review', access: 'read', inlinePeer: true, canAsk: ['br-other'] },
      { id: 'br-other', alias: '另一席', role: 'reviewer', workerId: 'worker', adapter: 'agy-acp', purpose: 'review', access: 'read', inlinePeer: null, canAsk: [] },
    ],
  });
  const detailBlind = makeCaseDetail(cBlind, {
    runs: [
      { runId: 'r-br', memberId: 'br-m', status: 'running', updatedAt: 1000, execution: { inlinePeer: true } },
    ],
  });

  const { app } = makeServerToolsApp({
    snapshot: makeSnapshot([], [cInline, cEndTurn, cBlind]),
    detailByCase: {
      'case-inline-ui': detailInline,
      'case-endturn-ui': detailEndTurn,
      'case-blind-inline-ui': detailBlind,
    },
  });
  const cleanup = await mountBoard({ app, root, doc, win });
  await tick();

  findTrigger(findCaseCard(root, 'case-inline-ui')).click();
  await tick();
  const membersSec = root.findAll((n) => n.getAttribute('data-testid') === 'case-members')[0];
  assert.ok(membersSec);
  const chips = membersSec.findAll((n) => n.className.includes('ov-case-member-chip'));
  assert.equal(chips.length, 8);
  assert.ok(nodeText(chips[0]).includes('轮内直连: 已禁用'), '成员 inlinePeer=false 应优先显示已禁用');
  assert.ok(nodeText(chips[1]).includes('轮内直连: 请求开启'), '无运行记录且 inlinePeer=true 不应误报开启');
  assert.equal(nodeText(chips[2]).includes('轮内直连'), false, '无运行记录且 inlinePeer=null 不应误报');
  assert.ok(nodeText(chips[3]).includes('轮内直连: 开启'), '应选取 updatedAt 最新的 Run 且 inlinePeerActive=true 展示开启');
  assert.ok(nodeText(chips[4]).includes('轮内直连: 关闭'), '最新 Run execution.inlinePeer=false 应展示关闭');
  assert.ok(nodeText(chips[5]).includes('轮内直连: 关闭'), 'inlinePeerActive=false 应优先于预设 inlinePeer=true 显示关闭');
  assert.ok(nodeText(chips[6]).includes('轮内直连: 请求开启'), '缺少 inlinePeerActive（如预检失败）时仅显示请求开启，不误报开启');
  assert.equal(nodeText(chips[6]).includes('轮内直连: 开启'), false, '缺少 inlinePeerActive 时绝不得误报已开启');
  assert.equal(nodeText(chips[7]).includes('轮内直连: 开启'), false, 'canAsk=[] 绝不得误报开启');

  findTrigger(findCaseCard(root, 'case-endturn-ui')).click();
  await tick();
  const etPanel = root.findAll((n) => n.getAttribute('data-case-detail') === 'case-endturn-ui')[0];
  const etSec = etPanel.findAll((n) => n.getAttribute('data-testid') === 'case-members')[0];
  assert.ok(etSec);
  const etText = nodeText(etSec);
  assert.equal(etText.includes('轮内直连: 开启'), false, 'peerMode=end_turn 绝不得误报开启');
  assert.ok(etText.includes('轮内直连: 关闭'), 'peerMode=end_turn 应显示关闭');

  findTrigger(findCaseCard(root, 'case-blind-inline-ui')).click();
  await tick();
  const brPanel = root.findAll((n) => n.getAttribute('data-case-detail') === 'case-blind-inline-ui')[0];
  const brSec = brPanel.findAll((n) => n.getAttribute('data-testid') === 'case-members')[0];
  assert.ok(brSec);
  const brText = nodeText(brSec);
  assert.equal(brText.includes('轮内直连: 开启'), false, '盲审期间（无 inlinePeerActive）绝不得误报开启');
  assert.ok(brText.includes('轮内直连: 盲审期间关闭'), '盲审期间无 inlinePeerActive 时应显示盲审期间关闭');

  cleanup();
});

test('10. 回归 N1：gpt-expert 改绑 hermes-acp 且缺 Hermes 时不误报未检测到 Codex', async () => {
  const { root: rootRebound, doc: docRebound } = makeFakeDom();
  const winRebound = makeResizableWin(1200);
  const { app: appRebound } = makeServerToolsApp({
    snapshot: makeSnapshot([], [], {
      workers: [
        { id: 'worker', adapter: 'agy-acp', enabled: true },
        { id: 'gpt-expert', adapter: 'hermes-acp', enabled: true, available: false, memoryScope: 'case' },
      ],
    }),
  });
  const cleanupRebound = await mountBoard({ app: appRebound, root: rootRebound, doc: docRebound, win: winRebound });
  await tick();
  assert.equal(
    rootRebound.findAll((n) => n.getAttribute('data-testid') === 'gpt-worker-notice').length,
    0,
    'gpt-expert 已改绑 hermes-acp 时不得误报未检测到 Codex',
  );
  assert.equal(
    rootRebound.findAll((n) => n.getAttribute('data-testid') === 'hermes-worker-notice').length,
    1,
    '应正常展示 Hermes 不可用提示',
  );
  cleanupRebound();

  const { root: rootCodex, doc: docCodex } = makeFakeDom();
  const winCodex = makeResizableWin(1200);
  const { app: appCodex } = makeServerToolsApp({
    snapshot: makeSnapshot([], [], {
      workers: [
        { id: 'worker', adapter: 'agy-acp', enabled: true },
        { id: 'gpt-expert', adapter: 'codex-gpt', enabled: true, available: false },
      ],
    }),
  });
  const cleanupCodex = await mountBoard({ app: appCodex, root: rootCodex, doc: docCodex, win: winCodex });
  await tick();
  assert.equal(
    rootCodex.findAll((n) => n.getAttribute('data-testid') === 'gpt-worker-notice').length,
    1,
    'gpt-expert 仍绑定 codex-gpt 且不可用时应正常提示未检测到 Codex',
  );
  cleanupCodex();
});
