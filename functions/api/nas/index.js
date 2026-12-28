// Pages Function: GET /api/nas/index -> 设备列表（含 id + url，前台下拉/checkbox/设置弹窗用）
// @deprecated P4-4：请改用 GET /api/nas/devices；本路径保留一版薄别名，行为与返回结构不变。
import { listDevices } from '../../_lib/devices.js';

export async function onRequestGet(ctx) {
	return listDevices(ctx);
}
