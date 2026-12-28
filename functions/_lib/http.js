// 统一 HTTP 帮助函数：JSON 响应、统一错误体、方法校验、CORS（仅白名单来源回 ACAO，同源请求无需 CORS）
import { errorMessage } from './validate.js';

export function json(obj, status = 200, headers = {}) {
	return new Response(JSON.stringify(obj), {
		status,
		headers: {
			'Content-Type': 'application/json; charset=utf-8',
			'Cache-Control': 'no-store',
			...headers,
		},
	});
}

// 统一业务错误体：{ ok:false, error:<code>, message:<对外文案> }（文案集中在 validate.ERROR_TEXT）
export function errorResponse(code, status = 400, headers = {}) {
	return json({ ok: false, error: code, message: errorMessage(code) }, status, headers);
}

export function methodNotAllowed(allow) {
	return json({ ok: false, error: 'method_not_allowed' }, 405, { Allow: allow });
}

// CORS 预检统一响应（204 + 白名单 CORS 头）
export function preflight(request, env) {
	return new Response(null, { status: 204, headers: corsHeaders(request, env) });
}

// 边缘缓存（P2-3）：仅 GET 且 200 响应写 caches.default，替代 KV cacheTtl。
// 约定：鉴权必须在调用前完成（命中缓存不会经过业务逻辑）；业务异常响应不缓存。
// 缓存 key 为完整 URL（含 query）；调用方用短 TTL（如 20s）保证设备增删及时可见。
export async function edgeCached(ctx, request, ttlSeconds, produce) {
	const cache = typeof caches !== 'undefined' && caches && caches.default ? caches.default : null;
	if (!cache || !ctx || typeof ctx.waitUntil !== 'function' || request.method !== 'GET') {
		return produce();
	}
	const key = new Request(request.url, { method: 'GET' });
	try {
		const hit = await cache.match(key);
		if (hit) return hit;
	} catch (e) { /* 缓存读取异常按未命中处理 */ }

	const res = await produce();
	if (!res || res.status !== 200) return res;

	try {
		const headers = new Headers(res.headers);
		headers.set('Cache-Control', `public, max-age=${ttlSeconds}`);
		const body = await res.arrayBuffer();
		const cacheable = new Response(body, { status: res.status, statusText: res.statusText, headers });
		ctx.waitUntil(cache.put(key, cacheable.clone()).catch(() => {}));
		return cacheable;
	} catch (e) {
		return res;
	}
}

// 仅当 Origin 在 ALLOWED_ORIGINS 白名单内才回 CORS 头；未配置白名单时不回 ACAO（跨域被浏览器拦截，同源不受影响）
export function corsHeaders(request, env) {
	const origin = request.headers.get('origin');
	if (!origin) return {};
	const list = String((env && env.ALLOWED_ORIGINS) || '')
		.split(',')
		.map(s => s.trim().replace(/\/+$/, ''))
		.filter(Boolean);
	if (!list.includes(origin)) return { Vary: 'Origin' };
	return {
		'Access-Control-Allow-Origin': origin,
		'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
		'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Ingest-Token',
		'Access-Control-Max-Age': '86400',
		Vary: 'Origin',
	};
}
