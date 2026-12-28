// Pages Function: POST /api/nas/register -> 把新增的 metrics 链接登记进设备注册表
// @deprecated P4-4：请改用 POST /api/nas/devices；本路径保留一版薄别名，行为与返回结构不变。
import { methodNotAllowed } from '../../_lib/http.js';
import { addDevice } from '../../_lib/devices.js';

export async function onRequestPost(ctx) {
	return addDevice(ctx);
}

export async function onRequestGet() {
	return methodNotAllowed('POST');
}
