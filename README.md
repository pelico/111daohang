# 111daohang · 个人导航中心

> Valar Morghulis —— 自用的 Cloudflare 全栈门户：导航、NAS 监控、家庭消息、天气与聊天室。

本仓库同时是一份**改造中的项目**：线上功能完整可用，后续按 [docs/ROADMAP.md](docs/ROADMAP.md) 分阶段做规范化改造（安全加固、写入配额优化、KV→D1 收敛、前端外壳与插件化）。改造原则是**每一步都可独立部署、独立回滚，不破坏现有 6 个功能**。

---

## 现状总览

- **形态**：纯静态前端（无框架、无构建）+ Cloudflare Pages Functions + 一个定时 Worker。
- **功能标签（6 个）**：常用网站 / 聊天室 / 精灵语音 / 服务监控 / 我的通知 / 天气仪表盘。
- **运行时**：Cloudflare Pages（静态 + Functions）、Workers（cron）、D1（历史）、KV（设备表与实时快照）。

### 架构

```mermaid
flowchart LR
  B[浏览器 Portal<br/>index.html + script.js] -->|同源 /api/nas/*<br/>/api/dingtalk| P[Cloudflare Pages<br/>静态站 + Functions]
  B -->|iframe| C[yychat-chat<br/>公共 EMQX MQTT]
  B -->|iframe| T[tmjlchat.html<br/>精灵语音 / 家庭传声筒]
  P -->|查历史 / 读写| D[(D1: samples · devices<br/>P2: device_registry · device_live · ingest_runs · settings)]
  P -->|P2 前回退 / 迁移期旁路| K[(KV)]
  P -->|Webhook| DING[钉钉机器人]
  W[Worker ingest<br/>cron */30 + 每日 03:00 清理] -->|HTTP 调 /api/nas/probe| P
  W -->|写采样 / 状态| D
  W -.->|P2 双写窗口（KV_DUAL_WRITE）/ 回退| K
  B -->|HTTPS| EXT[外部自建 API<br/>通知 jy-api · 监控 up-api<br/>天气 tq-api · tm-api · metrics 源]
```

### 模块与文件

| 模块 | 位置 | 说明 |
|---|---|---|
| 主面板 | `index.html` `script.js` `core/route.js` `core/util.js` `core/plugins.js` `plugins/manifest.js` `plugins/*/index.js` `css/core.css` `css/modules.css` `_headers` | P4-1 起为「外壳 + 注册表 + 功能插件」：侧栏（≥1024）/ 顶部标签栏（768–1023）/ 底部导航（≤767）均由 `plugins/manifest.js` 生成；`script.js` 只保留路由、导航、iframe 懒加载与 `postMessage`、设置弹层路由、播放器收起；工具收口到 `core/util.js`（`AppCore`），业务模块在 `plugins/{settings,links,notifications,weather,monitor,nas,chat,voice,home}/index.js`（通过 `AppPlugins.register` 注册，`ctx` 注入 `core/api/ui/charts/frame/route/state`）；NAS 轮询仅工作台激活且页面可见时启停；旧布局开关 `?legacy=1` / `LEGACY_TABS=1`。P4-2 起设置弹窗内容由 `plugins/settings` 按 manifest 的 `settingsSchema` 动态渲染（`settings:open` / `settings:submit` 事件协议，业务插件不改弹窗 DOM） |
| NAS 同源接口 | `functions/api/nas/*.js` `functions/_lib/{devices,sanitize,parse,device-id,auth,validate,http,store}.js` `shared/{parse,device-id,sanitize}.js` | 新接口 `/api/nas/devices`（`GET` 列表 / `POST {url}` 登记 / `DELETE`（JSON `{device_id}` 或 `?device_id=`）注销，错误统一 `{ok:false,error,message}`）；`index` `register` `unregister` 为兼容旧版的薄别名（已标 `@deprecated`）；`probe` 只读、不写库；P2 起读 D1 优先、回退 KV，`devices` 列表与 `realtime` 边缘缓存 20s；解析 / 设备 id / 数值清洗的**唯一实现**在仓库根 `shared/`，Functions 与 Worker 共用 |
| 管理与健康检查 | `functions/api/health.js` `functions/api/admin/backfill.js` | `GET /api/health` 公开聚合健康；`POST /api/admin/backfill` 一次性 KV→D1 回填（需 `SITE_API_TOKEN`） |
| 采集 Worker | `worker/ingest/src/index.js` `worker/ingest/src/schedules.js` `wrangler.toml` | 每 30 分钟经 Pages `probe` 取数，BigInt 差分算速率（解析 / 清洗复用根目录 `shared/`）；写 D1（samples/devices + P2 表）并保留 KV 双写窗口；`schedules.js` 为 cron 注册表（`resolveJobs(cron, scheduledTime)` 分发，UTC 03:00 的 30 分钟轮次先清理后采样；写预算 `estimateDailyWrites()`：单设备约 146 行/天、10 台约 1019 行/天）；可选 `ALERT_WEBHOOK` 失败告警（1 小时防抖） |
| 钉钉代理 | `functions/api/dingtalk.js` | 四层去重后转发钉钉 webhook（`DINGTALK_WEBHOOK`） |
| 聊天室 | `yychat-chat/index.html` `sw.js` | 公共 MQTT 通道、画板、表情、Web Notification；调用同源 `/api/dingtalk` |
| 精灵语音 / 传声筒 | `tmjlchat.html` | 调 `https://tm-api.111312.xyz`（后端不在本仓库） |
| 外部服务 | — | `jy-api` 通知、`up-api` 监控聚合、`tq-api` 天气、`tm-api` 传声筒、各 metrics 源 |

