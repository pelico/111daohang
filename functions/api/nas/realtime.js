// Pages Function: /api/nas/realtime -> 各设备实时快照（零计算）
// P2：读 D1 device_live.snapshot_json（无表/无数据回退 KV dev:state / device:last）；边缘缓存 20s
// 鉴权：SITE_API_TOKEN（可选，未配置时保持开放以兼容）
import { json, edgeCached } from '../../_lib/http.js';
import { checkAuth } from '../../_lib/auth.js';
import { listLive } from '../../_lib/store.js';

export async function onRequestGet(ctx) {
	const env = ctx.env;
	const denied = checkAuth(ctx.request, env);
	if (denied) return denied;

	return edgeCached(ctx, ctx.request, 20, async () => {
		const devices = await listLive(env);
		return json({ ts: Math.floor(Date.now() / 1000), devices });
	});
}
