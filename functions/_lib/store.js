// P2：D1 单一事实源存储访问层
// - 读路径：D1 优先；无表 / 无数据（迁移前、尚未回填）自动回退 KV，前端行为不变。
// - 写路径：D1 写入 + KV 旁路（迁移期双写）；KV_DUAL_WRITE=0 时关闭 KV 旁路（KV 写入归零）。
// - 本文件只做存储访问，不做鉴权/校验（由调用方 Functions 负责）。

const isNoTable = e => /no such table/i.test(String((e && e.message) || e));

function kvEnabled(env) {
	return !!(env && env.KV);
}

async function kvJson(env, key) {
	if (!kvEnabled(env)) return null;
	try {
		return await env.KV.get(key, { type: 'json', cacheTtl: 60 });
	} catch (e) {
		return null;
	}
}

// 设备注册表：[{ id, url, added }]，按 added 升序（与旧 KV device:list 顺序语义一致）
export async function listRegistry(env) {
	if (env && env.DB) {
		try {
			const rows = (await env.DB.prepare('SELECT device_id, url, added FROM device_registry ORDER BY added ASC').all()).results || [];
			if (rows.length) {
				return rows
					.filter(r => r && r.device_id && r.url)
					.map(r => ({ id: r.device_id, url: r.url, added: Number(r.added) || 0 }));
			}
		} catch (e) {
			if (!isNoTable(e)) console.error('listRegistry: D1 读取失败，回退 KV', e);
		}
	}
	if (!kvEnabled(env)) return [];
	const ids = await kvJson(env, 'device:list');
	const list = Array.isArray(ids) ? ids.filter(x => typeof x === 'string') : [];
	const metas = await Promise.all(list.map(id => kvJson(env, `dev:meta:${id}`)));
	const out = [];
	list.forEach((id, i) => {
		const m = metas[i];
		if (m && m.url) out.push({ id, url: m.url, added: Number(m.added) || 0 });
	});
	return out;
}

// 实时快照列表：D1 device_live.snapshot_json 优先，回退 KV dev:state:{id}.lastSnapshot / device:last:{id}
export async function listLive(env) {
	if (env && env.DB) {
		try {
			const rows = (await env.DB.prepare('SELECT snapshot_json FROM device_live WHERE snapshot_json IS NOT NULL ORDER BY ts ASC').all()).results || [];
			const out = [];
			for (const r of rows) {
				if (!r || !r.snapshot_json) continue;
				try {
					const s = JSON.parse(r.snapshot_json);
					if (s) out.push(s);
				} catch (e) { /* 跳过损坏快照 */ }
			}
			if (out.length) return out;
		} catch (e) {
			if (!isNoTable(e)) console.error('listLive: D1 读取失败，回退 KV', e);
		}
	}
	if (!kvEnabled(env)) return [];
	const raw = await kvJson(env, 'device:list');
	const list = Array.isArray(raw) ? raw.filter(x => typeof x === 'string') : [];
	const snaps = await Promise.all(list.map(async id => {
		const st = await kvJson(env, `dev:state:${id}`);
		if (st && st.lastSnapshot) return st.lastSnapshot;
		return kvJson(env, `device:last:${id}`);
	}));
	return snaps.filter(Boolean);
}

// 登记/更新设备：D1 upsert（url 变化才更新行）+ KV 旁路（仅变化时写）
// 返回 d1ok：D1 是否可用并写入成功（无 DB / 无表时为 false，由调用方决定是否报错）
export async function registerDevice(env, id, url) {
	let d1ok = false;
	if (env && env.DB) {
		try {
			await env.DB.prepare(
				`INSERT INTO device_registry (device_id, url, added)
				 VALUES (?, ?, ?)
				 ON CONFLICT(device_id) DO UPDATE SET url = excluded.url
				 WHERE device_registry.url IS NOT excluded.url`
			).bind(id, url, Math.floor(Date.now() / 1000)).run();
			d1ok = true;
		} catch (e) {
			if (!isNoTable(e)) console.error('registerDevice: D1 写入失败', e);
		}
	}
	if (kvEnabled(env) && env.KV_DUAL_WRITE !== '0') {
		try {
			const meta = (await env.KV.get(`dev:meta:${id}`, 'json')) || {};
			if (meta.url !== url) {
				const next = { ...meta, id, url, added: meta.added || Math.floor(Date.now() / 1000) };
				await env.KV.put(`dev:meta:${id}`, JSON.stringify(next));
			}
			const raw = await env.KV.get('device:list', 'text');
			let list = [];
			try { if (raw) list = JSON.parse(raw); } catch (e) { list = []; }
			if (!Array.isArray(list)) list = [];
			if (!list.includes(id)) {
				list.push(id);
				await env.KV.put('device:list', JSON.stringify(list));
			}
		} catch (e) {
			console.error('registerDevice: KV 旁路写入失败', e);
		}
	}
	return d1ok;
}

// 注销设备：D1 删除注册表与热状态 + KV 旁路删除（list 变化才写）
export async function unregisterDevice(env, id) {
	let d1ok = false;
	if (env && env.DB) {
		try {
			await env.DB.batch([
				env.DB.prepare('DELETE FROM device_registry WHERE device_id = ?').bind(id),
				env.DB.prepare('DELETE FROM device_live WHERE device_id = ?').bind(id),
			]);
			d1ok = true;
		} catch (e) {
			if (!isNoTable(e)) console.error('unregisterDevice: D1 删除失败', e);
		}
	}
	if (kvEnabled(env) && env.KV_DUAL_WRITE !== '0') {
		try {
			await env.KV.delete(`dev:meta:${id}`);
			await env.KV.delete(`dev:last:${id}`);
			await env.KV.delete(`dev:prev:${id}`);
			await env.KV.delete(`dev:state:${id}`);
			const ids = (await env.KV.get('device:list', 'json')) || [];
			const list = Array.isArray(ids) ? ids.filter(x => typeof x === 'string') : [];
			const next = list.filter(x => x !== id);
			if (next.length !== list.length) {
				await env.KV.put('device:list', JSON.stringify(next));
			}
		} catch (e) {
			console.error('unregisterDevice: KV 旁路删除失败', e);
		}
	}
	return d1ok;
}

// 注册设备数：D1 COUNT 优先，回退 KV device:list 中带 meta.url 的数量（与 listRegistry 一致）
export async function countRegistry(env) {
	if (env && env.DB) {
		try {
			const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM device_registry').first();
			if (row && row.n != null) return Number(row.n) || 0;
		} catch (e) {
			if (!isNoTable(e)) console.error('countRegistry: D1 读取失败，回退 KV', e);
		}
	}
	if (!kvEnabled(env)) return 0;
	const rows = await listRegistry(env);
	return rows.length;
}
