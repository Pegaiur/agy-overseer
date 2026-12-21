// ACP worktree 纯容量盘点共享规则、枚举、身份校验与健康摘要白名单解码（零 Node 内置/FS/Git/SQLite/env/clock 副作用）。
import {
  EXTENDED_DRIVE_RE,
  RESERVED_WIN_NAMES,
  isNetworkPath,
  isPlainObject,
} from './primitives.mjs';

export const DEFAULT_WORKTREE_CAPACITY = 8;

export const WORKTREE_STATES = Object.freeze([
  'unbound',
  'unchecked',
  'available',
  'missing',
  'unverified',
]);

export const WORKTREE_PROTECTION_REASONS = Object.freeze([
  'changed',
  'active',
  'investigate',
  'occupied',
  'legacy',
  'uncertain',
]);

export const WORKTREE_OTHER_KINDS = Object.freeze([
  'metadataOnly',
  'missingOnly',
  'directoryOnly',
  'unbound',
  'unattributed',
]);

export const WORKTREE_COVERAGE = Object.freeze([
  'not_scanned',
  'complete',
  'partial',
  'unavailable',
]);

const WORKTREE_RETENTION_REASONS = Object.freeze([
  'git_unavailable',
  'scope_changed',
  'budget_exceeded',
  'identity_conflict',
  'base_dir_unavailable',
  'scan_failed',
]);

export const WORKTREE_RETENTION_ITEM_GROUPS = Object.freeze([
  'within',
  'overflow',
  'protected',
  'unknown',
]);

const WORKTREE_STATE_SET = new Set(WORKTREE_STATES);
const COVERAGE_SET = new Set(WORKTREE_COVERAGE);
const REASON_SET = new Set(WORKTREE_RETENTION_REASONS);

const DECIMAL_NON_NEG_INT_RE = /^(?:0|[1-9][0-9]*)$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WIN_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;

const LIFECYCLE_ALLOWED_KEYS = Object.freeze([
  'v',
  'gitCommonDir',
  'commonIdentity',
  'adminName',
  'adminIdentity',
  'treeIdentity',
]);
const IDENTITY_ALLOWED_KEYS = Object.freeze(['dev', 'ino']);
const HEALTH_ALLOWED_KEYS = Object.freeze([
  'v',
  'mode',
  'coverage',
  'capacity',
  'buckets',
  'fullBuckets',
  'overflowBuckets',
  'present',
  'cohort',
  'protected',
  'within',
  'overflow',
  'aboveCapacity',
  'protectedBy',
  'other',
  'reason',
  'observed',
]);
const OBSERVED_ALLOWED_KEYS = Object.freeze([
  'buckets',
  'fullBuckets',
  'overflowBuckets',
  'present',
  'cohort',
  'protected',
  'within',
  'overflow',
  'aboveCapacity',
  'protectedBy',
  'other',
]);
const SUMMARY_COUNTER_KEYS = Object.freeze([
  'buckets',
  'fullBuckets',
  'overflowBuckets',
  'present',
  'cohort',
  'protected',
  'within',
  'overflow',
  'aboveCapacity',
]);

function hasExactKeys(obj, allowedKeys) {
  const keys = Object.keys(obj);
  if (keys.length !== allowedKeys.length) return false;
  const allowed = new Set(allowedKeys);
  return keys.every((k) => allowed.has(k));
}

function hasOnlyAllowedKeys(obj, allowedKeys) {
  const allowed = new Set(allowedKeys);
  return Object.keys(obj).every((k) => allowed.has(k));
}

function isNonNegativeSafeInt(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInt(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

/**
 * 纯词法校验：是否为非网络、不含控制字符与 ADS 冒号的本地绝对 Windows 路径。
 */
export function isLocalAbsoluteWinPath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > 4096) {
    return false;
  }
  if (rawPath.trim() !== rawPath || CONTROL_CHAR_RE.test(rawPath)) {
    return false;
  }
  if (isNetworkPath(rawPath)) {
    return false;
  }
  const driveMatch = rawPath.match(EXTENDED_DRIVE_RE);
  const candidate = driveMatch ? driveMatch[1] : rawPath;
  if (!WIN_DRIVE_ABS_RE.test(candidate)) {
    return false;
  }
  return !candidate.slice(2).includes(':');
}

