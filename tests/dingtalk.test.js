import { test } from 'node:test';
import assert from 'node:assert/strict';
import { onRequestPost, onRequestGet, onRequestOptions } from '../functions/api/dingtalk.js';

const WEBHOOK = 'https://oapi.dingtalk.com/robot/send?access_token=test-token';

// 极简 Cache API 模拟（仅实现本模块用到的 match / put / delete）
function makeCache() {
	const map = new Map();
	return {
		map,
		onPut: null,
		async match(req) {
			const key = typeof req === 'string' ? req : req.url;
			if (!map.has(key)) return null;
			return new Response(map.get(key), { status: 200, headers: { 'Content-Type': 'text/plain' } });
		},
		async put(req, resp) {
			const key = typeof req === 'string' ? req : req.url;
			const body = await resp.text();
			map.set(key, body);
			if (this.onPut) this.onPut(key, this);
		},
		async delete(req) {
			const key = typeof req === 'string' ? req : req.url;
			map.delete(key);
		},
	};
}

function withGlobals(cache, fetchImpl, fn) {
	const prevFetch = globalThis.fetch;
	const prevCaches = globalThis.caches;
	globalThis.caches = { default: cache };
	globalThis.fetch = fetchImpl;
	return Promise.resolve()
		.then(fn)
		.finally(() => {
			globalThis.fetch = prevFetch;
			if (prevCaches === undefined) delete globalThis.caches;
			else globalThis.caches = prevCaches;
		});
}

function makeCtx(body, envOverride = {}, headers = {}) {
	const waits = [];
	const request = new Request('https://x.test/api/dingtalk', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...headers },
		body: typeof body === 'string' ? body : JSON.stringify(body),
	});
	return {
		request,
		env: { DINGTALK_WEBHOOK: WEBHOOK, ...envOverride },
		waitUntil(p) { waits.push(p); },
		waits,
	};
}

function okFetch(counter) {
	return async (url, init) => {
		counter.calls.push({ url, body: JSON.parse(init.body) });
		return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), {
			status: 200,
			headers: { 'Content-Type': 'application/json' },
		});
	};
}

test('dingtalk: 未配置 DINGTALK_WEBHOOK 返回 500 errcode -3', async () => {
	const cache = makeCache();
	await withGlobals(cache, async () => { throw new Error('should not fetch'); }, async () => {
		const res = await onRequestPost(makeCtx({ content: 'hi' }, { DINGTALK_WEBHOOK: '' }));
		assert.equal(res.status, 500);
		const body = await res.json();
		assert.equal(body.errcode, -3);
	});
});

test('dingtalk: content 为空返回 400 errcode -4（不触发延迟与 webhook）', async () => {
	const cache = makeCache();
	const counter = { calls: [] };
	await withGlobals(cache, okFetch(counter), async () => {
		const res = await onRequestPost(makeCtx({ content: '   ' }));
		assert.equal(res.status, 400);
		assert.equal((await res.json()).errcode, -4);
		assert.equal(counter.calls.length, 0);
	});
});

test('dingtalk: 首次推送调用 webhook 且 content 截断至 1500 字符', async () => {
	const cache = makeCache();
	const counter = { calls: [] };
	await withGlobals(cache, okFetch(counter), async () => {
		const res = await onRequestPost(makeCtx({ content: 'a'.repeat(2000), tag: 't-truncate' }));
		assert.equal(res.status, 200);
		assert.equal((await res.json()).errcode, 0);
		assert.equal(counter.calls.length, 1);
		assert.equal(counter.calls[0].url, WEBHOOK);
		assert.equal(counter.calls[0].body.msgtype, 'text');
		assert.equal(counter.calls[0].body.text.content.length, 1500);
		// 写入 L2 缓存（key 为 tag 编码）
		assert.ok(cache.map.has('https://ding-dedup.local/' + encodeURIComponent('t-truncate')));
	});
});

test('dingtalk: 同 tag 第二次命中 L1 去重，不再调用 webhook', async () => {
	const cache = makeCache();
	const counter = { calls: [] };
	await withGlobals(cache, okFetch(counter), async () => {
		const first = await onRequestPost(makeCtx({ content: 'hello', tag: 't-l1' }));
		assert.equal((await first.json()).errcode, 0);
		const second = await onRequestPost(makeCtx({ content: 'hello', tag: 't-l1' }));
		const body2 = await second.json();
		assert.equal(second.status, 200);
		assert.equal(body2.errcode, 0);
		assert.equal(body2.deduplicated, true);
		assert.equal(body2.via, 'l1');
		assert.equal(counter.calls.length, 1);
	});
});

