// 反应堆遥测看板布局与状态颜色解析（纯计算模块，兼容 Node 与浏览器 ESM）

const FALLBACK_THEME = {
  viewport: { width: 640, height: 320 },
  spacing: { padding: 24, gap: 20, headerHeight: 56 },
  colors: {
    background: '#0f172a',
    surface: '#1e293b',
    border: '#94a3b8',
    outline: '#020617',
    textPrimary: '#f8fafc',
    textMuted: '#cbd5e1',
    pillText: '#ffffff',
    powerAccent: '#38bdf8',
    coolantAccent: '#a855f7',
  },
  statusColors: {
    nominal: '#16a34a',
    warning: '#d97706',
    critical: '#dc2626',
  },
};

const STATUS_KEY_MAP = {
  healthy: 'nominal',
  standby: 'warning',
  offline: 'critical',
};

/**
 * 解析系统状态对应的右上角状态胶囊颜色。
 */
function resolvePillColor(systemState, statusColors) {
  const mappedKey = STATUS_KEY_MAP[systemState] ?? 'critical';
  return statusColors[mappedKey];
}

/**
 * 计算 640×320 遥测看板各视觉元素的几何坐标与配色。
 */
export function computeLayout(systemState = 'nominal', theme = FALLBACK_THEME) {
  const { width, height } = theme.viewport;
  const { padding, gap, headerHeight } = theme.spacing;
  const { colors, statusColors } = theme;

  const pillColor = resolvePillColor(systemState, statusColors);
  const pillWidth = 90;
  const pillHeight = 28;

  const cardY = headerHeight + 28;
  const cardHeight = height - cardY - padding;
  const cardWidth = Math.floor((width - padding * 2 - gap) / 2);

  const leftCardX = padding;
  const rightCardX = Math.round(padding + cardWidth / 2);

  return {
    viewport: { width, height },
    systemState,
    background: colors.background,
    header: {
      x: 0,
      y: 0,
      width,
      height: headerHeight,
      background: colors.surface,
      borderBottom: colors.border,
      title: {
        text: 'REACTOR TELEMETRY',
        x: padding,
        y: 21,
        color: colors.textPrimary,
      },
      pill: {
        text: 'ONLINE',
        x: width - padding - pillWidth,
        y: Math.floor((headerHeight - pillHeight) / 2),
        width: pillWidth,
        height: pillHeight,
        color: pillColor,
        textColor: colors.pillText,
      },
    },
    cards: [
      {
        id: 'power',
        title: 'POWER OUTPUT',
        value: '98.4 MW',
        unitLabel: 'CORE A',
        x: leftCardX,
        y: cardY,
        width: cardWidth,
        height: cardHeight,
        fill: colors.surface,
        border: colors.border,
        outline: colors.outline,
        accentColor: colors.powerAccent,
        titleColor: colors.textMuted,
        valueColor: colors.textPrimary,
      },
      {
        id: 'coolant',
        title: 'COOLANT FLOW',
        value: '412 L/S',
        unitLabel: 'LOOP B',
        x: rightCardX,
        y: cardY,
        width: cardWidth,
        height: cardHeight,
        fill: colors.surface,
        border: colors.border,
        outline: colors.outline,
        accentColor: colors.coolantAccent,
        titleColor: colors.textMuted,
        valueColor: colors.textPrimary,
      },
    ],
  };
}
