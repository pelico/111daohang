// 可选鉴权：未配置任何令牌时保持向后兼容（开放）；配置后强制校验。
// - SITE_API_TOKEN：浏览器端接口令牌，Authorization: Bearer <token>
// - INGEST_TOKEN：机器调用令牌（Worker → /api/nas/probe），X-Ingest-Token: <token>
// 注意：前端可见的 token 不是强安全边界（仅防误调/配合限流），强边界请用 Cloudflare Access。
import { json } from './http.js';

// 常量时间比较，避免逐字符短路泄漏
export function safeEqual(a, b) {
	const x = String(a == null ? '' : a);
	const y = String(b == null ? '' : b);
	if (!x || !y || x.length !== y.length) return false;
	let diff = 0;
	for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
	return diff === 0;
}

export function bearerToken(request) {
	const h = request.headers.get('authorization') || '';
	const m = /^Bearer\s+(.+)$/i.exec(h.trim());
	return m ? m[1].trim() : '';
}

// 返回 null 表示通过；否则返回 401 Response
export function checkAuth(request, env, opts = {}) {
	const { allowIngest = false } = opts;
	const site = (env && env.SITE_API_TOKEN) || '';
	const ingest = (env && env.INGEST_TOKEN) || '';
	if (!site && !ingest) return null;
	const bearer = bearerToken(request);
	if (site && bearer && safeEqual(bearer, site)) return null;
	if (allowIngest && ingest && safeEqual(request.headers.get('x-ingest-token') || '', ingest)) return null;
	return json(
		{ ok: false, error: 'unauthorized', message: '需要访问令牌（Authorization: Bearer <token>）' },
		401,
		{ 'WWW-Authenticate': 'Bearer' }
	);
}
