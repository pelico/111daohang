import { test } from 'node:test';
import assert from 'node:assert/strict';
import { onRequest } from '../functions/api/nas/devices.js';
import { onRequestGet as indexGet } from '../functions/api/nas/index.js';
import { onRequestPost as registerPost, onRequestGet as registerGet } from '../functions/api/nas/register.js';
import { onRequestPost as unregisterPost, onRequestGet as unregisterGet } from '../functions/api/nas/unregister.js';

// 极简 D1 模拟：只支持设备注册表相关的 SQL 形态（与 functions/_lib/store.js 的用法对齐）
function makeEnv({ registry = [], token = '', maxDevices = '', allowedOrigins = '' } = {}) {
	const state = {
		registry: new Map(registry.map(r => [r.device_id, { ...r }])),
		calls: [],
	};
	const db = {
		prepare(sql) {
			const stmt = {
				sql,
				args: [],
				bind(...args) { stmt.args = args; return stmt; },
				async run() {
					state.calls.push({ op: 'run', sql, args: stmt.args });
					if (/INSERT INTO device_registry/i.test(sql)) {
						const [device_id, url, added] = stmt.args;
						const prev = state.registry.get(device_id);
						if (!prev) state.registry.set(device_id, { device_id, url, added });
						else if (prev.url !== url) prev.url = url;
					} else if (/DELETE FROM device_registry/i.test(sql)) {
						state.registry.delete(stmt.args[0]);
					}
					return { success: true };
				},
				async first() { return null; },
				async all() {
					state.calls.push({ op: 'all', sql, args: stmt.args });
					if (/FROM device_registry/i.test(sql)) {
						const rows = [...state.registry.values()]
							.sort((a, b) => (a.added || 0) - (b.added || 0))
							.map(r => ({ device_id: r.device_id, url: r.url, added: r.added || 0 }));
						return { results: rows };
					}
					return { results: [] };
				},
			};
			return stmt;
		},
		async batch(stmts) {
			for (const st of stmts) await st.run();
			return stmts.map(() => ({ success: true }));
		},
	};
	const env = { DB: db };
	if (token) env.SITE_API_TOKEN = token;
	if (maxDevices) env.MAX_DEVICES = maxDevices;
	if (allowedOrigins) env.ALLOWED_ORIGINS = allowedOrigins;
	env._state = state;
	return env;
}

function req(env, method, { path = '/api/nas/devices', body, headers = {} } = {}) {
	const init = { method, headers: { ...headers } };
	if (body !== undefined) {
		init.body = typeof body === 'string' ? body : JSON.stringify(body);
		if (!init.headers['Content-Type']) init.headers['Content-Type'] = 'application/json';
	}
	return { env, request: new Request('https://x.test' + path, init) };
}

const DEVICES = 'https://x.test/api/nas/devices';

test('devices: GET 空列表返回 {ts, mode, devices:[]}', async () => {
	const res = await onRequest(req(makeEnv(), 'GET'));
	assert.equal(res.status, 200);
	const body = await res.json();
	assert.equal(body.mode, 'index');
	assert.deepEqual(body.devices, []);
	assert.equal(typeof body.ts, 'number');
});

test('devices: POST 登记 → GET 可见 → 同 URL 幂等 existed:true', async () => {
	const env = makeEnv();
	const add = await onRequest(req(env, 'POST', { body: { url: 'https://wkyapi.111312.xyz/metrics' } }));
	assert.equal(add.status, 200);
	const added = await add.json();
	assert.equal(added.ok, true);
	assert.equal(added.device_id, 'wkyapi');
	assert.equal(added.url, 'https://wkyapi.111312.xyz/metrics');
	assert.equal(added.existed, undefined);

	const list = await (await onRequest(req(env, 'GET'))).json();
	assert.deepEqual(list.devices, [{ id: 'wkyapi', url: 'https://wkyapi.111312.xyz/metrics' }]);

	// 重复登记同一 URL（含 hash 归一化差异）→ 幂等返回既有 id
	const dup = await onRequest(req(env, 'POST', { body: { url: 'https://wkyapi.111312.xyz/metrics#frag' } }));
	const dupBody = await dup.json();
	assert.equal(dup.status, 200);
	assert.equal(dupBody.ok, true);
	assert.equal(dupBody.existed, true);
	assert.equal(dupBody.device_id, 'wkyapi');
	assert.equal(env._state.registry.size, 1);
});

