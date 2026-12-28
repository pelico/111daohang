import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	onRequestGet,
	normalizeRange,
	rangeToSec,
	bucketFor,
	pickDevices,
	RANGE_SECONDS,
	RANGE_BUCKETS,
	MAX_HISTORY_DEVICES,
} from '../functions/api/nas/history.js';

function makeDb(handler) {
	const calls = [];
	return {
		calls,
		prepare(sql) {
			const stmt = {
				sql,
				args: [],
				bind(...args) { stmt.args = args; return stmt; },
				async all() {
					calls.push({ sql, args: stmt.args });
					return { results: handler ? handler(sql, stmt.args) : [] };
				},
			};
			return stmt;
		},
	};
}

test('history: range 归一化与非法值回退 7d', () => {
	assert.equal(normalizeRange('24h'), '24h');
	assert.equal(normalizeRange('7d'), '7d');
	assert.equal(normalizeRange('30d'), '30d');
	assert.equal(normalizeRange('1y'), '7d');
	assert.equal(normalizeRange(''), '7d');
	assert.equal(normalizeRange(null), '7d');
	assert.equal(normalizeRange('toString'), '7d', '不能命中 Object 原型属性');
});

test('history: 分桶宽度边界（24h→1h / 7d→6h / 30d→1d）与时间范围秒数', () => {
	assert.equal(bucketFor('24h'), 3600);
	assert.equal(bucketFor('7d'), 21600);
	assert.equal(bucketFor('30d'), 86400);
	assert.equal(bucketFor('bogus'), 21600);
	assert.equal(rangeToSec('24h'), 86400);
	assert.equal(rangeToSec('7d'), 604800);
	assert.equal(rangeToSec('30d'), 2592000);
	assert.equal(rangeToSec('bogus'), 604800);
	assert.deepEqual(Object.keys(RANGE_SECONDS).sort(), ['24h', '30d', '7d']);
	assert.deepEqual(Object.keys(RANGE_BUCKETS).sort(), ['24h', '30d', '7d']);
});

test('history: 设备参数解析（device 优先 / 逗号分隔 / 过滤非法 / 上限 20）', () => {
	const p = s => new URLSearchParams(s);
	assert.deepEqual(pickDevices(p('device=wkyapi')), ['wkyapi']);
	assert.deepEqual(pickDevices(p('device=wkyapi&devices=a,b')), ['wkyapi']);
	assert.deepEqual(pickDevices(p('devices=a, b ,c')), ['a', 'b', 'c']);
	assert.deepEqual(pickDevices(p('devices=a,../evil,b')), ['a', 'b']);
	assert.deepEqual(pickDevices(p('devices=' + 'a'.repeat(65))), []);
	assert.deepEqual(pickDevices(p('')), []);

	const many = Array.from({ length: 25 }, (_, i) => 'd' + i).join(',');
	const picked = pickDevices(p('devices=' + many));
	assert.equal(picked.length, MAX_HISTORY_DEVICES);
	assert.equal(MAX_HISTORY_DEVICES, 20);
	assert.equal(picked[0], 'd0');
	assert.equal(picked[19], 'd19');
});

test('history: 指定设备返回降采样点，分桶参数与返回结构不变', async () => {
	let capturedArgs = null;
	const db = makeDb((sql, args) => {
		capturedArgs = args;
		return [{ device_id: 'wkyapi', bucket: 300000, ts: 1767225600, cpu: 12.3, mem: 45.6, up: 100, down: 200, temp: 41.2 }];
	});
	const ctx = { env: { DB: db }, request: new Request('https://x.test/api/nas/history?device=wkyapi&range=24h') };
	const before = Math.floor(Date.now() / 1000);
	const res = await onRequestGet(ctx);
	const after = Math.floor(Date.now() / 1000);
	assert.equal(res.status, 200);
	const body = await res.json();
	assert.equal(body.range, '24h');
	assert.equal(body.bucket, 3600);
	assert.deepEqual(body.devices, ['wkyapi']);
	assert.equal(body.points.length, 1);
	assert.equal(body.points[0].cpu, 12.3);
	// bind 顺序：[bucket, ...devices, start, nowSec, bucket]
	assert.equal(capturedArgs.length, 5);
	assert.equal(capturedArgs[0], 3600);
	assert.equal(capturedArgs[1], 'wkyapi');
	assert.ok(capturedArgs[2] >= before - 86400 && capturedArgs[2] <= after - 86400);
	assert.ok(capturedArgs[3] >= before && capturedArgs[3] <= after);
	assert.equal(capturedArgs[4], 3600);
});

