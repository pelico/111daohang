# 改造路线图（Roadmap）

- 制定日期：2026-12-27
- 基线版本：`main` @ `79f41ee`（网站功能正常，线上可用）
- 状态图例：`[ ]` 待办 / `[x]` 已完成 / `[~]` 进行中
- 本文件是改造的**需求与验收依据**；README 只保留摘要与索引，二者同步更新。

---

## 0. 前提与原则

### 0.1 平台可行性（已确认）

全部改造在现有宿主上完成，**不换平台、不引入付费依赖**：

| 能力 | 用法 | 免费档 |
|---|---|---|
| 静态资源 + Pages Functions | 根目录 `functions/` 文件路由，与静态资源同一次部署原子发布 | 有 |
| D1 / KV | Pages 与 Worker 两侧绑定 | 有（D1 10 万行写/天、KV 1000 写/天，**账号级共享**） |
| Cache API | `caches.default` 做接口边缘缓存 | 有 |
| 定时任务 | 独立 Worker `scheduled`（Pages Functions 无 Cron Triggers） | 有 |
| 前端路由 / 插件化 | 原生 ES Module + hash 路由 + manifest，无框架无构建 | 有 |

注意：`yychat-chat/functions/` 不会被 Pages 识别，是死代码；所有 Functions 必须位于根 `functions/`。

### 0.2 生产级守则

1. 一次只做一件事；每个阶段可**独立部署、独立回滚**。
2. 先预览后生产：Pages 预览地址按《附录 A 冒烟清单》验证后才升生产。
3. 行为变更前先建护栏（测试 / 开关 / 双读）；不删生产数据。
4. 数据演进走**扩展 → 迁移 → 校验 → 切读 → 观察 ≥7 天 → 收缩**。
5. 配额红线：任何阶段 KV 写入 ≤ 30%（给其他项目留量），D1 行写入 ≤ 1%。
6. 密钥只进环境变量；接口变更保留旧路径别名至少一版。
7. 不破坏现有 6 个功能：常用网站、聊天室、精灵语音、服务监控、我的通知、天气仪表盘。

---

## 1. 阶段总览

| 阶段 | 主题 | 是否改变线上行为 | 风险 | 前置 |
|---|---|---|---|---|
| P0 | 安全止血 + 工程基线 | 仅接口鉴权 | 低 | — |
| P1 | 写入配额优化（不动 schema） | 无（采集频率/节流） | 低 | P0 的测试 |
| P2 | KV → D1 单一事实源 | 无（设备增删更及时） | 中 | P1 |
| P3 | 前端外壳（路由 / 侧栏 / 工作台 / 移动端） | 有（布局升级） | 中 | P0 |
| P4 | 插件化与代码拆分 | 无 | 低 | P3 |
| P5 | 功能域合并与安全深化 | 有 | 中高 | P2、P3、P4 |
| P6 | 质量闭环（CI / 可观测 / 备份） | 无 | 低 | 可与 P1 并行启动 |

依赖关系：P0 → P1 → P2 → P5；P0 → P3 → P4 → P5；P6 贯穿。

---

## 2. P0 · 安全止血与工程基线

**目标**：不改变运行时行为，堵住未鉴权接口与 SSRF 面，建立文档、建表基线与回归基线。

### 任务
- [x] **P0-1 统一钉钉代理**：删除 `yychat-chat/functions/api/dingtalk.js`（Pages 不识别的重复副本，且与根版本有行为差异：副本 body 带 `title`）；以 `functions/api/dingtalk.js` 为准并注明行为（钉钉 `text` 类型不展示 title）。
- [x] **P0-2 接口鉴权**：
  - 首选：**Cloudflare Access**（Zero Trust 免费档 ≤50 用户，需自有域名接入 Pages）保护整站，或至少保护 `/api/nas/register|unregister|probe` 与 `/api/dingtalk`；
  - 备选（未接 Access 时）：`SITE_API_TOKEN`（Pages 加密环境变量）校验 `Authorization: Bearer`，前端在设置页输入后存本地并统一由请求封装注入；**明确记录**：客户端可见 token 不是强安全边界，仅用于防误调 + 配合限流；
  - Worker → Pages 内部调用 `/api/nas/probe` 增加 `X-Ingest-Token`（Worker secret），不再裸调。
- [x] **P0-3 SSRF 与输入校验**：
  - `register`：仅 `https`；host 必须在 `ALLOWED_METRICS_HOSTS` 白名单（先在环境变量里登记现有设备）；拒绝私网/回环/元数据地址；设备数上限（如 10 台）；统一错误文案，不回显内部细节；
  - `probe`：只抓已登记且启用设备；超时、响应体上限、仅 `text/plain` 解析。
- [x] **P0-4 CORS 收紧**：`functions/api/dingtalk.js` 的 `Access-Control-Allow-Origin: *` 改为自有域（Pages 域 + 自定义域）；同源调用无需 CORS。
- [x] **P0-5 文档**：`README.md`、`docs/ROADMAP.md`（本次提交）。
- [x] **P0-6 建表基线**：`migrations/0001_init.sql` 记录**当前线上 schema**（执行前先只读核对：`wrangler d1 execute <DB> --remote --command "SELECT sql FROM sqlite_master WHERE type IN ('table','index')"`），并补 `.dev.vars.example`、`.env.example`、`package.json`（scripts：`dev` / `deploy` / `test` / `lint`）。
- [x] **P0-7 回归基线**：`tests/parse.test.js` 用真实 node_exporter 文本固化为 `functions/_lib/parse.js` 的行为（科学计数法、docker/veth 网卡、rootfs 选择、毫摄氏度），作为 P1/P4 的安全网。
- [x] **P0-8 冒烟清单固化**：把附录 A 落成 `docs/SMOKE.md`（或 CI 手工 checklist）。

