/* core/util.js — 前端通用工具（P4-1 自 script.js 收口）
 * 挂到 window.AppCore：外壳（script.js）与各插件（plugins/<id>/index.js）共用。
 * 纯工具无 DOM 结构依赖（仅 isMobile 读 matchMedia），Node 单测可直接 import 后读 globalThis.AppCore。
 *
 * 导出：
 *   escapeHtml / fetchWithTimeout / fetchWithRetry / promiseAllLimited
 *   registerChart / destroyChartById / destroyChartsWithPrefix / destroyAllCharts
 *   API_TOKEN_KEY / getApiToken / setApiToken / apiFetch
 *   isMobile（getter，随 matchMedia 实时变化）
 */
(function (root) {
    'use strict';

    // P0-2: HTML 转义，防 XSS
    function escapeHtml(str) {
        if (str == null) return '';
        return String(str).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    // P0-3 & P1-7: 带超时 + 可取消的 fetch
    function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
        const controller = new AbortController();
        const abortId = setTimeout(() => controller.abort(), timeoutMs);
        const signalFromOuter = options.signal;
        if (signalFromOuter) signalFromOuter.addEventListener('abort', () => controller.abort(), { once: true });
        return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(abortId));
    }

    // P1-7: 指数退避重试
    async function fetchWithRetry(url, options = {}, { timeout = 15000, retries = 3, baseDelay = 500 } = {}) {
        let lastErr;
        for (let attempt = 0; attempt <= retries; attempt++) {
            try {
                return await fetchWithTimeout(url, options, timeout);
            } catch (err) {
                lastErr = err;
                if (attempt === retries) break;
                if (err.name === 'AbortError') break; // 手动取消不重试
                await new Promise(r => setTimeout(r, baseDelay * Math.pow(2, attempt)));
            }
        }
        throw lastErr;
    }

    // P0-3: Promise.all 并发限流
    async function promiseAllLimited(items, limit, mapper) {
        const results = new Array(items.length);
        let idx = 0;
        async function worker() {
            while (idx < items.length) {
                const cur = idx++;
                results[cur] = await mapper(items[cur], cur);
            }
        }
        await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
        return results;
    }

    // P0-1: Chart 实例注册表，集中管理防泄漏
    const chartRegistry = new Map();
    function destroyChartById(id) {
        const old = chartRegistry.get(id);
        if (old) { try { old.destroy(); } catch (e) {} chartRegistry.delete(id); }
    }
    function registerChart(id, chart) {
        destroyChartById(id);
        chartRegistry.set(id, chart);
    }
    function destroyChartsWithPrefix(prefix) {
        for (const [id] of Array.from(chartRegistry.entries())) {
            if (id.startsWith(prefix)) destroyChartById(id);
        }
    }
    function destroyAllCharts() {
        for (const [id] of Array.from(chartRegistry.entries())) destroyChartById(id);
    }

    // ==================== 接口令牌（P0 鉴权，可选） ====================
    // 服务端在 Pages 环境变量配置 SITE_API_TOKEN 后，/api/* 需要 Authorization: Bearer <token>。
    // 令牌由用户在设置里填写后保存在本机 localStorage（不同步到任何服务器）。
    const API_TOKEN_KEY = 'site.apiToken';
    function getApiToken() {
        try { return localStorage.getItem(API_TOKEN_KEY) || ''; } catch (e) { return ''; }
    }
    function setApiToken(v) {
        try { v ? localStorage.setItem(API_TOKEN_KEY, v) : localStorage.removeItem(API_TOKEN_KEY); } catch (e) {}
    }
    // 所有同源 /api/* 请求统一走这里：自动附带令牌，超时/取消行为与 fetchWithTimeout 一致
    function apiFetch(url, options = {}, timeoutMs = 15000) {
        const token = getApiToken();
        const headers = new Headers(options.headers || {});
        if (token) headers.set('Authorization', 'Bearer ' + token);
        return fetchWithTimeout(url, { ...options, headers }, timeoutMs);
    }

    // ==================== 响应式检测（P2） ====================
    let isMobile = (typeof root.innerWidth === 'number') ? root.innerWidth <= 768 : false;
    const mql = (typeof root.matchMedia === 'function') ? root.matchMedia('(max-width: 768px)') : null;
    if (mql) {
        isMobile = mql.matches;
        const updateIsMobile = () => { isMobile = mql.matches; };
        try { mql.addEventListener('change', updateIsMobile); } catch (e) { try { mql.addListener(updateIsMobile); } catch (e2) {} }
    }

    const api = {
        escapeHtml,
        fetchWithTimeout,
        fetchWithRetry,
        promiseAllLimited,
        registerChart,
        destroyChartById,
        destroyChartsWithPrefix,
        destroyAllCharts,
        API_TOKEN_KEY,
        getApiToken,
        setApiToken,
        apiFetch
    };
    // 实时读取的 getter：Chart 配置里直接写 core.isMobile
    Object.defineProperty(api, 'isMobile', {
        enumerable: true,
        get: () => isMobile
    });

    root.AppCore = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
