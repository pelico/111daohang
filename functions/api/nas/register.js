// Pages Function: POST /api/nas/register -> 把新增的 metrics 链接登记进 KV，
// 供 ingest Worker 抓取（设备命名规则与 Worker 内联的 deviceIdFor 保持一致）。
// 鉴权：SITE_API_TOKEN（可选，未配置时保持开放以兼容）; 校验：仅 https、禁私网/环回、可选主机白名单、设备上限。
import { json } from '../../_lib/http.js';
import { checkAuth } from '../../_lib/auth.js';
import { validateMetricsUrl, errorMessage } from '../../_lib/validate.js';
import { deviceIdFor } from '../../_lib/device-id.js';

export async function onRequestPost(ctx) {
	const env = ctx.env;
	const denied = checkAuth(ctx.request, env);
	if (denied) return denied;

	let body;
	try {
		body = await ctx.request.json();
	} catch (e) {
		return json({ ok: false, error: 'invalid_json', message: errorMessage('invalid_json') }, 400);
	}

	const v = validateMetricsUrl(body && body.url, env);
	if (!v.ok) {
		return json({ ok: false, error: v.error, message: errorMessage(v.error) }, 400);
	}

	const deviceId = deviceIdFor(v.url, null);
	const raw = (await env.KV.get('device:list', 'json')) || [];
	const list = Array.isArray(raw) ? raw.filter(x => typeof x === 'string') : [];

	// 同一 URL 已登记（任意 id）→ 幂等返回既有 id，不重复占额度
	for (const id of list) {
		const m = await env.KV.get(`dev:meta:${id}`, 'json');
		if (m && m.url === v.url) {
			return json({ ok: true, device_id: id, url: v.url, existed: true });
		}
	}

	const maxRaw = parseInt(env.MAX_DEVICES || '10', 10);
	const maxDevices = Number.isFinite(maxRaw) && maxRaw > 0 ? maxRaw : 10;
	if (!list.includes(deviceId) && list.length >= maxDevices) {
		return json({ ok: false, error: 'too_many_devices', message: errorMessage('too_many_devices') }, 409);
	}

	await env.KV.put(`dev:meta:${deviceId}`, JSON.stringify({ id: deviceId, url: v.url, added: nowSec() }));
	if (!list.includes(deviceId)) {
		list.push(deviceId);
		await env.KV.put('device:list', JSON.stringify(list));
	}
	return json({ ok: true, device_id: deviceId, url: v.url });
}

export async function onRequestGet() {
	return json({ ok: false, error: 'method_not_allowed' }, 405, { Allow: 'POST' });
}

function nowSec() { return Math.floor(Date.now() / 1000); }
