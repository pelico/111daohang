/**
 * nas-ingest
 * 定时采样各 node_exporter /metrics 源，服务端计算速率，写入 D1(历史) + KV(实时快照/设备表)。
 *
 * 阶段 1：单设备跑通。优先读 vars.METRICS_URL；为空时回退读 KV device:list（多源，阶段3）。
 * 计数器用 BigInt 处理，避免 uint64 绕回 / 精度丢失；boot_time 变化则重置速率基准。
 */
/**
 * 解析 node_exporter 文本格式（Prometheus exposition）关键指标。
 * 内联在 index.js 中，保证 Dashboard「编辑代码」单文件即可部署。
 * - 计数器以字符串/BigInt 保留，避免 uint64(>2^53) 精度丢失与绕回误判。
 * - 只解析所需行，降低解析开销。
 */
const IGNORED_IFACE = /^(lo|veth|docker0|tailscale0)/;
const PSEUDO_FS = /^(tmpfs|devtmpfs|overlay|squashfs|proc|sysfs|cgroup|cgroup2|mqueue|devpts|fuse\.lxcfs|nsfs|autofs|binfmt_misc|rpc_pipefs|9p|ceph|fuse\.overlayfs)/;

function parseVmMetrics(text) {
	const out = {
		hostname: null,
		bootTime: 0,
		cpu: { idle: 0, idleValid: false, total: 0 },
		memTotal: 0, memAvail: 0,
		memPct: null,
		temp: null,
		net: { recv: 0n, sent: 0n },
		fs: { total: 0, avail: 0 },
	};

	const netRaw = {};
	const fsRaw = {};

	for (const line of text.split('\n')) {
		if (!line || line.charCodeAt(0) === 35) continue;

		if (!out.hostname && line.startsWith('node_uname_info')) {
			const m = line.match(/nodename="([^"]+)"/);
			if (m) out.hostname = m[1];
			continue;
		}
		if (out.bootTime === 0 && line.startsWith('node_boot_time_seconds')) {
			out.bootTime = toNumber(line, 0);
			continue;
		}
		if (line.startsWith('node_cpu_seconds_total')) {
			const mode = line.match(/mode="([^"]+)"/);
			const v = toNumber(line, 0);
			out.cpu.total += v;
			if (mode) {
				if (mode[1] === 'idle') { out.cpu.idle += v; out.cpu.idleValid = true; }
			}
			continue;
		}
		if (line.startsWith('node_network_receive_bytes_total') || line.startsWith('node_network_transmit_bytes_total')) {
			const dev = line.match(/device="([^"]+)"/);
			const v = toBig(line, 0n);
			if (dev) {
				const d = dev[1];
				if (!netRaw[d]) netRaw[d] = { recv: 0n, sent: 0n };
				if (line.startsWith('node_network_receive_bytes_total')) netRaw[d].recv = v;
				else netRaw[d].sent = v;
			}
			continue;
		}
		if (line.startsWith('node_memory_MemTotal_bytes')) { out.memTotal = toNumber(line); continue; }
		if (line.startsWith('node_memory_MemAvailable_bytes')) { out.memAvail = toNumber(line); continue; }
		if (out.temp === null && (line.startsWith('node_thermal_zone_temp') || line.startsWith('node_hwmon_temp_input'))) {
			out.temp = toNumber(line);
		}
		if (line.startsWith('node_filesystem_size_bytes') || line.startsWith('node_filesystem_avail_bytes')) {
			const ft = line.match(/fstype="([^"]+)"/);
			if (ft && PSEUDO_FS.test(ft[1])) continue;
			const mp = line.match(/mountpoint="([^"]+)"/);
			if (!mp) continue;
			const mountpoint = mp[1];
			if (!fsRaw[mountpoint]) fsRaw[mountpoint] = { total: 0, avail: 0 };
			if (line.startsWith('node_filesystem_size_bytes')) fsRaw[mountpoint].total = toNumber(line, 0);
			else fsRaw[mountpoint].avail = toNumber(line, 0);
			continue;
		}
	}

	const WAN_IFACE = /^(eth|enp|ens|eno|wl|wlan)\d/;
	const nonIgnored = Object.keys(netRaw).filter(d => !IGNORED_IFACE.test(d));
	const wanSet = nonIgnored.filter(d => WAN_IFACE.test(d));
	for (const d of (wanSet.length ? wanSet : nonIgnored)) {
		out.net.recv += netRaw[d].recv;
		out.net.sent += netRaw[d].sent;
	}

	const rootFs = fsRaw['/'];
	let bestFs = rootFs || null;
	if (!bestFs) {
		for (const mp of Object.keys(fsRaw)) {
			if (!bestFs || fsRaw[mp].total > bestFs.total) bestFs = fsRaw[mp];
		}
	}
	if (bestFs && bestFs.total > 0) {
		out.fs = { total: bestFs.total, avail: bestFs.avail };
	}

	if (out.memTotal > 0) {
		const used = out.memTotal - out.memAvail;
		out.memPct = (100 * used) / out.memTotal;
	}
	return out;
}

