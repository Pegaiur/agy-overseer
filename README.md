# agy-overseer-next

`Pegaiur/agy-overseer` 仓库 `next` 独立空历史（orphan）分支的净室 TypeScript + pnpm workspace 重写工作区，与现役 `agy-overseer`（`main` 分支）并行推进、互不干扰。

> 当前处于建仓骨架阶段：具体重写计划、包拆分方案与首批域 Spec 待后续 3+1 沙龙定稿后落盘。

## 代理与协作入口

- 规则、硬红线与活体 Spec 索引见 [AGENTS.md](./AGENTS.md)。

## 常用命令

```bash
pnpm typecheck   # 全仓 TypeScript 类型校验（tsc --noEmit）
pnpm test        # 运行测试（Node 22 原生类型擦除直跑 .ts）
pnpm test:spec   # 运行轻量 Spec 索引与路径守卫
```
