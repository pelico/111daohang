/**
 * Worker Cron 注册表（P4-5）
 *
 * 目标：scheduled(event, env, ctx) 不再写死 cron 字符串，只按 event.cron 查表分发；
 * 新增/调整定时任务 = 改本文件（必要时在 index.js 的 JOBS 注册对应执行函数）+ wrangler.toml 的 crons。
 *
 * 免费档约束：账号级 cron 触发器上限 5 条。wrangler.toml 默认只配每 30 分钟一次的采样 cron，
 * 每日清理（UTC 03:00）通过 inlineJobs 在该轮次内联执行，不额外占用 cron 配额；
 * 若以后升级套餐或需要错峰，可在 wrangler.toml 追加 "0 3 * * *"，届时会走 DAILY_CRON 独立执行。
 */

export const INGEST_CRON = '*/30 * * * *';
export const DAILY_CRON = '0 3 * * *';
export const DAILY_SLOT_UTC = { hour: 3, minute: 0 };

// 注册表：jobs 为本轮按顺序执行的任务名；inlineJobs 为「命中指定 UTC 时刻才追加」的任务
export const SCHEDULES = [
	{
		cron: INGEST_CRON,
		name: 'sample',
		jobs: ['sample'],
		inlineJobs: [{ atUtc: DAILY_SLOT_UTC, jobs: ['dailyCleanup'] }],
	},
	{
		cron: DAILY_CRON,
		name: 'daily-cleanup',
		jobs: ['dailyCleanup'],
	},
];

function atUtcSlot(atUtc, scheduledTime) {
	const slot = new Date(Number(scheduledTime) || Date.now());
	return slot.getUTCHours() === atUtc.hour && slot.getUTCMinutes() === atUtc.minute;
}

// 根据 event.cron + event.scheduledTime 解析本轮要执行的任务列表（按顺序）；未注册的 cron 返回 []
export function resolveJobs(cron, scheduledTime) {
	const entry = SCHEDULES.find(s => s && s.cron === cron);
	if (!entry) return [];
	const jobs = [];
	for (const rule of entry.inlineJobs || []) {
		if (rule.atUtc && !atUtcSlot(rule.atUtc, scheduledTime)) continue;
		jobs.push(...rule.jobs);
	}
	jobs.push(...entry.jobs);
	return jobs;
}

// ---- 写预算核对（P4-5）：估算定时任务每天写入量，与 plugins/manifest.js 的 writesPerDay 一起做基线 ----
// 免费档 D1 写入额度 10 万行/天、KV 写入 1000 次/天；30 分钟一轮 = 48 轮/天。
export const RUNS_PER_DAY = (24 * 60) / 30;

// 单设备稳定态估算（deviceCount=1）：
//   ingest_runs 48 + samples 48 + device_live 48 + devices ≤1 + settings 1 ≈ 146 行/天（约 0.15% 额度）；
//   10 台上限设备 ≈ 48 + 480 + 480 + 10 + 1 ≈ 1019 行/天（约 1% 额度）。
//   ingest_runs 每轮 1 行；samples 每轮每设备 1 行；device_live 每轮每设备 1 行 upsert。
//   KV 仅在双写窗口（KV_DUAL_WRITE !== '0'）有写入，置 0 后归零。
export function estimateDailyWrites(deviceCount = 1) {
	const count = Math.max(0, Number(deviceCount) || 0);
	return {
		runsPerDay: RUNS_PER_DAY,
		d1Rows: {
			ingest_runs: RUNS_PER_DAY,
			samples: RUNS_PER_DAY * count,
			devices: count,                  // 条件 upsert：稳定态 ≤1 行/设备/天
			device_live: RUNS_PER_DAY * count,
			device_registry: 0,              // 仅 url 变化时更新
			settings: 1,                     // dailyCleanup 写 last_cleanup（告警触发时另有 alert_last_ts）
		},
		kvWritesDualWriteOff: 0,
	};
}