### 验收标准
- 未携带凭据调用 `register` / `unregister` / `probe` / `dingtalk` 返回 401/403；携带正确凭据行为与现状一致。
- 白名单外 URL、私网地址被 `register` 拒绝；已登记的现有设备不受影响。
- 预览环境跑通附录 A 全部 6 项；线上 KV/D1 写入量不高于改造前。
- `wrangler pages deploy` 成功，`wrangler deploy --dry-run` 通过。

### 风险与回滚
- 风险：鉴权/白名单配置错误会把线上前端挡住。
- 防护：同一 Pages 部署同时上线前端与 Functions（原子）；白名单先放现有 host 再上线；先在预览域验证。
- 回滚：Pages Dashboard 回滚上一部署（无数据变更）。

---

## 3. P1 · 写入配额优化（不动 schema）

**目标**：在不变更任何表结构、不改前端的前提下，把 KV 写入从 ~58% 降到 ≤20%，D1 行写入降到 ≤1%。

### 现状账（每设备/天，cron `*/10` = 144 轮，4 台设备）
| 来源 | 库 | 现状 | P1 后 |
|---|---|---|---|
| `dev:state:{id}` put | KV | ~144（600s 节流基本每轮触发） | 48（30 分钟一轮） |
| `device:list` / `dev:meta` put | KV | ~0（仅变更时） | ~0 |
| `ingest:last_status` / `last_cleanup` | KV | ~8/天（全站） | ~8/天 |
| `samples` INSERT OR REPLACE | D1 | 144 | 48（改普通 INSERT） |
| `devices` upsert（每轮无条件刷新 `last_seen`） | D1 | 144 | ≈0–1（条件更新） |
| 30 天滚动 DELETE | D1 | 144 | 48 |
| 二级索引额外行 | D1 | +144~288 | +48~96（见 P1-4） |

### 任务
- [x] **P1-1 降频**：`worker/ingest/wrangler.toml` `crons` 由 `*/10 * * * *` 改为 `*/30 * * * *`；同步复核 `SNAPSHOT_THROTTLE`（原 `4 * 600`）与 `STATE_WRITE_INTERVAL`（原 600），保证后台兜底快照新鲜度 ≤ 采样间隔（建议快照随每轮更新），并在 README 记录新节奏。
- [x] **P1-2 `devices` 条件 upsert**：仅当 `url`/`hostname` 变化或 `last_seen` 超过 24h 才更新（`ON CONFLICT ... DO UPDATE ... WHERE` 或先读后写），稳定态 ≤1 行/设备/天。
- [x] **P1-3 `samples` 去 REPLACE**：`INSERT OR REPLACE` → `INSERT ... ON CONFLICT(device_id, ts) DO NOTHING`，避免冲突时删+插双计。
- [x] **P1-4 清理与索引**：清理改为按 `device_id + ts` 走主键范围删除（`DELETE ... WHERE device_id=? AND ts<?`）替代按 `ts` 全局删；用 D1 Metrics 实测 `rows_written` 判断 `idx_samples_ts` 是否保留（索引变更属 DDL，放 P2 迁移窗口执行）。
- [x] **P1-5 合并提交**：`samples` + `devices` + `device state` 写入合并 `env.DB.batch([...])`（只降延迟/请求，不减行数，注意 batch 语义）。
- [x] **P1-6 前端零改动**：接口与字段完全不变。

### 验收标准（4 台设备、30 分钟采样）
- KV 写入从 ~580/天 降到 **≤200/天**（实测 Dashboard 连续 48h）。
- D1 行写入从 ~1,700–2,900/天 降到 **≤600/天**。
- 历史曲线 24h / 7d / 30d 与改造前一致；实时卡片、运行时间、温度、存储无异常；`/health` 正常。
- 后台标签页兜底快照的延迟不超过一个采样周期。

### 风险与回滚
- 风险：`devices` 条件更新写错导致 `last_seen` 不更新或重复插行——用 4 台设备实跑一轮并检查 `devices`、`samples` 行数。
- 风险：快照节流与 30 分钟 cron 叠加导致后台数据过旧——先改节流常量，再改 cron。
- 回滚：还原 `wrangler.toml` 与 Worker 代码重新部署即可，无数据变更。

---

## 4. P2 · D1 单一事实源（KV → D1 收敛）

**目标**：KV 写入归零，设备表/热状态/健康记录全部归 D1；消除双写与 `cacheTtl` 延迟；删除 KV 依赖。

