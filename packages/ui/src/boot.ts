// packages/ui/src/boot.ts — 唯一浏览器自动挂载入口（由 scripts/build.ts 打包并内联进 dist/board.html）

import { App } from '@modelcontextprotocol/ext-apps/app-with-deps';
import { OVERSEER_VERSION, resolvePluginIdentity, type PluginProfile } from '@ovsr/protocol/ui';
import type { McpAppLike, UiDocumentLike, UiElementLike, UiWindowLike } from './index.ts';
import { mountReactBoard } from './react-mount.tsx';

declare const __OVSR_BUILD_PROFILE__: PluginProfile | undefined;

function resolveProfile(): PluginProfile {
  return typeof __OVSR_BUILD_PROFILE__ !== 'undefined' ? __OVSR_BUILD_PROFILE__ : 'next';
}

function bootBoard(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const root = document.getElementById('overseer-root');
  if (!root) return;

  const profile = resolveProfile();
  const identity = resolvePluginIdentity(profile);
  const app = new App({
    name: identity.pluginName,
    version: OVERSEER_VERSION,
  });

  void mountReactBoard({
    app: app as unknown as McpAppLike,
    root: root as unknown as UiElementLike,
    doc: document as unknown as UiDocumentLike,
    win: window as unknown as UiWindowLike,
  }).catch(() => {
    // 浏览器非宿主预览环境静默保持初始只读视图
  });
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootBoard, { once: true });
  } else {
    bootBoard();
  }
}
