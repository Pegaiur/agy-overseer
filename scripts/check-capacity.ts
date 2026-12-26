// scripts/check-capacity.ts — 变更前预检轻量非阻塞单文件容量提示（始终退出 0，不设门禁阻断）

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectFileCapacity, type FileCapacityHint } from './ast-security.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');

function normalizeRel(repoRoot: string, rawPath: string): string {
  const abs = path.isAbsolute(rawPath) ? rawPath : path.resolve(repoRoot, rawPath);
  return path.relative(repoRoot, abs).replaceAll('\\', '/');
}

function listChangedTsFiles(repoRoot: string): string[] {
  const files = new Set<string>();
  const runGit = (args: readonly string[]): string =>
    execFileSync('git', [...args], { cwd: repoRoot, encoding: 'utf8' });
  for (const args of [
    ['diff', '--name-only', 'HEAD'],
    ['ls-files', '--others', '--exclude-standard'],
  ] as const) {
    try {
      for (const line of runGit(args).split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed && /\.(ts|tsx)$/.test(trimmed)) {
          files.add(trimmed.replaceAll('\\', '/'));
        }
      }
    } catch {
      // 非 git 目录或尚无 HEAD 时静默跳过
    }
  }
  return [...files].sort();
}

export function checkFilesCapacity(
  targets: readonly string[],
  options: { readonly repoRoot?: string; readonly maxLines?: number; readonly warnLines?: number } = {},
): FileCapacityHint[] {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const results: FileCapacityHint[] = [];
  for (const target of targets) {
    const abs = path.isAbsolute(target) ? target : path.resolve(repoRoot, target);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    const rel = normalizeRel(repoRoot, abs);
    const content = fs.readFileSync(abs, 'utf8');
    results.push(inspectFileCapacity(rel, content, options));
  }
  return results.sort((a, b) => b.lines - a.lines);
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const args = process.argv.slice(2);
  const explicitChanged = args.includes('--changed');
  const explicitPaths = args.filter((a) => !a.startsWith('-'));
  const targetSet = new Set<string>(explicitPaths);
  if (explicitChanged || explicitPaths.length === 0) {
    for (const changed of listChangedTsFiles(REPO_ROOT)) {
      targetSet.add(changed);
    }
  }
  const targets = [...targetSet];
  const hints = checkFilesCapacity(targets, { repoRoot: REPO_ROOT });
  if (hints.length === 0) {
    console.log('[capacity] 未发现待检查的 .ts/.tsx 文件。');
  } else {
    for (const h of hints) {
      const tag = h.level === 'over_limit' ? 'OVER' : h.level === 'near_limit' ? 'NEAR' : 'OK  ';
      console.log(`[capacity] ${tag} ${String(h.lines).padStart(4)}/${h.maxLines} (余量 ${h.remaining}) ${h.file}`);
    }
  }
}