### 实现 schema（`migrations/0002_d1_single_source.sql`，仅新增表，不动存量表）
```sql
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
-- 采集运行记录：替代 KV ingest:last_status（每轮写 1 行，约 48 行/天；仅在 D1 不可用时才回退按节流写 KV）
CREATE TABLE IF NOT EXISTS ingest_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  duration_ms INTEGER,
  results_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_ingest_runs_ts ON ingest_runs (ts);
-- 杂项标记：替代 KV ingest:last_cleanup / alert 防抖
CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL);
```
- `devices` / `samples` 存量表沿用；`devices.id` 规则统一到 `shared/device-id`，**存量 id 不重算**。
- 兼容开关：`KV_DUAL_WRITE=0`（Pages 环境变量 + Worker var）关闭全部 KV 旁路写入；`no such table` 时 Worker batch 自动降级为只写 `samples`/`devices`，Pages 读路径自动回退 KV。
- 回退策略：未执行迁移或迁移后未切读时，线上行为与 P1 完全一致；KV 绑定与旧键保留到观察期结束。

### 任务
- [x] **P2-1 迁移脚本**：`POST /api/admin/backfill`（要求已配置 `SITE_API_TOKEN` 且 Bearer 通过）只读 KV `device:list` / `dev:meta:*` / `dev:state:*`（缺 `prev`/`lastSnapshot` 时回退 `dev:prev:*` / `device:last:*`）→ 幂等写 `device_registry`、`devices`、`device_live`；校验行数与差异（`missing_registry` / `missing_live` / `d1_only`）；不删任何 KV 键。
- [x] **P2-2 双写/双读窗口**：
  1. Worker 写 D1 `device_registry` / `device_live`（每轮）+ KV 旁路双写（`dev:state` 仍按 `STATE_WRITE_INTERVAL` 节流）；
  2. Pages Functions 读 D1 优先，无表/无数据回退 KV（`functions/_lib/store.js`）；
  3. `KV_DUAL_WRITE=0` 关闭 KV 双写；
  4. 观察 ≥7 天一致后移除 KV 绑定（删命名空间，不逐 key 删除）——**待部署后观察**。
- [x] **P2-3 边缘缓存**：`/api/nas/index`、`/api/nas/realtime` 经 `edgeCached()`（`caches.default`，仅缓存 200，TTL 20s，鉴权在缓存前），替代 KV `cacheTtl`。
- [x] **P2-4 清理与保留**：`dailyCleanup`（30 天 `samples` 删除 + `ingest_runs` 裁剪到最近 200 条 + `settings.last_cleanup`）在 UTC 03:00 的 `*/30` 轮次内联执行（免费档账号级 cron 上限 5 条；代码同时兼容独立 `0 3 * * *` 触发器，但默认部署只配 `*/30` 一条）；`*/30` 每轮照常采样。
- [ ] **P2-5 校准**：上线后 Dashboard 复核写入量（目标：KV 写 ≈0；D1 行写 ≤600/天；D1 读在 5M/天 的 5% 以内）。

### 部署顺序（上线必读）
1. 导出备份：`npm run db:export` 或 `wrangler d1 export nas-history --remote --output backups/nas-history-<时间>.sql`
2. 应用迁移：`npm run db:migrate`（`wrangler d1 migrations apply nas-history --remote`）
3. 部署 Worker（`cd worker/ingest && wrangler deploy`，`crons = ["*/30 * * * *"]`，每日清理内联在 UTC 03:00 轮次）；如需告警，配置 Worker secret `ALERT_WEBHOOK`
4. 部署 Pages（提交 main 自动部署，或 `npm run deploy`）；配置 Pages 环境变量 `SITE_API_TOKEN` / `INGEST_TOKEN` / `ALLOWED_METRICS_HOSTS` / `MAX_DEVICES` / `ALLOWED_ORIGINS`
5. 回填校验：`curl -X POST https://111daohang.pages.dev/api/admin/backfill -H "Authorization: Bearer <SITE_API_TOKEN>"` → 期望 `ok:true`、`missing_registry:[]`、`missing_live:[]`
6. 健康检查：`curl https://111daohang.pages.dev/api/health` → `ok:true`，`ingest.source:"d1"`、`registry.source:"d1"`
7. 观察 ≥7 天一致后，将 Pages / Worker 的 `KV_DUAL_WRITE` 置 `0`（KV 写入归零），再评估移除 KV 绑定

### 验收标准
- Dashboard：KV 写入连续 7 天为 0（`KV_DUAL_WRITE=0` 后）；D1 行写入稳定 ≤600/天（4 台、30 分钟）。
- 设备新增/删除后前端 ≤30s 可见（不再等 `cacheTtl`）；`probe` 仍只读。
- 历史数据连续无断层；`/health` 正常；回退开关关闭后功能无变化。

### 风险与回滚
- 风险：迁移期间双读不一致（某设备只在 KV 有记录）——`backfill` 返回差异清单并校验；部署顺序固定「迁移 → Worker → Pages → backfill」。
- 回滚：保留 KV 绑定与旧键至观察期结束；出问题先把 `KV_DUAL_WRITE` 恢复为 `1`，再回滚 Pages / Worker 版本；未迁移时所有代码自动走 KV 回退。

---

## 5. P3 · 前端外壳：路由 / 侧栏 / 工作台 / 移动端

**目标**：从“单列 + 6 个平铺标签 + 全局 NAS 卡片”升级为“外壳 + hash 路由 + 分组导航 + 工作台首页 + 统一页面骨架”，视觉风格（青蓝渐变 + 白卡）保持。

