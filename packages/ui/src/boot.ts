// packages/ui/src/boot.ts — 唯一浏览器自动挂载入口（由 scripts/build.ts 打包并内联进 dist/board.html）

import { App } from '@modelcontextprotocol/ext-apps/app-with-deps';
import { OVERSEER_VERSION, resolvePluginIdentity, type PluginProfile } from '@ovsr/protocol/ui';
import {
  createEmptyBoardSnapshot,
  mountBoard,
  parseBoardSnapshot,
  type BoardElementLike,
} from './index.ts';

declare const __OVSR_BUILD_PROFILE__: PluginProfile | undefined;

function resolveProfile(): PluginProfile {
  return typeof __OVSR_BUILD_PROFILE__ !== 'undefined' ? __OVSR_BUILD_PROFILE__ : 'next';
}

function bootBoard(): void {
  if (typeof document === 'undefined') return;
  const root = document.getElementById('ovsr-board-root');
  if (!root) return;

  const profile = resolveProfile();
  const identity = resolvePluginIdentity(profile);
  const handle = mountBoard(root as unknown as BoardElementLike, createEmptyBoardSnapshot(profile));

  const app = new App({
    name: identity.pluginName,
    version: OVERSEER_VERSION,
  });

  app.ontoolresult = (result) => {
    const structured = result.structuredContent;
    if (!structured) return;
    try {
      handle.update(parseBoardSnapshot(structured));
    } catch {
      // 忽略非看板结构载荷，保持当前视图稳定
    }
  };

  void app.connect().catch(() => {
    // 非宿主预览环境下静默保持离线初始视图
  });
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootBoard, { once: true });
  } else {
    bootBoard();
  }
}