---

## 平台确认：全部可在 Cloudflare Pages 免费档实现

- 静态资源与 Functions（根目录 `functions/` 文件路由）随同一次 Pages 部署**原子发布**，前后端同版本上线。
- D1 / KV 绑定、Cache API（`caches.default`）、加密环境变量均在 Pages 免费档可用。
- 定时任务（cron）继续由独立 Worker 承担 —— Pages Functions 不提供 Cron Triggers。
- 前端插件化用**原生 ES Module + manifest + hash 路由**即可，无需 SPA 框架、无需付费套餐、无需额外服务；hash 文件名等构建能力为可选项。
- 结论：**不需要更换宿主平台**；本路线图没有引入任何付费依赖。

---

## 部署与配置

### Pages（主站与接口）

- 构建命令：留空；输出目录：`/`（仓库根目录）。
- 绑定：D1 `DB`、KV `KV`（P2 观察期结束后移除 KV）。
- 环境变量（在 Pages → 项目 → Settings → Environment variables 配置，Production 与 Preview 都配）：

| 变量 | 用途 | 说明 |
|---|---|---|
| `DINGTALK_WEBHOOK` | 钉钉机器人 webhook | 已使用 |
| `SITE_API_TOKEN` | 浏览器端接口令牌 | 配置后 `/api/nas/*`、`/api/dingtalk`、`/api/admin/backfill` 需 `Authorization: Bearer`；未配置保持开放（兼容模式）。前端「设置 → 接口访问令牌」填写同一值 |
| `INGEST_TOKEN` | Worker → `/api/nas/probe` 机器令牌 | Pages 环境变量与 Worker secret 配同值；`probe` 接受 `X-Ingest-Token` |
| `ALLOWED_METRICS_HOSTS` | 登记主机白名单 | 逗号分隔，支持 `*.example.com`；留空=允许任意 https 公网主机（仍拦截内网/环回/元数据） |
| `MAX_DEVICES` | 设备上限 | 默认 10 |
| `ALLOWED_ORIGINS` | CORS 白名单 | 仅对列出的 Origin 回 `Access-Control-Allow-Origin`；同源调用无需配置 |
| `KV_DUAL_WRITE` | P2 双写窗口开关 | 默认开启；观察期后置 `0` 关闭 Pages/Worker 的 KV 旁路写入（KV 写入归零） |

### Worker（`worker/ingest`）

- 部署：`cd worker/ingest && wrangler deploy`（**必须用 wrangler 打包部署**：P4-3 起 Worker import 仓库根 `shared/`，Cloudflare Dashboard「编辑代码」单文件粘贴不再适用）
- 绑定：D1 `DB`、KV `KV`；变量：`METRICS_URL`（默认/保底源）、`PROBE_URL`、`KV_DUAL_WRITE`（可选，`0` 关闭 KV 旁路）
- Secret：`INGEST_TOKEN`（与 Pages 同值）、`ALERT_WEBHOOK`（可选，连续失败告警 webhook，1 小时防抖）
- 定时：`crons = ["*/30 * * * *"]`（30 分钟采样；UTC 03:00 的轮次先内联执行每日清理/裁剪再采样。免费档每账号最多 5 条 cron 触发器，不能为清理再加第二条）；cron → 任务的分发在 `worker/ingest/src/schedules.js`（`SCHEDULES` / `resolveJobs`），新增定时任务只改注册表
- 健康检查：`GET <worker>/health`（最近一轮采集状态，D1 `ingest_runs` 优先回退 KV）