test('devices: POST 校验失败返回 400 统一错误体', async () => {
	const env = makeEnv();
	const cases = [
		['http://wkyapi.111312.xyz/metrics', 'https_only', '仅支持 https 地址'],
		['not a url', 'invalid_url', '地址格式不正确'],
		['https://user:pass@wkyapi.111312.xyz/metrics', 'credentials_not_allowed', null],
		['https://localhost/metrics', 'host_not_allowed', '该地址不在允许的主机范围内'],
		[{}, 'url_required', '请填写 metrics 地址'],
	];
	for (const [url, code, message] of cases) {
		const res = await onRequest(req(env, 'POST', { body: { url } }));
		assert.equal(res.status, 400, `${code} 应返回 400`);
		const body = await res.json();
		assert.equal(body.ok, false);
		assert.equal(body.error, code);
		if (message) assert.equal(body.message, message);
	}
	const badJson = await onRequest(req(env, 'POST', { body: '{bad' }));
	assert.equal(badJson.status, 400);
	assert.equal((await badJson.json()).error, 'invalid_json');
});

test('devices: POST 超过 MAX_DEVICES 返回 409 too_many_devices', async () => {
	const env = makeEnv({
		maxDevices: '1',
		registry: [{ device_id: 'nas1', url: 'https://a.example.com/metrics', added: 1 }],
	});
	const res = await onRequest(req(env, 'POST', { body: { url: 'https://b.example.com/metrics' } }));
	assert.equal(res.status, 409);
	const body = await res.json();
	assert.equal(body.error, 'too_many_devices');
	assert.equal(body.message, '设备数量已达上限，请先删除不用的设备');
	assert.equal(env._state.registry.size, 1);
});

test('devices: DELETE 支持 query 与 JSON body，removed 区分存在与否', async () => {
	const env = makeEnv({
		registry: [
			{ device_id: 'nas1', url: 'https://a.example.com/metrics', added: 1 },
			{ device_id: 'nas2', url: 'https://b.example.com/metrics', added: 2 },
		],
	});
	const d1 = await onRequest(req(env, 'DELETE', { path: DEVICES + '?device_id=nas1' }));
	assert.equal(d1.status, 200);
	assert.deepEqual(await d1.json(), { ok: true, device_id: 'nas1', removed: 1 });

	const d2 = await onRequest(req(env, 'DELETE', { body: { device_id: 'nas2' } }));
	assert.deepEqual(await d2.json(), { ok: true, device_id: 'nas2', removed: 1 });

	const d3 = await onRequest(req(env, 'DELETE', { path: DEVICES + '?device_id=ghost' }));
	assert.deepEqual(await d3.json(), { ok: true, device_id: 'ghost', removed: 0 });

	assert.equal(env._state.registry.size, 0);
});

test('devices: DELETE 参数缺失或非法返回 400', async () => {
	const env = makeEnv();
	const missing = await onRequest(req(env, 'DELETE'));
	assert.equal(missing.status, 400);
	assert.equal((await missing.json()).error, 'device_id_required');

	const upper = await onRequest(req(env, 'DELETE', { path: DEVICES + '?device_id=BAD!' }));
	assert.equal(upper.status, 400);
	assert.equal((await upper.json()).error, 'device_id_required');

	const badJson = await onRequest(req(env, 'DELETE', { body: '{bad' }));
	assert.equal(badJson.status, 400);
	assert.equal((await badJson.json()).error, 'invalid_json');
});