function toBig(line, fallback = 0n) {
	const sp = line.lastIndexOf(' ');
	const s = (sp >= 0 ? line.slice(sp + 1) : line).trim();
	if (!s) return fallback;
	try {
		return bigIntFromMetric(s);
	} catch (e) { return fallback; }
}

function bigIntFromMetric(s) {
	let neg = false, exp = 0;
	s = s.trim();
	if (s[0] === '-') { neg = true; s = s.slice(1); }
	else if (s[0] === '+') { s = s.slice(1); }
	const e = s.search(/[eE]/);
	if (e !== -1) { exp = parseInt(s.slice(e + 1), 10) || 0; s = s.slice(0, e); }
	const dot = s.indexOf('.');
	let intPart = s, frac = '';
	if (dot !== -1) { intPart = s.slice(0, dot); frac = s.slice(dot + 1); }
	let digits = intPart + frac;
	const shift = exp - frac.length;
	if (shift >= 0) {
		digits += '0'.repeat(shift);
	} else {
		const cut = -shift;
		if (cut >= digits.length) return 0n;
		digits = digits.slice(0, digits.length - cut);
	}
	const v = BigInt(digits || '0');
	return neg ? -v : v;
}

function toNumber(line, fallback = 0) {
	const sp = line.lastIndexOf(' ');
	const s = sp >= 0 ? line.slice(sp + 1) : line;
	const v = parseFloat(s);
	return Number.isFinite(v) ? v : fallback;
}

// 抽取一个 metrics 源的速度基准：请求超时，防止一个源卡死整体
const FETCH_TIMEOUT_MS = 15000;
// 历史采样在 D1 的保留天数（与每日清理 Cron 对齐，仅作写前兜底）
const RETENTION_DAYS = 30;
// 每日清理 Cron（UTC 03:00，与采样 Cron 错峰）：wrangler.toml crons 第二条
const DAILY_CRON = '0 3 * * *';
// ingest_runs 仅保留最近 N 条（随每日清理裁剪）
const INGEST_RUNS_KEEP = 200;
// 物理上限：网络速率 > 5GB/s（≈40Gbps）视为"不可能"读数，丢弃；温度合理范围
const MAX_NET_BPS = 5e9;
const TEMP_MIN = -20, TEMP_MAX = 120;

let lastRun = 0;

async function fetchSource(url, signal) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
	signal?.addEventListener('abort', () => controller.abort(), { once: true });
	try {
		const res = await fetch(url, { signal: controller.signal, headers: { accept: 'text/plain' } });
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		return await res.text();
	} finally {
		clearTimeout(timer);
	}
}

