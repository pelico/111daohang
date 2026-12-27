// Pages Function: POST /api/nas/unregister -> 停止抓取某个设备（仅移除注册与实时状态，不清历史）
import { json } from '../../_lib/http.js';
import { checkAuth } from '../../_lib/auth.js';

export async function onRequestPost(ctx) {
	const env = ctx.env;
	const denied = checkAuth(ctx.request, env);
	if (denied) return denied;

	let deviceId;
	try {
		const body = await ctx.request.json();
		deviceId = (body && body.device_id && String(body.device_id).trim()) || '';
	} catch (e) {
		return json({ ok: false, error: 'invalid_json', message: '请求格式不正确' }, 400);
	}
	if (!/^[a-z0-9_.-]{1,64}$/.test(deviceId)) {
		return json({ ok: false, error: 'device_id_required', message: '设备标识不合法' }, 400);
	}

	await env.KV.delete(`dev:meta:${deviceId}`);
	await env.KV.delete(`dev:last:${deviceId}`);
	await env.KV.delete(`dev:prev:${deviceId}`);
	// 合并后的新 key（含 lastSnapshot），不删会残留数据且被 realtime 继续读到
	await env.KV.delete(`dev:state:${deviceId}`);

	const ids = (await env.KV.get('device:list', 'json')) || [];
	const list = Array.isArray(ids) ? ids.filter(x => typeof x === 'string') : [];
	const next = list.filter(x => x !== deviceId);
	if (next.length !== list.length) {
		await env.KV.put('device:list', JSON.stringify(next));
	}

	return json({ ok: true, device_id: deviceId, removed: list.length - next.length });
}

export async function onRequestGet() {
	return json({ ok: false, error: 'method_not_allowed' }, 405, { Allow: 'POST' });
}