test('devices: 未支持方法返回 405 + Allow；OPTIONS 预检仅白名单回 CORS', async () => {
	const env = makeEnv({ allowedOrigins: 'https://app.example.com' });
	const put = await onRequest(req(env, 'PUT'));
	assert.equal(put.status, 405);
	assert.equal(put.headers.get('Allow'), 'GET, POST, DELETE, OPTIONS');
	assert.equal((await put.json()).error, 'method_not_allowed');

	const okOpt = await onRequest(req(env, 'OPTIONS', { headers: { Origin: 'https://app.example.com' } }));
	assert.equal(okOpt.status, 204);
	assert.equal(okOpt.headers.get('Access-Control-Allow-Origin'), 'https://app.example.com');
	assert.ok(okOpt.headers.get('Access-Control-Allow-Methods').includes('DELETE'));
	assert.equal(okOpt.headers.get('Vary'), 'Origin');

	const badOpt = await onRequest(req(env, 'OPTIONS', { headers: { Origin: 'https://evil.example' } }));
	assert.equal(badOpt.status, 204);
	assert.equal(badOpt.headers.get('Access-Control-Allow-Origin'), null);
});

test('devices: 配置 SITE_API_TOKEN 后无令牌 401，带 Bearer 正常', async () => {
	const env = makeEnv({ token: 'site-secret' });
	const denied = await onRequest(req(env, 'GET'));
	assert.equal(denied.status, 401);
	assert.equal(denied.headers.get('WWW-Authenticate'), 'Bearer');
	assert.equal((await denied.json()).error, 'unauthorized');

	const postDenied = await onRequest(req(env, 'POST', { body: { url: 'https://wkyapi.111312.xyz/metrics' } }));
	assert.equal(postDenied.status, 401);

	const auth = { Authorization: 'Bearer site-secret' };
	const ok = await onRequest(req(env, 'POST', { body: { url: 'https://wkyapi.111312.xyz/metrics' }, headers: auth }));
	assert.equal(ok.status, 200);
	const list = await onRequest(req(env, 'GET', { headers: auth }));
	assert.equal(list.status, 200);
	assert.equal((await list.json()).devices.length, 1);
});

test('devices: 旧路径别名 index/register/unregister 行为与返回结构不变', async () => {
	const env = makeEnv();

	// 旧 register POST
	const reg = await registerPost({ env, request: new Request('https://x.test/api/nas/register', {
		method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'https://wkyapi.111312.xyz/metrics' }),
	}) });
	assert.equal(reg.status, 200);
	const regBody = await reg.json();
	assert.equal(regBody.ok, true);
	assert.equal(regBody.device_id, 'wkyapi');

	// 旧 index GET 与新接口一致
	const oldList = await (await indexGet({ env, request: new Request('https://x.test/api/nas/index') })).json();
	const newList = await (await onRequest(req(env, 'GET'))).json();
	assert.equal(oldList.mode, 'index');
	assert.deepEqual(oldList.devices, newList.devices);

	// 旧 register/unregister 的 GET → 405 Allow: POST
	const rGet = await registerGet();
	assert.equal(rGet.status, 405);
	assert.equal(rGet.headers.get('Allow'), 'POST');
	const uGet = await unregisterGet();
	assert.equal(uGet.status, 405);
	assert.equal(uGet.headers.get('Allow'), 'POST');

	// 旧 unregister POST（JSON body）
	const unreg = await unregisterPost({ env, request: new Request('https://x.test/api/nas/unregister', {
		method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device_id: 'wkyapi' }),
	}) });
	assert.equal(unreg.status, 200);
	assert.deepEqual(await unreg.json(), { ok: true, device_id: 'wkyapi', removed: 1 });

	// 旧 unregister POST 的校验边界：非法 id / 空 body / 缺 device_id
	const badId = await unregisterPost({ env, request: new Request('https://x.test/api/nas/unregister', {
		method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device_id: 'BAD!' }),
	}) });
	assert.equal(badId.status, 400);
	assert.equal((await badId.json()).error, 'device_id_required');

	const empty = await unregisterPost({ env, request: new Request('https://x.test/api/nas/unregister', { method: 'POST' }) });
	assert.equal(empty.status, 400);
	assert.equal((await empty.json()).error, 'invalid_json');

	const noId = await unregisterPost({ env, request: new Request('https://x.test/api/nas/unregister', {
		method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
	}) });
	assert.equal(noId.status, 400);
	assert.equal((await noId.json()).error, 'device_id_required');
});
