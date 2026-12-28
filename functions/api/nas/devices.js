// Pages Function: /api/nas/devices（P4-4 语义化接口）
//   GET    /api/nas/devices                 -> 设备列表 { ts, mode:'index', devices:[{id,url}] }
//   POST   /api/nas/devices  { url }        -> 登记设备 { ok:true, device_id, url }（同 URL 幂等 existed:true）
//   DELETE /api/nas/devices?device_id=<id>  -> 注销设备 { ok:true, device_id, removed:0|1 }（也接受 JSON body {device_id}）
//   OPTIONS                                 -> 204 + CORS 白名单头
// 鉴权：SITE_API_TOKEN（可选，未配置时保持开放以兼容）
import { methodNotAllowed, preflight } from '../../_lib/http.js';
import { listDevices, addDevice, removeDevice } from '../../_lib/devices.js';

export async function onRequest(ctx) {
	switch (ctx.request.method) {
		case 'GET':
			return listDevices(ctx);
		case 'POST':
			return addDevice(ctx);
		case 'DELETE':
			return removeDevice(ctx);
		case 'OPTIONS':
			return preflight(ctx.request, ctx.env || {});
		default:
			return methodNotAllowed('GET, POST, DELETE, OPTIONS');
	}
}
