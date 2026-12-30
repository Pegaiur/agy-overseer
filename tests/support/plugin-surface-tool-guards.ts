// tests/support/plugin-surface-tool-guards.ts — 规范工具 Schema 描述完整性、4 路 submit_wait 语义与非阻塞字节观测辅助（零 test 导入）

import {
  CANONICAL_TOOL_NAMES,
  type CanonicalToolDefinition,
} from '@ovsr/protocol/tools';
import type { SurfaceViolation } from './plugin-surface-doc-guards.ts';

export type SubmitWaitBranchKind =
  | 'dispatch_create'
  | 'dispatch_continue'
  | 'case_open'
  | 'case_step';

export interface ToolSchemaMetrics {
  readonly totalCompactBytes: number;
  readonly totalPrettyBytes: number;
  readonly submitWaitPrettyBytes: number;
  readonly perToolCompactBytes: readonly { readonly name: string; readonly bytes: number }[];
}

export function measureToolSchemaMetrics(
  defs: readonly CanonicalToolDefinition[],
): ToolSchemaMetrics {
  const totalCompactBytes = Buffer.byteLength(JSON.stringify({ tools: defs }), 'utf8');
  const totalPrettyBytes = Buffer.byteLength(JSON.stringify({ tools: defs }, null, 2), 'utf8');
  const submitWait = defs.find((d) => d.name === 'overseer_submit_wait');
  const submitWaitPrettyBytes = submitWait
    ? Buffer.byteLength(JSON.stringify(submitWait, null, 2), 'utf8')
    : 0;
  const perToolCompactBytes = defs.map((def) => ({
    name: def.name,
    bytes: Buffer.byteLength(JSON.stringify(def), 'utf8'),
  }));
  return {
    totalCompactBytes,
    totalPrettyBytes,
    submitWaitPrettyBytes,
    perToolCompactBytes,
  };
}

export function readPropDescription(
  props: Readonly<Record<string, unknown>> | undefined,
  key: string,
): string | null {
  const prop = props?.[key];
  if (!prop || typeof prop !== 'object' || Array.isArray(prop)) return null;
  const desc = (prop as Record<string, unknown>)['description'];
  if (typeof desc !== 'string' || desc.trim().length === 0) return null;
  return desc.trim();
}

export function classifySubmitWaitBranch(
  branch: Readonly<Record<string, unknown>>,
): SubmitWaitBranchKind {
  const props = branch['properties'] as Readonly<Record<string, unknown>> | undefined;
  const req = (branch['required'] as readonly string[] | undefined) ?? [];
  const actionConst = (props?.['action'] as Record<string, unknown> | undefined)?.['const'];
  if (actionConst === 'open') return 'case_open';
  if (actionConst === 'step') return 'case_step';
  if (props && 'workerId' in props) return 'dispatch_continue';
  if (req.includes('workerId')) return 'dispatch_continue';
  return 'dispatch_create';
}

function sameStringSet(actual: readonly string[], expected: readonly string[]): boolean {
  if (actual.length !== expected.length) return false;
  const a = new Set(actual);
  if (a.size !== expected.length) return false;
  return expected.every((item) => a.has(item));
}

function collectForbiddenSchemaRefPaths(
  node: unknown,
  pathLabel: string,
  out: string[],
): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      collectForbiddenSchemaRefPaths(node[i], `${pathLabel}[${i}]`, out);
    }
    return;
  }
  const obj = node as Record<string, unknown>;
  for (const [k, v] of Object.entries(obj)) {
    if (k === '$defs' || k === '$ref') {
      out.push(`${pathLabel}.${k}`);
    }
    collectForbiddenSchemaRefPaths(v, `${pathLabel}.${k}`, out);
  }
}

