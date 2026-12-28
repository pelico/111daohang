import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deviceIdFor, sanitizeIdSegment, GENERIC_HOSTNAMES } from '../shared/device-id.js';
import { deviceIdFor as libDeviceIdFor } from '../functions/_lib/device-id.js';
import worker, { deviceIdFor as workerDeviceIdFor } from '../worker/ingest/src/index.js';

test('device-id: 泛化主机名忽略，回退到 URL host 主标签', () => {
	for (const g of ['node_exporter', 'localhost', 'docker', 'gateway', 'unraid', 'NODE_EXPORTER', 'LocalHost']) {
		assert.ok(GENERIC_HOSTNAMES.test(g), `${g} 应视为泛化名`);
		assert.equal(deviceIdFor('https://wkyapi.111312.xyz/metrics', g), 'wkyapi', g);
	}
});

test('device-id: 真实主机名优先并规范化（大小写 / 非法字符）', () => {
	assert.equal(deviceIdFor('https://wkyapi.111312.xyz/metrics', 'My-Nas'), 'my-nas');
	assert.equal(deviceIdFor('https://wkyapi.111312.xyz/metrics', 'NAS 主机!'), sanitizeIdSegment('NAS 主机!'));
	assert.equal(deviceIdFor('https://wkyapi.111312.xyz/metrics', 'NAS 主机!'), 'nas____');
	// 主机名清洗后为空（纯非法字符会被替换为 _，仍非空）时走 URL 回退分支
	assert.equal(deviceIdFor('https://wkyapi.111312.xyz/metrics', ''), 'wkyapi');
});

test('device-id: URL 回退取 hostname 第一段，兼容端口 / 大写 / 子域', () => {
	assert.equal(deviceIdFor('https://WKYAPI.111312.xyz/metrics', null), 'wkyapi');
	assert.equal(deviceIdFor('https://my-nas.example.com:9100/metrics', 'docker'), 'my-nas');
	assert.equal(deviceIdFor('https://sub.example.co.uk/x', undefined), 'sub');
	assert.equal(deviceIdFor('not a url', null), 'not_a_url');
	assert.equal(deviceIdFor('', null), '');
});

test('device-id: shared / functions/_lib / Worker 三处实现一致', () => {
	const cases = [
		['https://wkyapi.111312.xyz/metrics', 'My-Nas'],
		['https://wkyapi.111312.xyz/metrics', 'node_exporter'],
		['https://WKYAPI.111312.xyz:9100/metrics', null],
		['https://nas.home.example.org/metrics', ''],
		['https://a.b.c/metrics', 'docker'],
		['not a url', 'gateway'],
	];
	for (const [url, host] of cases) {
		const a = deviceIdFor(url, host);
		assert.equal(libDeviceIdFor(url, host), a, `functions/_lib 不一致: ${url} ${host}`);
		assert.equal(workerDeviceIdFor(url, host), a, `worker 不一致: ${url} ${host}`);
	}
});

test('device-id: Worker 模块正常加载并导出默认对象', () => {
	assert.equal(typeof worker.scheduled, 'function');
	assert.equal(typeof worker.fetch, 'function');
});