export default {
	async scheduled(event, env, ctx) {
		// P2-4：每日清理（UTC 03:00）
		// 免费档账号级 cron 触发器上限 5 条，默认只配一条 */30；UTC 03:00 的轮次内联执行 dailyCleanup 后再继续采样。
		// 若另配了独立的 0 3 * * * 触发器（event.cron === DAILY_CRON）则单独执行后直接返回，不跑采样。
		if (event && event.cron === DAILY_CRON) {
			try {
				await dailyCleanup(env);
			} catch (e) {
				console.error('dailyCleanup failed', e);
			}
			ctx.waitUntil(Promise.resolve());
			return;
		}
		if (event && event.cron === '*/30 * * * *') {
			const slot = new Date(Number(event.scheduledTime) || Date.now());
			if (slot.getUTCHours() === 3 && slot.getUTCMinutes() === 0) {
				try {
					await dailyCleanup(env);
				} catch (e) {
					console.error('dailyCleanup failed', e);
				}
			}
		}
		const started = Date.now();
		const results = [];
		// 优先走 Pages probe 取数：NAS 源站/WAF 会拒绝 Worker 出口（HTTP 403）
		const probe = await fetchViaProbe(env);
		if (probe.devices) {
			await Promise.all(
				probe.devices.map(async d => {
					try {
						await ingestMetrics({
							deviceId: d.device_id,
							url: d.url,
							hostname: null,
							bootTime: d.bootTime || 0,
							cpu: {
								idle: Number(d.cpu && d.cpu.idle),
								total: Number(d.cpu && d.cpu.total),
								idleValid: !!(d.cpu && d.cpu.idleValid),
							},
							net: { recv: String((d.net && d.net.recv) ?? '0'), sent: String((d.net && d.net.sent) ?? '0') },
							memPct: d.mem,
							temp: d.temp,
							fs: d.fs || { total: 0, avail: 0 },
						}, env, started);
						results.push({ url: d.url, ok: true, via: 'probe' });
					} catch (e) {
						console.error(`ingest[probe:${d.device_id}]`, e);
						results.push({ url: d.url, ok: false, error: e.message, via: 'probe' });
					}
				})
			);
		} else {
			// 记录 probe 失败原因，便于 /health 定位
			results.push({ url: probe.url, ok: false, error: probe.error, via: 'probe' });
			// 直连兜底（probe 不可用时）
			try {
				const sources = await resolveSources(env);
				await Promise.all(
					sources.map(async url => {
						try {
							await ingestOne(url, env, started);
							results.push({ url, ok: true, via: 'direct' });
						} catch (e) {
							console.error(`ingest[${url}]`, e);
							results.push({ url, ok: false, error: e.message, via: 'direct' });
						}
					})
				);
			} catch (e) {
				console.error('ingest batch failed', e);
			}
		}
		// ④ 状态记录（P2）：D1 ingest_runs 每轮写 1 行（48 行/天，配额可忽略），保证 /api/health 反映最新一轮；
		// KV ingest:last_status 仅在 D1 不可用（未迁移 / 写入失败）+ 双写窗口内按节流回退写入
		const errors = results.filter(r => !r.ok);
		const nowSec = Math.floor(started / 1000);
		const ok = errors.length === 0;
		const durationMs = Date.now() - started;

		let d1ok = false;
		if (env.DB) {
			try {
				await env.DB.prepare(
					'INSERT INTO ingest_runs (ts, ok, duration_ms, results_json) VALUES (?, ?, ?, ?)'
				).bind(nowSec, ok ? 1 : 0, durationMs, JSON.stringify(results)).run();
				d1ok = true;
			} catch (e) {
				if (!/no such table/i.test(String((e && e.message) || ''))) console.error('ingest_runs 写入失败', e);
			}
		}
		if (!d1ok && env.KV && env.KV_DUAL_WRITE !== '0') {
			let shouldWriteStatus = false;
			let prevStatus = null;
			try { prevStatus = await readLastRun(env); } catch (e) { prevStatus = null; }
			const prevTs = prevStatus && prevStatus.ts ? Number(prevStatus.ts) : 0;
			if (!prevStatus || !prevTs) {
				shouldWriteStatus = true;
			} else {
				const prevHadError = Array.isArray(prevStatus.results) && prevStatus.results.some(r => !r.ok);
				const nowHadError = errors.length > 0;
				const age = nowSec - prevTs;
				if (prevHadError !== nowHadError) shouldWriteStatus = true;
				else if (nowHadError && age >= 1800) shouldWriteStatus = true;
				else if (!nowHadError && age >= 6 * 3600) shouldWriteStatus = true;
			}
			if (shouldWriteStatus) {
				try {
					await env.KV.put('ingest:last_status', JSON.stringify({ ts: nowSec, durationMs, results }));
				} catch (e) {
					console.error('ingest:last_status 写入失败', e);
				}
			}
		}
		if (errors.length > 0) {
			try { await maybeAlert(env, errors, nowSec); } catch (e) { console.error('告警发送异常', e); }
		}
		ctx.waitUntil(Promise.resolve());
	},

	async fetch(request, env) {
		const url = new URL(request.url);
		if (url.pathname === '/health') {
			try {
				const st = await readLastRun(env);
				if (!st) return json({ ts: 0, ok: false, durationMs: null, results: [] });
				return json({ ts: st.ts, ok: st.ok, durationMs: st.durationMs, results: st.results });
			} catch (e) {
				return json({ ts: 0, ok: false, results: [], error: 'health_unavailable' }, 500);
			}
		}
		return json({ ok: true, hello: 'nas-ingest' });
	},
};

