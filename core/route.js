/* core/route.js — hash 路由解析（P3-1）
 * 纯函数，无 DOM 依赖：浏览器里挂到 window.AppRoute，Node 单测可直接 import 后读 globalThis.AppRoute。
 * 约定：路由形如 #/home、#/links；无 hash / 未知路由回退到默认模块。
 */
(function (root) {
    'use strict';

    // '#/links?x=1' -> 'links'；'#tab-links' -> 'tab-links'
    function parseHash(hash) {
        if (typeof hash !== 'string') return '';
        let h = hash.trim();
        if (h.startsWith('#')) h = h.slice(1);
        if (h.startsWith('/')) h = h.slice(1);
        h = h.split('?')[0].split('&')[0];
        try { h = decodeURIComponent(h); } catch (e) { /* 保留原值 */ }
        return h.replace(/\/+$/, '').trim();
    }

    // 返回命中的插件 id；未命中返回 fallbackId（或 ''）
    function resolveRoute(hash, plugins, fallbackId) {
        const id = parseHash(hash);
        const list = Array.isArray(plugins) ? plugins : [];
        if (id) {
            const hit = list.find(p => p && (p.id === id || p.route === ('#/' + id)));
            if (hit) return hit.id;
        }
        const fallback = fallbackId || '';
        if (fallback && list.some(p => p && p.id === fallback)) return fallback;
        return list.length && list[0] && list[0].id ? list[0].id : fallback;
    }

    const api = { parseHash: parseHash, resolveRoute: resolveRoute };
    root.AppRoute = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
