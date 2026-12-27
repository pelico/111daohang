import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateMetricsUrl, isBlockedHost } from '../functions/_lib/validate.js';
import { deviceIdFor } from '../functions/_lib/device-id.js';
import { safeEqual, bearerToken, checkAuth } from '../functions/_lib/auth.js';

const env0 = {};

test('validate: 合法 https 公网地址通过，hash 被去掉', () => {
	const r = validateMetricsUrl(' https://wkyapi.111312.xyz/metrics#frag ', env0);
	assert.equal(r.ok, true);
	assert.equal(r.url, 'https://wkyapi.111312.xyz/metrics');
	assert.equal(r.host, 'wkyapi.111312.xyz');
});

test('validate: 拒绝 http / 非法 URL / 带凭据 / 超长', () => {
	assert.equal(validateMetricsUrl('http://wkyapi.111312.xyz/metrics', env0).error, 'https_only');
	assert.equal(validateMetricsUrl('not a url', env0).error, 'invalid_url');
	assert.equal(validateMetricsUrl('https://user:pass@wkyapi.111312.xyz/metrics', env0).error, 'credentials_not_allowed');
	assert.equal(validateMetricsUrl('https://wkyapi.111312.xyz/' + 'a'.repeat(600), env0).error, 'url_too_long');
	assert.equal(validateMetricsUrl('', env0).error, 'url_required');
	assert.equal(validateMetricsUrl(null, env0).error, 'url_required');
});

test('validate: 拒绝内网 / 环回 / 元数据地址', () => {
	for (const host of ['localhost', 'nas.local', 'foo.internal', 'metadata.google.internal', '127.0.0.1', '192.168.1.10', '169.254.169.254', '[::1]', 'intranet']) {
		assert.equal(isBlockedHost(host), true, host + ' 应被拦截');
	}
	assert.equal(isBlockedHost('wkyapi.111312.xyz'), false);
});

test('validate: 白名单存在时仅放行匹配主机（精确与通配后缀）', () => {
	const env = { ALLOWED_METRICS_HOSTS: 'wkyapi.111312.xyz, *.example.com' };
	assert.equal(validateMetricsUrl('https://wkyapi.111312.xyz/metrics', env).ok, true);
	assert.equal(validateMetricsUrl('https://a.example.com/metrics', env).ok, true);
	assert.equal(validateMetricsUrl('https://evil.com/metrics', env).error, 'host_not_allowed');
	// 白名单显式放行的 IP 字面量可用
	const envIp = { ALLOWED_METRICS_HOSTS: '192.168.1.10' };
	assert.equal(validateMetricsUrl('https://192.168.1.10:9100/metrics', envIp).ok, true);
});

test('device-id: 真实主机名优先，泛化名退回 URL 主标签', () => {
	assert.equal(deviceIdFor('https://wkyapi.111312.xyz/metrics', 'My-Nas'), 'my-nas');
	assert.equal(deviceIdFor('https://wkyapi.111312.xyz/metrics', 'node_exporter'), 'wkyapi');
	assert.equal(deviceIdFor('https://WKYAPI.111312.xyz/metrics', null), 'wkyapi');
	assert.equal(deviceIdFor('https://my-nas.example.com:9100/metrics', 'docker'), 'my-nas');
});

test('auth: 未配置令牌时保持开放；配置后必须匹配', () => {
	const open = new Request('https://x.test/api/nas/index');
	assert.equal(checkAuth(open, {}), null);

	const env = { SITE_API_TOKEN: 'secret-token' };
	const noAuth = checkAuth(new Request('https://x.test/api/nas/index'), env);
	assert.equal(noAuth.status, 401);
	const wrong = checkAuth(new Request('https://x.test/api/nas/index', { headers: { Authorization: 'Bearer nope' } }), env);
	assert.equal(wrong.status, 401);
	const ok = checkAuth(new Request('https://x.test/api/nas/index', { headers: { Authorization: 'Bearer secret-token' } }), env);
	assert.equal(ok, null);
});

test('auth: Worker 的 X-Ingest-Token 只对 allowIngest 接口生效', () => {
	const env = { INGEST_TOKEN: 'ingest-1', SITE_API_TOKEN: 'site-1' };
	const req = new Request('https://x.test/api/nas/probe', { headers: { 'X-Ingest-Token': 'ingest-1' } });
	assert.equal(checkAuth(req, env, { allowIngest: true }), null);
	assert.equal(checkAuth(req, env).status, 401);
	assert.equal(bearerToken(new Request('https://x.test', { headers: { authorization: 'bearer abc' } })), 'abc');
	assert.equal(safeEqual('abc', 'abc'), true);
	assert.equal(safeEqual('abc', 'abd'), false);
	assert.equal(safeEqual('', ''), false);
});
