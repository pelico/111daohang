// 输入校验：metrics URL 仅允许 https 公网地址；可选主机白名单 ALLOWED_METRICS_HOSTS
// 白名单格式：逗号分隔的精确主机名或通配后缀，例如 "wkyapi.111312.xyz,*.example.com"

const BLOCKED_SUFFIXES = [
	'.localhost', '.local', '.internal', '.lan', '.home', '.home.arpa', '.arpa',
	'.localdomain', '.intranet', '.corp', '.svc', '.cluster.local',
];
const BLOCKED_HOSTS = new Set([
	'localhost', 'metadata', 'metadata.google.internal', 'instance-data',
	'node_exporter', 'docker', 'gateway', 'unraid',
]);

function isIpLiteral(host) {
	// IPv4 字面量或 IPv6 字面量（URL.hostname 对 IPv6 保留方括号）
	if (/^\[[0-9a-f:.]+\]$/i.test(host)) return true;
	return /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

function parseAllowlist(raw) {
	return String(raw || '')
		.split(',')
		.map(s => s.trim().toLowerCase())
		.filter(Boolean);
}

function hostAllowed(host, allow) {
	return allow.some(pattern => {
		if (pattern.startsWith('*.')) return host.endsWith(pattern.slice(1));
		if (pattern.startsWith('.')) return host === pattern.slice(1) || host.endsWith(pattern);
		return host === pattern;
	});
}

export function isBlockedHost(host) {
	if (!host) return true;
	if (BLOCKED_HOSTS.has(host)) return true;
	if (BLOCKED_SUFFIXES.some(s => host.endsWith(s))) return true;
	if (isIpLiteral(host)) return true;
	if (!/^[a-z0-9.-]+$/.test(host)) return true;
	if (host.length > 253 || !host.includes('.')) return true;
	return false;
}

// 返回 { ok:true, url, host } 或 { ok:false, error }
export function validateMetricsUrl(raw, env) {
	if (typeof raw !== 'string') return { ok: false, error: 'url_required' };
	const input = raw.trim();
	if (!input) return { ok: false, error: 'url_required' };
	if (input.length > 512) return { ok: false, error: 'url_too_long' };

	let u;
	try {
		u = new URL(input);
	} catch (e) {
		return { ok: false, error: 'invalid_url' };
	}
	if (u.protocol !== 'https:') return { ok: false, error: 'https_only' };
	if (u.username || u.password) return { ok: false, error: 'credentials_not_allowed' };

	const host = u.hostname.toLowerCase();
	const allow = parseAllowlist(env && env.ALLOWED_METRICS_HOSTS);
	const listed = allow.length > 0 && hostAllowed(host, allow);

	// 白名单显式列出的主机允许（可包含 IP 字面量，如自建 IP 的 metrics 源）
	if (!listed && isBlockedHost(host)) return { ok: false, error: 'host_not_allowed' };
	if (allow.length > 0 && !listed) return { ok: false, error: 'host_not_allowed' };

	// 归一化：去掉 hash，保留 query
	const clean = new URL(u.toString());
	clean.hash = '';
	return { ok: true, url: clean.toString(), host };
}

// 设备管理用 ID（登记/注销）：小写字母数字与 _ . -，1–64 位（与 device-id.js 生成规则一致）
export const DEVICE_ID_RE = /^[a-z0-9_.-]{1,64}$/;
export function isValidDeviceId(id) {
	return typeof id === 'string' && DEVICE_ID_RE.test(id);
}

// 统一对外错误文案，不回显内部细节
export const ERROR_TEXT = {
	url_required: '请填写 metrics 地址',
	url_too_long: '地址过长',
	invalid_url: '地址格式不正确',
	https_only: '仅支持 https 地址',
	credentials_not_allowed: '地址中不允许包含用户名或密码',
	host_not_allowed: '该地址不在允许的主机范围内',
	too_many_devices: '设备数量已达上限，请先删除不用的设备',
	invalid_json: '请求格式不正确',
	device_id_required: '设备标识不合法',
	device_not_found: '设备不存在',
	storage_unavailable: '存储暂不可用，请稍后重试',
	method_not_allowed: '请求方法不支持',
	admin_token_required: '请先配置 SITE_API_TOKEN 再执行该操作',
	migration_required: '请先执行数据库迁移（migrations/0002）',
};

export function errorMessage(code) {
	return ERROR_TEXT[code] || '请求无法处理';
}