// 读取最近一轮采集状态：D1 ingest_runs 优先；无表/无记录回退 KV ingest:last_status（双写窗口内兼容）
async function readLastRun(env) {
	if (env.DB) {
		try {
			const row = await env.DB.prepare(
				'SELECT ts, ok, duration_ms, results_json FROM ingest_runs ORDER BY ts DESC LIMIT 1'
			).first();
			if (row) {
				let results = [];
				try { results = JSON.parse(row.results_json || '[]'); } catch (e) { results = []; }
				if (!Array.isArray(results)) results = [];
				return {
					ts: Number(row.ts) || 0,
					ok: !!row.ok,
					durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
					results,
				};
			}
		} catch (e) {
			if (!/no such table/i.test(String((e && e.message) || ''))) console.error('readLastRun: D1 读取失败', e);
		}
	}
	if (env.KV) {
		try {
			const st = await env.KV.get('ingest:last_status', 'json');
			if (st && typeof st === 'object' && st.ts) {
				const results = Array.isArray(st.results) ? st.results : [];
				return {
					ts: Number(st.ts) || 0,
					ok: typeof st.ok === 'boolean' ? st.ok : results.every(r => r.ok),
					durationMs: st.durationMs == null ? null : Number(st.durationMs),
					results,
				};
			}
		} catch (e) { /* 忽略 KV 回退失败 */ }
	}
	return null;
}

// 连续失败告警（P6-3 骨架）：仅在配置 ALERT_WEBHOOK 时生效；防抖 1 小时（D1 settings.alert_last_ts，无表回退 KV）
async function maybeAlert(env, errors, nowSec) {
	const webhook = env.ALERT_WEBHOOK;
	if (!webhook) return;
	const DEBOUNCE = 3600;
	let last = 0;
	let d1Store = false;
	if (env.DB) {
		try {
			const row = await env.DB.prepare('SELECT v FROM settings WHERE k = ?').bind('alert_last_ts').first();
			d1Store = true;
			if (row && row.v != null) last = Number(row.v) || 0;
		} catch (e) {
			if (!/no such table/i.test(String((e && e.message) || ''))) console.error('maybeAlert: D1 读取失败', e);
		}
	}
	if (!d1Store && env.KV) {
		try {
			const v = await env.KV.get('alert:last_ts', 'text');
			if (v) last = parseInt(v, 10) || 0;
		} catch (e) { /* 忽略 */ }
	}
	if (nowSec - last < DEBOUNCE) return;

	const hosts = [];
	for (const e of errors) {
		let h = '';
		try { h = new URL(e.url).hostname; } catch (err) { h = ''; }
		if (h && !hosts.includes(h)) hosts.push(h);
	}
	const content = `[nas-ingest] 采集失败 ${errors.length} 台：${hosts.join(', ') || '未知来源'}`;
	let sent = false;
	try {
		const res = await fetch(webhook, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ msgtype: 'text', text: { content } }),
		});
		sent = res.ok;
	} catch (e) {
		console.error('maybeAlert: webhook 发送失败', e);
		return;
	}
	if (!sent) return;

	const mark = String(nowSec);
	if (d1Store && env.DB) {
		try {
			await env.DB.prepare(
				'INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v'
			).bind('alert_last_ts', mark).run();
		} catch (e) {
			if (!/no such table/i.test(String((e && e.message) || ''))) console.error('maybeAlert: D1 写入失败', e);
		}
	}
	if (env.KV && env.KV_DUAL_WRITE !== '0') {
		try { await env.KV.put('alert:last_ts', mark); } catch (e) { /* 忽略 */ }
	}
}

// 通过 Pages probe 取数：NAS 源站/WAF 会拒绝 Worker 出口（403），Pages 出口可正常访问
async function fetchViaProbe(env) {
	// 兜底硬编码：用 Dashboard「编辑代码」部署时不会带入 wrangler.toml 的 vars
	const probeUrl = env.PROBE_URL || 'https://111daohang.pages.dev/api/nas/probe';
	try {
		const headers = { accept: 'application/json' };
		// Pages 侧配置了 INGEST_TOKEN 后，机器调用必须带 X-Ingest-Token（与 Pages 环境变量同值）
		if (env.INGEST_TOKEN) headers['X-Ingest-Token'] = env.INGEST_TOKEN;
		const res = await fetch(probeUrl, { headers });
		if (res.status === 401 || res.status === 403) {
			throw new Error(`probe 鉴权失败 HTTP ${res.status}（检查 Worker secret INGEST_TOKEN 与 Pages 环境变量是否一致）`);
		}
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const data = await res.json();
		const list = (data && Array.isArray(data.devices)) ? data.devices : [];
		if (!list.length) throw new Error('probe 返回空设备列表');
		return { devices: list, url: probeUrl, error: null };
	} catch (e) {
		console.error('probe 取数失败，回退直连', e);
		return { devices: null, url: probeUrl, error: `${e.name}: ${e.message}` };
	}
}