### 任务（按风险从低到高）
- [x] **P3-1 hash 路由**：`#/home`、`#/links`、`#/monitor`、`#/weather`、`#/notifications`、`#/chat`、`#/voice`、`#/settings`；刷新保留、可回退、可深链；无 hash 时默认 `#/home`。
- [x] **P3-2 壳适配层（先不动视觉）**：`handleTabs` 改由路由 + 模块注册表驱动；标签栏横向滚动不换行、活动项 `scrollIntoView`；`tabLastLoaded` 收敛为按 `entry` 记录、`iframeTabsLoaded` / `iframeTabSources` 合并为 `lazyLoadFrame` 的 `dataset` 标记；补 `role="tab"` / `aria-selected` / 键盘左右切换。
- [x] **P3-3 结构升级**：桌面 ≥1024 左侧可折叠侧栏（240px ↔ 64px），分组 工作台 / 服务 / 消息 / 工具 / 设置；工作台首页 = 卡片网格（NAS 实时概览、天气摘要、未读通知、快捷链接）；`#nas-realtime-wrapper` 从 `.tabs` 前移入工作台；`initNasModule` 的轮询随激活/可见性启停。
- [x] **P3-4 移动端**：底部导航（4 主入口 + 更多）或横向滚动顶栏（二选一，按 360/375/390/414 宽验收）；单列内容；安全区 `env(safe-area-inset-*)`。
- [x] **P3-5 iframe 模块**：去壳中壳；高度以 `100dvh - header` 计算替代 `75vh`；或聊天/语音改为独立整页路由，门户只留入口卡；`postMessage` 协议（ready / theme / notify / badge / resize / open-tab）。
- [x] **P3-6 样式与规范**：`style.css` 拆 `core.css`（tokens、布局、tabs）+ 模块 css；统一 `page-header / toolbar / empty / loading / error` 骨架；不引入 CSS 框架。
- [x] **P3-7 注册表**：`plugins/manifest.js` 字段定稿：`{ id, title, icon, group, order, route, layout: 'module' | 'page' | 'frame', entry?, frame?, css?, settingsSchema?, writesPerDay? }`。

### 落地说明（P3 实际实现）
- 新增 `core/route.js`（纯函数 `parseHash` / `resolveRoute`，可被 node 直接 import 做单测）与 `plugins/manifest.js`（`APP_PLUGINS` / `APP_GROUPS` / `APP_MOBILE_NAV`）；侧栏、标签栏、底栏、更多页、路由表全部由注册表生成。
- 三套导航断点：≥1024 左侧可折叠侧栏（状态存 `localStorage['app.sidebarCollapsed']`）；768–1023 顶部横向滚动标签栏（`role="tab"` + 左右/Home/End 键盘）；≤767 底部 4 主入口 + `#/more` 网格，`env(safe-area-inset-bottom)` 适配。
- 路由：`history.replaceState` 同步 hash（避免每条路由堆积历史），`localStorage['app.lastRoute']` 记住上次访问；无效 hash 回落 `#/home`；设置以 `#/settings` 弹层实现，关闭后回到进入前的路由。
- 轮询：`nasModule.setActive()` 只在工作台激活且 `document.hidden === false` 时每 5s 探针，离开即停；`initMonitoring` / `fetchNotifications` / `fetchWeatherData` 增加 in-flight 去重，工作台与模块共用同一次请求。
- P3-5 边界：本轮只落地**外壳侧**协议（仅接受同源 iframe、按 `e.source` 匹配）：`app:ready` 撤加载遮罩、`app:open-tab`（`/^[a-z0-9_-]{1,32}$/i` + 存在性校验）切路由、`app:resize`（320–2000px）；`theme` / `notify` / `badge` 与 iframe 子页改造留到 P4/P5。
- P3-6 边界：`core.css` 与 `modules.css` 拆分完成、`style.css` 删除；`page-header` / `empty` / `loading` 骨架已统一，`toolbar` / `error` 尚无独立组件，随 P4 模块拆分补齐。
- 回滚开关：`?legacy=1`、`localStorage['app.legacyTabs']='1'` 或 `window.LEGACY_TABS=1` → `html.legacy-tabs`，恢复「单列 + 换行标签栏 + 全局 NAS 卡片」旧布局（不含 `home` / `more` 两个新路由，均映射到 `#/links`）。
- 单测：`tests/manifest.test.js` 覆盖 `parseHash` / `resolveRoute` / 注册表字段与唯一性 / 分组与底栏自洽 / `index.html` 关键 id 与资源版本号。
- 实测反馈修正（2026-12-27）：侧栏收起时隐藏 `.nav-item-label`（此前文字被裁切）；工作台统一间距变量 `--gap-card`（NAS 卡片网格 / 工作区网格 / `#nas-realtime-wrapper` 底距共用 20→14→10px）；设置弹窗补 `h3` 与 `.settings-hint` 间距（去掉负 margin）；天气摘要增补图标 / 体感 / 湿度条 / 更新时间，最近通知改为最近 4 条列表；主资源版本号 `?v=20261227p3b`。
- 实测反馈修正（2026-12-27，NAS 卡片紧凑化）：`#nas-grid-container` 网格改为 `repeat(3, minmax(0, 1fr))` 一行三指标（≤480 隐藏瓦片图标、字号/间距再收紧）；卡片容器 padding 15px 20px → 10px 14px 12px；每张卡片 6 个指标瓦片（CPU+运行时长 / 内存 / 温度 / 存储 / 上传 / 下载，上传与下载拆为独立瓦片，避免长速率串被截断）；所有数值加 `title` 完整文本兜底；主资源版本号 `?v=20261227p3c`。
- 实测反馈修正（2026-12-28，手机端聊天室 / 精灵语音内容页）：
  - `css/core.css`：`.tab-content.iframe-tab.active` 的 `100dvh` 高度补 `100vh` 兜底（旧手机浏览器 / App 内置 WebView 不认 `dvh` 时整条声明被丢弃 → iframe 塌陷成 150px 细条）；`css/modules.css` 的 `.settings-modal` `90dvh` 同步补 `90vh`。
  - `tmjlchat.html`（精灵语音）：`#msg-input` / `#person-select` 补 `min-width: 0`（flex 子项默认 `min-width: auto`，输入框按默认 20 字符宽度撑开把「发送」挤出容器），并加 `≤480px` 媒体查询收紧输入区、选择框、按钮 → 门户内 iframe 宽 300–370px 时「发送」完整可见。
  - `yychat-chat/index.html`（聊天室）：加 `≤560px` 媒体查询 —— 左侧 76px 侧栏改为顶部工具条（聊天 / 离开），聊天区占满整宽；`#text` 补 `min-width: 0`；收紧气泡、输入区、大表情字号。
  - `script.js`：新增 `initMobileMusicPlayerCollapse()` —— ≤767px 时第三方音乐播放器（myhkw，300px 宽 fixed 浮层）展开即自动点其自带收起按钮（`.switch-player`），音乐继续播放、左缘留把手，不再遮挡底栏与聊天 / 语音输入区；用户手动点过开关后不再自动收起。
  - 版本号：`plugins/manifest.js` 两个 iframe 地址（`yychat-chat/index.html?v=`、`tmjlchat.html?v=`）与 `index.html` / `README.md` 主资源统一升为 `20261228p3d`（`_headers` 对两子页 immutable，必须换查询串才能让旧缓存失效）。
