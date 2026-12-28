// Pages Function: POST /api/nas/unregister -> 停止抓取某个设备（仅移除注册与实时状态，不清历史）
// @deprecated P4-4：请改用 DELETE /api/nas/devices；本路径保留一版薄别名，行为与返回结构不变。
import { methodNotAllowed } from '../../_lib/http.js';
import { removeDevice } from '../../_lib/devices.js';

export async function onRequestPost(ctx) {
	return removeDevice(ctx);
}

export async function onRequestGet() {
	return methodNotAllowed('POST');
}
