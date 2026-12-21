---
name: agy-platform-docs
description: agy-overseer 仓内开发用 AGY 平台文档与本机内置手册索引，提供已核实摘录、官方 Markdown 索引及关键 Skill 目录名。
---

# AGY 平台文档索引（仓内开发专用）

> 仅服务 `agy-overseer` 本仓库迭代，**绝不进入 `plugin/` 发布包**。引用平台能力时须严格区分「已核实事实」与「待实机 Gate 验证边界」。

## 1. 仓内已核实摘录（首选入口）

- [docs/agy-api-dossier.md](../../../docs/agy-api-dossier.md)
  - 汇总 Antigravity Plugin、MCP Apps（SEP-1865 + AGY 扩展）、Sidecar、Lifecycle Hooks、5 条原生实现者通道与实查未明边界。

## 2. 官方在线 Markdown 索引与高频核心页

- 总索引：`https://antigravity.google/llms.txt`（拉取全部官方 Markdown 路径与文档目录）
- 高频核心文档页（通过 `llms.txt` 索引定位对应 Markdown）：
  - `plugins.md`、`build-plugins.md`（插件清单、组件边界、校验与安装）
  - `subagents.md`、`customization-discovery.md`（自定义主/子代理、`agents`/`skills` 字段与覆盖优先级）
  - `mcp-apps.md`、`mcp.md`（`ui://` 视图面、可见性隔离与 MCP Server 配置）
  - `permissions.md`、`sandbox.md`（工具审批策略、沙盒模型与终端执行边界）

## 3. 本机 Desktop 内置手册目录参考

- 根目录：`%USERPROFILE%\.gemini\antigravity\builtin\skills\`
- 高相关 4 项**精确目录名**：
  - `agy-customizations`（定制项发现、加载优先级与配置格式）
  - `mcp-app-development`（MCP App 交互面板与宿主能力规范）
  - `plugin`（AGY 插件组件、变量与生命周期规则）
  - `antigravity_guide`（AGY / `agy` CLI / 2.0 指南；**注意为下划线 `_` 而非连字符 `-`**）
- 配置与引用注意：
  - `skills.json` 的 `include_only` 按**目录名精确匹配**，误写 `antigravity-guide` 会导致静默不加载。
  - 自定义 `mainAgent` 默认不继承内置子代理与内置 Skills，须显式声明路径并经实机验证；日常回归 Desktop 默认根，仅禁止以 `run_workflow` 替代明确指定的 Overseer 协作任务。
