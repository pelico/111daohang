// 数值清洗（P4-3 共享层）：worker/ingest 与 Pages Functions（probe）共用同一套物理合理性规则
// - clampPct：百分比 clamp 到 [0,100]，非法返回 null
// - sanitizeTemp：温度（摄氏度 / 毫摄氏度归一），非法返回 null
// - safeRate：计数器差分速率（BigInt），绕回/负值/超物理上限归 0
// - round：四舍五入到指定小数位
export const TEMP_MIN = -20;
export const TEMP_MAX = 120;
// 物理上限：网络速率 > 5GB/s（≈40Gbps）视为"不可能"读数，丢弃
export const MAX_NET_BPS = 5e9;

export function round(n, p = 2) {
	const f = Math.pow(10, p);
	return Math.round(n * f) / f;
}

export function clampPct(v) {
	if (v == null || !Number.isFinite(v)) return null;
	return round(Math.max(0, Math.min(100, v)), 1);
}

// 温度校验：先按摄氏度；超出可能为毫摄氏度（node_exporter 常见），÷1000 后若合理则采纳；否则视为异常
export function sanitizeTemp(v) {
	if (v == null || !Number.isFinite(v)) return null;
	if (v >= TEMP_MIN && v <= TEMP_MAX) return round(v, 1);
	const c = v / 1000;
	if (c >= TEMP_MIN && c <= TEMP_MAX) return round(c, 1);
	return null;
}

// 用原始计数差值算速率（B/s）；异常（绕回/为负/超物理上限）返回 0，不污染图表
export function safeRate(curStr, prevStr, dtSec) {
	try {
		const cur = BigInt(curStr), prev = BigInt(prevStr);
		if (cur < prev) return 0;
		const diff = cur - prev;
		const perSec = Number(diff) / dtSec;   // Number 转换在速率量级下安全
		if (!Number.isFinite(perSec) || perSec < 0 || perSec > MAX_NET_BPS) return 0;
		return perSec;
	} catch (e) { return 0; }
}