/**
 * 纯词法校验：是否为精确单段安全目录/文件名（拒绝分隔符、`.`/`..`、ADS 冒号、尾点/尾空白与 Windows 保留设备名）。
 */
export function isSinglePathSegment(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > 255) {
    return false;
  }
  if (name.trim() !== name || CONTROL_CHAR_RE.test(name)) {
    return false;
  }
  if (name === '.' || name === '..') {
    return false;
  }
  if (name.includes('/') || name.includes('\\') || name.includes(':')) {
    return false;
  }
  if (name.endsWith('.') || name.endsWith(' ')) {
    return false;
  }
  const base = name.split('.')[0].toUpperCase();
  return !RESERVED_WIN_NAMES.has(base);
}

/**
 * 创建全零保护主原因计数对象。
 */
export function createEmptyProtectedBy() {
  return {
    changed: 0,
    active: 0,
    investigate: 0,
    occupied: 0,
    legacy: 0,
    uncertain: 0,
  };
}

/**
 * 创建全零未归桶/缺失分类计数对象。
 */
export function createEmptyOtherCounts() {
  return {
    metadataOnly: 0,
    missingOnly: 0,
    directoryOnly: 0,
    unbound: 0,
    unattributed: 0,
  };
}

/**
 * 校验单个文件/目录物理身份对象 `{ dev, ino }`（均须为规范十进制非负整数字符串）。
 */
function parseFileIdentity(raw) {
  if (!isPlainObject(raw) || !hasExactKeys(raw, IDENTITY_ALLOWED_KEYS)) {
    return null;
  }
  const { dev, ino } = raw;
  if (
    typeof dev !== 'string' ||
    typeof ino !== 'string' ||
    dev.length > 40 ||
    ino.length > 40 ||
    !DECIMAL_NON_NEG_INT_RE.test(dev) ||
    !DECIMAL_NON_NEG_INT_RE.test(ino)
  ) {
    return null;
  }
  return { dev, ino };
}

/**
 * 严格比较两个物理身份是否完全一致。
 */
export function sameFileIdentity(a, b) {
  const pa = parseFileIdentity(a);
  const pb = parseFileIdentity(b);
  if (!pa || !pb) return false;
  return pa.dev === pb.dev && pa.ino === pb.ino;
}

/**
 * 校验 `binding_json.worktreeLifecycle` v1 身份片段。
 * 只要出现保留键 `removal`（无论取值或版本如何），一律归为 `unsupported_removal` 供上层强制保护并标待核。
 */
export function validateWorktreeLifecycle(raw) {
  if (raw === undefined) {
    return { status: 'absent', lifecycle: null, hasRemoval: false, reason: null };
  }
  if (!isPlainObject(raw)) {
    return { status: 'invalid', lifecycle: null, hasRemoval: false, reason: 'not_object' };
  }
  if (Object.hasOwn(raw, 'removal')) {
    return { status: 'unsupported_removal', lifecycle: null, hasRemoval: true, reason: 'removal_reserved' };
  }
  if (raw.v !== 1) {
    return { status: 'invalid', lifecycle: null, hasRemoval: false, reason: 'unsupported_version' };
  }
  if (!hasExactKeys(raw, LIFECYCLE_ALLOWED_KEYS)) {
    return { status: 'invalid', lifecycle: null, hasRemoval: false, reason: 'unexpected_keys' };
  }
  if (!isLocalAbsoluteWinPath(raw.gitCommonDir)) {
    return { status: 'invalid', lifecycle: null, hasRemoval: false, reason: 'invalid_common_dir' };
  }
  if (!isSinglePathSegment(raw.adminName)) {
    return { status: 'invalid', lifecycle: null, hasRemoval: false, reason: 'invalid_admin_name' };
  }
  const commonIdentity = parseFileIdentity(raw.commonIdentity);
  const adminIdentity = parseFileIdentity(raw.adminIdentity);
  const treeIdentity = parseFileIdentity(raw.treeIdentity);
  if (!commonIdentity || !adminIdentity || !treeIdentity) {
    return { status: 'invalid', lifecycle: null, hasRemoval: false, reason: 'invalid_identity' };
  }
  return {
    status: 'valid',
    lifecycle: {
      v: 1,
      gitCommonDir: raw.gitCommonDir,
      commonIdentity,
      adminName: raw.adminName,
      adminIdentity,
      treeIdentity,
    },
    hasRemoval: false,
    reason: null,
  };
}