### P2 上线步骤（KV → D1）

```bash
# 1. 备份 D1（等价于 `npm run db:backup`）
wrangler d1 export DB --remote -c worker/ingest/wrangler.toml --output backups/nas-history-$(date +%Y%m%d-%H%M).sql
# 2. 应用 P2 迁移（新增 device_registry / device_live / ingest_runs / settings）
npm run db:migrate
# 3. 部署 Worker（新 cron 与 D1 写入）
cd worker/ingest && wrangler deploy
# 4. 部署 Pages（提交 main 自动部署）
# 5. 校验回填（只读 KV，幂等，可重复执行）
curl -X POST https://111daohang.pages.dev/api/admin/backfill -H "Authorization: Bearer $SITE_API_TOKEN"
# 6. 健康检查
curl https://111daohang.pages.dev/api/health
```

> 未执行迁移前，所有代码自动回退 KV，线上行为不变；观察 ≥7 天一致后置 `KV_DUAL_WRITE=0`。

### 本地开发

```bash
# 测试与静态检查
npm test          # node --test（parse / security / store / manifest+route / device-id / devices / dingtalk / history / schedules）
npm run lint      # 语法、密钥文件、宽 CORS、JSON 校验

# 主站 + Functions（需要 Pages 项目绑定的 D1/KV，本地用 --d1/--kv 指定或先创建本地库）
npm run dev       # wrangler pages dev . --d1=DB --kv=KV

# 本地应用迁移
wrangler d1 migrations apply nas-history --local

# 手动触发 Worker 定时逻辑
cd worker/ingest && wrangler dev --test-scheduled
curl "http://localhost:8787/cdn-cgi/handler/scheduled"
```

### 前端路由与旧布局开关（P3）

- **路由**：hash 路由 `#/home`（工作台）、`#/links`、`#/monitor`、`#/notifications`、`#/chat`、`#/voice`、`#/weather`、`#/settings`（设置弹层）、`#/more`（移动端「更多」）；无 hash 默认 `#/home`，无效 hash 回落 `#/home`；`history.replaceState` 同步 hash，`localStorage['app.lastRoute']` 记住上次非弹层路由。
- **注册表**：`plugins/manifest.js` 导出 `window.APP_PLUGINS`（`{ id, title, icon, group, order, route, layout, entry, frame?, settingsSchema?, writesPerDay }`）、`APP_GROUPS`、`APP_MOBILE_NAV`；新增/调整模块只改注册表与 `index.html` 中对应 `entry` 视图。`settingsSchema` 字段：`key / label / type('url'|'password'|'text'|'devices') / domId? / buttonId? / placeholder? / hint? / actionLabel?`，由 `plugins/settings` 自动渲染为设置弹窗字段。
- **响应式导航**：≥1024 左侧可折叠侧栏（240↔64，`localStorage['app.sidebarCollapsed']`）；768–1023 顶部横向滚动标签栏；≤767 底部导航 4 主入口 + 更多（安全区 `env(safe-area-inset-bottom)`）。
- **旧布局兜底**：`?legacy=1` 或 `localStorage['app.legacyTabs']='1'` 或 `window.LEGACY_TABS=1` 时给 `<html>` 加 `legacy-tabs`，恢复一版「单列 + 换行标签栏 + 全局 NAS 卡片」旧布局（`home`/`more` 回落到 `#/links`）。
- **iframe 模块**：`chat` / `voice` 仍为 iframe，懒加载 + 高度 `calc(100dvh - var(--frame-offset))`；外壳侧 `postMessage` 协议仅接受同源且 `e.source` 匹配的 iframe：`app:ready`、`app:open-tab`（限 `[a-z0-9_-]{1,32}` 且路由存在）、`app:resize`（320–2000px）。

---

## 配额预算（Workers Free）

免费档限额（全账号共享，UTC 0 点重置）：**KV** 1,000 writes/day、1,000 deletes/day、100,000 reads/day；**D1** 100,000 rows written/day、5,000,000 rows read/day、5 GB 存储。D1 按**行**计费：每条 INSERT/UPDATE/DELETE 各算一次，每个二级索引再加一行。