- 实测反馈修正（2026-12-28，聊天室去侧栏 + 浅色底）：
  - `yychat-chat/index.html`：删除 `#sidebar`（76px 左侧栏 / ≤560px 顶部工具条）及 `.nav-btn*` 样式，`#app` 改为纵向单列，`#chat-view` 占满整宽；「离开」入口收进 header 右侧（`#leave-btn`，JS 绑定不变），点「离开」仍回到登录 gate。
  - 内部配色对齐精灵语音（`tmjlchat.html`）：body `#f5f5f5`（去掉 `#1a2980→#26d0ce` 渐变）、header `#ededed` + `#ddd` 下边框、`#messages` 透明、`#composer` `#f7f7f7` + `#ddd` 上边框、`.sys` 白底细边框、`.icon-btn` 白底；登录卡片改白底细边框 + 浅阴影（去掉 backdrop-filter）；气泡仍为「自己渐变 / 对方白底细边框」。
  - 版本号：主资源与 `plugins/manifest.js` 两个 iframe 地址统一升为 `20261228p4c`（`_headers` 对 `/yychat-chat/*` immutable，必须换查询串）。
  - 验证：无头 Edge + CDP 7/7（#sidebar 不存在、聊天区宽=视口宽无横向溢出、body/header/messages/composer 背景色符合预期、离开按钮在 header 可见且点击回到 gate、桌面 1440 正常）；截图 `.shots/chat-fix-390.png` / `chat-fix-1440.png`。


### 验收标准
- 6 个功能逐项与现状一致；桌面 + 移动端（真机或 DevTools）无横向溢出、无遮挡；刷新/返回/深链正确。
- 控制台无报错；首屏阻塞请求不增加；离开模块后其轮询停止（DevTools Network 验证）。
- 单次部署可回滚（纯前端，无数据变更）；首次上线用开关 `LEGACY_TABS=1` 保留旧布局一版。

### 风险与回滚
- 风险：一次性改动布局与逻辑耦合大——拆成 P3-1/P3-2 先上（几乎无视觉变化），验证一周后再上 P3-3/P3-4。
- 回滚：Pages 回滚上一部署；旧布局开关兜底。

---

## 6. P4 · 插件化与代码拆分（行为不变）

**目标**：新功能 = “一个自包含目录 + manifest 一行”，外壳不再随功能增长。