/**
 * 构造未知/未核实工作树的统一 retention 占位项（unverified 必带 uncertain 主保护原因）。
 */
export function makeUnknownWorktreeRetentionItem(worktreeState = 'unverified') {
  return {
    group: 'unknown',
    primaryProtection: worktreeState === 'unverified' ? 'uncertain' : null,
  };
}

/**
 * 按互斥主原因优先级挑选唯一主保护原因：changed > active > investigate > occupied > legacy > uncertain。
 */
export function pickPrimaryProtectionReason(flags) {
  if (!flags) return null;
  if (Array.isArray(flags)) {
    const set = new Set(flags);
    for (const reason of WORKTREE_PROTECTION_REASONS) {
      if (set.has(reason)) return reason;
    }
    return null;
  }
  if (isPlainObject(flags)) {
    for (const reason of WORKTREE_PROTECTION_REASONS) {
      if (flags[reason] === true) return reason;
    }
  }
  return null;
}

/**
 * 校验单仓或聚合 `protectedBy` 对象并返回规范副本。
 */
function parseProtectedBy(raw) {
  if (!isPlainObject(raw) || !hasExactKeys(raw, WORKTREE_PROTECTION_REASONS)) {
    return null;
  }
  const out = createEmptyProtectedBy();
  for (const key of WORKTREE_PROTECTION_REASONS) {
    if (!isNonNegativeSafeInt(raw[key])) return null;
    out[key] = raw[key];
  }
  return out;
}

/**
 * 校验 `other` 分类计数对象并返回规范副本。
 */
function parseOtherCounts(raw) {
  if (!isPlainObject(raw) || !hasExactKeys(raw, WORKTREE_OTHER_KINDS)) {
    return null;
  }
  const out = createEmptyOtherCounts();
  for (const key of WORKTREE_OTHER_KINDS) {
    if (!isNonNegativeSafeInt(raw[key])) return null;
    out[key] = raw[key];
  }
  return out;
}

function sumProtectedBy(protectedBy) {
  let total = 0n;
  for (const key of WORKTREE_PROTECTION_REASONS) {
    total += BigInt(protectedBy[key]);
  }
  return total;
}

/**
 * 校验完整盘点计数不变量（全用精确 BigInt 比较，避免乘法或累加溢出）。
 */
