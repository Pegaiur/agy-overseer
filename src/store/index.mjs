// SQLite v4 4 表统一公开入口（overseer-v4.sqlite, SCHEMA_VERSION = 5）：严禁顶层静态导入 node:sqlite。
export { openCaseStore, openCaseStore as openStore } from './case-store.mjs';
export {
  DDL_V5_CASES,
  PRAGMA_INIT_SQL,
  REQUIRED_TABLES,
  SCHEMA_VERSION,
  ensureCaseSchema,
} from './cases-schema.mjs';