async function resolveSources(env) {
	// 合并所有已登记的多源（含前端/断链/新增），再补默认单源，按 url 去重
	const urls = [];
	const seen = new Set();
	const add = u => { if (u && !seen.has(u)) { seen.add(u); urls.push(u); } };

	// P2：D1 device_registry 优先
	if (env.DB) {
		try {
			const rows = (await env.DB.prepare('SELECT url FROM device_registry ORDER BY added ASC').all()).results || [];
			for (const r of rows) if (r && r.url) add(r.url);
		} catch (e) {
			if (!/no such table/i.test(String((e && e.message) || ''))) console.error('resolveSources: D1 读取失败', e);
		}
	}
	// KV 回退（仅当 D1 无可用源；KV 不可用如 429 时不能让整轮采集中止，退回默认源继续写 D1）
	if (!urls.length && env.KV) {
		try {
			const raw = await env.KV.get('device:list', { type: 'text', cacheTtl: 60 });
			if (raw) {
				let ids = [];
				try { ids = JSON.parse(raw); } catch (e) { /* 忽略 */ }
				const metas = await Promise.all((Array.isArray(ids) ? ids : []).map(id => env.KV.get(`dev:meta:${id}`, { type: 'json', cacheTtl: 60 }).catch(() => null)));
				for (const m of metas) if (m && m.url) add(m.url);
			}
		} catch (e) {
			console.error('resolveSources: KV 读取失败，使用默认源', e);
		}
	}
	if (env.METRICS_URL) add(env.METRICS_URL);
	return urls;
}

async function ingestOne(url, env, nowMs) {
	const text = await fetchSource(url);
	const m = parseVmMetrics(text);

	// 设备号：若该 URL 已在寄存器登记过（设置弹窗添加），沿用其 id 保持前后台一致；
	// 否则优先真实主机名，泛化名（node_exporter/docker 容器环境）时改用链接 host 主标签
	const deviceId = await deviceIdForUrl(env, url, m.hostname);

	await ingestMetrics({
		deviceId,
		url,
		hostname: m.hostname,
		bootTime: m.bootTime,
		cpu: m.cpu,
		net: m.net,
		memPct: m.memPct,
		temp: m.temp,
		fs: m.fs,
	}, env, nowMs);
}