function validateCompleteRetentionInvariants(counts, capacity = DEFAULT_WORKTREE_CAPACITY) {
  if (!isPositiveSafeInt(capacity)) {
    return { ok: false, reason: 'invalid_capacity' };
  }
  if (!isPlainObject(counts)) {
    return { ok: false, reason: 'invalid_counts' };
  }
  for (const key of SUMMARY_COUNTER_KEYS) {
    if (!isNonNegativeSafeInt(counts[key])) {
      return { ok: false, reason: `invalid_${key}` };
    }
  }
  const protectedBy = parseProtectedBy(counts.protectedBy);
  if (!protectedBy) return { ok: false, reason: 'invalid_protected_by' };
  const other = parseOtherCounts(counts.other);
  if (!other) return { ok: false, reason: 'invalid_other' };

  const cap = BigInt(capacity);
  const buckets = BigInt(counts.buckets);
  const fullBuckets = BigInt(counts.fullBuckets);
  const overflowBuckets = BigInt(counts.overflowBuckets);
  const present = BigInt(counts.present);
  const cohort = BigInt(counts.cohort);
  const prot = BigInt(counts.protected);
  const within = BigInt(counts.within);
  const overflow = BigInt(counts.overflow);
  const aboveCapacity = BigInt(counts.aboveCapacity);

  if (present !== cohort + prot) return { ok: false, reason: 'present_mismatch' };
  if (cohort !== within + overflow) return { ok: false, reason: 'cohort_mismatch' };
  if (sumProtectedBy(protectedBy) !== prot) return { ok: false, reason: 'protected_by_mismatch' };
  if (within > cap * buckets) return { ok: false, reason: 'within_exceeds_capacity' };
  if (overflowBuckets > fullBuckets || fullBuckets > buckets) return { ok: false, reason: 'bucket_order_invalid' };
  if (aboveCapacity < overflow) return { ok: false, reason: 'above_capacity_less_than_overflow' };
  if (fullBuckets === 0n) {
    if (aboveCapacity !== 0n || overflowBuckets !== 0n || overflow !== 0n) {
      return { ok: false, reason: 'empty_full_buckets_contradiction' };
    }
    if (present > (cap - 1n) * buckets) {
      return { ok: false, reason: 'present_exceeds_non_full_buckets' };
    }
  } else if (present < cap * fullBuckets + aboveCapacity) {
    return { ok: false, reason: 'full_buckets_present_contradiction' };
  }
  if (present - aboveCapacity > cap * buckets) {
    return { ok: false, reason: 'present_minus_above_exceeds_capacity' };
  }
  if (within > present - aboveCapacity) {
    return { ok: false, reason: 'within_exceeds_capped_present' };
  }
  if (overflowBuckets === 0n && overflow !== 0n) {
    return { ok: false, reason: 'overflow_without_overflow_buckets' };
  }
  if (overflowBuckets > 0n && (overflow < overflowBuckets || cohort < cap * overflowBuckets + overflow)) {
    return { ok: false, reason: 'overflow_buckets_contradiction' };
  }

  return { ok: true, reason: null };
}

/**
 * 纯函数：按单仓独立计算容量指标（每仓 buffer 容量固定 N，默认 8）。
 */
export function computeBucketMetrics({
  cohort = 0,
  protectedBy = createEmptyProtectedBy(),
  capacity = DEFAULT_WORKTREE_CAPACITY,
} = {}) {
  if (!isPositiveSafeInt(capacity)) {
    throw new RangeError('capacity 必须为正安全整数。');
  }
  if (!isNonNegativeSafeInt(cohort)) {
    throw new RangeError('cohort 必须为非负安全整数。');
  }
  const normalizedProt = parseProtectedBy(protectedBy);
  if (!normalizedProt) {
    throw new RangeError('protectedBy 必须包含全部 6 个保护主原因的非负安全整数计数。');
  }
  const protBig = sumProtectedBy(normalizedProt);
  const presentBig = BigInt(cohort) + protBig;
  if (protBig > BigInt(Number.MAX_SAFE_INTEGER) || presentBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('单仓计数超出安全整数范围。');
  }
  const protectedCount = Number(protBig);
  const present = Number(presentBig);
  const within = Math.min(cohort, capacity);
  const overflow = cohort - within;
  const aboveCapacity = Math.max(present - capacity, 0);
  return {
    capacity,
    present,
    cohort,
    protected: protectedCount,
    within,
    overflow,
    aboveCapacity,
    isFull: present >= capacity,
    hasOverflow: cohort > capacity,
    protectedBy: normalizedProt,
  };
}

/**
 * 纯函数：跨仓聚合多个已独立计算的桶摘要，并支持 `not_scanned` / `complete` / `partial` / `unavailable` 诚实空值语义。
 */
