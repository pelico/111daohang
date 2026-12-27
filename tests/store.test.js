import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	listRegistry,
	listLive,
	registerDevice,
	unregisterDevice,
	countRegistry,
} from '../functions/_lib/store.js';

// 极简 KV 模拟（与 Cloudflare KV 的 get(type) 语义一致：json 返回解析后的对象）
function makeKv(init = {}) {
	const store = new Map(Object.entries(init).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
	return {
		store,
		async get(key, opts) {
			const raw = store.has(key) ? store.get(key) : null;
			if (raw == null) return null;
			if (opts === 'json' || (opts && opts.type === 'json')) {
				try { return JSON.parse(raw); } catch (e) { return null; }
			}
			return raw;
		},
		async put(key, val) { store.set(key, val); },
		async delete(key) { store.delete(key); },
	};
}

// 极简 D1 模拟：只支持本测试用到的 SQL 形态
function makeDb(opts = {}) {
	const { missingTable = false, liveRows = [] } = opts;
	const db = {
		prepared: [],
		prepare(sql) {
			db.prepared.push(sql);
			const stmt = {
				_sql: sql,
				_args: [],
				bind(...args) { stmt._args = args; return stmt; },
				async run() { return { success: true }; },
				async first() { return null; },
				async all() { return { results: [] }; },
			};
			if (missingTable && /device_registry|device_live/.test(sql)) {
				stmt.run = async () => { throw new Error('no such table: device_registry'); };
				stmt.all = async () => { throw new Error('no such table: device_registry'); };
				stmt.first = async () => { throw new Error('no such table: device_registry'); };
			}
			if (/FROM device_live/.test(sql) && liveRows.length) {
				stmt.all = async () => ({ results: liveRows });
			}
			return stmt;
		},
		async batch(stmts) {
			if (missingTable) throw new Error('no such table: device_registry');
			return stmts.map(() => ({ success: true }));
		},
	};
	return db;
}

test('store: 无 D1 时回退 KV 设备清单（含 url，过滤坏记录）', async () => {
	const kv = makeKv({
		'device:list': ['nas1', 'nas2', 'ghost'],
		'dev:meta:nas1': { id: 'nas1', url: 'https://a.example.com/metrics', added: 100 },
		'dev:meta:nas2': { id: 'nas2', url: 'https://b.example.com/metrics', added: 200 },
	});
	const rows = await listRegistry({ KV: kv });
	assert.deepEqual(rows.map(r => r.id), ['nas1', 'nas2']);
	assert.equal(rows[0].url, 'https://a.example.com/metrics');
});

test('store: D1 缺表时 listRegistry 回退 KV 且不抛错', async () => {
	const kv = makeKv({
		'device:list': ['nas1'],
		'dev:meta:nas1': { id: 'nas1', url: 'https://a.example.com/metrics', added: 1 },
	});
	const rows = await listRegistry({ DB: makeDb({ missingTable: true }), KV: kv });
	assert.equal(rows.length, 1);
	assert.equal(rows[0].id, 'nas1');
});

test('store: listLive 优先 D1 snapshot_json，跳过损坏记录', async () => {
	const db = makeDb({
		liveRows: [
			{ snapshot_json: JSON.stringify({ device_id: 'nas1', cpu: 12 }) },
			{ snapshot_json: '{bad json' },
			{ snapshot_json: null },
		],
	});
	const out = await listLive({ DB: db });
	assert.equal(out.length, 1);
	assert.equal(out[0].device_id, 'nas1');
});

test('store: listLive 无 D1 时回退 KV state.lastSnapshot / device:last', async () => {
	const kv = makeKv({
		'device:list': ['nas1', 'nas2'],
		'dev:state:nas1': { lastSnapshot: { device_id: 'nas1', cpu: 5 } },
		'device:last:nas2': { device_id: 'nas2', cpu: 7 },
	});
	const out = await listLive({ KV: kv });
	assert.deepEqual(out.map(d => d.device_id).sort(), ['nas1', 'nas2']);
});

test('store: registerDevice 无 DB 时返回 false，但仍写 KV 旁路', async () => {
	const kv = makeKv({});
	const d1ok = await registerDevice({ KV: kv }, 'nas1', 'https://a.example.com/metrics');
	assert.equal(d1ok, false);
	assert.deepEqual(JSON.parse(kv.store.get('device:list')), ['nas1']);
	assert.equal(JSON.parse(kv.store.get('dev:meta:nas1')).url, 'https://a.example.com/metrics');
});

test('store: KV_DUAL_WRITE=0 时关闭 KV 旁路（KV 写入归零）', async () => {
	const kv = makeKv({});
	await registerDevice({ DB: makeDb(), KV: kv, KV_DUAL_WRITE: '0' }, 'nas1', 'https://a.example.com/metrics');
	assert.equal(kv.store.size, 0);
	await unregisterDevice({ DB: makeDb(), KV: kv, KV_DUAL_WRITE: '0' }, 'nas1');
	assert.equal(kv.store.size, 0);
});

test('store: unregisterDevice 从 KV 移除设备与元数据', async () => {
	const kv = makeKv({
		'device:list': ['nas1', 'nas2'],
		'dev:meta:nas1': { id: 'nas1', url: 'https://a.example.com/metrics' },
		'dev:state:nas1': { lastSnapshot: { device_id: 'nas1' } },
	});
	await unregisterDevice({ KV: kv }, 'nas1');
	assert.deepEqual(JSON.parse(kv.store.get('device:list')), ['nas2']);
	assert.equal(kv.store.has('dev:meta:nas1'), false);
	assert.equal(kv.store.has('dev:state:nas1'), false);
});

test('store: countRegistry 无存储时为 0', async () => {
	assert.equal(await countRegistry({}), 0);
});
