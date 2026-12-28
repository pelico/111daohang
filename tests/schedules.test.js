import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	SCHEDULES,
	INGEST_CRON,
	DAILY_CRON,
	resolveJobs,
	estimateDailyWrites,
	RUNS_PER_DAY,
} from '../worker/ingest/src/schedules.js';
import worker from '../worker/ingest/src/index.js';
import '../plugins/manifest.js';

const PLUGINS = globalThis.APP_PLUGINS;
const at = (h, m = 0, d = 1) => Date.UTC(2026, 0, d, h, m);

function makeCtx() {
	const waits = [];
	return { waits, waitUntil(p) { waits.push(p); } };
}

function makeDb() {
	const calls = [];
	return {
		calls,
		prepare(sql) {
			const stmt = {
				sql,
				args: [],
				bind(...args) { stmt.args = args; return stmt; },
				async run() { calls.push({ kind: 'run', sql, args: stmt.args }); return { success: true }; },
				async first() { calls.push({ kind: 'first', sql, args: stmt.args }); return null; },
				async all() { calls.push({ kind: 'all', sql, args: stmt.args }); return { results: [] }; },
			};
			return stmt;
		},
		async batch(stmts) { return stmts.map(() => ({ success: true })); },
	};
}

test('schedules: 注册表结构自洽（cron 唯一、任务名为非空数组）', () => {
	assert.ok(Array.isArray(SCHEDULES) && SCHEDULES.length >= 2);
	const crons = SCHEDULES.map(s => s.cron);
	assert.equal(new Set(crons).size, crons.length, 'cron 不能重复');
	for (const s of SCHEDULES) {
		assert.equal(typeof s.name, 'string');
		assert.ok(Array.isArray(s.jobs) && s.jobs.length > 0);
		assert.equal(typeof s.jobs[0], 'string');
	}
	assert.equal(INGEST_CRON, '*/30 * * * *');
	assert.equal(DAILY_CRON, '0 3 * * *');
});

test('schedules: */30 在 UTC 03:00 内联 dailyCleanup 后再采样，其余轮次只采样', () => {
	assert.deepEqual(resolveJobs(INGEST_CRON, at(3, 0)), ['dailyCleanup', 'sample']);
	assert.deepEqual(resolveJobs(INGEST_CRON, at(3, 1)), ['sample']);
	assert.deepEqual(resolveJobs(INGEST_CRON, at(2, 30)), ['sample']);
	assert.deepEqual(resolveJobs(INGEST_CRON, at(23, 30)), ['sample']);
	// 仅整点 03:00 这一轮内联；days 变化不影响
	assert.deepEqual(resolveJobs(INGEST_CRON, at(3, 0, 15)), ['dailyCleanup', 'sample']);
});

test('schedules: 独立 0 3 * * * 只执行清理；未注册 cron 返回空', () => {
	assert.deepEqual(resolveJobs(DAILY_CRON, at(3, 0)), ['dailyCleanup']);
	assert.deepEqual(resolveJobs('*/5 * * * *', at(3, 0)), []);
	assert.deepEqual(resolveJobs('', at(3, 0)), []);
	assert.deepEqual(resolveJobs(undefined, at(3, 0)), []);
});

test('schedules: 写预算估算在免费档额度内（单设备/10 台）', () => {
	assert.equal(RUNS_PER_DAY, 48);
	const one = estimateDailyWrites(1);
	const totalOne = Object.values(one.d1Rows).reduce((a, b) => a + b, 0);
	assert.equal(totalOne, 48 + 48 + 48 + 1 + 1);
	assert.equal(one.kvWritesDualWriteOff, 0);

	const ten = estimateDailyWrites(10);
	const totalTen = Object.values(ten.d1Rows).reduce((a, b) => a + b, 0);
	assert.equal(totalTen, 48 + 480 + 480 + 10 + 1);
	assert.ok(totalTen < 100000, '10 台设备日写入应远低于 D1 免费档 10 万行/天');
	assert.equal(estimateDailyWrites(0).d1Rows.samples, 0);
	assert.equal(estimateDailyWrites(-3).d1Rows.samples, 0);
});

test('schedules: manifest 各模块 writesPerDay 声明为数字且前端模块不自写数据库', () => {
	const total = PLUGINS.reduce((sum, p) => sum + (Number(p.writesPerDay) || 0), 0);
	assert.equal(total, 0, '前端模块只读接口，写入由用户操作/Worker 触发，writesPerDay 应为 0');
	for (const p of PLUGINS) assert.equal(typeof p.writesPerDay, 'number');
});

test('scheduled: 独立 DAILY_CRON 只执行清理任务并调用 waitUntil', async () => {
	const prevFetch = globalThis.fetch;
	let fetchCount = 0;
	globalThis.fetch = async () => { fetchCount++; throw new Error('should not fetch'); };
	try {
		const db = makeDb();
		const ctx = makeCtx();
		await worker.scheduled({ cron: DAILY_CRON, scheduledTime: at(3, 0) }, { DB: db }, ctx);
		assert.equal(fetchCount, 0, '清理任务不应触发 probe 抓取');
		const sqls = db.calls.map(c => c.sql);
		assert.ok(sqls.some(s => /DELETE FROM samples WHERE ts < \?/.test(s)));
		assert.ok(sqls.some(s => /DELETE FROM ingest_runs WHERE id <=/.test(s)));
		assert.ok(sqls.some(s => /INSERT INTO settings \(k, v\)/.test(s)));
		assert.equal(ctx.waits.length, 1);
	} finally {
		globalThis.fetch = prevFetch;
	}
});

test('scheduled: */30 在 UTC 03:00 先清理再采样（顺序保证）', async () => {
	const prevFetch = globalThis.fetch;
	globalThis.fetch = async () => { throw new Error('probe unavailable'); };
	try {
		const db = makeDb();
		const ctx = makeCtx();
		await worker.scheduled({ cron: INGEST_CRON, scheduledTime: at(3, 0) }, { DB: db }, ctx);
		const sqls = db.calls.map(c => c.sql);
		const cleanupIdx = sqls.findIndex(s => /DELETE FROM samples WHERE ts < \?/.test(s));
		const runIdx = sqls.findIndex(s => /INSERT INTO ingest_runs/.test(s));
		assert.ok(cleanupIdx >= 0, '应执行每日清理');
		assert.ok(runIdx >= 0, '应写入 ingest_runs 状态行');
		assert.ok(cleanupIdx < runIdx, '清理必须发生在采样轮次之前');
		assert.equal(ctx.waits.length, 1);
	} finally {
		globalThis.fetch = prevFetch;
	}
});

test('scheduled: 未注册 cron 不做任何事并正常收尾', async () => {
	const prevFetch = globalThis.fetch;
	let fetchCount = 0;
	globalThis.fetch = async () => { fetchCount++; throw new Error('should not fetch'); };
	try {
		const db = makeDb();
		const ctx = makeCtx();
		await worker.scheduled({ cron: '*/5 * * * *', scheduledTime: at(12, 0) }, { DB: db }, ctx);
		assert.equal(fetchCount, 0);
		assert.equal(db.calls.length, 0);
		assert.equal(ctx.waits.length, 1);
	} finally {
		globalThis.fetch = prevFetch;
	}
});