export function buildHealthWorktreeRetention({
  coverage = 'not_scanned',
  capacity = DEFAULT_WORKTREE_CAPACITY,
  buckets = [],
  other = createEmptyOtherCounts(),
  reason = null,
  observedBuckets = null,
  observedOther = null,
} = {}) {
  if (!COVERAGE_SET.has(coverage)) {
    throw new RangeError(`非法的盘点覆盖度：${String(coverage)}`);
  }
  if (!isPositiveSafeInt(capacity)) {
    throw new RangeError('capacity 必须为正安全整数。');
  }

  const sumBucketList = (bucketList, otherObj) => {
    const normalizedOther = parseOtherCounts(otherObj) ?? createEmptyOtherCounts();
    const totalProt = createEmptyProtectedBy();
    let fullBuckets = 0;
    let overflowBuckets = 0;
    let present = 0;
    let cohort = 0;
    let prot = 0;
    let within = 0;
    let overflow = 0;
    let aboveCapacity = 0;

    for (const raw of bucketList) {
      const m =
        typeof raw?.isFull === 'boolean' && raw?.capacity === capacity && parseProtectedBy(raw?.protectedBy)
          ? raw
          : computeBucketMetrics({
              cohort: raw?.cohort ?? 0,
              protectedBy: raw?.protectedBy ?? createEmptyProtectedBy(),
              capacity,
            });
      if (m.isFull) fullBuckets += 1;
      if (m.hasOverflow) overflowBuckets += 1;
      present += m.present;
      cohort += m.cohort;
      prot += m.protected;
      within += m.within;
      overflow += m.overflow;
      aboveCapacity += m.aboveCapacity;
      for (const key of WORKTREE_PROTECTION_REASONS) {
        totalProt[key] += m.protectedBy[key];
      }
    }

    return {
      buckets: bucketList.length,
      fullBuckets,
      overflowBuckets,
      present,
      cohort,
      protected: prot,
      within,
      overflow,
      aboveCapacity,
      protectedBy: totalProt,
      other: normalizedOther,
    };
  };

  if (coverage === 'complete') {
    const summed = sumBucketList(buckets, other);
    return {
      v: 1,
      mode: 'observe',
      coverage: 'complete',
      capacity,
      ...summed,
      reason: null,
    };
  }

  const safeReason =
    coverage === 'not_scanned'
      ? null
      : (REASON_SET.has(reason) ? reason : 'scan_failed');

  const summary = {
    v: 1,
    mode: 'observe',
    coverage,
    capacity,
    buckets: null,
    fullBuckets: null,
    overflowBuckets: null,
    present: null,
    cohort: null,
    protected: null,
    within: null,
    overflow: null,
    aboveCapacity: null,
    protectedBy: null,
    other: null,
    reason: safeReason,
  };

  if (coverage === 'partial' && Array.isArray(observedBuckets) && observedBuckets.length > 0) {
    summary.observed = sumBucketList(observedBuckets, observedOther ?? createEmptyOtherCounts());
  }

  return summary;
}

function parseValidatedRetentionCounts(rawObj, capacity, { breakdownReason, reasonPrefix = '' }) {
  const protectedBy = parseProtectedBy(rawObj.protectedBy);
  const other = parseOtherCounts(rawObj.other);
  if (!protectedBy || !other) {
    return { ok: false, reason: breakdownReason };
  }
  const counts = {
    buckets: rawObj.buckets,
    fullBuckets: rawObj.fullBuckets,
    overflowBuckets: rawObj.overflowBuckets,
    present: rawObj.present,
    cohort: rawObj.cohort,
    protected: rawObj.protected,
    within: rawObj.within,
    overflow: rawObj.overflow,
    aboveCapacity: rawObj.aboveCapacity,
    protectedBy,
    other,
  };
  const inv = validateCompleteRetentionInvariants(counts, capacity);
  if (!inv.ok) {
    return { ok: false, reason: `${reasonPrefix}${inv.reason}` };
  }
  return { ok: true, value: counts };
}

/**
 * 严格白名单解码 `/v1/health` 返回的可选 `worktreeRetention` 摘要对象。
 * 拒绝未知版本、额外键、负数、非整数、非法枚举、部分盘点伪造零总量及违反数学不变量的摘要。
 */