### 任务
- [x] **P4-1 前端拆分**：`script.js` 按现有分段迁移为 `plugins/{links,monitor,notifications,weather,chat,voice}/index.js`；`ctx` 提供 `api / poll / events / ui / charts / settings / badge`；逻辑平移而非重写，`escapeHtml / fetchWithTimeout / fetchWithRetry / registerChart` 收进 `core/`。
- [x] **P4-2 设置中心**：齿轮弹窗升级为设置页；NAS 源、通知、天气、聊天配置按 `settingsSchema` 自动渲染。
- [x] **P4-3 后端共享层**：`shared/` 收敛 `parse.js`（`functions/_lib/parse.js` 与 Worker 内联两份合一）、`device-id.js`、`sanitize.js`；`functions/_lib/{http,auth,validate}.js` 统一 `json()/错误/CORS/校验`。
- [x] **P4-4 接口语义化**：`GET/POST/DELETE /api/nas/devices` 替代 `index/register/unregister`；旧路径保留薄别名一版并标注废弃；`history/probe/realtime/dingtalk` 路径不变。
- [x] **P4-5 cron 注册表**：`worker/ingest/src/schedules.js` `[{ cron, handler }]`，`scheduled` 按 `event.cron` 分发；写预算校验（manifest 的 `writesPerDay` 与任务实际写入比对）。
- [x] **P4-6 单测补齐**：`parse`、`device-id`、history 分桶边界、dingtalk 去重（依赖注入 mock）。

### 落地说明（P4-1 实际实现，2026-12-28）
- 基础层：`core/util.js`（`window.AppCore`：`escapeHtml` / `fetchWithTimeout` / `fetchWithRetry` / `promiseAllLimited` / Chart 注册表 / `getApiToken` / `setApiToken` / `apiFetch` / `isMobile` 实时 getter）；`core/plugins.js`（`window.AppPlugins`：`register / get / ids`，钩子 `init(ctx)`（返回值挂 `ctx.plugins[id]`）、`onActivate(ctx)`、`onMessage(msg, sourceFrame, ctx)`）。
- 插件目录（每个模块一个自包含文件，逻辑自 `script.js` 平移）：`plugins/links`（站点计数 / 页脚年份 / 工作台快捷链接）、`plugins/notifications`（通知列表 + 工作台摘要）、`plugins/weather`（最新天气 / 趋势图 + 工作台摘要与 10 分钟缓存）、`plugins/monitor`（UptimeRobot + NAS 历史趋势；保留全局 `window.toggleDetailChart` 供内联 onclick）、`plugins/nas`（顶部实时卡片 + 设置弹窗 DOM 与设备登记/注销；轮询随「工作台激活 + 页面可见」启停）、`plugins/chat` / `plugins/voice`（iframe 声明与懒加载，`onMessage` 预留）、`plugins/home`（问候语 + 摘要调度）。
- 外壳 `script.js` 只保留：hash 路由与导航渲染（侧栏 / 标签栏 / 移动底栏 / 更多）、iframe 懒加载与 `postMessage` 协议（处理内置消息后按 `data-plugin` 分发 `onMessage`）、设置弹层路由、时间显示、手机端音乐播放器自动收起；`ctx` 暴露 `core / api / ui / charts / frame / route / state / plugins`。
- 行为不变：`tabLastLoaded` 10 分钟过期、各模块 in-flight 去重、`?legacy=1` 回滚布局、工作台与模块共用同一次通知/天气请求；`index.html` 脚本顺序为 route → util → plugins → manifest → 功能插件（home 最后）→ `script.js`，主资源与 `plugins/manifest.js` 两个 iframe 地址统一升为 `?v=20261228p4a`（P4-2 起统一为 `20261228p4b`）。
- 验证：`npm test` 31/31、`npm run lint` 35 JS + 1 JSON、`node --check` 全部通过；无头 Edge 实测 `#/home` / `#/links` / `#/monitor`（7 张服务卡 + NAS 历史区块）/ `#/notifications`（50 条）/ `#/weather`（4 卡片 + 4 图）/ `#/chat` / `#/voice`（iframe 懒加载带 `data-plugin`）/ `#/settings`（弹层打开）/ `?legacy=1#/home`（回落 `tab-links` + 旧标签栏）均正常。

### 落地说明（P4-2…P4-6 实际实现，2026-12-28）
- **P4-2 设置中心**：新增 `plugins/settings/index.js`（`ctx.plugins.settings`：`open / close / isOpen / render`），按 `plugins/manifest.js` 中 `settings` 的 `settingsSchema` 动态渲染 `#settings-modal-content`；字段：`key / label / type('url' | 'password' | 'text' | 'devices') / domId? / buttonId? / placeholder? / hint? / actionLabel?`。`index.html` 不再硬编码设置表单与设备列表 DOM；弹窗打开后派发 `settings:open`（业务插件回填令牌 / 拉取设备列表），表单提交派发 `settings:submit { key, value, input, form }`（业务插件按 key 处理）。`plugins/nas` 改为在内容容器上事件委托，不再操作弹窗开关；开关归外壳路由（`#/settings`）与 `plugins/settings`，关闭按钮 / 遮罩 / Esc 统一走 `ctx.route.closeSettings()`，顶栏齿轮由 `script.js` 绑定 `navigateTo('settings')`。当前 schema 3 项：`nas.url`（添加 metrics 地址）、`api.token`（接口访问令牌）、`nas.devices`（当前监控列表）；后续通知 / 天气 / 聊天配置只需在 schema 追加字段并在对应插件监听 `settings:submit`。
- **P4-3 共享层**：新增 `shared/parse.js`（唯一 `parseVmMetrics`）、`shared/device-id.js`（`deviceIdFor / sanitizeIdSegment / GENERIC_HOSTNAMES`）、`shared/sanitize.js`（`clampPct / sanitizeTemp / safeRate / round / MAX_NET_BPS`）；`functions/_lib/{parse,device-id,sanitize}.js` 改为转发导出；`worker/ingest/src/index.js` 直接 import `shared/*`（删除 Worker 内联解析器与重复清洗函数）。`functions/_lib/http.js` 新增 `errorResponse(code, status)` / `preflight(request, env)`，`corsHeaders` 允许方法补 `DELETE`；`functions/_lib/validate.js` 新增 `DEVICE_ID_RE` / `isValidDeviceId` 与 `device_id_required` / `method_not_allowed` 文案；`functions/api/nas/probe.js` 改用 `_lib/sanitize.js`（响应结构不变）。
  - **部署方式变更**：Worker 现依赖仓库根 `shared/`，Cloudflare Dashboard「编辑代码」单文件粘贴不再适用，需在 `worker/ingest` 目录执行 `wrangler deploy` 打包部署（已 `wrangler deploy --dry-run` 验证，产物含共享解析器与 schedules）。
