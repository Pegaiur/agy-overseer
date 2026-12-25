// tests/unit/ui/board-theme.test.ts — board.css 宿主 32 项语义变量消费、prefers-color-scheme 特异性与预览多主题预设契约单测

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { applyHostThemeAndStyles } from '@ovsr/ui';
import { PREVIEW_THEME_PRESETS } from '../../../scripts/ui-preview-themes.ts';
import { MemDocument } from '../../support/mem-dom.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const BOARD_CSS_PATH = path.join(REPO_ROOT, 'packages', 'ui', 'src', 'board.css');

const REQUIRED_ANTIGRAVITY_CSS_VARS = [
  '--color-background-primary',
  '--color-background-secondary',
  '--color-background-tertiary',
  '--color-background-inverse',
  '--color-background-info',
  '--color-background-danger',
  '--color-background-success',
  '--color-background-warning',
  '--color-background-disabled',
  '--color-text-primary',
  '--color-text-secondary',
  '--color-text-tertiary',
  '--color-text-inverse',
  '--color-text-info',
  '--color-text-danger',
  '--color-text-success',
  '--color-text-warning',
  '--color-text-disabled',
  '--color-border-primary',
  '--color-border-secondary',
  '--color-border-inverse',
  '--color-border-info',
  '--color-border-danger',
  '--color-border-success',
  '--color-border-warning',
  '--color-ring-primary',
  '--font-sans',
  '--font-mono',
  '--border-radius-md',
  '--shadow-sm',
] as const;

