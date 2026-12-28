// Pages Function: /api/nas/history -> 某设备(或多设备)降采样历史曲线，读 D1
// 示例：
//   /api/nas/history?device=wkyapi&range=7d
//   /api/nas/history?devices=a,b&range=24h
//   /api/nas/history            -> 设备索引（未指定 device 时）
// 鉴权：SITE_API_TOKEN（可选，未配置时保持开放以兼容）
// P4-6：分桶 / 时间范围 / 设备参数解析抽为具名导出纯函数，便于单测边界（见 tests/history.test.js）
import { json } from '../../_lib/http.js';
import { checkAuth } from '../../_lib/auth.js';

export const HISTORY_DEVICE_RE = /^[a-zA-Z0-9_.-]{1,64}$/;
export const MAX_HISTORY_DEVICES = 20;
export const DEFAULT_RANGE = '7d';
// 时间范围（秒）
export const RANGE_SECONDS = { '24h': 86400, '7d': 7 * 86400, '30d': 30 * 86400 };
// 降采样桶宽（秒）：24h→1h，7d→6h，30d→1d
export const RANGE_BUCKETS = { '24h': 3600, '7d': 6 * 3600, '30d': 86400 };

export function normalizeRange(raw) {
	return Object.prototype.hasOwnProperty.call(RANGE_SECONDS, raw) ? raw : DEFAULT_RANGE;
}
export function rangeToSec(range) {
	return RANGE_SECONDS[range] || RANGE_SECONDS[DEFAULT_RANGE];
}
export function bucketFor(range) {
	return RANGE_BUCKETS[range] || RANGE_BUCKETS[DEFAULT_RANGE];
}
// 设备参数：device 优先于 devices（逗号分隔）；非法字符过滤；最多 MAX_HISTORY_DEVICES 个
export function pickDevices(searchParams) {
	const device = searchParams.get('device');
	const raw = device
		? [device]
		: (searchParams.get('devices') || '').split(',').map(s => s.trim()).filter(Boolean);
	return raw.filter(id => HISTORY_DEVICE_RE.test(id)).slice(0, MAX_HISTORY_DEVICES);
}

export async function onRequestGet(ctx) {
	const env = ctx.env;
	const denied = checkAuth(ctx.request, env);
	if (denied) return denied;

	const u = new URL(ctx.request.url);
	const range = normalizeRange(u.searchParams.get('range') || DEFAULT_RANGE);
	const devices = pickDevices(u.searchParams);
	const bucket = bucketFor(range);
	const nowSec = Math.floor(Date.now() / 1000);
	const start = nowSec - rangeToSec(range);

	if (devices.length > 0) {
		const place = devices.map(() => '?').join(',');
		let rows;
		try {
			rows = (await env.DB.prepare(
				`SELECT device_id,
				        CAST(ts / ? AS INTEGER) AS bucket,
				        MIN(ts) AS ts,
				        ROUND(AVG(cpu),1) cpu,
				        ROUND(AVG(mem),1) mem,
				        ROUND(AVG(up_bps)) up,
				        ROUND(AVG(down_bps)) down,
				        ROUND(AVG(temp),1) temp
				 FROM samples
				 WHERE device_id IN (${place}) AND ts >= ? AND ts <= ?
				   AND (cpu IS NULL OR (cpu >= 0 AND cpu <= 100))
				   AND (mem IS NULL OR (mem >= 0 AND mem <= 100))
				   AND (up_bps IS NULL OR (up_bps >= 0 AND up_bps <= 5000000000))
				   AND (down_bps IS NULL OR (down_bps >= 0 AND down_bps <= 5000000000))
				   AND (temp IS NULL OR (temp >= -20 AND temp <= 120))
				 GROUP BY device_id, CAST(ts / ? AS INTEGER)
				 ORDER BY ts ASC`
			).bind(bucket, ...devices, start, nowSec, bucket).all()).results;
		} catch (e) {
			console.error('history query failed', e);
			return json({ ts: nowSec, error: 'db_error', message: 'history query failed' }, 500);
		}
		return json({ ts: nowSec, range, bucket, devices, points: rows });
	}

	// 设备索引：最近活跃设备及其采样数
	let list;
	try {
		list = (await env.DB.prepare(
			`SELECT device_id, MAX(ts) AS last_seen, COUNT(*) AS n
			 FROM samples WHERE ts >= ? GROUP BY device_id`
		).bind(start).all()).results;
	} catch (e) {
		console.error('history index query failed', e);
		return json({ ts: nowSec, error: 'db_error', message: 'history query failed' }, 500);
	}
	return json({ ts: nowSec, range, mode: 'index', devices: list });
}