| 阶段 | KV 写入/天（4 台设备） | D1 行写入/天 | 说明 |
|---|---|---|---|
| 现状（10 分钟采样） | ~580（58%） | ~1,700–2,900（2–3%） | KV 是瓶颈；D1 每轮重复 upsert `devices`、`OR REPLACE`、清理删除、索引 |
| P1 后（30 分钟采样 + 砍写放大） | ~190（19%） | ~400（0.4%） | 不改 schema、前端无感 |
| P2 后（热状态迁 D1） | **0** | ~580（0.6%） | KV 留给其他项目；D1 余量 >99% |

**写入纪律**：`probe` 永远只读；所有写只发生在 cron 或用户显式操作；新增功能必须在 manifest / 评审中声明写预算。

---

## 已知风险（待路线图处理）

- `SITE_API_TOKEN` 为客户端可见令牌，不是强安全边界（仅防误调）；强边界需接入 Cloudflare Access → **P5/可选**
- P2 尚未上线：需按「P2 上线步骤」执行迁移 + 回填 + 健康检查，观察 7 天后关闭 `KV_DUAL_WRITE`
- `tmjlchat.html` 密码存 `localStorage`、`/clear` 无鉴权、`/history` 明文轮询 → **P5**（需连同 `tm-api` 后端）
- 聊天室基于公共 MQTT broker、主题可猜、无鉴权 → **P5**
- ~~重复代码：`parse.js` 两份、Worker 内联单文件~~ → **P4-3 已收口**：唯一实现在 `shared/{parse,device-id,sanitize}.js`，Functions 转发导出、Worker 直接 import（代价：Worker 需 `wrangler deploy` 打包部署）
- 静态资源仍用手工 `?v=` 版本号（`_headers` 对 `/css/*`、`/core/*`、`/plugins/*`、`/script.js*`、`/yychat-chat/*`、`/tmjlchat.html*` 设为 immutable）→ **P6-5** 或每次发布递增（P4-2 起主资源统一为 `?v=20261228p4b`，改动任意资源须同步改 `index.html` 中的版本号与 `plugins/manifest.js` 两个 iframe 地址）

---

## 改造路线图摘要

| 阶段 | 主题 | 线上行为变化 | 风险 | 状态 |
|---|---|---|---|---|
| P0 | 安全止血 + 工程基线 | 仅接口鉴权（前端同批发布） | 低 | 已完成 |
| P1 | 写入配额优化（不动 schema） | 无（仅采集频率与写入节流） | 低 | 已完成 |
| P2 | KV → D1 单一事实源 | 无（设备增删更及时） | 中 | Worker 已部署并校准；待配置 Pages 环境变量与实测 |
| P3 | 前端外壳：路由 / 侧栏 / 工作台 / 移动端 | 有（布局升级） | 中 | 代码完成，待线上实测（`?legacy=1` 可回滚旧布局） |
| P4 | 插件化与代码拆分（manifest / shared / 路由语义化 / 设置中心） | 无 | 低 | 代码完成，待线上实测（Worker 需 `wrangler deploy` 重新部署） |
| P5 | 功能域合并与安全深化（消息中心、聊天鉴权、钉钉服务端化、精灵语音鉴权、运行时 ADR） | 有 | 中高 | 待开始 |
| P6 | 质量闭环（CI、测试、可观测、备份） | 无 | 低 | 待开始 |

完整的任务清单、验收标准、风险与回滚预案见 **[docs/ROADMAP.md](docs/ROADMAP.md)**。

---

## 改造守则（生产级）

1. **一次只做一件事**：每个 PR 单一主题，改动范围写清楚，附验证步骤与回滚方式。
2. **先预览再生产**：Pages 每次部署先生成预览地址，按冒烟清单验证后再升生产；Worker 变更先跑 `--dry-run`。
3. **发布可原子、回滚有退路**：Pages 在 Dashboard 回滚上一版本；Worker 用 `wrangler rollback`；涉及数据的变更必须保留旧路径/旧存储直至观察期结束。
4. **数据变更走扩展-迁移-收缩**：先建新表/新键 → 双写或双读 → 校验一致 → 切读 → 观察 ≥7 天 → 才删旧。
5. **不删生产数据**：清理旧 KV 键改用删命名空间，不做逐 key 删除（删除同样计入 KV 配额）。
6. **配额红线**：任何阶段不得让 KV 写入超过 30%（为其他项目留量）；D1 写入控制在 1% 以内。
7. **密钥与配置**：一律走环境变量/secret；仓库只留 `.example`。
8. **接口兼容**：对外接口变更保留旧路径别名至少一个版本，或前后端同批发布并在 README 记录。
