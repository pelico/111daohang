-- 0002_d1_single_source.sql — P2：KV → D1 单一事实源（仅新增表，不动存量表 samples / devices）
--
-- 目标：设备注册表、设备热状态、采集运行记录、杂项标记全部收敛到 D1；
-- KV 仅作为迁移期的双写/双读回退，观察期结束并关闭 KV 后即可移除绑定。
--
-- 应用：wrangler d1 migrations apply nas-history --remote
-- 兼容：未执行本迁移时线上行为不变 —— 读写均 D1 优先、无表自动回退 KV；
--       Worker 的 batch 遇到 no such table 会自动降级为只写存量表 samples/devices。
--
-- 回滚：DROP TABLE IF EXISTS device_registry; DROP TABLE IF EXISTS device_live;
--       DROP TABLE IF EXISTS ingest_runs; DROP TABLE IF EXISTS settings;
--       （非必要不删除；保留它们不影响旧版 Worker / Functions 运行）

-- 设备注册表：替代 KV device:list + dev:meta:{id}
CREATE TABLE IF NOT EXISTS device_registry (
  device_id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  added INTEGER NOT NULL DEFAULT 0
);

-- 设备热状态：替代 KV dev:state:{id}（prev 计数器基准 + lastSnapshot + 清理水位）
CREATE TABLE IF NOT EXISTS device_live (
  device_id TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  boot_time INTEGER,
  prev_json TEXT NOT NULL,
  snapshot_json TEXT,
  written_at INTEGER NOT NULL,
  cleanup_at INTEGER NOT NULL DEFAULT 0
);

-- 采集运行记录：替代 KV ingest:last_status（仅状态变化/心跳时写）
CREATE TABLE IF NOT EXISTS ingest_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  duration_ms INTEGER,
  results_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_ingest_runs_ts ON ingest_runs (ts);

-- 杂项标记：alert_last_ts（告警防抖）、last_cleanup（清理水位）等
CREATE TABLE IF NOT EXISTS settings (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
