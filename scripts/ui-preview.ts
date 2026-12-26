// scripts/ui-preview.ts — 基于正式 mountReactBoard 的离线看板原型预览生成器（单文件 HTML，零服务零持久化）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { OVERSEER_VERSION } from '@ovsr/protocol/ui';
import {
  buildPreviewScenarios,
  type PreviewArtifactBundle,
  type PreviewScenario,
} from './ui-preview-scenarios.ts';
import {
  PREVIEW_THEME_PRESETS,
  type PreviewThemePreset,
} from './ui-preview-themes.ts';

export {
  buildPreviewScenarios,
  PREVIEW_THEME_PRESETS,
  type PreviewArtifactBundle,
  type PreviewScenario,
  type PreviewThemePreset,
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');
export const DEFAULT_PREVIEW_OUT_PATH = path.join(REPO_ROOT, 'dev-temp', 'board-preview.html');

export interface BuildUiPreviewOptions {
  readonly outPath?: string;
  readonly repoRoot?: string;
}

export interface BuildUiPreviewResult {
  readonly outPath: string;
  readonly htmlBytes: number;
  readonly scenarioCount: number;
}

const serializeSafeJson = (value: unknown): string =>
  JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

const escapeInlineCss = (cssText: string): string =>
  cssText.replace(/<\/style/gi, '<\\/style');

const escapeInlineJs = (jsCode: string): string =>
  jsCode.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');

const PREVIEW_CHROME_CSS = [
  '.ov-preview-shell { min-height: 100vh; display: flex; flex-direction: column; background: var(--ov-bg); }',
  '.ov-preview-topbar { position: sticky; top: 0; z-index: 30; padding: 10px 14px; border-bottom: 1px solid var(--ov-border); background: var(--ov-surface); display: flex; flex-direction: column; gap: 8px; }',
  '.ov-preview-row, .ov-preview-brand, .ov-preview-actions, .ov-preview-themes, .ov-preview-scenarios { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }',
  '.ov-preview-row { justify-content: space-between; }',
  '.ov-preview-tag { font-size: 0.76rem; font-family: var(--ov-font-mono); color: var(--ov-text-muted); }',
  '.ov-preview-btn, .ov-preview-select { font: inherit; font-size: 0.82rem; padding: 4px 9px; border-radius: 7px; border: 1px solid var(--ov-border); background: var(--ov-surface-alt); color: var(--ov-text); cursor: pointer; display: inline-flex; align-items: center; gap: 5px; }',
  '.ov-preview-btn[aria-pressed="true"] { border-color: var(--ov-accent); background: var(--ov-accent-bg); color: var(--ov-accent-text); font-weight: 600; }',
  '.ov-preview-swatch { width: 14px; height: 14px; border-radius: 999px; border: 2px solid var(--ov-border); display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; }',
  '.ov-preview-swatch-dot { width: 6px; height: 6px; border-radius: 999px; display: block; }',
  '.ov-preview-hint { margin: 0; font-size: 0.82rem; color: var(--ov-text-muted); }',
  '.ov-preview-viewport { flex: 1 1 auto; overflow-x: auto; padding: 10px 12px 16px; max-width: 100%; box-sizing: border-box; }',
  '.ov-preview-stage { width: 100%; max-width: 100%; box-sizing: border-box; margin: 0 auto; border: 1px dashed var(--ov-border); border-radius: var(--ov-radius); overflow: hidden; transition: width 120ms ease; }',
  '.ov-preview-stage .ov-board { min-height: calc(100vh - 164px); height: calc(100vh - 164px); max-height: calc(100vh - 164px); }',
].join('\n');

export async function buildUiPreview(
  options: BuildUiPreviewOptions = {},
): Promise<BuildUiPreviewResult> {
  const repoRoot = path.resolve(options.repoRoot ?? REPO_ROOT);
  const outPath = path.resolve(options.outPath ?? DEFAULT_PREVIEW_OUT_PATH);
  const scenarios = buildPreviewScenarios();

  // 通过标准静态 ES 模块导入打包浏览器引导逻辑，彻底消除 Function.prototype.toString() 字符串拼接
  const stdinContents = [
    "import { mountReactBoard } from './packages/ui/src/react-mount.tsx';",
    "import { bootstrapPreviewBrowser } from './scripts/ui-preview-browser.ts';",
    `const SCENARIOS = ${serializeSafeJson(scenarios)};`,
    `const THEME_PRESETS = ${serializeSafeJson(PREVIEW_THEME_PRESETS)};`,
    `const OVERSEER_VERSION = ${serializeSafeJson(OVERSEER_VERSION)};`,
    'bootstrapPreviewBrowser(mountReactBoard, SCENARIOS, THEME_PRESETS, OVERSEER_VERSION);',
    '',
  ].join('\n');

  const bundled = await esbuild.build({
    stdin: { contents: stdinContents, resolveDir: repoRoot, loader: 'ts' },
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    write: false,
  });

  const jsOutput = bundled.outputFiles[0];
  if (!jsOutput) throw new Error('[ui:preview] esbuild 未生成浏览器预览脚本。');

  const boardCss = fs.readFileSync(
    path.join(repoRoot, 'packages', 'ui', 'src', 'board.css'),
    'utf8',
  );
  const html = [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    `  <title>AGY Overseer v${OVERSEER_VERSION} · 离线看板原型预览</title>`,
    `  <style>\n${escapeInlineCss(`${boardCss.trim()}\n${PREVIEW_CHROME_CSS}`)}\n  </style>`,
    '</head>',
    '<body>',
    '  <div class="ov-preview-shell">',
    '    <header id="preview-topbar" class="ov-preview-topbar"></header>',
    '    <div class="ov-preview-viewport">',
    '      <div id="preview-stage" class="ov-preview-stage">',
    '        <main id="overseer-root" data-preview="offline"></main>',
    '      </div>',
    '    </div>',
    '  </div>',
    `  <script>\n${escapeInlineJs(jsOutput.text.trim())}\n  </script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, html, 'utf8');
  return { outPath, htmlBytes: Buffer.byteLength(html, 'utf8'), scenarioCount: scenarios.length };
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const result = await buildUiPreview();
  const relOut = path.relative(REPO_ROOT, result.outPath).replaceAll('\\', '/');
  console.log(
    `[ui:preview] 已生成离线看板预览：${relOut} (${result.htmlBytes} B, ${result.scenarioCount} scenarios)`,
  );
}