test('history: 多设备与 30d 分桶；range 缺失默认 7d', async () => {
	let args30 = null;
	const db30 = makeDb((sql, args) => { args30 = args; return []; });
	const res30 = await onRequestGet({ env: { DB: db30 }, request: new Request('https://x.test/api/nas/history?devices=a,b&range=30d') });
	const body30 = await res30.json();
	assert.equal(body30.range, '30d');
	assert.equal(body30.bucket, 86400);
	assert.deepEqual(body30.devices, ['a', 'b']);
	assert.equal(args30[0], 86400);
	assert.equal(args30[1], 'a');
	assert.equal(args30[2], 'b');

	let argsDef = null;
	const dbDef = makeDb((sql, args) => { argsDef = args; return []; });
	const resDef = await onRequestGet({ env: { DB: dbDef }, request: new Request('https://x.test/api/nas/history?device=a&range=1y') });
	const bodyDef = await resDef.json();
	assert.equal(bodyDef.range, '7d');
	assert.equal(bodyDef.bucket, 21600);
	assert.equal(argsDef[0], 21600);
});

test('history: 未指定设备返回设备索引（mode:index）', async () => {
	const db = makeDb(() => [{ device_id: 'wkyapi', last_seen: 1767225600, n: 48 }]);
	const res = await onRequestGet({ env: { DB: db }, request: new Request('https://x.test/api/nas/history?range=24h') });
	const body = await res.json();
	assert.equal(res.status, 200);
	assert.equal(body.mode, 'index');
	assert.equal(body.range, '24h');
	assert.equal(body.devices.length, 1);
	assert.equal(body.devices[0].n, 48);
	assert.ok(/GROUP BY device_id/.test(db.calls[0].sql));
});

test('history: DB 异常返回 500 db_error，不泄漏内部错误', async () => {
	const db = { prepare() { return { bind() { return { async all() { throw new Error('D1_ERROR: secret internal'); } }; } }; } };
	const res = await onRequestGet({ env: { DB: db }, request: new Request('https://x.test/api/nas/history?device=wkyapi') });
	assert.equal(res.status, 500);
	const body = await res.json();
	assert.equal(body.error, 'db_error');
	assert.equal(body.message, 'history query failed');
	assert.ok(!JSON.stringify(body).includes('secret internal'));

	const dbIdx = { prepare() { return { bind() { return { async all() { throw new Error('boom'); } }; } }; } };
	const res2 = await onRequestGet({ env: { DB: dbIdx }, request: new Request('https://x.test/api/nas/history') });
	assert.equal(res2.status, 500);
	assert.equal((await res2.json()).error, 'db_error');
});

test('history: 配置 SITE_API_TOKEN 后无令牌 401，带 Bearer 正常', async () => {
	const env = { DB: makeDb(() => []), SITE_API_TOKEN: 'site-secret' };
	const denied = await onRequestGet({ env, request: new Request('https://x.test/api/nas/history?device=a') });
	assert.equal(denied.status, 401);

	const ok = await onRequestGet({
		env,
		request: new Request('https://x.test/api/nas/history?device=a', { headers: { Authorization: 'Bearer site-secret' } }),
	});
	assert.equal(ok.status, 200);
});