- **P4-4 接口语义化**：新增 `functions/_lib/devices.js`（`listDevices / addDevice / removeDevice`）与 `functions/api/nas/devices.js`：`GET` 列表（20s 边缘缓存）、`POST {url}` 登记（同 URL 幂等返回 `existed:true`，超 `MAX_DEVICES` 默认 10 返回 409 `too_many_devices`）、`DELETE` 支持 JSON `{device_id}` 或 `?device_id=` 注销、`OPTIONS` 预检、其余 405 + `Allow`；错误统一 `{ok:false,error,message}`（`invalid_json` / `device_id_required` / `too_many_devices` / `storage_unavailable`）。旧路径 `/api/nas/index`（GET/POST/DELETE）、`/api/nas/register`（仅 POST）、`/api/nas/unregister`（仅 POST）保留为薄别名并标 `@deprecated`，返回结构与旧版一致；前端 `plugins/nas` 与 `plugins/monitor` 改调 `/api/nas/devices`。
- **P4-5 cron 注册表**：新增 `worker/ingest/src/schedules.js`（`SCHEDULES / resolveJobs(cron, scheduledTime) / estimateDailyWrites(deviceCount) / INGEST_CRON / DAILY_CRON`）；`scheduled()` 按 `event.cron` 分发，UTC 03:00 的采样轮次先清理后采样；未注册 cron 记 `console.warn` 后空跑。写预算：采样 48 轮/天，单设备约 146 行/天（`ingest_runs` 48 + `samples` 48 + `devices` 1 + `device_live` 48 + `settings` 1），10 台约 1019 行/天，远低于 D1 免费档 10 万行/天；`wrangler.toml` 的 crons 仍只保留 `*/30`（清理在轮次内联执行）。
- **P4-6 单测**：新增 `tests/{device-id,devices,dingtalk,history,schedules}.test.js`；`functions/api/nas/history.js` 抽出具名纯函数（`normalizeRange / rangeToSec / bucketFor / pickDevices / RANGE_SECONDS / RANGE_BUCKETS / MAX_HISTORY_DEVICES`，`hasOwnProperty` 防原型）供直接测试，`onRequestGet` 行为与响应结构不变。
- **验证（2026-12-28）**：`npm test` 72/72、`npm run lint` 48 JS + 1 JSON、`wrangler deploy --dry-run` 通过；无头 Edge（本地静态服务 + CDP）验证 `#/settings`：齿轮打开 → 3 字段动态渲染 → 令牌保存到 `localStorage['site.apiToken']` → `nas.url` 提交经 `settings:submit` 发 `POST /api/nas/devices`（带 Bearer）→ 关闭按钮 / Esc / 遮罩关闭并还原焦点与路由 → 路由切换自动关闭；`#/home` / `#/monitor` / `#/notifications` / `#/weather` / `#/chat` / `#/voice` / `?legacy=1#/settings` 无异常（本地静态服务无 Functions，`/api/nas/probe` 404 属预期）。主资源与 `plugins/manifest.js` 两个 iframe 地址版本号统一升为 `?v=20261228p4b`。

### 验收标准
- 演示 PR：新增一个示例插件只改动“插件目录 + manifest 一行 + 后端目录”，外壳零改动；移除后无残留。
- 旧接口别名可用；API 返回结构与现状一致；KV/D1 写入量不高于 P2 后水平。
- 单测在 CI 通过（P6 接入前本地可跑）。

### 风险与回滚
- 风险：拆分时逻辑漂移——每个模块迁移后逐项比对原行为；页面按附录 A 回归。
- 回滚：Pages / Worker 各自回滚；旧路径别名保持期间不需回滚前端。

---

## 7. P5 · 功能域合并与安全深化

**目标**：把“通知 / 聊天室 / 精灵语音”收敛到统一消息域，并补齐聊天与传声筒的鉴权短板。