function hasSelectorPairMutex(
  branch: Readonly<Record<string, unknown>>,
  pair: readonly [string, string],
): boolean {
  const notNode = branch['not'] as Record<string, unknown> | undefined;
  const anyOf = notNode?.['anyOf'];
  if (!Array.isArray(anyOf)) return false;
  return anyOf.some((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const req = (entry as Record<string, unknown>)['required'];
    if (!Array.isArray(req) || req.length !== 2) return false;
    return req.includes(pair[0]) && req.includes(pair[1]);
  });
}

export function validateCanonicalToolDescriptions(
  defs: readonly CanonicalToolDefinition[],
): SurfaceViolation[] {
  const violations: SurfaceViolation[] = [];
  const byName = new Map(defs.map((d) => [d.name, d]));

  if (defs.length !== CANONICAL_TOOL_NAMES.length) {
    violations.push({
      rule: 'tool-count',
      detail: `规范工具数量应为 ${CANONICAL_TOOL_NAMES.length}，实际为 ${defs.length}`,
    });
  }

  for (const def of defs) {
    if (typeof def.description !== 'string' || def.description.trim().length === 0) {
      violations.push({ rule: 'tool-description', detail: `工具 ${def.name} 缺少 description` });
    }
    const refPaths: string[] = [];
    collectForbiddenSchemaRefPaths(def.inputSchema, def.name, refPaths);
    for (const refPath of refPaths) {
      violations.push({
        rule: 'forbidden-schema-ref',
        detail: `工具 Schema 严禁使用 $defs / $ref：${refPath}`,
      });
    }
  }

  const dispatchDef = byName.get('overseer_dispatch');
  const caseDef = byName.get('overseer_case');
  const submitWaitDef = byName.get('overseer_submit_wait');
  const queryDef = byName.get('overseer_query');
  const stopDef = byName.get('overseer_stop');

  const compareNestedDescriptions = (
    ownerPath: string,
    actualNode: unknown,
    baselineNode: unknown,
    baselinePath: string,
  ): void => {
    if (!baselineNode || typeof baselineNode !== 'object' || Array.isArray(baselineNode)) return;
    const baseObj = baselineNode as Record<string, unknown>;
    const actObj =
      actualNode && typeof actualNode === 'object' && !Array.isArray(actualNode)
        ? (actualNode as Record<string, unknown>)
        : undefined;

    const baseDesc = typeof baseObj['description'] === 'string' ? baseObj['description'].trim() : '';
    if (baseDesc.length > 0) {
      const actDesc = typeof actObj?.['description'] === 'string' ? actObj['description'].trim() : '';
      if (actDesc.length === 0) {
        violations.push({
          rule: 'missing-field-description',
          detail: `${ownerPath} 缺少非空 description`,
        });
      } else if (actDesc !== baseDesc) {
        violations.push({
          rule: 'description-drift',
          detail: `${ownerPath} 与 ${baselinePath} 描述漂移`,
        });
      }
    }

    const baseProps = baseObj['properties'];
    if (baseProps && typeof baseProps === 'object' && !Array.isArray(baseProps)) {
      const actProps =
        actObj?.['properties'] && typeof actObj['properties'] === 'object' && !Array.isArray(actObj['properties'])
          ? (actObj['properties'] as Record<string, unknown>)
          : undefined;
      for (const [k, v] of Object.entries(baseProps as Record<string, unknown>)) {
        compareNestedDescriptions(`${ownerPath}.${k}`, actProps?.[k], v, `${baselinePath}.${k}`);
      }
    }

    if (baseObj['items'] && typeof baseObj['items'] === 'object') {
      if (Array.isArray(baseObj['items'])) {
        const actItems = Array.isArray(actObj?.['items']) ? actObj['items'] : [];
        for (let i = 0; i < baseObj['items'].length; i += 1) {
          compareNestedDescriptions(`${ownerPath}[${i}]`, actItems[i], baseObj['items'][i], `${baselinePath}[${i}]`);
        }
      } else {
        compareNestedDescriptions(`${ownerPath}[]`, actObj?.['items'], baseObj['items'], `${baselinePath}[]`);
      }
    }

    for (const combinator of ['anyOf', 'oneOf'] as const) {
      const baseList = baseObj[combinator];
      if (!Array.isArray(baseList)) continue;
      const actList = Array.isArray(actObj?.[combinator]) ? actObj[combinator] : [];
      for (let i = 0; i < baseList.length; i += 1) {
        compareNestedDescriptions(
          `${ownerPath}.${combinator}[${i}]`,
          actList[i],
          baseList[i],
          `${baselinePath}.${combinator}[${i}]`,
        );
      }
    }
  };

  const requireFieldDesc = (
    ownerLabel: string,
    props: Readonly<Record<string, unknown>> | undefined,
    key: string,
    baselineProps?: Readonly<Record<string, unknown>>,
    baselineLabel?: string,
  ): void => {
    const desc = readPropDescription(props, key);
    if (!desc) {
      violations.push({
        rule: 'missing-field-description',
        detail: `${ownerLabel}.${key} 缺少非空 description`,
      });
      return;
    }
    if (baselineProps) {
      compareNestedDescriptions(
        `${ownerLabel}.${key}`,
        props?.[key],
        baselineProps[key],
        `${baselineLabel ?? '基准'}.${key}`,
      );
    }
  };

  // 1. overseer_dispatch 4 个 V6 oneOf 分支（create / continue / retire / release）
  const dispatchBranches = (dispatchDef?.inputSchema.oneOf ?? []) as readonly Readonly<Record<string, unknown>>[];
  if (dispatchBranches.length !== 4) {
    violations.push({
      rule: 'dispatch-branches',
      detail: `overseer_dispatch 应有 4 个 oneOf 分支，实际为 ${dispatchBranches.length}`,
    });
  }
  const dispatchBranchMap = new Map<string, Readonly<Record<string, unknown>>>();
  for (const b of dispatchBranches) {
    const props = b['properties'] as Readonly<Record<string, unknown>> | undefined;
    const req = (b['required'] as readonly string[] | undefined) ?? [];
    const actionConst = (props?.['action'] as Record<string, unknown> | undefined)?.['const'];
    if (actionConst === 'retire' || actionConst === 'release') {
      dispatchBranchMap.set(actionConst, props ?? {});
    } else if (req.includes('workerId')) {
      dispatchBranchMap.set('continue', props ?? {});
    } else {
      dispatchBranchMap.set('create', props ?? {});
    }
  }
  for (const kind of ['create', 'continue', 'retire', 'release'] as const) {
    if (!dispatchBranchMap.has(kind)) {
      violations.push({
        rule: 'dispatch-branches',
        detail: `overseer_dispatch 缺少分支 ${kind}`,
      });
    }
  }

  const dispatchCreateProps = dispatchBranchMap.get('create');
  const dispatchContinueProps = dispatchBranchMap.get('continue');
  const dispatchSelectorFields = ['projectPath', 'cwd', 'projectId'] as const;
  const sharedRunFields = [
    'brief',
    'entryPaths',
    'imagePaths',
    'sourceRunId',
    'sourceMode',
    'sources',
    'workspace',
  ] as const;

  for (const key of [...dispatchSelectorFields, ...sharedRunFields, 'profile', 'adapter', 'purpose', 'keep', 'mode', 'sessionId'] as const) {
    requireFieldDesc('overseer_dispatch(create)', dispatchCreateProps, key);
  }
  const dispatchKeepDesc = readPropDescription(dispatchCreateProps, 'keep') ?? '';
  if (!dispatchKeepDesc.includes('本会话') || !dispatchKeepDesc.includes('access:"read"')) {
    violations.push({
      rule: 'same-session-reuse-hint',
      detail: 'overseer_dispatch(create).keep 描述必须限定复用本会话同仓只读空闲 access:"read" 实例',
    });
  }
  const submitWaitToolDesc = submitWaitDef?.description ?? '';
  if (!submitWaitToolDesc.includes('本会话') || !submitWaitToolDesc.includes('access:"read"')) {
    violations.push({
      rule: 'same-session-reuse-hint',
      detail: 'overseer_submit_wait 工具描述必须限定复用本会话同仓只读空闲 access:"read" 实例',
    });
  }
  const dispatchPurposeDesc = readPropDescription(dispatchCreateProps, 'purpose') ?? '';
  if (
    dispatchPurposeDesc.includes('省略 purpose 默认只读') ||
    !dispatchPurposeDesc.includes('profile:"worker"') ||
    !dispatchPurposeDesc.includes('默认可写') ||
    !dispatchPurposeDesc.includes('research')
  ) {
    violations.push({
      rule: 'dispatch-purpose-default-write',
      detail: 'overseer_dispatch(create).purpose 必须明示 profile:"worker" 省略 purpose 默认可写且查代码必传 research',
    });
  }
  const sourcesDesc = readPropDescription(dispatchCreateProps, 'sources') ?? '';
  if (!sourcesDesc.includes('首次受理') || !sourcesDesc.includes('冻结') || !sourcesDesc.includes('verify_loop')) {
    violations.push({
      rule: 'sources-handoff-semantics',
      detail: 'sources 描述必须保留首次受理即冻结与 verify_loop 仅生产席消费语义',
    });
  }
  const sourcesItemProps = ((dispatchCreateProps?.['sources'] as Record<string, unknown> | undefined)?.['items'] as Record<string, unknown> | undefined)?.['properties'] as Readonly<Record<string, unknown>> | undefined;
  const sourcesModeDesc = readPropDescription(sourcesItemProps, 'mode') ?? '';
  if (!sourcesModeDesc.includes('完整') || !sourcesModeDesc.includes('worktree')) {
    violations.push({
      rule: 'sources-handoff-semantics',
      detail: 'sources[].mode 描述必须区分 default 完整归档报告与 changes worktree 冻结变更',
    });
  }
  const sourceRunIdDesc = readPropDescription(dispatchCreateProps, 'sourceRunId') ?? '';
  const sourceModeDesc = readPropDescription(dispatchCreateProps, 'sourceMode') ?? '';
  if (!sourceRunIdDesc.includes('worktree') || !sourceModeDesc.includes('截断') || !sourceModeDesc.includes('worktree')) {
    violations.push({
      rule: 'sources-handoff-semantics',
      detail: 'sourceRunId/sourceMode 描述必须保留摘录截断与 changes worktree 冻结变更边界',
    });
  }
  const imagePathsDesc = readPropDescription(dispatchCreateProps, 'imagePaths') ?? '';
  if (!imagePathsDesc.includes('参与席') || !imagePathsDesc.includes('advisor') || !imagePathsDesc.includes('[未附图片附件说明]')) {
    violations.push({
      rule: 'image-delivery-semantics',
      detail: 'imagePaths 描述必须限定主流程参与席准入（仅待命 advisor 支持不算）并保留 [未附图片附件说明]',
    });
  }
  if (dispatchCreateProps && !('sessionId' in dispatchCreateProps)) {
    violations.push({
      rule: 'missing-alias-field',
      detail: 'overseer_dispatch(create) 必须保留兼容别名 sessionId',
    });
  }
  if (dispatchCreateProps && ('retention' in dispatchCreateProps || 'prompt' in dispatchCreateProps)) {
    violations.push({
      rule: 'deprecated-dispatch-fields',
      detail: 'overseer_dispatch(create) 严禁残留废弃字段 retention 或 prompt',
    });
  }
  for (const key of ['workerId', 'brief', 'keep', 'sources', 'mode'] as const) {
    requireFieldDesc('overseer_dispatch(continue)', dispatchContinueProps, key);
  }
  for (const key of ['action', 'requestId', 'workerId', 'reason'] as const) {
    requireFieldDesc('overseer_dispatch(retire)', dispatchBranchMap.get('retire'), key);
  }
  for (const key of ['action', 'requestId', 'runId', 'reason', 'note'] as const) {
    requireFieldDesc('overseer_dispatch(release)', dispatchBranchMap.get('release'), key);
  }

  // 2. overseer_case 严格收敛为 3 个动作分支（open / step / close）
  const caseBranches = (caseDef?.inputSchema.oneOf ?? []) as readonly Readonly<Record<string, unknown>>[];
  const caseBranchByAction = new Map<string, Readonly<Record<string, unknown>>>();
  for (const b of caseBranches) {
    const props = b['properties'] as Readonly<Record<string, unknown>> | undefined;
    const actionConst = (props?.['action'] as Record<string, unknown> | undefined)?.['const'];
    if (typeof actionConst === 'string') caseBranchByAction.set(actionConst, props ?? {});
  }
  if (caseBranches.length !== 3 || caseBranchByAction.size !== 3) {
    violations.push({
      rule: 'case-branches',
      detail: `overseer_case 应精确有 3 个动作分支（open/step/close），实际为 ${caseBranches.length}`,
    });
  }
  for (const act of ['open', 'step', 'close'] as const) {
    if (!caseBranchByAction.has(act)) {
      violations.push({ rule: 'case-branches', detail: `overseer_case 缺少动作分支 action="${act}"` });
    }
  }
  for (const deprecated of ['start', 'pause', 'resume', 'release'] as const) {
    if (caseBranchByAction.has(deprecated)) {
      violations.push({
        rule: 'deprecated-case-action',
        detail: `overseer_case 严禁保留已废弃动作 action="${deprecated}"`,
      });
    }
  }

  const caseOpenProps = caseBranchByAction.get('open');
  for (const key of [...dispatchSelectorFields, ...sharedRunFields] as const) {
    requireFieldDesc('overseer_case(open)', caseOpenProps, key, dispatchCreateProps, 'overseer_dispatch(create)');
  }
  for (const aliasKey of ['workspacePath', 'targetPath'] as const) {
    if (!caseOpenProps || !(aliasKey in caseOpenProps)) {
      violations.push({
        rule: 'missing-alias-field',
        detail: `overseer_case(open) 必须保留兼容别名 ${aliasKey}`,
      });
    }
  }
  for (const key of ['workspacePath', 'targetPath', 'policy', 'blind', 'end', 'maxRounds', 'maxReworks', 'peerMode'] as const) {
    requireFieldDesc('overseer_case(open)', caseOpenProps, key);
  }
  const caseEndDesc = readPropDescription(caseOpenProps, 'end') ?? '';
  if (!caseEndDesc.includes('公开轮') || !caseEndDesc.includes('显式') || !caseEndDesc.includes('清票')) {
    violations.push({
      rule: 'round-robin-convergence-semantics',
      detail: 'overseer_case(open).end 描述必须保留盲轮后入公开轮、全员显式 complete 及隐式完成清票边界',
    });
  }

  const caseStepProps = caseBranchByAction.get('step');
  for (const key of [
    'requestId',
    'caseId',
    'expectedRevision',
    'addMembers',
    'removeMembers',
    'extraRuns',
    'publish',
    'blind',
    'next',
    'message',
    'reason',
  ] as const) {
    requireFieldDesc('overseer_case(step)', caseStepProps, key);
  }
  for (const key of ['requestId', 'caseId', 'expectedRevision', 'reason', 'summary'] as const) {
    requireFieldDesc('overseer_case(close)', caseBranchByAction.get('close'), key);
  }

  const checkMembersItemDescs = (
    ownerLabel: string,
    props: Readonly<Record<string, unknown>> | undefined,
    fieldKey: 'members' | 'addMembers' = 'members',
  ): void => {
    const membersProp = props?.[fieldKey] as Record<string, unknown> | undefined;
    const itemProps = (membersProp?.['items'] as Record<string, unknown> | undefined)?.[
      'properties'
    ] as Readonly<Record<string, unknown>> | undefined;
    if (!itemProps || !('borrowWorkerId' in itemProps)) {
      violations.push({
        rule: 'missing-alias-field',
        detail: `${ownerLabel}.${fieldKey}[] 必须保留兼容别名 borrowWorkerId`,
      });
    }
    for (const memberKey of ['role', 'purpose', 'profile', 'workerId', 'borrowWorkerId', 'canAsk'] as const) {
      requireFieldDesc(`${ownerLabel}.${fieldKey}[]`, itemProps, memberKey);
    }
    const purposeDesc = readPropDescription(itemProps, 'purpose') ?? '';
    if (
      purposeDesc.includes('research/review/consult 为只读') ||
      !purposeDesc.includes('role="author"') ||
      !purposeDesc.includes('purpose="implement"') ||
      !purposeDesc.includes('verify_loop') ||
      !purposeDesc.includes('read') ||
      !purposeDesc.includes('write') ||
      !purposeDesc.includes('借入') ||
      !purposeDesc.includes('advisor') ||
      !(purposeDesc.includes('沿用') || purposeDesc.includes('继承'))
    ) {
      violations.push({
        rule: 'member-purpose-access-hint',
        detail: `${ownerLabel}.${fieldKey}[].purpose 必须准确区分内联席与借入席默认 purpose（advisor 默认 consult、其余沿用原 Worker）及 role="author"/verify_loop 写权限优先级`,
      });
    }
    const canAskDesc = readPropDescription(itemProps, 'canAsk') ?? '';
    if (
      !canAskDesc.includes('round_robin') ||
      !canAskDesc.includes('open.members') ||
      !canAskDesc.includes('step.addMembers') ||
      !canAskDesc.includes('重解析') ||
      !canAskDesc.includes('白名单')
    ) {
      violations.push({
        rule: 'member-canask-constraint-placement',
        detail: `${ownerLabel}.${fieldKey}[].canAsk 必须明示非 round_robin 房间提问席须在 open.members 或 step.addMembers 显式配置，及调席重解析时 true 与白名单的动态范围差异`,
      });
    }
    const reqIdDesc = readPropDescription(dispatchCreateProps, 'requestId') ?? '';
    if (!reqIdDesc.includes('全局唯一')) {
      violations.push({
        rule: 'request-id-global-uniqueness-hint',
        detail: 'requestId 描述必须保留全局唯一语义（防误以为按会话隔离而跨会话重放）',
      });
    }
    if (itemProps && 'canHandover' in itemProps) {
      violations.push({
        rule: 'deprecated-member-field',
        detail: `${ownerLabel}.${fieldKey}[] 严禁残留已废弃字段 canHandover`,
      });
    }
  };
  checkMembersItemDescs('overseer_case(open)', caseOpenProps, 'members');
  checkMembersItemDescs('overseer_case(step)', caseStepProps, 'addMembers');
  const openMembersItemProps = ((caseOpenProps?.['members'] as Record<string, unknown> | undefined)?.[
    'items'
  ] as Record<string, unknown> | undefined)?.['properties'] as Readonly<Record<string, unknown>> | undefined;
  const stepAddMembersItemProps = ((caseStepProps?.['addMembers'] as Record<string, unknown> | undefined)?.[
    'items'
  ] as Record<string, unknown> | undefined)?.['properties'] as Readonly<Record<string, unknown>> | undefined;
  if (
    readPropDescription(openMembersItemProps, 'canAsk') !==
    readPropDescription(stepAddMembersItemProps, 'canAsk')
  ) {
    violations.push({
      rule: 'member-canask-drift',
      detail: 'overseer_case(open).members[].canAsk 与 overseer_case(step).addMembers[].canAsk 描述漂移',
    });
  }
  const addMembersDesc = readPropDescription(caseStepProps, 'addMembers') ?? '';
  if (addMembersDesc.includes('建房须显式配')) {
    violations.push({
      rule: 'misplaced-canask-constraint',
      detail: 'overseer_case(step).addMembers 不应再重复误置“建房须显式配 canAsk”约束（已归位至 CASE_MEMBER_SCHEMA.canAsk）',
    });
  }

  // 3. overseer_stop 必须包含 workerId / runId / caseId 描述
  const stopProps = stopDef?.inputSchema.properties;
  for (const key of ['runId', 'workerId', 'caseId', 'requestId', 'reason'] as const) {
    requireFieldDesc('overseer_stop', stopProps, key);
  }

  // 4. overseer_submit_wait 精确 4 路动作分支（封闭键集、精确 required、全共享字段零描述漂移）
  const swBranches = (submitWaitDef?.inputSchema.oneOf ?? []) as readonly Readonly<Record<string, unknown>>[];
  if (swBranches.length !== 4) {
    violations.push({
      rule: 'submit-wait-branches',
      detail: `overseer_submit_wait 应精确有 4 个 oneOf 动作分支，实际为 ${swBranches.length}`,
    });
  }
  const checkSubmitWaitBranchParity = (params: {
    readonly kind: SubmitWaitBranchKind;
    readonly branch: Readonly<Record<string, unknown>>;
    readonly baselineProps: Readonly<Record<string, unknown>> | undefined;
    readonly baselineLabel: string;
    readonly expectedRequired: readonly string[];
    readonly closedRule: string;
  }): void => {
    const { kind, branch, baselineProps, baselineLabel, expectedRequired, closedRule } = params;
    const label = `overseer_submit_wait[${kind}]`;
    const bProps = branch['properties'] as Readonly<Record<string, unknown>> | undefined;
    const bReq = (branch['required'] as readonly string[] | undefined) ?? [];
    if (branch['additionalProperties'] !== false || !sameStringSet(bReq, expectedRequired)) {
      violations.push({
        rule: closedRule,
        detail: `${label} 必须保持 additionalProperties:false 且 required 精确为 [${expectedRequired.join(', ')}]（实际：[${bReq.join(', ')}]）`,
      });
    }
    requireFieldDesc(label, bProps, 'timeoutSec');
    if (!baselineProps || !bProps) return;
    const expectedKeys = new Set([...Object.keys(baselineProps), 'timeoutSec']);
    for (const k of Object.keys(bProps)) {
      if (!expectedKeys.has(k)) {
        violations.push({
          rule: closedRule,
          detail: `${label} 出现超出 ${baselineLabel} 的多余键：${k}`,
        });
      }
    }
    for (const k of Object.keys(baselineProps)) {
      requireFieldDesc(label, bProps, k, baselineProps, baselineLabel);
    }
  };
  const seenSwKinds = new Set<SubmitWaitBranchKind>();
  for (const branch of swBranches) {
    const bProps = branch['properties'] as Readonly<Record<string, unknown>> | undefined;
    const bReq = (branch['required'] as readonly string[] | undefined) ?? [];
    const kind = classifySubmitWaitBranch(branch);
    seenSwKinds.add(kind);

    if (kind === 'case_step') {
      checkSubmitWaitBranchParity({
        kind,
        branch,
        baselineProps: caseStepProps,
        baselineLabel: 'overseer_case(step)',
        expectedRequired: ['action', 'requestId', 'caseId', 'expectedRevision'],
        closedRule: 'submit-wait-step-closed',
      });
      checkMembersItemDescs('overseer_submit_wait[case_step]', bProps, 'addMembers');
      continue;
    }
    if (kind === 'case_open') {
      checkSubmitWaitBranchParity({
        kind,
        branch,
        baselineProps: caseOpenProps,
        baselineLabel: 'overseer_case(open)',
        expectedRequired: ['action', 'requestId', 'brief', 'members'],
        closedRule: 'submit-wait-open-closed',
      });
      for (const k of [...dispatchSelectorFields, ...sharedRunFields] as const) {
        requireFieldDesc('overseer_submit_wait[case_open]', bProps, k, dispatchCreateProps, 'overseer_dispatch(create)');
      }
      checkMembersItemDescs('overseer_submit_wait[case_open]', bProps, 'members');
      continue;
    }
    if (kind === 'dispatch_continue') {
      for (const forbidden of ['projectPath', 'cwd', 'projectId', 'profile', 'purpose'] as const) {
        if (bProps && forbidden in bProps) {
          violations.push({
            rule: 'submit-wait-continue-closed',
            detail: `overseer_submit_wait[dispatch_continue] 严禁暴露 ${forbidden}`,
          });
        }
      }
      checkSubmitWaitBranchParity({
        kind,
        branch,
        baselineProps: dispatchContinueProps,
        baselineLabel: 'overseer_dispatch(continue)',
        expectedRequired: ['workerId', 'brief'],
        closedRule: 'submit-wait-continue-closed',
      });
      continue;
    }

    // dispatch_create：3 选择器可选并存 + minLength:1 + 两两 not.anyOf 互斥 + 全共享字段零描述漂移
    const label = 'overseer_submit_wait[dispatch_create]';
    checkSubmitWaitBranchParity({
      kind,
      branch,
      baselineProps: dispatchCreateProps,
      baselineLabel: 'overseer_dispatch(create)',
      expectedRequired: ['brief'],
      closedRule: 'submit-wait-create-closed',
    });
    for (const sel of dispatchSelectorFields) {
      if (bReq.includes(sel)) {
        violations.push({
          rule: 'submit-wait-selector-mutex',
          detail: `${label} 不应将 ${sel} 列为 required（应支持省略全部选择器）`,
        });
      }
      const selSchema = bProps?.[sel] as Record<string, unknown> | undefined;
      if (selSchema?.['minLength'] !== 1) {
        violations.push({
          rule: 'submit-wait-selector-mutex',
          detail: `${label}.${sel} 必须保持 minLength:1`,
        });
      }
    }
    for (const pair of [
      ['projectPath', 'cwd'],
      ['projectPath', 'projectId'],
      ['cwd', 'projectId'],
    ] as const) {
      if (!hasSelectorPairMutex(branch, pair)) {
        violations.push({
          rule: 'submit-wait-selector-mutex',
          detail: `${label}.not.anyOf 缺少互斥子句 required:[${pair[0]}, ${pair[1]}]`,
        });
      }
    }
  }
  for (const expectedKind of ['dispatch_create', 'dispatch_continue', 'case_open', 'case_step'] as const) {
    if (!seenSwKinds.has(expectedKind)) {
      violations.push({
        rule: 'submit-wait-branches',
        detail: `overseer_submit_wait 缺少分支 ${expectedKind}`,
      });
    }
  }

  // 5. overseer_query 11 视图（含 workers）、detail 别名保留与工具顶层历史登记项目警告（query.view 已解绑整句双写）
  const queryToolDesc = queryDef?.description ?? '';
  const queryProps = queryDef?.inputSchema.properties;
  const queryViewEnum = ((queryProps?.['view'] as Record<string, unknown> | undefined)?.['enum'] ?? []) as readonly string[];
  if (!queryViewEnum.includes('workers') || queryViewEnum.length !== 11) {
    violations.push({
      rule: 'query-workers-view',
      detail: `overseer_query.view 应包含 11 个视图含 workers，实际为 ${queryViewEnum.length}`,
    });
  }
  if (!queryProps || !('detail' in queryProps)) {
    violations.push({
      rule: 'missing-alias-field',
      detail: 'overseer_query 必须保留兼容别名 detail',
    });
  }
  for (const key of ['view', 'keep', 'leased', 'state', 'projection', 'detail'] as const) {
    requireFieldDesc('overseer_query', queryProps, key);
  }
  if (!queryToolDesc.includes('历史登记项目') || !queryToolDesc.includes('当前工作区')) {
    violations.push({
      rule: 'query-projects-clarity',
      detail: 'overseer_query 工具描述必须明确区分历史登记项目列表与当前工作区',
    });
  }

  return violations;
}