test('dingtalk: 未命中 L1 但命中 L2 缓存（跨实例），返回 via:l2', async () => {
	const cache = makeCache();
	// 预先写入 L2（模拟其它边缘实例已推送过）
	const tag = 't-l2';
	cache.map.set('https://ding-dedup.local/' + encodeURIComponent(tag), 'existing-lock');
	const counter = { calls: [] };
	await withGlobals(cache, okFetch(counter), async () => {
		const res = await onRequestPost(makeCtx({ content: 'x', tag }));
		const body = await res.json();
		assert.equal(body.deduplicated, true);
		assert.equal(body.via, 'l2');
		assert.equal(counter.calls.length, 0);
	});
});

test('dingtalk: CAS 锁竞争（写入后被他人覆盖）返回 via:l4，不推 webhook', async () => {
	const cache = makeCache();
	const tag = 't-l4';
	cache.onPut = (key, c) => { if (key === 'https://ding-dedup.local/' + encodeURIComponent(tag)) c.map.set(key, 'written-by-other'); };
	const counter = { calls: [] };
	await withGlobals(cache, okFetch(counter), async () => {
		const res = await onRequestPost(makeCtx({ content: 'y', tag }));
		const body = await res.json();
		assert.equal(body.deduplicated, true);
		assert.equal(body.via, 'l4');
		assert.equal(counter.calls.length, 0);
	});
});

test('dingtalk: webhook 返回错误时回滚 L1/L2，后续重试可再次推送', async () => {
	const cache = makeCache();
	const calls = [];
	let fail = true;
	const fetchImpl = async (url, init) => {
		calls.push(JSON.parse(init.body));
		if (fail) {
			return new Response(JSON.stringify({ errcode: 310000, errmsg: 'keywords not in content' }), {
				status: 200,
				headers: { 'Content-Type': 'application/json' },
			});
		}
		return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), {
			status: 200,
			headers: { 'Content-Type': 'application/json' },
		});
	};
	await withGlobals(cache, fetchImpl, async () => {
		const tag = 't-rollback';
		const ctx1 = makeCtx({ content: 'z', tag });
		const r1 = await onRequestPost(ctx1);
		assert.equal((await r1.json()).errcode, 310000);
		await Promise.all(ctx1.waits);
		assert.equal(cache.map.has('https://ding-dedup.local/' + encodeURIComponent(tag)), false, '失败后应删除缓存锁');
		assert.equal(calls.length, 1);

		fail = false;
		const ctx2 = makeCtx({ content: 'z', tag });
		const r2 = await onRequestPost(ctx2);
		const body2 = await r2.json();
		assert.equal(body2.errcode, 0);
		assert.notEqual(body2.deduplicated, true, '回滚后重试不应被判重');
		assert.equal(calls.length, 2);
	});
});

test('dingtalk: 配置 SITE_API_TOKEN 后无令牌 401，带 Bearer 正常；GET/OPTIONS 可用', async () => {
	const cache = makeCache();
	const counter = { calls: [] };
	await withGlobals(cache, okFetch(counter), async () => {
		const env = { SITE_API_TOKEN: 'site-secret' };
		const denied = await onRequestPost(makeCtx({ content: 'x', tag: 't-auth-1' }, env));
		assert.equal(denied.status, 401);
		assert.equal(denied.headers.get('WWW-Authenticate'), 'Bearer');
		assert.equal(counter.calls.length, 0);

		const ok = await onRequestPost(makeCtx({ content: 'x', tag: 't-auth-2' }, env, { Authorization: 'Bearer site-secret' }));
		assert.equal(ok.status, 200);
		assert.equal((await ok.json()).errcode, 0);
		assert.equal(counter.calls.length, 1);
	});

	const getRes = await onRequestGet({ request: new Request('https://x.test/api/dingtalk'), env: {} });
	assert.equal(getRes.status, 200);
	const optRes = await onRequestOptions({
		request: new Request('https://x.test/api/dingtalk', { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } }),
		env: { ALLOWED_ORIGINS: 'https://app.example.com' },
	});
	assert.equal(optRes.status, 204);
	assert.equal(optRes.headers.get('Access-Control-Allow-Origin'), null, '非白名单来源不回 ACAO');
});

test('dingtalk: 非法 JSON 返回 500 errcode -1（内部错误兜底）', async () => {
	const cache = makeCache();
	await withGlobals(cache, async () => { throw new Error('should not fetch'); }, async () => {
		const res = await onRequestPost(makeCtx('{bad json'));
		assert.equal(res.status, 500);
		assert.equal((await res.json()).errcode, -1);
	});
});