export function parseHealthWorktreeRetention(raw) {
  if (!isPlainObject(raw)) {
    return { ok: false, reason: 'invalid_type' };
  }
  if (!hasOnlyAllowedKeys(raw, HEALTH_ALLOWED_KEYS)) {
    return { ok: false, reason: 'unexpected_keys' };
  }
  if (raw.v !== 1) {
    return { ok: false, reason: 'unsupported_version' };
  }
  if (raw.mode !== 'observe') {
    return { ok: false, reason: 'unsupported_mode' };
  }
  if (typeof raw.coverage !== 'string' || !COVERAGE_SET.has(raw.coverage)) {
    return { ok: false, reason: 'invalid_coverage' };
  }
  if (!isPositiveSafeInt(raw.capacity)) {
    return { ok: false, reason: 'invalid_capacity' };
  }

  if (raw.coverage === 'complete') {
    if (raw.reason !== null) {
      return { ok: false, reason: 'unexpected_reason' };
    }
    if (raw.observed !== undefined) {
      return { ok: false, reason: 'unexpected_observed' };
    }
    const parsedCounts = parseValidatedRetentionCounts(raw, raw.capacity, {
      breakdownReason: 'invalid_breakdown',
    });
    if (!parsedCounts.ok) {
      return parsedCounts;
    }
    return {
      ok: true,
      value: {
        v: 1,
        mode: 'observe',
        coverage: 'complete',
        capacity: raw.capacity,
        ...parsedCounts.value,
        reason: null,
      },
    };
  }

  // 非 complete（not_scanned / partial / unavailable）：全域精确总量必须为 null，严禁伪报 0
  for (const key of SUMMARY_COUNTER_KEYS) {
    if (raw[key] !== null) {
      return { ok: false, reason: `non_null_${key}` };
    }
  }
  if (raw.protectedBy !== null || raw.other !== null) {
    return { ok: false, reason: 'non_null_breakdown' };
  }

  if (raw.coverage === 'not_scanned') {
    if (raw.reason !== null) {
      return { ok: false, reason: 'unexpected_reason' };
    }
  } else if (raw.reason !== null && (typeof raw.reason !== 'string' || !REASON_SET.has(raw.reason))) {
    return { ok: false, reason: 'invalid_reason' };
  }

  const out = {
    v: 1,
    mode: 'observe',
    coverage: raw.coverage,
    capacity: raw.capacity,
    buckets: null,
    fullBuckets: null,
    overflowBuckets: null,
    present: null,
    cohort: null,
    protected: null,
    within: null,
    overflow: null,
    aboveCapacity: null,
    protectedBy: null,
    other: null,
    reason: raw.reason,
  };

  if (raw.coverage !== 'partial') {
    if (raw.observed !== undefined) {
      return { ok: false, reason: 'unexpected_observed' };
    }
  } else if (raw.observed !== undefined) {
    if (!isPlainObject(raw.observed) || !hasExactKeys(raw.observed, OBSERVED_ALLOWED_KEYS)) {
      return { ok: false, reason: 'invalid_observed' };
    }
    const parsedObs = parseValidatedRetentionCounts(raw.observed, raw.capacity, {
      breakdownReason: 'invalid_observed_breakdown',
      reasonPrefix: 'observed_',
    });
    if (!parsedObs.ok) {
      return parsedObs;
    }
    out.observed = parsedObs.value;
  }

  return { ok: true, value: out };
}

/**
 * 校验单条展示层 `worktreeState` 枚举值。
 */
export function isValidWorktreeState(value) {
  return typeof value === 'string' && WORKTREE_STATE_SET.has(value);
}

/**
 * 基于 v4 workspaces 表的 owner_case_id / writer_run_id 归属与写占位推导工作树保护原因。
 * - 活跃写运行占用 writer_run_id → active
 * - 终态未释放（如 unknown/handle_lost）占用 writer_run_id → uncertain
 * - 未关闭/等待中委托持有 owner_case_id → occupied
 */
export function resolveWorkspaceProtectionFlags({
  ownerCaseId = null,
  ownerCaseState = null,
  writerRunId = null,
  writerRunStatus = null,
  writerRunReleasedAt = null,
} = {}) {
  const flags = [];
  const hasWriter = typeof writerRunId === 'string' && writerRunId.trim().length > 0;
  const hasOwner = typeof ownerCaseId === 'string' && ownerCaseId.trim().length > 0;

  if (hasWriter) {
    if (
      writerRunStatus === 'starting' ||
      writerRunStatus === 'running' ||
      writerRunStatus === 'stopping'
    ) {
      flags.push('active');
    } else if (writerRunStatus === 'unknown' || writerRunReleasedAt === null) {
      flags.push('uncertain');
    } else {
      flags.push('occupied');
    }
  }
  if (hasOwner && ownerCaseState !== 'closed') {
    flags.push('occupied');
  }
  return {
    protectionFlags: flags,
    primaryProtection: pickPrimaryProtectionReason(flags),
  };
}
