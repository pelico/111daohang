// 设备 ID 规则（与 Worker 内联的 deviceIdFor 保持一致；由 tests/parse.test.js 校验一致性）
// - 优先真实主机名（排除泛化名），否则用链接 host 的主标签（第一段）
export function sanitizeIdSegment(s) {
	return String(s || '').toLowerCase().replace(/[^a-z0-9_.-]/g, '_');
}

const GENERIC_HOSTNAMES = /^(node_exporter|localhost|docker|gateway|unraid)$/i;

export function deviceIdFor(url, hostname) {
	if (hostname && !GENERIC_HOSTNAMES.test(hostname)) {
		const clean = sanitizeIdSegment(hostname);
		if (clean) return clean;
	}
	let host = '';
	try {
		host = sanitizeIdSegment(new URL(url).hostname);
	} catch (e) {
		host = sanitizeIdSegment(url);
	}
	return host.split('.')[0] || host;
}
