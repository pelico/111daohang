-- 0001_init.sql — 现状 schema 基线（P0-6）
--
-- 说明：线上 D1 为历史手建，仓库此前没有建表语句；本文件依据代码中的 SQL 用法还原，
-- 用于新环境初始化与文档基线。线上已有表时执行本文件是 no-op（IF NOT EXISTS）。
--
-- 执行前请先只读核对线上实际结构，若有差异以线上为准并回写本文件：
--   wrangler d1 execute nas-history --remote --command "SELECT type, name, sql FROM sqlite_master WHERE type IN ('table','index')"
-- 应用：wrangler d1 migrations apply nas-history --remote

CREATE TABLE IF NOT EXISTS samples (
  device_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  cpu REAL,
  mem REAL,
  up_bps REAL,
  down_bps REAL,
  temp REAL,
  PRIMARY KEY (device_id, ts)
);

CREATE TABLE IF NOT EXISTS devices (
  device_id TEXT PRIMARY KEY,
  url TEXT,
  hostname TEXT,
  first_seen INTEGER,
  last_seen INTEGER
);

-- 30 天滚动清理与历史查询用；若线上已有同名索引则跳过
CREATE INDEX IF NOT EXISTS idx_samples_ts ON samples (ts);
