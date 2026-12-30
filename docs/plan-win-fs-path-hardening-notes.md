# plan-win-fs-path-hardening-notes

## 待跟进

- （暂无）

## 偏离与调整

- 方案评审第 2 轮（`#501`）全量采纳：补齐锁释放后 Junction 改指对两条历史来源入口（`source-freeze-helpers.ts` `sources[]` 与 `case-prompt-required.ts` `sourceRunId`）的交付产生期 `t0` 物理检出归属校验与回归用例；同时将 `writes-inline-peer.ts:200-230` 纳入第 9 处 `t0` 物理快照写入口（严守 `packages/sidecar/src/peer-inline.ts` 零改动冻结）。
- Wave 2 复审（`#587`）主轴裁决：收紧 `executable.ts` `isWindowsAppsAliasPath`/`isWindowsAppsStoreTarget` 以优先锚定 `LOCALAPPDATA` / `ProgramFiles` / `SystemRoot`（无环境变量时回退 `Users/<user>/AppData/Local/Microsoft/WindowsApps`），直接拦截评审所举 `D:\demo\AppData\Local\Microsoft\WindowsApps\git.exe -> D:\Windows\SystemApps\pkg\git.exe`；同时明确拒绝对纯 Node `fs` 同步接口引入原生 Win32 `DeviceIoControl(FSCTL_GET_REPARSE_POINT)` 或子进程探测，避免过度防御。

## 债务记录

- （暂无）

## 意外发现

- （暂无）

## 阻塞根因

- （暂无）
