// Pages Function: GET /api/nas/probe
// 按需即时抓取各 metrics 源（前台打开/持续轮询用），返回"原始计数"供前端差分算实时速率/CPU。
// 关键：只读 KV 决定抓哪些源、抓完即返回，**不写 KV / 不写 D1**，避免高频轮询撞穿免费写入额度。
// 鉴权：SITE_API_TOKEN（Bearer）或 Worker 的 X-Ingest-Token（可选，未配置时保持开放以兼容）。
import { parseVmMetrics } from '../../_lib/parse.js';
import { json } from '../../_lib/http.js';
import { checkAuth } from '../../_lib/auth.js';

const FETCH_TIMEOUT_MS = 8000;
const MAX_BODY_BYTES = 2 * 1024 * 1024; // node_exporter 文本通常几十 KB，2MB 足够
// 物理合理性上限（与 ingest 一致）：温度合理范围
const TEMP_MIN = -20, TEMP_MAX = 120;

// 百分比 clamp 到 [0,100]；非法返回 null
function clampPct(v) {
	if (v == null || !Number.isFinite(v)) return null;
	return Math.round(Math.max(0, Math.min(100, v)) * 10) / 10;
}

// 温度校验：先按摄氏度；超出可能为毫摄氏度，÷1000 后若合理则采纳；否则视为异常
function sanitizeTemp(v) {
	if (v == null || !Number.isFinite(v)) return null;
	if (v >= TEMP_MIN && v <= TEMP_MAX) return Math.round(v * 10) / 10;
	const c = v / 1000;
	if (c >= TEMP_MIN && c <= TEMP_MAX) return Math.round(c * 10) / 10;
	return null;
}

export async function onRequestGet(ctx) {
	const env = ctx.env;
	const denied = checkAuth(ctx.request, env, { allowIngest: true });
	if (denied) return denied;

	// cacheTtl: 边缘缓存 60s，前端 5s 轮询时不再每次打到 KV（KV 读计数骤降）
	const ids = (await env.KV.get('device:list', { type: 'json', cacheTtl: 60 })) || [];
	const list = Array.isArray(ids) ? ids.filter(x => typeof x === 'string') : [];
	const metas = await Promise.all(list.map(id => env.KV.get(`dev:meta:${id}`, { type: 'json', cacheTtl: 60 })));
	const sources = list
		.map((id, i) => ({ id, url: metas[i] && metas[i].url }))
		.filter(s => s.url);

	const nowMs = Date.now();
	const devices = await Promise.all(sources.map(async s => {
		try {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
			let text;
			try {
				const res = await fetch(s.url, { signal: controller.signal, headers: { accept: 'text/plain' } });
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
				const ct = (res.headers.get('content-type') || '').toLowerCase();
				if (ct && !ct.includes('text/plain')) throw new Error('unexpected content-type');
				const len = parseInt(res.headers.get('content-length') || '0', 10);
				if (Number.isFinite(len) && len > MAX_BODY_BYTES) throw new Error('response too large');
				text = await res.text();
				if (text.length > MAX_BODY_BYTES) throw new Error('response too large');
			} finally {
				clearTimeout(timer);
			}
			const m = parseVmMetrics(text);
			return {
				device_id: s.id,
				url: s.url,
				ts: Math.floor(nowMs / 1000),
				bootTime: m.bootTime || 0,
				cpu: { idle: m.cpu.idle, total: m.cpu.total, idleValid: !!(m.cpu.idleValid && m.cpu.total > 0) },
				net: { recv: String(m.net.recv), sent: String(m.net.sent) },
				mem: clampPct(m.memPct),
				memTotal: m.memTotal || 0,
				temp: sanitizeTemp(m.temp),
				fs: m.fs.total > 0 ? { total: Math.round(m.fs.total), avail: Math.round(m.fs.avail) } : null,
			};
		} catch (e) {
			return null;
		}
	}));

	return json({ ts: Math.floor(nowMs / 1000), mode: 'probe', devices: devices.filter(Boolean) });
}
