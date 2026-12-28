// NAS 设备注册表业务处理（P4-4）
// - 新语义接口 functions/api/nas/devices.js（GET / POST / DELETE / OPTIONS）直接调用这里
// - 旧接口 index.js / register.js / unregister.js 为薄别名（保留一版，标注 @deprecated）
// 鉴权：SITE_API_TOKEN（Bearer，可选，未配置时保持开放以兼容）；校验：仅 https、禁私网/环回、可选主机白名单、设备上限。
import { json, errorResponse, edgeCached } from './http.js';
import { checkAuth } from './auth.js';
import { validateMetricsUrl, isValidDeviceId } from './validate.js';
import { deviceIdFor } from './device-id.js';
import { listRegistry, registerDevice, unregisterDevice } from './store.js';

function nowSec() { return Math.floor(Date.now() / 1000); }

// GET：设备列表（含 id + url，前台下拉 / 卡片 / 设置弹窗用）；边缘缓存 20s，设备增删 ≤20s 可见
export async function listDevices(ctx) {
	const env = ctx.env;
	const denied = checkAuth(ctx.request, env);
	if (denied) return denied;

	return edgeCached(ctx, ctx.request, 20, async () => {
		const rows = await listRegistry(env);
		const devices = rows.map(r => ({ id: r.id, url: r.url })).filter(d => d.url);
		return json({ ts: nowSec(), mode: 'index', devices });
	});
}

// POST：登记 metrics 链接（同 URL 幂等返回既有 id，不重复占额度）
export async function addDevice(ctx) {
	const env = ctx.env;
	const denied = checkAuth(ctx.request, env);
	if (denied) return denied;

	let body;
	try {
		body = await ctx.request.json();
	} catch (e) {
		return errorResponse('invalid_json', 400);
	}

	const v = validateMetricsUrl(body && body.url, env);
	if (!v.ok) return errorResponse(v.error, 400);

	const deviceId = deviceIdFor(v.url, null);
	const rows = await listRegistry(env);

	const existing = rows.find(r => r.url === v.url);
	if (existing) {
		return json({ ok: true, device_id: existing.id, url: v.url, existed: true });
	}

	const maxRaw = parseInt(env.MAX_DEVICES || '10', 10);
	const maxDevices = Number.isFinite(maxRaw) && maxRaw > 0 ? maxRaw : 10;
	if (!rows.some(r => r.id === deviceId) && rows.length >= maxDevices) {
		return errorResponse('too_many_devices', 409);
	}

	const d1ok = await registerDevice(env, deviceId, v.url);
	if (!d1ok && !env.KV) {
		return errorResponse('storage_unavailable', 503);
	}
	return json({ ok: true, device_id: deviceId, url: v.url });
}

// 读取注销设备 ID：DELETE 支持 JSON body 或 ?device_id=；POST（旧 unregister）只接受 JSON body
async function readRemoveDeviceId(request) {
	const isDelete = request.method === 'DELETE';
	let raw = '';
	try { raw = await request.text(); } catch (e) { raw = ''; }
	if (raw && raw.trim()) {
		let body;
		try { body = JSON.parse(raw); } catch (e) { return { error: 'invalid_json' }; }
		if (body && typeof body === 'object' && body.device_id != null) {
			return { id: String(body.device_id).trim() };
		}
		if (!isDelete) return { id: '' };
	} else if (!isDelete) {
		return { error: 'invalid_json' };
	}
	const q = new URL(request.url).searchParams.get('device_id') || '';
	return { id: q.trim() };
}

// DELETE / POST(unregister)：停止抓取某个设备（仅移除注册与实时状态，不清历史）
export async function removeDevice(ctx) {
	const env = ctx.env;
	const denied = checkAuth(ctx.request, env);
	if (denied) return denied;

	const parsed = await readRemoveDeviceId(ctx.request);
	if (parsed.error) return errorResponse(parsed.error, 400);
	if (!isValidDeviceId(parsed.id)) return errorResponse('device_id_required', 400);

	const rows = await listRegistry(env);
	const existed = rows.some(r => r.id === parsed.id);
	await unregisterDevice(env, parsed.id);

	return json({ ok: true, device_id: parsed.id, removed: existed ? 1 : 0 });
}