// 统一入库逻辑：直连抓取与 Pages probe 取数共用（P2：D1 单一事实源 + KV 双写窗口）
async function ingestMetrics(d, env, nowMs) {
	const { deviceId, url } = d;
	const nowSec = Math.floor(nowMs / 1000);
	// 状态写入节流（秒）：略小于 cron 周期（30min），既保证每轮都更新 prev/快照，又防止手动触发重复写（KV 旁路用）
	const STATE_WRITE_INTERVAL = 1200;
	// 单设备 30 天滚动清理节流（秒）：标记存 D1 device_live.cleanup_at（无表/KV 回退时存 state 内）
	const CLEANUP_INTERVAL = 6 * 3600;

	// 读取状态（prev + lastSnapshot + 节流标记）：D1 device_live 优先；无表/失败时回退 KV
	let state = { prev: null, lastSnapshot: null, writtenAt: 0, cleanupAt: 0 };
	let liveFromD1 = false;
	if (env.DB) {
		try {
			const row = await env.DB.prepare(
				'SELECT ts, boot_time, prev_json, snapshot_json, written_at, cleanup_at FROM device_live WHERE device_id = ?'
			).bind(deviceId).first();
			liveFromD1 = true;
			if (row) {
				let p = null, s = null;
				try { p = row.prev_json ? JSON.parse(row.prev_json) : null; } catch (e) { p = null; }
				try { s = row.snapshot_json ? JSON.parse(row.snapshot_json) : null; } catch (e) { s = null; }
				state = {
					prev: p,
					lastSnapshot: s,
					writtenAt: Number(row.written_at) || 0,
					cleanupAt: Number(row.cleanup_at) || 0,
				};
			}
		} catch (e) {
			if (!/no such table/i.test(String((e && e.message) || ''))) {
				console.error(`ingest[${deviceId}]: D1 state 读取失败，回退 KV`, e);
			}
			liveFromD1 = false;
		}
	}
	if (!liveFromD1 && env.KV) {
		// 合并 key：dev:state:${id} 同时存计数器基准 prev + 实时快照 lastSnapshot
		try {
			const kvState = (await env.KV.get(`dev:state:${deviceId}`, { type: 'json', cacheTtl: 60 })) || {};
			state = {
				prev: kvState.prev || null,
				lastSnapshot: kvState.lastSnapshot || null,
				writtenAt: Number(kvState.writtenAt) || 0,
				cleanupAt: Number(kvState.cleanupAt) || 0,
			};
		} catch (e) {
			console.error(`ingest[${deviceId}]: state 读取失败，按首轮处理`, e);
		}
	}
	let prev = state.prev || null;
	if (!prev && !liveFromD1 && env.KV) {
		try {
			const legacy = await env.KV.get(`dev:prev:${deviceId}`, { type: 'json', cacheTtl: 60 });
			if (legacy) prev = legacy;
		} catch (e) { /* 忽略 */ }
	}

	let upBps = 0, downBps = 0, cpuPct = null;
	const rebooted = prev && d.bootTime > 0 && prev.bootTime > 0 && d.bootTime !== prev.bootTime;

	if (prev && !rebooted) {
		const dtSec = nowSec - prev.ts;
		if (dtSec > 0) {
			downBps = safeRate(d.net.recv, prev.net.recv, dtSec);
			upBps = safeRate(d.net.sent, prev.net.sent, dtSec);
			if (d.cpu.idleValid && prev.cpu.idle > 0 && d.cpu.total > prev.cpu.total) {
				const idleDiff = d.cpu.idle - prev.cpu.idle;
				const totalDiff = d.cpu.total - prev.cpu.total;
				if (totalDiff > 0) cpuPct = Math.max(0, Math.min(100, 100 * (1 - Number(idleDiff) / Number(totalDiff))));
			}
		}
	}
	const memPct = clampPct(d.memPct);
	const tempC = sanitizeTemp(d.temp);

	// ① samples：普通 INSERT OR IGNORE（主键 device_id+ts 冲突即忽略）
	//    替代 INSERT OR REPLACE，避免重试时「删旧行 + 插新行」双计
	const sampleStmt = env.DB.prepare(
		`INSERT OR IGNORE INTO samples (device_id, ts, cpu, mem, up_bps, down_bps, temp)
		 VALUES (?, ?, ?, ?, ?, ?, ?)`
	).bind(deviceId, nowSec,
		cpuPct == null ? null : round(cpuPct, 1),
		memPct,
		round(upBps), round(downBps),
		tempC);

	// ② devices：条件 upsert —— 仅 url/hostname 变化或 last_seen 超过 24h 才更新，稳定态 ≤1 行/设备/天
	const deviceStmt = env.DB.prepare(
		`INSERT INTO devices (device_id, url, hostname, first_seen, last_seen)
		 VALUES (?, ?, ?, ?, ?)
		 ON CONFLICT(device_id) DO UPDATE SET
		   url = excluded.url,
		   hostname = COALESCE(excluded.hostname, devices.hostname),
		   last_seen = excluded.last_seen
		 WHERE devices.url IS NOT excluded.url
		    OR (excluded.hostname IS NOT NULL AND devices.hostname IS NOT excluded.hostname)
		    OR excluded.last_seen - devices.last_seen >= 86400`
	).bind(deviceId, url, d.hostname || null, nowSec, nowSec);

	// ③ 30 天滚动清理：按 device_id + ts 走主键范围删除（不再全表按 ts 扫），每设备 6h 一次
	const expiredBefore = nowSec - RETENTION_DAYS * 86400;
	const needCleanup = nowSec - (Number(state.cleanupAt) || 0) >= CLEANUP_INTERVAL;
	const cleanupAt = needCleanup ? nowSec : (Number(state.cleanupAt) || 0);
	const coreStmts = [sampleStmt, deviceStmt];
	if (needCleanup) {
		coreStmts.push(env.DB.prepare('DELETE FROM samples WHERE device_id = ? AND ts < ?').bind(deviceId, expiredBefore));
	}

	// 本次计数器基准与实时快照
	const newPrev = {
		ts: nowSec,
		bootTime: d.bootTime || 0,
		net: { recv: String(d.net.recv), sent: String(d.net.sent) },
		cpu: { total: String(d.cpu.total), idle: String(d.cpu.idle) },
	};
	const newSnap = {
		device_id: deviceId, url, ts: nowSec,
		bootTime: d.bootTime || 0,
		cpu: cpuPct == null ? null : round(cpuPct, 1),
		mem: memPct,
		up: round(upBps), down: round(downBps),
		temp: tempC,
		fs: d.fs && d.fs.total > 0 ? { total: Math.round(d.fs.total), avail: Math.round(d.fs.avail) } : null,
	};

	// ④ P2 单一事实源：device_registry（url 变化才更新行）+ device_live（每轮更新 prev/快照）
	const p2Stmts = [
		env.DB.prepare(
			`INSERT INTO device_registry (device_id, url, added)
			 VALUES (?, ?, ?)
			 ON CONFLICT(device_id) DO UPDATE SET url = excluded.url
			 WHERE device_registry.url IS NOT excluded.url`
		).bind(deviceId, url, nowSec),
		env.DB.prepare(
			`INSERT INTO device_live (device_id, ts, boot_time, prev_json, snapshot_json, written_at, cleanup_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(device_id) DO UPDATE SET
			   ts = excluded.ts,
			   boot_time = excluded.boot_time,
			   prev_json = excluded.prev_json,
			   snapshot_json = excluded.snapshot_json,
			   written_at = excluded.written_at,
			   cleanup_at = excluded.cleanup_at`
		).bind(
			deviceId,
			nowSec,
			d.bootTime || 0,
			JSON.stringify(newPrev),
			JSON.stringify(newSnap),
			nowSec,
			cleanupAt
		),
	];

	// 合并提交：核心表 + P2 表；未执行 migrations/0002（no such table）时自动降级为只写存量表
	try {
		await env.DB.batch([...coreStmts, ...p2Stmts]);
	} catch (e) {
		if (!/no such table/i.test(String((e && e.message) || ''))) throw e;
		await env.DB.batch(coreStmts);
	}

	// ⑤ KV 双写窗口（迁移期）：仅当 KV_DUAL_WRITE !== '0' 且绑定存在时写 KV 旁路
	// KV 写失败（配额/429）不应影响本轮 D1 采集结果；观察期结束置 KV_DUAL_WRITE=0 即 KV 写入归零
	if (env.KV && env.KV_DUAL_WRITE !== '0') {
		try {
			await addToDeviceList(env, deviceId, url);
		} catch (e) {
			console.error(`ingest[${deviceId}]: 设备列表写入失败`, e);
		}
		if (nowSec - (Number(state.writtenAt) || 0) >= STATE_WRITE_INTERVAL) {
			try {
				await env.KV.put(`dev:state:${deviceId}`, JSON.stringify({
					prev: newPrev,
					lastSnapshot: newSnap,
					writtenAt: nowSec,
					cleanupAt,
				}));
			} catch (e) {
				console.error(`ingest[${deviceId}]: state 写入失败`, e);
			}
		}
	}
}

