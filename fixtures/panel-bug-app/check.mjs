// 反应堆遥测看板规格不变量检查脚本

import { readFileSync } from 'node:fs';
import { computeLayout } from './layout.mjs';

const theme = JSON.parse(readFileSync(new URL('./theme.json', import.meta.url), 'utf8'));
const layout = computeLayout('nominal', theme);

const [leftCard, rightCard] = layout.cards;
const pillColor = String(layout.header.pill.color).toLowerCase();
const minRightX = leftCard.x + leftCard.width + 16;
const horizontalGap = rightCard.x - (leftCard.x + leftCard.width);
const rightEdge = rightCard.x + rightCard.width;

const checks = [
  {
    id: 'nominal-pill-color',
    name: '正常态状态胶囊颜色',
    pass: pillColor === '#16a34a',
    expected: '#16a34a',
    actual: pillColor,
    detail:
      pillColor === '#16a34a'
        ? 'systemState="nominal" 时状态胶囊为绿色 #16a34a'
        : `systemState="nominal" 时状态胶囊颜色错误，期望 #16a34a，实际 ${pillColor}`,
  },
  {
    id: 'card-horizontal-separation',
    name: '双卡片水平零重叠与间距',
    pass: rightCard.x >= minRightX,
    expected: `rightCard.x >= ${minRightX}（间距 >= 16px）`,
    actual: `rightCard.x = ${rightCard.x}（实际间距 ${horizontalGap}px）`,
    detail:
      rightCard.x >= minRightX
        ? `两张卡片间距 ${horizontalGap}px，无水平重叠`
        : `右卡左边界(${rightCard.x})入侵左卡右边界(${leftCard.x + leftCard.width})，水平间距仅 ${horizontalGap}px`,
  },
  {
    id: 'card-viewport-bounds',
    name: '右卡视口安全边界',
    pass: rightEdge <= 620,
    expected: 'rightCard.x + rightCard.width <= 620',
    actual: `${rightEdge}`,
    detail:
      rightEdge <= 620
        ? `右卡右边界 ${rightEdge}px 位于 620px 安全边距内`
        : `右卡右边界 ${rightEdge}px 超出 620px 安全边距`,
  },
];

const passed = checks.every((item) => item.pass);
const report = {
  ok: passed,
  systemState: layout.systemState,
  summary: passed
    ? '全部看板规格不变量检查通过'
    : `检查未通过：${checks.filter((item) => !item.pass).length} 项不变量失败`,
  checks,
};

console.log(JSON.stringify(report, null, 2));
process.exit(passed ? 0 : 1);