### 任务
- [ ] **P5-1 消息中心（先壳后内核）**：统一样式、未读计数、通知入口、设置项；三类消息先各自为 channel，不改传输。
- [ ] **P5-2 聊天室鉴权**：公共 EMQX MQTT → 带房间 token 或迁移到自有 WS（Worker + Durable Object，按免费额度评估）；限制消息大小与类型；图片 dataURL 大小上限。
- [ ] **P5-3 钉钉推送服务端化**：由消息到达/服务端事件触发，客户端去重只保留 UI 效果，防止任意刷推送；复用四层去重。
- [ ] **P5-4 精灵语音鉴权**：`tmjlchat.html` 密码不再存 `localStorage` 明文，改服务端签发短期 token/HttpOnly cookie；`/clear`、`/history` 加鉴权——**需与 `tm-api` 后端同步改造**（不在本仓库，需单独立项）。
- [ ] **P5-5 运行时二选一评估**：默认维持“Pages Functions + 独立 Worker”（源站对 Worker 出口 403，已验证 Pages 出口可抓）；仅当源站放行 Worker 出口后再评估单 Worker 方案，评估结论写入 ADR。

### 验收标准
- 未登录/无 token 无法读历史消息、无法清空；钉钉推送只由服务端触发且不重复。
- 三类消息在同一入口可读、未读数正确；原聊天/语音入口仍可用（重定向或保留）。
- 安全项逐条有对应测试或验证记录。

### 风险与回滚
- 风险：跨仓库改造（`tm-api`）与公共 MQTT 迁移影响面大——分两期：先前端/网关侧加 token 校验并兼容旧格式，再切传输。
- 回滚：各子项独立开关；传输迁移保留旧通道一个过渡版本。

---

## 8. P6 · 质量闭环与运维

- [ ] **P6-1 CI**：`.github/workflows/ci.yml`：install → lint → unit test → `wrangler pages deploy --branch=<pr>` 预览 / `wrangler deploy --dry-run`。
- [ ] **P6-2 Lint/Format**：biome 或 eslint + prettier，仅覆盖改动文件，不做全仓格式化以免噪音。
- [ ] **P6-3 可观测**：`/api/health` 聚合最近 `ingest_runs` + 采样新鲜度；ingest 连续失败达阈值时用现有钉钉 webhook 告警（带防抖）；Worker `console.log` 结构化。
- [ ] **P6-4 备份**：每周 `wrangler d1 export` 存档（本地或私有仓库 artifact）；上线前手工导出一次。
- [ ] **P6-5 版本自动化（可选）**：静态资源 hash 文件名（esbuild/vite）替代手工 `?v=` 递增；在此之前仍沿用 `?v=` 并写入发布检查单。
- [ ] **P6-6 文档**：ADR（KV→D1、鉴权方案、运行时选择）、runbook（配额告警、回滚、迁移）。

---

## 附录 A · 冒烟清单（每次部署前在预览地址执行）

| # | 功能 | 检查点 |
|---|---|---|
| 1 | 常用网站 | 3 组链接可点、计数 `site-count` 正确、“百度一下”搜索可用 |
| 2 | 聊天室 | 进入房间、发文本、大表情动画、画板发送、DingTalk 图标为成功 |
| 3 | 精灵语音 | 登录、拉取历史、发送消息（文本）/语音播放 |
| 4 | 服务监控 | 实时卡片数值刷新、运行时间、历史图 24h/7d/30d 切换、添加/删除设备 |
| 5 | 我的通知 | 列表加载、刷新按钮、空/错状态 |
| 6 | 天气仪表盘 | 当前卡片、温度/湿度趋势图、tooltip |
| 7 | 路由/深链（P3 后） | 刷新保留、回退、移动端无横向溢出 |
| 8 | 写入量 | Dashboard 当日 KV/D1 写入不超过阶段红线 |

## 附录 B · 发布与回滚检查单

- [ ] 变更说明：影响面 / 是否涉及 schema / 是否涉及前端 / 是否涉及 Worker
- [ ] 本地或预览验证通过（附录 A）
- [ ] 数据类：已导出备份；迁移先行；回退开关可用
- [ ] 发布顺序：见各阶段（P2 为 Worker 先、Pages 后；其余同时或纯前端）
- [ ] 观察 24–48h：`/health`、Dashboard 写入量、控制台错误
- [ ] 回滚步骤已写在 PR 描述中（Pages Dashboard 回滚 / `wrangler rollback`）

## 附录 C · 明确不做

- 不引入 SPA 框架、微前端、Module Federation（原生 ESM + manifest 足够）。
- 不做远端插件市场/从数据库动态加载 manifest（安全面与版本兼容成本不值）。
- 不为了指标重构已稳定的外部服务（`jy-api`、`up-api`、`tq-api` 等），仅在需要鉴权时联合改造。
- 不把定时任务塞进 Pages Functions（平台不支持 Cron Triggers）。
- 不提前升级付费套餐：先按本路线图把 KV 写入降到 0、D1 控制在 1% 以内。

---

## 变更记录

| 日期 | 内容 |
|---|---|
| 2026-12-27 | 初版：P0–P6 阶段、验收标准、写入预算与回滚预案 |
| 2026-12-27 | P0 完成（接口鉴权、SSRF 校验、CORS 收紧、测试与 lint 基线、SMOKE/ROADMAP） |
| 2026-12-27 | P1 完成（cron 30min、samples 去 REPLACE、devices 条件 upsert、主键范围清理、batch） |
| 2026-12-27 | P2 代码完成（`migrations/0002`、`store.js`、`edgeCached`、backfill、`/api/health`、Worker D1 单一事实源 + `KV_DUAL_WRITE` 开关 + 每日清理 Cron）；待部署与 Dashboard 校准 |