// 生成稳定的设备标识：优先复用注册表里已登记的 id（保证前后台一致），否则用真实主机名，泛化时用链接 host 主标签
async function deviceIdForUrl(env, url, hostname) {
	// P2：D1 device_registry 优先（按 url 精确匹配既有 device_id）
	if (env.DB) {
		try {
			const row = await env.DB.prepare('SELECT device_id FROM device_registry WHERE url = ? LIMIT 1').bind(url).first();
			if (row && row.device_id) return row.device_id;
		} catch (e) {
			if (!/no such table/i.test(String((e && e.message) || ''))) {
				console.error('deviceIdForUrl: D1 读取失败，回退 KV/计算 id', e);
			}
		}
	}
	// KV 回退（迁移前 / 未命中）；KV 异常时退回纯计算 id，保证 D1 照常写入
	if (env.KV) {
		try {
			const raw = await env.KV.get('device:list', { type: 'text', cacheTtl: 60 });
			if (raw) {
				let ids = [];
				try { ids = JSON.parse(raw); } catch (e) {}
				for (const id of (Array.isArray(ids) ? ids : [])) {
					if (typeof id !== 'string') continue;
					const m = await env.KV.get(`dev:meta:${id}`, { type: 'json', cacheTtl: 60 });
					if (m && m.url === url) return id;
				}
			}
		} catch (e) {
			console.error('deviceIdForUrl: KV 读取失败，使用计算 id', e);
		}
	}
	return deviceIdFor(url, hostname);
}

