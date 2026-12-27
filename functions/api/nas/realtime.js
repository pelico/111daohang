// Pages Function: /api/nas/realtime -> 各设备实时快照（读 KV，零计算）
// 2026-10-03：适配合并 key dev:state:${id}，lastSnapshot 嵌套；兼容旧 device:last:${id} fallback
// 鉴权：SITE_API_TOKEN（可选，未配置时保持开放以兼容）
import { json } from '../../_lib/http.js';
import { checkAuth } from '../../_lib/auth.js';

export async function onRequestGet(ctx) {
	const env = ctx.env;
	const denied = checkAuth(ctx.request, env);
	if (denied) return denied;

	const raw = (await env.KV.get('device:list', { type: 'json', cacheTtl: 60 })) || [];
	const list = Array.isArray(raw) ? raw.filter(x => typeof x === 'string') : [];
	const snap = await Promise.all(
		list.map(async id => {
			const st = await env.KV.get(`dev:state:${id}`, { type: 'json', cacheTtl: 60 });
			if (st && st.lastSnapshot) return { id, d: st.lastSnapshot };
			// 兼容旧 key（迁移期 fallback）
			const legacy = await env.KV.get(`device:last:${id}`, { type: 'json', cacheTtl: 300 });
			return { id, d: legacy };
		})
	);
	const devices = snap.filter(s => s.d).map(s => s.d);
	return json({ ts: Math.floor(Date.now() / 1000), devices });
}
