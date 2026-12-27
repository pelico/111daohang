// Pages Function: GET /api/health -> 聚合健康检查（公开只读，不返回 URL / 内部错误）
// 数据来源：D1 ingest_runs（最近一轮采集）+ samples（最新采样）+ device_registry；
// 未迁移（无表）时自动回退 KV ingest:last_status，并以 warnings 标注缺失项。
import { json, methodNotAllowed } from '../_lib/http.js';

const STALE_SEC = 5400; // 30 分钟采样 × 3 个周期无更新即视为过期
const isNoTable = e => /no such table/i.test(String((e && e.message) || ''));

function ageOf(ts, nowSec) {
	return ts ? Math.max(0, nowSec - Number(ts)) : null;
}

export async function onRequest(ctx) {
	if (ctx.request.method === 'GET' || ctx.request.method === 'HEAD') {
		return handleHealth(ctx);
	}
	return methodNotAllowed('GET');
}

// 兼容仅导出 onRequestGet 的调用方式
export const onRequestGet = onRequest;

async function handleHealth(ctx) {
	const env = (ctx && ctx.env) || {};
	const nowSec = Math.floor(Date.now() / 1000);
	const warnings = [];
	const out = {
		ok: false,
		ts: nowSec,
		storage: { d1: !!env.DB, kv: !!env.KV },
		ingest: { ts: null, age_sec: null, ok: false, duration_ms: null, devices_ok: 0, devices_failed: 0, source: 'none' },
		samples: { latest_ts: null, age_sec: null, devices: 0 },
		registry: { devices: 0, source: 'none' },
		warnings,
	};

	// 1) 最近一轮采集：D1 ingest_runs 优先，无表/无数据回退 KV ingest:last_status
	let last = null;
	if (env.DB) {
		try {
			const row = await env.DB.prepare('SELECT ts, ok, duration_ms, results_json FROM ingest_runs ORDER BY ts DESC LIMIT 1').first();
			if (row) {
				let results = [];
				try { results = JSON.parse(row.results_json || '[]'); } catch (e) { results = []; }
				if (!Array.isArray(results)) results = [];
				last = {
					ts: Number(row.ts) || 0,
					ok: !!row.ok,
					durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
					results,
					source: 'd1',
				};
			}
		} catch (e) {
			if (isNoTable(e)) warnings.push('ingest_runs_table_missing');
			else warnings.push('ingest_runs_query_failed');
		}
	}
	if (!last && env.KV) {
		try {
			const st = await env.KV.get('ingest:last_status', 'json');
			if (st && typeof st === 'object' && st.ts) {
				const results = Array.isArray(st.results) ? st.results : [];
				last = {
					ts: Number(st.ts) || 0,
					ok: typeof st.ok === 'boolean' ? st.ok : results.every(r => r.ok),
					durationMs: st.durationMs == null ? null : Number(st.durationMs),
					results,
					source: 'kv',
				};
			}
		} catch (e) { /* 忽略 KV 读取异常 */ }
	}

	if (last) {
		const okCount = last.results.filter(r => r && r.ok).length;
		const failCount = last.results.filter(r => r && !r.ok).length;
		out.ingest = {
			ts: last.ts,
			age_sec: ageOf(last.ts, nowSec),
			ok: !!last.ok,
			duration_ms: last.durationMs,
			devices_ok: okCount,
			devices_failed: failCount,
			source: last.source,
		};
		if (!last.ok) warnings.push('ingest_failed');
		if (out.ingest.age_sec != null && out.ingest.age_sec > STALE_SEC) warnings.push('ingest_stale');
	} else {
		warnings.push('no_ingest_record');
	}

	// 2) 最新采样与设备数：samples
	if (env.DB) {
		try {
			const row = await env.DB.prepare('SELECT MAX(ts) AS latest_ts, COUNT(DISTINCT device_id) AS devices FROM samples').first();
			const latest = row && row.latest_ts != null ? Number(row.latest_ts) : null;
			out.samples = {
				latest_ts: latest,
				age_sec: ageOf(latest, nowSec),
				devices: row && row.devices != null ? Number(row.devices) || 0 : 0,
			};
			if (out.samples.age_sec != null && out.samples.age_sec > STALE_SEC) warnings.push('samples_stale');
		} catch (e) {
			warnings.push('samples_query_failed');
		}

		// 3) 注册设备数：D1 device_registry
		try {
			const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM device_registry').first();
			out.registry = { devices: row && row.n != null ? Number(row.n) || 0 : 0, source: 'd1' };
		} catch (e) {
			if (isNoTable(e)) warnings.push('device_registry_table_missing');
			else warnings.push('device_registry_query_failed');
			out.registry = { devices: 0, source: 'unavailable' };
		}
	}

	// ok：有采集记录、最近一轮成功、采集与采样均未过期
	const ingestFresh = out.ingest.age_sec != null && out.ingest.age_sec <= STALE_SEC;
	const samplesFresh = out.samples.age_sec != null && out.samples.age_sec <= STALE_SEC;
	out.ok = !!last && !!last.ok && ingestFresh && samplesFresh;
	return json(out);
}
