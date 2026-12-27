// 统一 HTTP 帮助函数：JSON 响应、方法校验、CORS（仅白名单来源回 ACAO，同源请求无需 CORS）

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

export function methodNotAllowed(allow) {
	return json({ ok: false, error: 'method_not_allowed' }, 405, { Allow: allow });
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
		'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
		'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Ingest-Token',
		'Access-Control-Max-Age': '86400',
		Vary: 'Origin',
	};
}
