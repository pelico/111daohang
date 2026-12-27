// Pages Function: POST /api/admin/backfill -> 把 KV 里的设备注册表/热状态回填进 D1（P2-1 迁移脚本）
// 约束：
// - 仅 POST；必须已配置 SITE_API_TOKEN 并通过 Bearer 鉴权（避免未鉴权触发批量写）
// - 只读 KV、可重复执行（幂等 upsert）、不删 KV 键（删除也计 KV 配额）
// - 未执行 migrations/0002 时返回 500 migration_required，不做任何写入
// 返回：回填行数与差异清单（missing_registry / missing_live / d1_only）供人工校验
import { json } from '../../_lib/http.js';
import { checkAuth } from '../../_lib/auth.js';
import { errorMessage } from '../../_lib/validate.js';

const isNoTable = e => /no such table/i.test(String((e && e.message) || ''));

export async function onRequestPost(ctx) {
	const env = ctx.env;
	if (!env.SITE_API_TOKEN) {
		return json({ ok: false, error: 'admin_token_required', message: errorMessage('admin_token_required') }, 403);
	}
	const denied = checkAuth(ctx.request, env);
	if (denied) return denied;
	if (!env.DB || !env.KV) {
		return json({ ok: false, error: 'storage_unavailable', message: errorMessage('storage_unavailable') }, 503);
	}

	const nowSec = Math.floor(Date.now() / 1000);
	let ids;
	try {
		const raw = await env.KV.get('device:list', 'json');
		ids = Array.isArray(raw) ? raw.filter(x => typeof x === 'string') : [];
	} catch (e) {
		console.error('backfill: KV device:list 读取失败', e);
		return json({ ok: false, error: 'kv_read_failed', message: 'KV 读取失败' }, 500);
	}

	// 读取 KV 全量条目（只读）
	const entries = [];
	for (const id of ids) {
		const meta = await env.KV.get(`dev:meta:${id}`, 'json');
		if (!meta || typeof meta !== 'object' || !meta.url) continue;
		const state = (await env.KV.get(`dev:state:${id}`, 'json')) || {};
		let prev = state.prev || null;
		if (!prev) {
			try { prev = (await env.KV.get(`dev:prev:${id}`, 'json')) || null; } catch (e) { prev = null; }
		}
		let snap = state.lastSnapshot || null;
		if (!snap) {
			try { snap = (await env.KV.get(`device:last:${id}`, 'json')) || null; } catch (e) { snap = null; }
		}
		entries.push({
			id,
			url: meta.url,
			added: Number(meta.added) || nowSec,
			prev,
			snap,
			writtenAt: Number(state.writtenAt) || (prev && Number(prev.ts)) || nowSec,
			cleanupAt: Number(state.cleanupAt) || 0,
		});
	}

	// 构造 D1 写入语句（幂等；已存在且未变化时不改行）
	const stmts = [];
	for (const e of entries) {
		stmts.push(
			env.DB.prepare(
				`INSERT INTO device_registry (device_id, url, added)
				 VALUES (?, ?, ?)
				 ON CONFLICT(device_id) DO UPDATE SET url = excluded.url
				 WHERE device_registry.url IS NOT excluded.url`
			).bind(e.id, e.url, e.added)
		);
		stmts.push(
			env.DB.prepare(
				`INSERT OR IGNORE INTO devices (device_id, url, hostname, first_seen, last_seen)
				 VALUES (?, ?, NULL, ?, ?)`
			).bind(e.id, e.url, e.added, e.writtenAt)
		);
		if (e.prev) {
			const ts = Number(e.prev.ts) || e.writtenAt;
			stmts.push(
				env.DB.prepare(
					`INSERT INTO device_live (device_id, ts, boot_time, prev_json, snapshot_json, written_at, cleanup_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?)
					 ON CONFLICT(device_id) DO UPDATE SET
					   ts = excluded.ts,
					   boot_time = excluded.boot_time,
					   prev_json = excluded.prev_json,
					   snapshot_json = COALESCE(excluded.snapshot_json, device_live.snapshot_json),
					   written_at = excluded.written_at,
					   cleanup_at = excluded.cleanup_at`
				).bind(
					e.id,
					ts,
					Number(e.prev.bootTime) || 0,
					JSON.stringify(e.prev),
					e.snap ? JSON.stringify(e.snap) : null,
					e.writtenAt,
					e.cleanupAt
				)
			);
		}
	}

	if (stmts.length) {
		try {
			await env.DB.batch(stmts);
		} catch (e) {
			if (isNoTable(e)) {
				return json({ ok: false, error: 'migration_required', message: errorMessage('migration_required') }, 500);
			}
			console.error('backfill: D1 batch 失败', e);
			return json({ ok: false, error: 'db_error', message: '数据库写入失败' }, 500);
		}
	}

	// 校验回读
	let d1Registry, d1Live;
	try {
		d1Registry = ((await env.DB.prepare('SELECT device_id, url FROM device_registry').all()).results || []);
		d1Live = ((await env.DB.prepare('SELECT device_id FROM device_live').all()).results || []);
	} catch (e) {
		if (isNoTable(e)) {
			return json({ ok: false, error: 'migration_required', message: errorMessage('migration_required') }, 500);
		}
		console.error('backfill: D1 校验读取失败', e);
		return json({ ok: false, error: 'db_error', message: '数据库校验失败' }, 500);
	}

	const regSet = new Set(d1Registry.map(r => r.device_id));
	const liveSet = new Set(d1Live.map(r => r.device_id));
	const kvIdSet = new Set(entries.map(e => e.id));
	const missing_registry = entries.filter(e => !regSet.has(e.id)).map(e => e.id);
	const missing_live = entries.filter(e => e.prev && !liveSet.has(e.id)).map(e => e.id);
	const d1_only = d1Registry.map(r => r.device_id).filter(id => !kvIdSet.has(id));

	return json({
		ok: missing_registry.length === 0 && missing_live.length === 0,
		kv_devices: entries.length,
		d1_registry: d1Registry.length,
		d1_live: d1Live.length,
		missing_registry,
		missing_live,
		d1_only,
	});
}

export async function onRequestGet() {
	return json({ ok: false, error: 'method_not_allowed' }, 405, { Allow: 'POST' });
}