function deviceIdFor(url, hostname) {
	const sanitize = s => s.toLowerCase().replace(/[^a-z0-9_.-]/g, '_');
	if (hostname && !/^(node_exporter|localhost|docker|gateway|unraid)$/i.test(hostname)) {
		const clean = sanitize(hostname);
		if (clean) return clean;
	}
	const h = sanitize(new URL(url).hostname);
	return h.split('.')[0] || h;
}

// 用原始计数差值算速率（B/s）；异常（绕回/为负/超物理上限）返回 0，不污染图表
function safeRate(curStr, prevStr, dtSec) {
	try {
		const cur = BigInt(curStr), prev = BigInt(prevStr);
		if (cur < prev) return 0;
		const diff = cur - prev;
		const perSec = Number(diff) / dtSec;   // Number 转换在速率量级下安全
		if (!Number.isFinite(perSec) || perSec < 0 || perSec > MAX_NET_BPS) return 0;
		return perSec;
	} catch (e) { return 0; }
}

// 百分比 clamp 到 [0,100]；非法返回 null
function clampPct(v) {
	if (v == null || !Number.isFinite(v)) return null;
	return round(Math.max(0, Math.min(100, v)), 1);
}

// 温度合理性校验：先按摄氏度判断；超出范围可能为毫摄氏度（node_exporter 常见），÷1000 后若合理则采纳；否则视为传感器异常
function sanitizeTemp(v) {
	if (v == null || !Number.isFinite(v)) return null;
	if (v >= TEMP_MIN && v <= TEMP_MAX) return round(v, 1);
	const c = v / 1000;
	if (c >= TEMP_MIN && c <= TEMP_MAX) return round(c, 1);
	return null;
}

async function addToDeviceList(env, deviceId, url) {
	// 写入元数据，保证前端 /api/nas/index 能拿到 url（否则设备会被过滤掉）
	if (url) {
		const meta = (await env.KV.get(`dev:meta:${deviceId}`, 'json')) || {};
		if (meta.url !== url) {
			meta.id = deviceId; meta.url = url;
			if (!meta.added) meta.added = Math.floor(Date.now() / 1000);
			await env.KV.put(`dev:meta:${deviceId}`, JSON.stringify(meta));
		}
	}
	const raw = await env.KV.get('device:list', 'text');
	let list = [];
	try { if (raw) list = JSON.parse(raw); } catch (e) {}
	if (!list.includes(deviceId)) {
		list.push(deviceId);
		await env.KV.put('device:list', JSON.stringify(list));
	}
}

// 每日滚动清理（由 Cron 0 3 * * * 分发；可手动执行）
export async function dailyCleanup(env) {
	const nowMs = Date.now();
	const nowSec = Math.floor(nowMs / 1000);
	const deadline = nowSec - RETENTION_DAYS * 86400;
	if (env.DB) {
		try {
			await env.DB.prepare('DELETE FROM samples WHERE ts < ?').bind(deadline).run();
		} catch (e) {
			console.error('dailyCleanup: samples 清理失败', e);
		}
		try {
			// ingest_runs 仅保留最近 INGEST_RUNS_KEEP 条
			await env.DB.prepare(
				'DELETE FROM ingest_runs WHERE id <= (SELECT MAX(id) - ? FROM ingest_runs)'
			).bind(INGEST_RUNS_KEEP).run();
		} catch (e) {
			if (!/no such table/i.test(String((e && e.message) || ''))) console.error('dailyCleanup: ingest_runs 裁剪失败', e);
		}
		try {
			await env.DB.prepare(
				'INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v'
			).bind('last_cleanup', String(nowSec)).run();
		} catch (e) {
			if (!/no such table/i.test(String((e && e.message) || ''))) console.error('dailyCleanup: settings 写入失败', e);
		}
	}
	if (env.KV && env.KV_DUAL_WRITE !== '0') {
		try { await env.KV.put('ingest:cleanup_at', String(nowMs)); } catch (e) { /* 忽略 */ }
	}
}

function round(n, p = 2) {
	const f = Math.pow(10, p);
	return Math.round(n * f) / f;
}

function json(obj, status = 200) {
	return new Response(JSON.stringify(obj), {
		status,
		headers: { 'Content-Type': 'application/json; charset=utf-8' },
	});
}

// 具名导出仅供单测校验「Worker 内联副本 == functions/_lib/parse.js」（Dashboard 单文件部署不受影响）
export { parseVmMetrics, deviceIdFor, safeRate, clampPct, sanitizeTemp };