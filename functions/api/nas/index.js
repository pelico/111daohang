// Pages Function: GET /api/nas/index -> 设备列表（含 id + url，前台下拉/checkbox/设置弹窗用）
// 鉴权：SITE_API_TOKEN（可选，未配置时保持开放以兼容）
// P2：设备清单读 D1 device_registry（无表/无数据回退 KV）；边缘缓存 20s，设备增删 ≤20s 可见
import { json, edgeCached } from '../../_lib/http.js';
import { checkAuth } from '../../_lib/auth.js';
import { listRegistry } from '../../_lib/store.js';

export async function onRequestGet(ctx) {
	const env = ctx.env;
	const denied = checkAuth(ctx.request, env);
	if (denied) return denied;

	return edgeCached(ctx, ctx.request, 20, async () => {
		const rows = await listRegistry(env);
		const devices = rows.map(r => ({ id: r.id, url: r.url })).filter(d => d.url);
		return json({ ts: nowSec(), mode: 'index', devices });
	});
}

function nowSec() { return Math.floor(Date.now() / 1000); }
