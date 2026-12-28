# 冒烟清单（Smoke）

部署前在**预览地址**（或本地 `wrangler pages dev`）逐项执行；线上发布后再快速复核 1–5。
每项通过打勾；任一项失败先回滚再排查（Pages Dashboard 回滚上一部署；Worker 用 `wrangler rollback`）。

## A. 功能回归（6 个功能）

| # | 功能 | 步骤 | 通过标准 |
|---|---|---|---|
| 1 | 常用网站 | 打开站点 → 核对「玩客云 / 时光坞 / 常用网站」三组 | 全部链接可点；页脚「已收录 N 个优质网站」计数正确；「百度一下」搜索可用 |
| 2 | 聊天室 | 进入「聊天室」→ 发一条文本 → 发一个大表情 → 画板发送一张图 → 观察钉钉图标 | iframe 加载到页；消息上屏；大表情动画正常；钉钉图标变为 ✓（服务端未配 webhook 时会 ✗，记录原因） |
| 3 | 精灵语音 | 进入「精灵语音」→ 输入密码 → 发一条消息 | iframe 加载到页；历史消息出现；新消息 5s 内出现在列表 |
| 4 | 服务监控 | 进入「服务监控」→ 等 3s → 切换 24h/7d/30d → 点卡片展开 → 右上角设置里添加/删除设备 | NAS 实时卡片数值刷新；历史 5 张图正常；UptimeRobot 区块正常；添加后出现新设备、删除后卡片消失 |
| 5 | 我的通知 | 进入「我的通知」→ 点「刷新」 | 列表加载或显示空态；无控制台报错 |
| 6 | 天气仪表盘 | 进入「天气仪表盘」 | 当前天气卡片出现；温度/湿度对比图与 tooltip 正常 |

## B. 接口与安全（P0 后必查）

| # | 检查 | 方法 | 通过标准 |
|---|---|---|---|
| 7 | 鉴权生效（已配置令牌时） | `curl -i https://<预览域>/api/nas/index`（不带 Authorization） | 401；带 `Authorization: Bearer <SITE_API_TOKEN>` 返回 200 与设备列表 |
| 8 | 鉴权不误伤（未配置令牌时） | 不配置任何令牌访问 `/api/nas/index` | 200，行为与改造前一致 |
| 9 | SSRF 拦截 | `curl -X POST /api/nas/register -d '{"url":"http://192.168.1.1/metrics"}'`（带令牌） | 400，`error` 为 `https_only` / `host_not_allowed` |
| 10 | Worker 取数 | `curl https://<worker>/health` | `ok:true`，`ts` 在最近 40 分钟内；若配置了 INGEST_TOKEN，Pages `/api/nas/probe` 携带 X-Ingest-Token 返回 200 |

## C. 配额与可观测（P1/P2/P6 后必查）

| # | 检查 | 方法 | 通过标准 |
|---|---|---|---|
| 11 | KV 写入 | Cloudflare Dashboard → Workers & Pages → KV → 命名空间 → Metrics（24h） | P1 后 ≤ 200/天；P2 迁移完成后 ≈ 0 |
| 12 | D1 行写入 | Dashboard → D1 → nas-history → Metrics（24h） | P1/P2 后 ≤ 600 行/天 |
| 13 | `/api/health` | `curl https://<预览域>/api/health` | `ok:true`；`ingest.source` 为 `d1`（未迁移时为 `kv`）、`registry.source:"d1"`；`warnings` 为空 |
| 14 | 历史连续性 | 监控页 30d 曲线 | 无断层；最新点距今 ≤ 采样周期 × 2（P1 后 60 分钟） |
| 15 | 移动端 | DevTools 360 / 375 / 390 / 414 宽（重点看「更多 → 聊天室 / 精灵语音」） | 无横向溢出、无遮挡；底部导航/顶栏可用；iframe 高度贴合视口；聊天室 / 精灵语音内容页输入区完整可见（「发送」不被裁切；聊天室 ≤560px 侧栏变顶部工具条）；音乐播放器 ≤767px 自动收为左缘把手、点把手可展开 |
| 16 | 路由（P3 后） | 访问 `#/links` `#/monitor` `#/weather` `#/notifications` `#/home`，刷新、后退 | 刷新保留当前路由；后退/前进正常；无效 hash 回落首页 |
| 17 | 旧布局兜底（P3 后） | 访问 `/?legacy=1` | 侧栏/底栏隐藏，显示主标题与换行标签栏，NAS 卡片在标签栏上方，6 个标签均可用；去掉参数恢复正常外壳 |
| 18 | 外壳交互（P3 后） | 桌面收起/展开侧栏、点顶栏齿轮（`#/settings`）后按 Esc 或点遮罩、底部导航切到「更多」 | 侧栏 240↔64 切换并记住；设置弹层关闭后回到进入前的路由；移动端底栏 4 主入口 + 更多可用 |

## D. 发布前备份

- 数据变更前导出：`npm run db:export`（生成 `backups/nas-history-<时间>.sql`，`backups/` 不入库）。
- 记录本次变更的回滚方式（Pages 回滚版本号 / Worker 版本）。
