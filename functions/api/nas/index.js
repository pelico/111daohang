// Pages Function: GET /api/nas/index -> 设备列表（含 id + url，前台下拉/checkbox/设置弹窗用）
// 鉴权：SITE_API_TOKEN（可选，未配置时保持开放以兼容）
import { json } from '../../_lib/http.js';
import { checkAuth } from '../../_lib/auth.js';

export async function onRequestGet(ctx) {
	const env = ctx.env;
	const denied = checkAuth(ctx.request, env);
	if (denied) return denied;

	const ids = (await env.KV.get('device:list', { type: 'json', cacheTtl: 300 })) || [];
	const list = Array.isArray(ids) ? ids.filter(x => typeof x === 'string') : [];
	const metas = await Promise.all(list.map(id => env.KV.get(`dev:meta:${id}`, { type: 'json', cacheTtl: 300 })));
	const devices = list.map((id, i) => {
		const m = metas[i];
		return { id, url: m && m.id === id ? m.url : null };
	}).filter(d => d.url);
	return json({ ts: nowSec(), mode: 'index', devices });
}

function nowSec() { return Math.floor(Date.now() / 1000); }
