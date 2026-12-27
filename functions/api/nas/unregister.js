// Pages Function: POST /api/nas/unregister -> 停止抓取某个设备（仅移除注册与实时状态，不清历史）
// P2：从 D1 device_registry + device_live 删除（迁移期 KV 旁路同步删除）
import { json } from '../../_lib/http.js';
import { checkAuth } from '../../_lib/auth.js';
import { listRegistry, unregisterDevice } from '../../_lib/store.js';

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

	const rows = await listRegistry(env);
	const existed = rows.some(r => r.id === deviceId);
	await unregisterDevice(env, deviceId);

	return json({ ok: true, device_id: deviceId, removed: existed ? 1 : 0 });
}

export async function onRequestGet() {
	return json({ ok: false, error: 'method_not_allowed' }, 405, { Allow: 'POST' });
}