test('board.css 完整消费宿主语义变量、拆分品牌主色与信息蓝、移除硬编码色值且具备无冲突深色首帧兜底', () => {
  const css = fs.readFileSync(BOARD_CSS_PATH, 'utf8');

  // 1. 完整消费 Antigravity 宿主语义变量与基础设计令牌
  for (const token of REQUIRED_ANTIGRAVITY_CSS_VARS) {
    assert.ok(css.includes(`var(${token}`), `board.css 必须消费宿主变量：${token}`);
  }

  // 2. 品牌主色与语义信息色分离
  assert.match(css, /--ov-accent:\s*var\(--color-ring-primary,/);
  assert.match(css, /--ov-accent-solid:\s*var\(--color-ring-primary,/);
  assert.match(css, /--ov-accent-bg:\s*color-mix\(in srgb,\s*var\(--ov-accent\)\s+14%,\s*transparent\)/);
  assert.match(css, /--ov-info:\s*var\(--color-text-info,/);
  assert.match(css, /--ov-info-bg:\s*var\(--color-background-info,/);
  assert.match(css, /--ov-info-border:\s*color-mix\(in srgb,\s*var\(--color-border-info,/);
  assert.match(css, /\.ov-btn-primary\s*\{[^}]*color:\s*var\(--ov-accent-on-solid\)/);
  assert.match(css, /\.ov-banner-info\s*\{[^}]*color:\s*var\(--ov-info\)/);
  assert.match(css, /\.ov-tone-info\s*\{[^}]*color:\s*var\(--ov-info\)/);

  // 3. 彻底去除历史硬编码主按钮色/白字/Diff RGB/脉冲绿光，且悬停严禁通过 filter: brightness 破坏实心按钮对比度
  assert.equal(css.includes('--ov-accent-solid: #2563eb'), false, '严禁硬编码 --ov-accent-solid: #2563eb');
  assert.doesNotMatch(css, /\.ov-btn-primary\s*\{[^}]*color:\s*#ffffff/i, '主按钮严禁硬编码 #ffffff');
  assert.doesNotMatch(css, /\.ov-btn-primary:hover[^{]*\{[^}]*filter:\s*brightness/i, '主按钮悬停严禁使用 filter: brightness 破坏 WCAG 对比度');
  assert.equal(css.includes('rgba(74, 222, 128'), false, '脉冲动画严禁硬编码绿光 RGB');
  assert.equal(css.includes('rgba(22, 163, 74'), false, 'Diff 新增底色必须由 color-mix 派生');
  assert.equal(css.includes('rgba(220, 38, 38'), false, 'Diff 删除底色必须由 color-mix 派生');
  assert.equal(css.includes('rgba(37, 99, 235'), false, 'Diff hunk 底色必须由 color-mix 派生');

  // 3b. 反色语义令牌必须在真实样式规则中被消费，不可仅做空声明
  assert.ok(css.includes('var(--ov-inverse-bg)'), 'board.css 必须实际消费 var(--ov-inverse-bg)');
  assert.ok(css.includes('var(--ov-inverse-text)'), 'board.css 必须实际消费 var(--ov-inverse-text)');
  assert.ok(css.includes('var(--ov-inverse-border)'), 'board.css 必须实际消费 var(--ov-inverse-border)');

  // 4. 握手前 prefers-color-scheme: dark 兜底与选择器顺序/特异性无冲突
  const mediaIdx = css.indexOf('@media (prefers-color-scheme: dark)');
  const mediaRootIdx = css.indexOf(':root:not([data-theme="light"])');
  const explicitDarkIdx = css.indexOf(':root[data-theme="dark"]');
  assert.ok(mediaIdx >= 0, '必须提供 @media (prefers-color-scheme: dark) 握手前深色兜底');
  assert.ok(mediaRootIdx > mediaIdx, '深色媒体查询必须限定 :root:not([data-theme="light"])');
  assert.ok(explicitDarkIdx > mediaRootIdx, '显式 :root[data-theme="dark"] 须位于媒体查询之后且具同级特异性');

  // 5. 架构门禁选择器保留与禁词 + 本会话徽章层叠顺序（严禁被 .ov-badge 中性色覆盖）
  assert.equal(css.includes('.ov-salon-'), false);
  for (const required of ['.ov-case-waiting', '.ov-case-occupancy', '.ov-case-post-list', 'max-width: 460px']) {
    assert.ok(css.includes(required));
  }
  const badgeBaseIdx = css.indexOf('.ov-badge, .ov-chip');
  const currentConvTagIdx = css.indexOf('.ov-badge.ov-conv-tag-current');
  assert.ok(badgeBaseIdx >= 0 && currentConvTagIdx > badgeBaseIdx, '.ov-badge.ov-conv-tag-current 必须晚于 .ov-badge 声明且具更高特异性');
  assert.match(
    css,
    /\.ov-badge\.ov-conv-tag-current\s*\{[^}]*background:\s*var\(--ov-accent-solid\)[^}]*color:\s*var\(--ov-accent-on-solid\)/,
  );
});

function parseHexRgb(hex: string): readonly [number, number, number] {
  const clean = hex.replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  return [
    Number.parseInt(full.slice(0, 2), 16),
    Number.parseInt(full.slice(2, 4), 16),
    Number.parseInt(full.slice(4, 6), 16),
  ];
}

function mixRgb(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  ratioA: number,
): readonly [number, number, number] {
  return [
    a[0] * ratioA + b[0] * (1 - ratioA),
    a[1] * ratioA + b[1] * (1 - ratioA),
    a[2] * ratioA + b[2] * (1 - ratioA),
  ];
}

function wcagContrastRgb(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): number {
  const lum = (rgb: readonly [number, number, number]): number => {
    const [r, g, bl] = rgb.map((v) => {
      const c = v / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * bl!;
  };
  const la = lum(a);
  const lb = lum(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

test('PREVIEW_THEME_PRESETS 覆盖 5 套实机对齐色板、兼容 light/dark 锚点且主按钮/强调文字/反色均满足 WCAG AA', () => {
  const ids = PREVIEW_THEME_PRESETS.map((p) => p.id);
  for (const expectedId of ['default-dark', 'default-light', 'solarized-light', 'catppuccin-latte', 'pastel-accent']) {
    assert.ok(ids.includes(expectedId), `缺少主题预设：${expectedId}`);
  }
  assert.ok(PREVIEW_THEME_PRESETS.some((p) => p.legacyThemeAttr === 'dark'));
  assert.ok(PREVIEW_THEME_PRESETS.some((p) => p.legacyThemeAttr === 'light'));

  const css = fs.readFileSync(BOARD_CSS_PATH, 'utf8');
  const accentTextMixMatches = [
    ...css.matchAll(/--ov-accent-text:\s*color-mix\(in srgb,\s*var\(--ov-accent\)\s+(\d+)%,\s*var\(--ov-text\)\)/g),
  ];
  assert.equal(accentTextMixMatches.length, 3, 'light / media-dark / explicit-dark 三处均应声明 --ov-accent-text 混色');
  const lightMixPct = Number(accentTextMixMatches[0]![1]) / 100;
  const mediaDarkMixPct = Number(accentTextMixMatches[1]![1]) / 100;
  const explicitDarkMixPct = Number(accentTextMixMatches[2]![1]) / 100;
  assert.equal(mediaDarkMixPct, explicitDarkMixPct, '深色媒体查询与显式深色 --ov-accent-text 混色比必须一致');

  const doc = new MemDocument();
  for (const preset of PREVIEW_THEME_PRESETS) {
    assert.ok(Object.keys(preset.variables).length >= 31, `预设 ${preset.id} 应下发完整语义变量集`);
    const bgHex = preset.variables['--color-background-primary']!;
    const surfHex = preset.variables['--color-background-secondary']!;
    const textHex = preset.variables['--color-text-primary']!;
    const accentHex = preset.variables['--color-ring-primary']!;
    const invBgHex = preset.variables['--color-background-inverse']!;
    const invTextHex = preset.variables['--color-text-inverse']!;
    assert.ok(bgHex && surfHex && textHex && accentHex && invBgHex && invTextHex && preset.variables['--font-sans']);

    applyHostThemeAndStyles({ theme: preset.theme, styles: { variables: preset.variables } }, doc);
    assert.equal(doc.documentElement.getAttribute('data-theme'), preset.theme);
    const onSolid = doc.documentElement.styleProps.get('--ov-accent-on-solid');
    assert.ok(onSolid, `预设 ${preset.id} 必须派生 --ov-accent-on-solid`);
    if (preset.id === 'pastel-accent') {
      assert.equal(onSolid, '#0f172a', '浅色主色预设必须切换为深色前景保障 WCAG AA');
    } else {
      assert.equal(onSolid, '#ffffff');
    }

    // 1. 实心主按钮对比度 >= 4.5:1
    const solidContrast = wcagContrastRgb(parseHexRgb(accentHex), parseHexRgb(onSolid));
    assert.ok(solidContrast >= 4.5, `预设 ${preset.id} 主按钮对比度 ${solidContrast.toFixed(2)} < 4.5`);

    // 2. --ov-accent-text 在卡片面、主底面及 14% 强调淡底上均 >= 4.5:1
    const mixPct = preset.theme === 'dark' ? explicitDarkMixPct : lightMixPct;
    const accentRgb = parseHexRgb(accentHex);
    const textRgb = parseHexRgb(textHex);
    const bgRgb = parseHexRgb(bgHex);
    const surfRgb = parseHexRgb(surfHex);
    const accentTextRgb = mixRgb(accentRgb, textRgb, mixPct);
    const accentBgOnSurf = mixRgb(accentRgb, surfRgb, 0.14);
    const accentBgOnBg = mixRgb(accentRgb, bgRgb, 0.14);
    for (const [label, surfaceRgb] of [
      ['surface', surfRgb],
      ['bg', bgRgb],
      ['accent-bg@surface', accentBgOnSurf],
      ['accent-bg@bg', accentBgOnBg],
    ] as const) {
      const ratio = wcagContrastRgb(accentTextRgb, surfaceRgb);
      assert.ok(
        ratio >= 4.5,
        `预设 ${preset.id} 强调文字在 ${label} 上对比度 ${ratio.toFixed(2)} < 4.5`,
      );
    }

    // 3. 反色前景/背景对比度 >= 4.5:1
    const invContrast = wcagContrastRgb(parseHexRgb(invBgHex), parseHexRgb(invTextHex));
    assert.ok(invContrast >= 4.5, `预设 ${preset.id} 反色对比度 ${invContrast.toFixed(2)} < 4.5`);
  }
});
