// Pages Function: /api/nas/history -> 某设备(或多设备)降采样历史曲线，读 D1
// 示例：
//   /api/nas/history?device=wkyapi&range=7d
//   /api/nas/history?devices=a,b&range=24h
//   /api/nas/history            -> 设备索引（未指定 device 时）
// 鉴权：SITE_API_TOKEN（可选，未配置时保持开放以兼容）
import { json } from '../../_lib/http.js';
import { checkAuth } from '../../_lib/auth.js';

const DEVICE_ID_RE = /^[a-zA-Z0-9_.-]{1,64}$/;
const MAX_DEVICES = 20;

export async function onRequestGet(ctx) {
	const env = ctx.env;
	const denied = checkAuth(ctx.request, env);
	if (denied) return denied;

	const u = new URL(ctx.request.url);
	const device = u.searchParams.get('device');
	const rawRange = u.searchParams.get('range') || '7d';
	const range = Object.prototype.hasOwnProperty.call({ '24h': 1, '7d': 1, '30d': 1 }, rawRange) ? rawRange : '7d';
	const devices = (device
		? [device]
		: (u.searchParams.get('devices') || '').split(',').map(s => s.trim()).filter(Boolean))
		.filter(id => DEVICE_ID_RE.test(id))
		.slice(0, MAX_DEVICES);

	const buckets = { '24h': 3600, '7d': 6 * 3600, '30d': 86400 };
	const bucket = buckets[range] || buckets['7d'];
	const nowSec = Math.floor(Date.now() / 1000);
	const start = nowSec - toSec(range);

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

function toSec(range) {
	switch (range) {
		case '24h': return 86400;
		case '7d': return 7 * 86400;
		case '30d': return 30 * 86400;
		default: return 7 * 86400;
	}
}
