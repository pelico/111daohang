document.addEventListener('DOMContentLoaded', function() {

    // ==================== 通用工具函数（P0/P1 优化共用） ====================
    // P0-2: HTML 转义，防 XSS
    function escapeHtml(str) {
        if (str == null) return '';
        return String(str).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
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
    function registerChart(id, chart) {
        destroyChartById(id);
        chartRegistry.set(id, chart);
    }
    function destroyChartById(id) {
        const old = chartRegistry.get(id);
        if (old) { try { old.destroy(); } catch (e) {} chartRegistry.delete(id); }
    }
    function destroyChartsWithPrefix(prefix) {
        for (const [id, c] of Array.from(chartRegistry.entries())) {
            if (id.startsWith(prefix)) destroyChartById(id);
        }
    }
    function destroyAllCharts() {
        for (const [id, c] of Array.from(chartRegistry.entries())) destroyChartById(id);
    }

    // ==================== 接口令牌（P0 鉴权，可选） ====================
    // 服务端在 Pages 环境变量配置 SITE_API_TOKEN 后，/api/* 需要 Authorization: Bearer <token>。
    // 令牌由用户在设置弹窗填写后保存在本机 localStorage（不同步到任何服务器）。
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

    // ==================== 响应式检测（P2 顺便修一下） ====================
    let isMobile = window.innerWidth <= 768;
    const mql = window.matchMedia('(max-width: 768px)');
    function updateIsMobile() { isMobile = mql.matches; }
    try { mql.addEventListener('change', updateIsMobile); } catch (e) { try { mql.addListener(updateIsMobile); } catch (e2) {} }

    // --- API Endpoints ---
    const NOTIFICATIONS_API = 'https://jy-api.111312.xyz/notifications';
    const MONITORING_PROXY_API = 'https://up-api.111312.xyz/';
    const WEATHER_API = 'https://tq-api.111312.xyz';
    // NAS 数据走本站 Pages Function 内部流转，无需外部 worker 域名
    const NAS_HISTORY_API = '/api/nas/history';
    const NAS_INDEX_API = '/api/nas/index';

    // --- 全局变量 ---
    let monitorDataCache = [];
    // P1-5 / P3-2: 每个模块上次成功加载时间戳（key 为模块视图容器 id），超时自动补刷
    const tabLastLoaded = { 'tab-monitoring': 0, 'tab-notifications': 0, 'tab-weather': 0 };
    const TAB_STALE_MS = 10 * 60 * 1000; // 10 分钟视为过期
    // NAS 历史设备选择状态（监控页用）
    let nasSelectedDevices = [];
    let nasHistoryRange = '7d';
    // P3: NAS 实时模块句柄（路由切换时启停轮询），由 initNasModule() 赋值
    let nasModule = null;

    // --- 1. 基础功能 ---
    function updateTime() {
        const now = new Date();
        const timeEl = document.getElementById('current-time');
        const dateEl = document.getElementById('current-date');
        if (timeEl) timeEl.textContent = now.toLocaleTimeString('zh-CN', { hour12: false });
        if (dateEl) dateEl.textContent = `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日 ${['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'][now.getDay()]}`;
    }
    function countSites() {
        const sites = document.querySelectorAll('.nav-link');
        const siteCountEl = document.getElementById('site-count');
        if (siteCountEl) siteCountEl.textContent = sites.length;
        const yearEl = document.getElementById('footer-year');
        if (yearEl) yearEl.textContent = String(new Date().getFullYear());
    }

    // --- 2. 路由与外壳（P3：hash 路由 + 模块注册表驱动） ---
    // 模块清单来自 plugins/manifest.js（window.APP_PLUGINS），路由解析来自 core/route.js（window.AppRoute）。
    const PLUGINS = Array.isArray(window.APP_PLUGINS) ? window.APP_PLUGINS.slice() : [];
    const GROUPS = Array.isArray(window.APP_GROUPS) ? window.APP_GROUPS.slice() : [];
    const MOBILE_NAV = Array.isArray(window.APP_MOBILE_NAV) ? window.APP_MOBILE_NAV.slice() : [];
    const ROUTE_STORAGE_KEY = 'app.lastRoute';
    const SIDEBAR_KEY = 'app.sidebarCollapsed';
    const LEGACY_KEY = 'app.legacyTabs';
    const DEFAULT_PLUGIN_ID = 'home';
    const LEGACY_FALLBACK_ID = 'links';

    const pluginById = {};
    PLUGINS.forEach(p => { if (p && p.id) pluginById[p.id] = p; });
    const navPlugins = PLUGINS.filter(p => p && p.nav !== false).sort((a, b) => (a.order || 0) - (b.order || 0));

    // 旧布局兜底开关（P3 回滚）：?legacy=1 / localStorage['app.legacyTabs']='1' / window.LEGACY_TABS=1
    const LEGACY_TABS = (function () {
        try {
            if (window.LEGACY_TABS === 1 || window.LEGACY_TABS === '1') return true;
            if (new URLSearchParams(location.search).get('legacy') === '1') return true;
            if (localStorage.getItem(LEGACY_KEY) === '1') return true;
        } catch (e) {}
        return false;
    })();
    if (LEGACY_TABS) document.documentElement.classList.add('legacy-tabs');

    const frameLoaded = {};
    let activePlugin = null;
    let lastNonModalRoute = null;

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text != null) node.textContent = text;
        return node;
    }
    function iconEl(iconClass) {
        const i = document.createElement('i');
        i.className = iconClass || 'fas fa-link';
        i.setAttribute('aria-hidden', 'true');
        return i;
    }
    function defaultRouteId() { return LEGACY_TABS ? LEGACY_FALLBACK_ID : DEFAULT_PLUGIN_ID; }

    // 把 location.hash 解析为合法插件 id；未知/缺省回退默认模块；旧布局下 home/more 不可用
    function resolveRouteId(hash) {
        const fallback = defaultRouteId();
        let id = fallback;
        if (window.AppRoute && typeof window.AppRoute.resolveRoute === 'function') {
            id = window.AppRoute.resolveRoute(hash, PLUGINS, fallback);
        } else {
            const raw = String(hash || '').replace(/^#\/?/, '').replace(/\/+$/, '');
            id = pluginById[raw] ? raw : fallback;
        }
        if (LEGACY_TABS && (id === 'home' || id === 'more')) id = LEGACY_FALLBACK_ID;
        return pluginById[id] ? id : (pluginById[fallback] ? fallback : DEFAULT_PLUGIN_ID);
    }
    function syncHashToRoute(id) {
        const p = pluginById[id];
        if (!p || !p.route) return;
        if (location.hash !== p.route) {
            try { history.replaceState(null, '', p.route); } catch (e) { location.hash = p.route; }
        }
    }
    function pickBaseRouteId() {
        if (lastNonModalRoute && pluginById[lastNonModalRoute] && pluginById[lastNonModalRoute].layout !== 'modal') return lastNonModalRoute;
        const fallback = defaultRouteId();
        return pluginById[fallback] ? fallback : DEFAULT_PLUGIN_ID;
    }

    // ---- 导航渲染（侧栏 / 顶部标签 / 移动底栏 / 更多页，全部由注册表生成） ----
    function buildSidebar() {
        const nav = document.getElementById('sidebar-nav');
        if (!nav) return;
        nav.innerHTML = '';
        const seen = [];
        const groups = GROUPS.slice();
        navPlugins.forEach(p => { if (p.group && groups.indexOf(p.group) < 0) groups.push(p.group); });
        groups.forEach(group => {
            const items = navPlugins.filter(p => (p.group || '') === group);
            if (!items.length) return;
            const section = el('div', 'nav-group');
            section.appendChild(el('div', 'nav-group-title', group));
            items.forEach(p => {
                if (seen.indexOf(p.id) >= 0) return;
                seen.push(p.id);
                const a = el('a', 'nav-item');
                a.href = p.route;
                a.dataset.route = p.id;
                a.title = p.title;
                a.setAttribute('aria-label', p.title);
                a.appendChild(iconEl(p.icon));
                a.appendChild(el('span', 'nav-item-label', p.title));
                section.appendChild(a);
            });
            nav.appendChild(section);
        });
    }
    function buildTabs() {
        const tabs = document.getElementById('tabs');
        if (!tabs) return;
        tabs.innerHTML = '';
        const list = navPlugins.filter(p => {
            if (p.layout === 'modal') return false;
            if (p.id === 'more') return false;
            if (p.id === 'home' && LEGACY_TABS) return false;
            return true;
        });
        list.forEach(p => {
            const btn = el('button', 'tab-button');
            btn.type = 'button';
            btn.id = 'tab-btn-' + p.id;
            btn.dataset.route = p.id;
            btn.setAttribute('role', 'tab');
            btn.setAttribute('aria-selected', 'false');
            btn.setAttribute('aria-controls', p.entry || '');
            btn.setAttribute('tabindex', '-1');
            btn.appendChild(iconEl(p.icon));
            btn.appendChild(el('span', '', p.title));
            btn.addEventListener('click', () => navigateTo(p.id));
            tabs.appendChild(btn);
        });
        if (!tabs.dataset.bound) {
            tabs.dataset.bound = '1';
            tabs.addEventListener('keydown', (e) => {
                const listEls = Array.prototype.slice.call(tabs.querySelectorAll('[role="tab"]'));
                const idx = listEls.indexOf(document.activeElement);
                if (idx < 0) return;
                let next = -1;
                if (e.key === 'ArrowRight') next = (idx + 1) % listEls.length;
                else if (e.key === 'ArrowLeft') next = (idx - 1 + listEls.length) % listEls.length;
                else if (e.key === 'Home') next = 0;
                else if (e.key === 'End') next = listEls.length - 1;
                if (next < 0) return;
                e.preventDefault();
                listEls[next].focus();
                listEls[next].click();
            });
        }
    }
    function buildMobileNav() {
        const nav = document.getElementById('mobile-nav');
        if (!nav) return;
        nav.innerHTML = '';
        MOBILE_NAV.forEach(id => {
            const p = pluginById[id];
            if (!p) return;
            const a = el('a', 'mobile-nav-item');
            a.href = p.route;
            a.dataset.route = p.id;
            a.appendChild(iconEl(p.icon));
            a.appendChild(el('span', '', p.title));
            nav.appendChild(a);
        });
    }
    function buildMoreGrid() {
        const grid = document.getElementById('more-grid');
        if (!grid) return;
        grid.innerHTML = '';
        const inMobileNav = {};
        MOBILE_NAV.forEach(id => { inMobileNav[id] = true; });
        navPlugins.filter(p => !inMobileNav[p.id] && p.layout !== 'page').forEach(p => {
            const a = el('a', 'more-card');
            a.href = p.route;
            a.dataset.route = p.id;
            a.appendChild(iconEl(p.icon));
            a.appendChild(el('span', '', p.title));
            grid.appendChild(a);
        });
    }
    function buildQuickLinks() {
        const box = document.getElementById('home-quick-links');
        if (!box) return;
        box.innerHTML = '';
        // 快捷链接复用「常用网站」里现有的 .nav-link（取前 8 个），避免再维护一份链接表
        const links = Array.prototype.slice.call(document.querySelectorAll('#tab-links .nav-link')).slice(0, 8);
        if (!links.length) { box.appendChild(el('p', 'ws-empty', '暂无快捷链接')); return; }
        links.forEach(src => {
            const a = el('a', 'quick-link');
            a.href = src.getAttribute('href') || '#';
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            const srcIcon = src.querySelector('i');
            a.appendChild(iconEl(srcIcon ? srcIcon.className : 'fas fa-link'));
            a.appendChild(el('span', '', (src.textContent || '').trim()));
            box.appendChild(a);
        });
    }

    // ---- 侧栏折叠（桌面 ≥1024 生效；状态存 localStorage） ----
    function updateSidebarToggle(collapsed) {
        const btn = document.getElementById('sidebar-toggle');
        if (!btn) return;
        btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
        btn.setAttribute('aria-label', collapsed ? '展开侧栏' : '收起侧栏');
        btn.title = collapsed ? '展开侧栏' : '收起侧栏';
        const icon = btn.querySelector('i');
        if (icon) icon.className = collapsed ? 'fas fa-angles-right' : 'fas fa-angles-left';
    }
    function initSidebar() {
        let collapsed = false;
        try { collapsed = localStorage.getItem(SIDEBAR_KEY) === '1'; } catch (e) {}
        document.documentElement.classList.toggle('sidebar-collapsed', collapsed);
        updateSidebarToggle(collapsed);
        const btn = document.getElementById('sidebar-toggle');
        if (!btn) return;
        btn.addEventListener('click', () => {
            const next = !document.documentElement.classList.contains('sidebar-collapsed');
            document.documentElement.classList.toggle('sidebar-collapsed', next);
            try { next ? localStorage.setItem(SIDEBAR_KEY, '1') : localStorage.removeItem(SIDEBAR_KEY); } catch (e) {}
            updateSidebarToggle(next);
        });
    }

    // ---- 激活态（侧栏 / 标签 / 底栏 / 更多页统一由 data-route 同步） ----
    function updateActiveNav(id) {
        const nodes = document.querySelectorAll('[data-route]');
        Array.prototype.forEach.call(nodes, node => {
            const on = node.dataset.route === id;
            node.classList.toggle('active', on);
            if (node.getAttribute('role') === 'tab') {
                node.setAttribute('aria-selected', on ? 'true' : 'false');
                node.setAttribute('tabindex', on ? '0' : '-1');
            } else if (on) {
                node.setAttribute('aria-current', 'page');
            } else {
                node.removeAttribute('aria-current');
            }
        });
        // 标签栏横向滚动时，活动项滚入可视区（P3-2）
        const activeTab = document.querySelector('.tab-button.active');
        if (activeTab && typeof activeTab.scrollIntoView === 'function') {
            try { activeTab.scrollIntoView({ block: 'nearest', inline: 'center' }); } catch (e) {}
        }
    }

    // ---- iframe 模块懒加载（P3-2 / P3-5） ----
    function lazyLoadFrame(plugin) {
        if (frameLoaded[plugin.id]) return;
        const panel = document.getElementById(plugin.entry);
        if (!panel) return;
        const iframe = panel.querySelector('iframe.embedded-iframe');
        const loading = panel.querySelector('.iframe-loading');
        if (!iframe || !plugin.frame) return;
        let done = false;
        const reveal = () => {
            if (done) return;
            done = true;
            frameLoaded[plugin.id] = true;
            if (loading) loading.classList.add('hidden');
            try { iframe.removeEventListener('load', reveal); } catch (e) {}
        };
        iframe.addEventListener('load', reveal);
        iframe.addEventListener('error', reveal);
        setTimeout(reveal, 15000);
        iframe.dataset.plugin = plugin.id;
        iframe.src = plugin.frame;
    }

    // iframe 内页面 → 外壳 的 postMessage 协议（仅接受同源 iframe）：
    //   { type: 'app:ready' }                      → 提前撤掉加载遮罩
    //   { type: 'app:open-tab', route: 'monitor' } → 切换外壳路由（route 为插件 id）
    //   { type: 'app:resize', height: 900 }        → 调整 iframe 高度（320–2000px）
    window.addEventListener('message', (e) => {
        if (e.origin !== location.origin) return;
        const msg = e.data;
        if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
        const frames = document.querySelectorAll('.tab-content.iframe-tab iframe.embedded-iframe');
        let sourceFrame = null;
        Array.prototype.forEach.call(frames, f => { if (f.contentWindow === e.source) sourceFrame = f; });
        if (!sourceFrame) return;
        if (msg.type === 'app:ready') {
            const loading = sourceFrame.closest('.tab-content') && sourceFrame.closest('.tab-content').querySelector('.iframe-loading');
            if (loading) loading.classList.add('hidden');
            if (sourceFrame.dataset.plugin) frameLoaded[sourceFrame.dataset.plugin] = true;
        } else if (msg.type === 'app:open-tab' && typeof msg.route === 'string' && /^[a-z0-9_-]{1,32}$/i.test(msg.route) && pluginById[msg.route]) {
            navigateTo(msg.route);
        } else if (msg.type === 'app:resize') {
            const h = Number(msg.height);
            if (isFinite(h) && h >= 320 && h <= 2000) sourceFrame.style.height = h + 'px';
        }
    });

    // ---- 路由生命周期 ----
    function runPluginLifecycle(plugin) {
        if (!plugin) return;
        if (nasModule) nasModule.setActive(LEGACY_TABS || plugin.id === 'home');
        if (plugin.id === 'home') {
            updateHomeGreeting();
            loadHomeSummaries();
            return;
        }
        if (plugin.layout === 'frame') { lazyLoadFrame(plugin); return; }
        if (plugin.layout === 'modal' || plugin.id === 'more' || !plugin.entry) return;
        const stale = Date.now() - (tabLastLoaded[plugin.entry] || 0) > TAB_STALE_MS;
        if (!stale) return;
        if (plugin.id === 'monitor') initMonitoring();
        else if (plugin.id === 'notifications') fetchNotifications();
        else if (plugin.id === 'weather') fetchWeatherData();
    }
    function showView(plugin, opts) {
        const views = document.querySelectorAll('.route-view');
        Array.prototype.forEach.call(views, v => v.classList.remove('active'));
        const target = plugin.entry ? document.getElementById(plugin.entry) : null;
        if (target) target.classList.add('active');
        updateActiveNav(plugin.id);
        runPluginLifecycle(plugin);
        if (!(opts && opts.skipScroll)) { try { window.scrollTo(0, 0); } catch (e) {} }
    }
    function activateView(id, opts) {
        const plugin = pluginById[id];
        if (!plugin || plugin.layout === 'modal') return;
        if (nasModule && nasModule.isSettingsOpen && nasModule.isSettingsOpen()) nasModule.closeSettings();
        activePlugin = plugin;
        lastNonModalRoute = plugin.id;
        try { localStorage.setItem(ROUTE_STORAGE_KEY, plugin.id); } catch (e) {}
        showView(plugin, opts);
    }
    function openSettingsRoute() {
        if (activePlugin && activePlugin.id !== 'settings') lastNonModalRoute = activePlugin.id;
        activePlugin = pluginById.settings;
        updateActiveNav('settings');
        if (nasModule && nasModule.openSettings) nasModule.openSettings();
    }
    // 由弹窗关闭按钮 / 遮罩 / Esc 调用：收起弹窗并回到进入设置前的路由
    function closeSettings() {
        if (nasModule && nasModule.closeSettings) nasModule.closeSettings();
        if (activePlugin && activePlugin.id === 'settings') {
            const backId = pickBaseRouteId();
            const back = pluginById[backId] || pluginById[DEFAULT_PLUGIN_ID];
            if (back && back.route) { try { history.replaceState(null, '', back.route); } catch (e) {} }
            activePlugin = null;
            if (back) activateView(back.id, { skipScroll: true });
        }
    }
    function showPlugin(id) {
        const plugin = pluginById[id];
        if (!plugin) return;
        if (plugin.layout === 'modal') {
            if (!activePlugin || activePlugin.id !== 'settings') {
                if (!activePlugin) {
                    const base = pluginById[pickBaseRouteId()];
                    if (base) activateView(base.id, { skipScroll: true });
                }
                openSettingsRoute();
            }
            return;
        }
        if (nasModule && nasModule.isSettingsOpen && nasModule.isSettingsOpen()) nasModule.closeSettings();
        if (activePlugin && activePlugin.id === 'settings') activePlugin = null;
        activateView(id);
    }
    function navigateTo(id) {
        const plugin = pluginById[id];
        if (!plugin || !plugin.route) return;
        if (location.hash === plugin.route) { showPlugin(id); return; }
        location.hash = plugin.route; // 触发 hashchange → showPlugin
    }
    function onHashChange() {
        const id = resolveRouteId(location.hash);
        const plugin = pluginById[id];
        if (!plugin) return;
        if (plugin.layout !== 'modal') syncHashToRoute(id);
        showPlugin(id);
    }
    function initRouter() {
        // 旧布局兜底：把 NAS 实时卡片挪回标签栏上方（原来的位置）
        if (LEGACY_TABS) {
            const wrap = document.getElementById('nas-realtime-wrapper');
            const tabs = document.getElementById('tabs');
            if (wrap && tabs && tabs.parentNode) tabs.parentNode.insertBefore(wrap, tabs);
        }
        buildSidebar();
        buildTabs();
        buildMobileNav();
        buildMoreGrid();
        buildQuickLinks();
        initSidebar();

        // 上次访问的路由：用于设置弹层关闭后回到原页 / 深链 #/settings 的底层页
        try {
            const saved = localStorage.getItem(ROUTE_STORAGE_KEY);
            if (saved && pluginById[saved] && pluginById[saved].layout !== 'modal') lastNonModalRoute = saved;
        } catch (e) {}
        if (!lastNonModalRoute) lastNonModalRoute = defaultRouteId();

        window.addEventListener('hashchange', onHashChange);
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && activePlugin && activePlugin.id === 'settings') { e.preventDefault(); closeSettings(); }
        });

        const initialId = resolveRouteId(location.hash);
        const initial = pluginById[initialId];
        if (!initial) return;
        if (initial.layout === 'modal') {
            showPlugin('settings');
        } else {
            syncHashToRoute(initialId);
            activateView(initialId, { skipScroll: true });
        }
    }

    // ---- 工作台首页摘要（P3-3：天气摘要 / 最近通知；快捷链接在 buildQuickLinks 生成） ----
    let lastNotifications = [];
    let homeWeatherCache = null; // { ts, data }
    let homeWeatherInflight = null;
    const HOME_WEATHER_STALE_MS = 10 * 60 * 1000;

    function updateHomeGreeting() {
        const node = document.getElementById('home-greeting');
        if (!node) return;
        const h = new Date().getHours();
        const word = h < 6 ? '夜深了' : h < 12 ? '上午好' : h < 14 ? '中午好' : h < 18 ? '下午好' : '晚上好';
        node.textContent = `${word}，欢迎回到你的导航中心`;
    }
    function loadHomeSummaries() {
        const now = Date.now();
        // 通知：复用 fetchNotifications（成功后回填摘要并写 tabLastLoaded，打开模块时不必再请求）
        if (now - (tabLastLoaded['tab-notifications'] || 0) > TAB_STALE_MS) fetchNotifications();
        else renderHomeNotifications(lastNotifications);
        // 天气摘要：轻量请求，不渲染图表（图表等天气模块可见时再画，隐藏容器宽度为 0）
        if (!homeWeatherCache || now - homeWeatherCache.ts > HOME_WEATHER_STALE_MS) loadHomeWeather();
        else renderHomeWeather(homeWeatherCache.data);
    }
    function loadHomeWeather() {
        if (homeWeatherInflight) return homeWeatherInflight;
        const box = document.getElementById('home-weather');
        if (box && !homeWeatherCache) {
            box.innerHTML = '';
            box.appendChild(el('p', 'ws-placeholder', '正在加载天气…'));
        }
        homeWeatherInflight = (async () => {
            try {
                const res = await fetchWithRetry(WEATHER_API, {}, { timeout: 15000, retries: 2 });
                if (!res.ok) throw new Error('HTTP ' + res.status);
                const data = await res.json();
                homeWeatherCache = { ts: Date.now(), data };
                renderHomeWeather(data);
            } catch (e) {
                console.warn('工作台天气摘要加载失败:', e);
                if (box && !homeWeatherCache) {
                    box.innerHTML = '';
                    box.appendChild(el('p', 'ws-empty', '天气数据暂不可用'));
                }
            } finally { homeWeatherInflight = null; }
        })();
        return homeWeatherInflight;
    }
    // 天气文案 → Font Awesome 图标（仅用于工作台摘要的视觉提示）
    function weatherIcon(text) {
        const s = String(text || '');
        if (/雷/.test(s)) return 'fas fa-bolt';
        if (/雪|冰|冻/.test(s)) return 'fas fa-snowflake';
        if (/雨/.test(s)) return 'fas fa-cloud-rain';
        if (/雾|霾|沙|尘/.test(s)) return 'fas fa-smog';
        if (/阴/.test(s)) return 'fas fa-cloud';
        if (/云/.test(s)) return 'fas fa-cloud-sun';
        if (/晴/.test(s)) return 'fas fa-sun';
        return 'fas fa-cloud-sun';
    }
    function renderHomeWeather(data) {
        const box = document.getElementById('home-weather');
        if (!box) return;
        const latest = (data && Array.isArray(data.latest)) ? data.latest : [];
        box.innerHTML = '';
        if (!latest.length) { box.appendChild(el('p', 'ws-empty', '暂无天气数据')); return; }
        const list = el('div', 'ws-weather-list');
        latest.slice(0, 2).forEach(c => {
            const row = el('div', 'ws-weather-row');
            const icon = el('span', 'ws-weather-icon');
            icon.appendChild(iconEl(weatherIcon(c.weather_text)));
            row.appendChild(icon);

            const info = el('div', 'ws-weather-info');
            const line = el('div', 'ws-weather-line');
            line.appendChild(el('span', 'ws-weather-city', c.city_name || ''));
            line.appendChild(el('span', 'ws-weather-text', c.weather_text || ''));
            line.appendChild(el('strong', 'ws-weather-temp', c.temperature != null ? `${c.temperature}°C` : '--'));
            info.appendChild(line);

            const sub = [];
            if (c.feels_like != null) sub.push(`体感 ${c.feels_like}°C`);
            if (c.humidity != null) sub.push(`湿度 ${c.humidity}%`);
            if (sub.length) info.appendChild(el('div', 'ws-weather-sub', sub.join(' · ')));

            if (c.humidity != null && !isNaN(Number(c.humidity))) {
                const humid = el('div', 'ws-humid');
                humid.appendChild(el('span', '', '湿度'));
                const bar = el('span', 'ws-humid-bar');
                const fill = el('span');
                fill.style.width = Math.max(0, Math.min(100, Number(c.humidity))) + '%';
                bar.appendChild(fill);
                humid.appendChild(bar);
                info.appendChild(humid);
            }

            row.appendChild(info);
            list.appendChild(row);
        });
        box.appendChild(list);

        const times = latest
            .map(c => (c && c.observation_time ? new Date(c.observation_time).getTime() : 0))
            .filter(t => t > 0);
        if (times.length) {
            const t = new Date(Math.max.apply(null, times));
            if (!isNaN(t.getTime())) {
                box.appendChild(el('div', 'ws-weather-foot', '更新于 ' + t.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })));
            }
        }
    }
    function renderHomeNotifications(list, isError) {
        const box = document.getElementById('home-notifications');
        if (!box) return;
        box.innerHTML = '';
        if (isError) { box.appendChild(el('p', 'ws-empty', '通知服务暂不可用')); return; }
        const items = Array.isArray(list) ? list : [];
        if (!items.length) { box.appendChild(el('p', 'ws-empty', '暂无通知')); return; }
        const sorted = items.slice().sort((a, b) => {
            const tb = new Date((b && b.timestamp) || 0).getTime() || 0;
            const ta = new Date((a && a.timestamp) || 0).getTime() || 0;
            return tb - ta;
        });
        const recent = sorted.slice(0, 4);
        box.appendChild(el('p', 'ws-notify-count', `共 ${items.length} 条通知` + (items.length > recent.length ? ` · 显示最近 ${recent.length} 条` : '')));
        const listEl = el('div', 'ws-notify-list');
        recent.forEach(item => {
            const row = el('div', 'ws-notify-item');
            const text = String((item && item.content) || '').trim() || '（空通知）';
            row.appendChild(el('span', 'ws-notify-content', text));
            const ts = item && item.timestamp ? new Date(item.timestamp) : null;
            if (ts && !isNaN(ts.getTime())) {
                row.appendChild(el('time', 'ws-notify-time', ts.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })));
            }
            listEl.appendChild(row);
        });
        box.appendChild(listEl);
    }

    // --- 3. 我的通知功能 ---
    function showNotificationStatus(message, type = 'info') {
        const statusEl = document.getElementById('notifications-status-message');
        if (!statusEl) return;
        statusEl.innerHTML = '';
        const div = document.createElement('div');
        div.className = `status-msg ${type}`;
        div.textContent = message;
        statusEl.appendChild(div);
        if (type === 'success') { setTimeout(() => { statusEl.innerHTML = ''; }, 5000); }
    }
    let notificationsInflight = null;
    function fetchNotifications() {
        if (notificationsInflight) return notificationsInflight;
        notificationsInflight = doFetchNotifications().finally(() => { notificationsInflight = null; });
        return notificationsInflight;
    }
    async function doFetchNotifications() {
        const listEl = document.getElementById('notifications-list');
        if (!listEl) return;
        listEl.innerHTML = `<div class="loading-state"><div class="loading-spinner"></div><div>正在刷新...</div></div>`;
        try {
            // P1-7: 超时 + 指数退避重试
            const response = await fetchWithRetry(NOTIFICATIONS_API, {}, { timeout: 15000, retries: 3 });
            if (!response.ok) throw new Error(`HTTP错误! 状态码: ${response.status}`);
            const data = await response.json();
            if (data.success === false) throw new Error(`API返回错误: ${data.error || '未知错误'}`);
            listEl.innerHTML = '';
            // P3: 同步工作台「最近通知」摘要（首页可能先于通知模块触发本次请求）
            lastNotifications = Array.isArray(data.notifications) ? data.notifications : [];
            renderHomeNotifications(lastNotifications);
            if (data.notifications && data.notifications.length > 0) {
                const frag = document.createDocumentFragment();
                data.notifications.forEach(item => {
                    const div = document.createElement('div');
                    div.className = 'notification-item';
                    const contentEl = document.createElement('span');
                    contentEl.className = 'notification-content';
                    // P0-2: 纯文本用 textContent，防 XSS
                    contentEl.textContent = item.content || '';
                    const date = new Date(item.timestamp);
                    const timeEl = document.createElement('span');
                    timeEl.className = 'notification-timestamp';
                    timeEl.textContent = date.toLocaleString('zh-CN', { year: '2-digit', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
                    div.appendChild(contentEl);
                    div.appendChild(timeEl);
                    frag.appendChild(div);
                });
                listEl.appendChild(frag);
                showNotificationStatus(`成功加载 ${data.notifications.length} 条通知`, 'success');
                // P1-5: 记录成功加载时间
                tabLastLoaded['tab-notifications'] = Date.now();
            } else {
                const empty = document.createElement('div');
                empty.className = 'empty-state';
                const p = document.createElement('p');
                p.textContent = '暂无通知或短信';
                empty.appendChild(p);
                listEl.appendChild(empty);
                tabLastLoaded['tab-notifications'] = Date.now();
            }
        } catch (error) {
            console.error('获取通知失败:', error);
            listEl.innerHTML = '';
            const err = document.createElement('div');
            err.className = 'error-state';
            const p = document.createElement('p');
            p.textContent = `加载失败: ${error.message}`;
            err.appendChild(p);
            listEl.appendChild(err);
            showNotificationStatus(`加载失败: ${error.message}`, 'error');
            renderHomeNotifications(null, true);
        }
    }

    // --- 4. 服务监控功能 ---
    const STATUS_MAP = { 0: { text: '暂停中', class: 'status-warning', icon: 'fa-pause-circle' }, 1: { text: '未检查', class: 'status-warning', icon: 'fa-question-circle' }, 2: { text: '运行中', class: 'status-up', icon: 'fa-check-circle' }, 8: { text: '疑似故障', class: 'status-warning', icon: 'fa-exclamation-circle' }, 9: { text: '服务中断', class: 'status-down', icon: 'fa-times-circle' } };
    function showMonitoringError(message) {
        const container = document.getElementById('tab-monitoring');
        if (!container) return;
        container.innerHTML = '';
        const err = document.createElement('div');
        err.className = 'error-state';
        const h2 = document.createElement('h2');
        h2.textContent = '加载数据失败';
        const p = document.createElement('p');
        p.textContent = message;
        err.appendChild(h2); err.appendChild(p);
        container.appendChild(err);
    }
    let monitoringInflight = null;
    function initMonitoring() {
        if (monitoringInflight) return monitoringInflight;
        monitoringInflight = doInitMonitoring().finally(() => { monitoringInflight = null; });
        return monitoringInflight;
    }
    async function doInitMonitoring() {
        const container = document.getElementById('tab-monitoring');
        if (container) container.innerHTML = `<div class="loading-state" id="mon-loading"><div class="loading-spinner"></div><p>正在加载服务监控数据...</p></div>`;
        const hideLoading = () => document.getElementById('mon-loading')?.remove();
        try {
            // NAS 历史：走本站 Pages Function 内部流转（多设备勾选 + 范围切换）
            await loadNasMonitoring();
            // 核心 NAS 区块已渲染，先撤掉 loading，避免一直挂转圈
            hideLoading();
            // UptimeRobot 网站服务监控：仍从 up-api 聚合器取（只取 monitors，失败不影响 NAS 区）
            try {
                const response = await fetchWithRetry(MONITORING_PROXY_API, { method: 'POST', cache: 'no-cache' }, { timeout: 20000, retries: 3 });
                if (!response.ok) throw new Error(`API 请求失败: ${response.status}`);
                const data = await response.json();
                if (data.stat === 'fail') throw new Error(`API 返回错误: ${(data.error || {}).message || '未知'}`);
                renderUptimeMonitoring(data);
            } catch (e) {
                console.error('UptimeRobot 监控获取失败:', e);
            }
            tabLastLoaded['tab-monitoring'] = Date.now();
        } catch (error) {
            console.error('获取监控数据失败:', error);
            hideLoading();
        }
        // 兜底：NAS 与 UptimeRobot 均无内容时给出提示
        const tab = document.getElementById('tab-monitoring');
        if (tab && !tab.querySelector('.nas-section') && !tab.querySelector('#uptime-robot-container') && !tab.querySelector('.error-state')) {
            showMonitoringError('未能加载任何监控数据。');
        }
    }
    function renderUptimeMonitoring(data) {
        const container = document.getElementById('tab-monitoring');
        if (!container) return;
        // P0-1: 重建 uptime 图前销毁旧图
        destroyChartsWithPrefix('mon-');
        const monitors = data.monitors;
        if (!monitors || !monitors.length) return;
        monitorDataCache = monitors;
        let totalUptime = 0;
        monitors.forEach(m => {
            let uptimeRatio = parseFloat(m.custom_uptime_ratios?.split('-')[0]);
            if ((isNaN(uptimeRatio) || uptimeRatio === 0) && m.status === 2) { uptimeRatio = 100.0; }
            else if (isNaN(uptimeRatio)) { uptimeRatio = parseFloat(m.all_time_uptime_ratio) || 0; }
            totalUptime += uptimeRatio;
        });
        // P0-2: friendly_name 等用户可控字符串用 escapeHtml
        const servicesHTML = monitors.map(monitor => {
            const status = STATUS_MAP[monitor.status] || { text: '未知', class: 'status-warning', icon: 'fa-question-circle' };
            return `<div class="service-card" id="monitor-card-${monitor.id}"> <div class="service-card-header" onclick="toggleDetailChart(${monitor.id})"> <div class="service-header"> <div class="service-name">${escapeHtml(monitor.friendly_name)} <i class="fas fa-chevron-down"></i></div> <div class="service-status ${status.class}"><i class="fas ${status.icon}"></i> ${escapeHtml(status.text)}</div> </div> </div> <div class="service-details"> <div class="service-details-content"> <div class="detail-chart-container"><canvas id="detail-chart-${monitor.id}"></canvas></div> </div> </div> </div>`;
        }).join('');
        const uptimeContainer = document.createElement('div');
        uptimeContainer.id = 'uptime-robot-container';
        uptimeContainer.innerHTML = `<h2 class="section-title"><i class="fas fa-network-wired"></i><span>网站服务监控 (UptimeRobot)</span></h2><div class="charts-grid"><div class="summary-card uptime"><div class="card-icon"><i class="fas fa-chart-line"></i></div><div class="card-title">平均正常率 (7天)</div><div class="card-value">${monitors.length > 0 ? (totalUptime / monitors.length).toFixed(2) : '0'}%</div></div><div class="chart-container"><div class="chart-header"><h3 class="chart-title">平均响应时间 (24小时)</h3></div><div class="chart-wrapper"><canvas id="responseTimeChart"></canvas></div></div></div><div class="services-grid" style="margin-top: 30px;"><div id="services-list">${servicesHTML}</div></div>`;
        container.appendChild(uptimeContainer);
        renderOverviewCharts(monitors);
    }

    // ============ NAS 历史（多设备 + 范围切换，服务器内部流转） ============
    const NAS_DEVICE_PALETTE = ['rgb(30,136,229)', 'rgb(76,175,80)', 'rgb(255,152,0)', 'rgb(156,39,176)', 'rgb(244,67,54)', 'rgb(0,172,193)', 'rgb(139,195,74)', 'rgb(121,85,72)'];
    function nasChartRateTick(v) {
        if (v == null || v <= 0) return '0';
        const sizes = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
        const k = 1024; let x = v, i = 0;
        while (x >= k && i < sizes.length - 1) { x /= k; i++; }
        return parseFloat(x.toFixed(1)) + ' ' + sizes[i];
    }
    async function loadNasMonitoring() {
        const container = document.getElementById('tab-monitoring');
        if (!container) return;
        // 每次进入清掉旧 NAS 区块与历史图，避免重复堆叠
        destroyChartsWithPrefix('nas-history-');
        document.getElementById('nas-history-section')?.remove();
        let devices = [];
        try {
            const res = await apiFetch(NAS_INDEX_API, { cache: 'no-store' }, 15000);
            const data = res.ok ? await res.json() : {};
            devices = (data && Array.isArray(data.devices)) ? data.devices : [];
        } catch (e) { devices = []; }
        // KV 不可用（如配额超限）时降级：从 D1 历史索引取最近活跃设备，保证历史图仍能展示
        if (!devices.length) {
            try {
                const res = await apiFetch(`${NAS_HISTORY_API}?range=${encodeURIComponent(nasHistoryRange)}`, { cache: 'no-store' }, 20000);
                if (res.ok) {
                    const data = await res.json();
                    const list = (data && Array.isArray(data.devices)) ? data.devices : [];
                    devices = list.map(d => ({ id: d.device_id, url: null }));
                }
            } catch (e) { /* 忽略，仍走空态 */ }
        }
        if (!nasSelectedDevices.length) nasSelectedDevices = devices.map(d => d.id);
        renderNasHistorySection(devices);
        await fetchNasHistory();
    }
    function renderNasHistorySection(devices) {
        const container = document.getElementById('tab-monitoring');
        if (!container) return;
        const section = document.createElement('div');
        section.id = 'nas-history-section';
        section.className = 'nas-section';
        const cb = devices.map(d => {
            const checked = nasSelectedDevices.includes(d.id) ? ' checked' : '';
            return `<label class="nas-dev-check"><input type="checkbox" data-device="${escapeHtml(d.id)}"${checked}> ${escapeHtml(d.id)}</label>`;
        }).join('') || '<span class="nas-empty-text">暂无可选的 NAS 设备</span>';
        const rangeBtn = (v, label) => `<button class="nas-range-btn${nasHistoryRange === v ? ' active' : ''}" data-range="${v}">${label}</button>`;
        section.innerHTML = `<h2 class="section-title"><i class="fas fa-server"></i><span>NAS 历史趋势</span></h2><div class="nas-toolbar"><div class="nas-dev-checks">${cb}</div><div class="nas-range-group">${rangeBtn('24h', '24小时')}${rangeBtn('7d', '7天')}${rangeBtn('30d', '30天')}</div></div><div class="charts-grid" id="nas-history-charts"></div>`;
        container.appendChild(section);
        section.querySelectorAll('input[type="checkbox"]').forEach(inp => {
            inp.addEventListener('change', () => {
                const id = inp.getAttribute('data-device');
                if (inp.checked) { if (!nasSelectedDevices.includes(id)) nasSelectedDevices.push(id); }
                else nasSelectedDevices = nasSelectedDevices.filter(x => x !== id);
                fetchNasHistory();
            });
        });
        section.querySelectorAll('.nas-range-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                nasHistoryRange = btn.getAttribute('data-range');
                section.querySelectorAll('.nas-range-btn').forEach(b => b.classList.toggle('active', b === btn));
                fetchNasHistory();
            });
        });
    }
    async function fetchNasHistory() {
        if (!nasSelectedDevices.length) { renderNasHistoryChartsFromPoints([], nasHistoryRange); return; }
        const qs = new URLSearchParams({ devices: nasSelectedDevices.join(','), range: nasHistoryRange });
        let points = [];
        try {
            const res = await apiFetch(NAS_HISTORY_API + '?' + qs.toString(), { cache: 'no-store' }, 20000);
            if (res.ok) { const data = await res.json(); points = (data && data.points) || data.devices || []; }
        } catch (e) { console.error('NAS 历史加载失败:', e); }
        renderNasHistoryChartsFromPoints(points, nasHistoryRange);
    }
    function renderNasHistoryChartsFromPoints(points, range) {
        const chartBox = document.getElementById('nas-history-charts');
        if (!chartBox) return;
        destroyChartsWithPrefix('nas-history-');
        chartBox.innerHTML = '';
        if (!points.length) {
            const d = document.createElement('div');
            d.className = 'nas-empty-text';
            d.textContent = '暂无历史数据（等待采集，或确认 Pages 已绑定 D1 数据库）';
            chartBox.appendChild(d);
            return;
        }
        const byDevice = {};
        for (const p of points) { (byDevice[p.device_id] = byDevice[p.device_id] || []).push(p); }
        const ids = Object.keys(byDevice);
        const timeUnit = range && range.startsWith('24') ? 'hour' : 'day';
        const charts = [
            { key: 'cpu',  title: 'CPU 使用率 (%)', bps: false, begin0: true },
            { key: 'mem',  title: '内存使用 (%)',   bps: false, begin0: false },
            { key: 'temp', title: '温度 (°C)',       bps: false, begin0: false },
            { key: 'up',   title: '上行速率',        bps: true,  begin0: true },
            { key: 'down', title: '下行速率',        bps: true,  begin0: true }
        ];
        charts.forEach((ch, ci) => {
            const datasets = [];
            let has = false;
            ids.forEach((id, di) => {
                const rows = byDevice[id].filter(r => r[ch.key] != null);
                if (!rows.length) return;
                has = true;
                const color = NAS_DEVICE_PALETTE[di % NAS_DEVICE_PALETTE.length];
                datasets.push({
                    label: String(id),
                    data: rows.map(r => ({ x: r.ts * 1000, y: ch.bps ? Math.abs(r[ch.key]) : r[ch.key] })),
                    borderColor: color, backgroundColor: color.replace('rgb', 'rgba').replace(')', ', 0.15)'),
                    borderWidth: 1.5, pointRadius: 0, tension: 0.4, fill: true
                });
            });
            if (!has) return;
            const w = document.createElement('div');
            w.className = 'chart-container';
            w.innerHTML = `<div class="chart-header"><h3 class="chart-title">${ch.title}</h3></div><div class="nas-chart-wrapper"><canvas id="nas-history-canvas-${ci}"></canvas></div>`;
            chartBox.appendChild(w);
            const ctx = w.querySelector('canvas')?.getContext('2d');
            if (!ctx) return;
            const yTicks = ch.bps ? { font: { size: 10 }, callback: v => nasChartRateTick(v) } : { font: { size: 10 } };
            const c = new Chart(ctx, { type: 'line', data: { datasets }, options: {
                responsive: true, maintainAspectRatio: false,
                scales: {
                    x: { type: 'time', time: { unit: timeUnit }, ticks: { font: { size: 10 } } },
                    y: { beginAtZero: ch.begin0, ticks: yTicks }
                },
                plugins: { legend: { display: ids.length > 1, labels: { font: { size: 10 }, boxWidth: 10, boxHeight: 10 } }, tooltip: { enabled: !isMobile, mode: 'x', intersect: false } }
            } });
            registerChart(`nas-history-${ci}`, c);
        });
    }
    window.toggleDetailChart = function(monitorId) {
        const card = document.getElementById(`monitor-card-${monitorId}`);
        if (!card) return;
        const isExpanded = card.classList.toggle('expanded');
        if (isExpanded) {
            const monitor = monitorDataCache.find(m => m.id === monitorId);
            if (monitor && monitor.response_times) createDetailChart(monitor);
        } else {
            // 收起时销毁对应图表，省内存
            destroyChartById(`mon-detail-${monitorId}`);
        }
    };
    function createDetailChart(monitor) {
        const chartId = `mon-detail-${monitor.id}`;
        const canvasId = `detail-chart-${monitor.id}`;
        const ctx = document.getElementById(canvasId)?.getContext('2d');
        if (!ctx) return;
        destroyChartById(chartId);
        const chartData = monitor.response_times.map(rt => ({ x: rt.datetime * 1000, y: rt.value })).reverse();
        const c = new Chart(ctx, { type: 'line', data: { datasets: [{ label: '响应时间 (ms)', data: chartData, borderColor: 'rgba(30, 136, 229, 0.5)', backgroundColor: 'rgba(30, 136, 229, 0.1)', borderWidth: 1, tension: 0.3, fill: true, pointRadius: 0 }] }, options: { responsive: true, maintainAspectRatio: false, scales: { x: { type: 'time', time: { unit: 'hour' }, ticks: { font: { size: 10 } } }, y: { beginAtZero: true, ticks: { font: { size: 10 } } } }, plugins: { legend: { display: false }, tooltip: { enabled: !isMobile, mode: 'x', intersect: false } } } });
        registerChart(chartId, c);
    }
    function renderOverviewCharts(monitors) {
        const rtCtx = document.getElementById('responseTimeChart')?.getContext('2d');
        if (rtCtx) {
            destroyChartById('mon-overview-rt');
            const c = new Chart(rtCtx, { type: 'bar', data: { labels: monitors.map(m => {
                const name = m.friendly_name || '';
                const max = isMobile ? 5 : 12;
                return name.substring(0, max) + (name.length > max ? '...' : '');
            }), datasets: [{ label: '响应时间 (ms)', data: monitors.map(m => m.average_response_time || 0), backgroundColor: 'rgba(30, 136, 229, 0.7)' }] }, options: { responsive: true, maintainAspectRatio: false, scales: { x: { ticks: { font: { size: 10 } } }, y: { beginAtZero: true, ticks: { font: { size: 10 } } } }, plugins: { legend: { display: false }, tooltip: { enabled: !isMobile, mode: 'x', intersect: false } } } });
            registerChart('mon-overview-rt', c);
        }
    }
    
    // --- 5. 天气仪表盘功能 ---
    const sourceStyles = { 'HefengAPI': { label: 'API', tempColor: 'rgb(255, 99, 132)', humidColor: 'rgb(255, 159, 64)' }, 'ESP8266':   { label: '设备', tempColor: 'rgb(54, 162, 235)', humidColor: 'rgb(75, 192, 192)' }, 'default':   { label: '其他', tempColor: 'rgb(201, 203, 207)', humidColor: 'rgb(153, 102, 255)' } };
    let weatherInflight = null;
    function fetchWeatherData() {
        if (weatherInflight) return weatherInflight;
        weatherInflight = doFetchWeatherData().finally(() => { weatherInflight = null; });
        return weatherInflight;
    }
    async function doFetchWeatherData() {
        const loadingMessage = document.getElementById('weather-loading-message');
        const cardsContainer = document.getElementById('latest-weather-cards');
        const chartsContainer = document.getElementById('weather-charts-container');
        try {
            // P1-7: 超时 + 指数退避重试
            const response = await fetchWithRetry(WEATHER_API, {}, { timeout: 15000, retries: 3 });
            if (!response.ok) throw new Error(`无法从 Worker 获取数据，状态码: ${response.status}`);
            const data = await response.json();
            if (loadingMessage) loadingMessage.style.display = 'none';
            if (cardsContainer) cardsContainer.style.display = 'flex';
            if (chartsContainer) chartsContainer.style.display = 'flex';
            // P3: 同一份数据同步给工作台「天气摘要」，避免首页再请求一次
            homeWeatherCache = { ts: Date.now(), data };
            renderHomeWeather(data);
            displayLatestWeather(data.latest);
            displayTrendCharts(data.history);
            tabLastLoaded['tab-weather'] = Date.now();
        } catch (error) {
            console.error('加载天气数据时发生错误:', error);
            if (loadingMessage) {
                loadingMessage.innerHTML = '';
                const err = document.createElement('div');
                err.className = 'error-state';
                const h2 = document.createElement('h2');
                h2.textContent = '加载天气数据失败';
                const p = document.createElement('p');
                p.textContent = error.message;
                err.appendChild(h2); err.appendChild(p);
                loadingMessage.appendChild(err);
            }
        }
    }
    function displayLatestWeather(latestData) {
        const container = document.getElementById('latest-weather-cards');
        if (!container) return;
        container.innerHTML = '';
        if (!latestData || latestData.length === 0) {
            const p = document.createElement('p');
            p.textContent = '暂无最新的天气数据。';
            container.appendChild(p);
            return;
        }
        const frag = document.createDocumentFragment();
        for (const cityData of latestData) {
            const card = document.createElement('div');
            card.className = 'weather-card';
            const h2 = document.createElement('h2');
            h2.textContent = cityData.city_name || '';
            const pWeather = document.createElement('p');
            pWeather.className = 'weather-text';
            pWeather.textContent = cityData.weather_text || '';
            const pTemp = document.createElement('p');
            const s1 = document.createElement('strong');
            s1.textContent = '温度:';
            pTemp.appendChild(s1);
            pTemp.appendChild(document.createTextNode(` ${cityData.temperature}°C (体感 ${cityData.feels_like}°C)`));
            const pHumid = document.createElement('p');
            const s2 = document.createElement('strong');
            s2.textContent = '相对湿度:';
            pHumid.appendChild(s2);
            pHumid.appendChild(document.createTextNode(` ${cityData.humidity}%`));
            const pTime = document.createElement('p');
            pTime.className = 'timestamp';
            pTime.textContent = `更新于: ${new Date(cityData.observation_time).toLocaleString()}`;
            card.appendChild(h2);
            card.appendChild(pWeather);
            card.appendChild(pTemp);
            card.appendChild(pHumid);
            card.appendChild(pTime);
            frag.appendChild(card);
        }
        container.appendChild(frag);
    }
    // 按小时桶对齐两个数据源（预报/实测），返回公共时刻点 {t(ms), a, b}
    function alignByHour(pointsA, pointsB) {
        const agg = pts => {
            const m = {};
            for (const p of pts) {
                const t = Math.floor(new Date(p.observation_time).getTime() / 3600000);
                if (!m[t]) m[t] = [];
                m[t].push(Number(p.temperature));
            }
            const out = {};
            for (const t in m) out[t] = m[t].reduce((s, v) => s + v, 0) / m[t].length;
            return out;
        };
        const ma = agg(pointsA), mb = agg(pointsB);
        return Object.keys(ma).filter(k => mb[k] != null).sort((a, b) => a - b)
            .map(k => ({ t: Number(k) * 3600000, a: ma[k], b: mb[k] }));
    }
    // ④ tooltip 标题：统一显示"月-日 时:分"
    function tooltipTitle(items) {
        const t = items && items[0] && items[0].parsed && items[0].parsed.x;
        if (!t) return '';
        const d = new Date(t);
        const p = n => String(n).padStart(2, '0');
        return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    }
    function displayTrendCharts(historyData) {
        const container = document.getElementById('weather-charts-container');
        if (!container) return;
        // P0-1: 每次重建前销毁所有天气图表
        destroyChartsWithPrefix('weather-');
        container.innerHTML = '';
        if (!historyData || historyData.length === 0) return;
        const cities = {};
        for (const record of historyData) { if (!cities[record.city_name]) cities[record.city_name] = []; cities[record.city_name].push(record); }
        for (const cityName in cities) {
            const records = cities[cityName];
            const bySource = {};
            for (const r of records) { if (!bySource[r.source]) bySource[r.source] = []; bySource[r.source].push(r); }
            const sourceNames = Object.keys(bySource);

            // ④ 动态标题：按数据实际跨度；点密度低时显示数据点
            const tsList = records.map(r => new Date(r.observation_time).getTime());
            const spanH = (Math.max(...tsList) - Math.min(...tsList)) / 3600000;
            const spanLabel = spanH <= 26 ? '近24小时' : (spanH <= 80 ? '近3天' : '近7天');
            const sparse = records.length < 60;
            // ④ X 轴刻度按跨度自适应：24h 每 2h，3 天每 6h，7 天按天，避免刻度拥挤
            const xScale = {
                type: 'time',
                time: {
                    unit: spanH <= 26 ? 'hour' : (spanH <= 80 ? 'hour' : 'day'),
                    stepSize: spanH <= 26 ? 2 : (spanH <= 80 ? 6 : 1),
                    tooltipFormat: 'MM-dd HH:mm',
                    displayFormats: { hour: 'HH:mm', day: 'MM-dd' },
                },
                title: { display: false },
                ticks: { font: { size: 10 } },
            };

            // ② 偏差：预报(HefengAPI) - 实测(ESP8266)，按小时桶对齐
            const fore = bySource['HefengAPI'] || [];
            const actual = bySource['ESP8266'] || [];
            let latestDiff = null, avgDiff = null;
            if (fore.length && actual.length) {
                const aligned = alignByHour(fore, actual);
                if (aligned.length) {
                    latestDiff = +(aligned[aligned.length - 1].a - aligned[aligned.length - 1].b).toFixed(1);
                    avgDiff = +(aligned.reduce((s, p) => s + (p.a - p.b), 0) / aligned.length).toFixed(1);
                }
            }
            // ④ 单数据源提示 + 均差/最新偏差摘要
            const srcHint = !(fore.length && actual.length) ? (fore.length ? ' · 仅API数据' : (actual.length ? ' · 仅设备数据' : '')) : '';
            const signed = v => (v > 0 ? `+${v.toFixed(1)}` : `${v.toFixed(1)}`);
            const diffText = (latestDiff != null || avgDiff != null)
                ? ` · 均差 ${avgDiff == null ? '—' : signed(avgDiff)}°C · 最新 ${latestDiff == null ? '—' : signed(latestDiff)}°C`
                : '';

            // ---------- 主图：温度(实线) + 湿度(虚线) 合并对比 ----------
            const mainBox = document.createElement('div');
            mainBox.className = 'weather-chart-container';
            const mainCanvas = document.createElement('canvas');
            mainBox.appendChild(mainCanvas);
            container.appendChild(mainBox);

            const datasets = [];
            for (const s of sourceNames) {
                const st = sourceStyles[s] || sourceStyles.default;
                const sd = bySource[s];
                const isFore = s === 'HefengAPI';
                const isAct = s === 'ESP8266';
                // 温度：实线，按数据源颜色区分（预报红/实测蓝）
                datasets.push({
                    label: isFore ? '预报温度' : (isAct ? '实测温度' : `温度 - ${st.label}`),
                    data: sd.map(d => ({ x: new Date(d.observation_time), y: d.temperature })),
                    borderColor: st.tempColor,
                    borderWidth: isAct ? 2 : 1.5,
                    tension: 0.3,
                    pointRadius: sparse ? 2 : 0,
                    pointHoverRadius: 3,
                    fill: false,
                    yAxisID: 'y',
                });
                // 湿度：虚线，按数据源颜色区分（预报橙/实测绿）
                datasets.push({
                    label: isFore ? '预报湿度' : (isAct ? '实测湿度' : `湿度 - ${st.label}`),
                    data: sd.map(d => ({ x: new Date(d.observation_time), y: d.humidity })),
                    borderColor: st.humidColor,
                    borderDash: [5, 4],
                    borderWidth: 1.4,
                    tension: 0.3,
                    pointRadius: sparse ? 2 : 0,
                    fill: false,
                    yAxisID: 'y1',
                });
            }
            // ④ 偏差可视化：实测温度向预报温度区间填充——实测高于预报(预报偏冷)蓝、低于预报(预报偏暖)红
            const foreIdx = datasets.findIndex(ds => ds.label === '预报温度');
            const actIdx = datasets.findIndex(ds => ds.label === '实测温度');
            if (foreIdx >= 0 && actIdx >= 0) {
                datasets[actIdx].fill = { target: foreIdx, above: 'rgba(54,162,235,0.18)', below: 'rgba(255,99,132,0.18)' };
            }
            const mainC = new Chart(mainCanvas, {
                type: 'line',
                data: { datasets },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    interaction: { mode: 'x', intersect: false },
                    plugins: {
                        title: { display: true, text: `${cityName} - 温度·湿度对比 · ${spanLabel}${srcHint}${diffText}`, font: { size: isMobile ? 13 : 15 } },
                        legend: { display: !isMobile, position: 'bottom', labels: { font: { size: 10 }, boxWidth: 10, boxHeight: 10 } },
                        tooltip: {
                            enabled: !isMobile,
                            mode: 'x',
                            intersect: false,
                            callbacks: {
                                title: tooltipTitle,
                                label: ctx => {
                                    const v = ctx.parsed.y;
                                    if (v == null) return '';
                                    return ctx.dataset.yAxisID === 'y1'
                                        ? ` ${ctx.dataset.label}: ${v.toFixed(0)}%`
                                        : ` ${ctx.dataset.label}: ${v.toFixed(1)}°C`;
                                },
                            },
                        },
                    },
                    scales: {
                        x: xScale,
                        y: { display: true, position: 'left', title: { display: !isMobile, text: '温度 (°C)' }, ticks: { font: { size: 10 } } },
                        y1: { display: true, position: 'right', title: { display: !isMobile, text: '湿度 (%)' }, suggestedMin: 0, suggestedMax: 100, grid: { drawOnChartArea: false }, ticks: { font: { size: 10 } } },
                    },
                },
            });
            registerChart(`weather-${cityName}-mix`, mainC);
        }
    }

    // --- 6. NAS 实时动态监控模块 (顶部) ---
    function initNasModule() {
        // 实时数据走本站 Pages Function：前台用 /api/nas/probe（即时抓源、前端差分算速率/CPU），
        // 仅在工作台激活且页面可见时轮询（P3-3），离开即停
        const NAS_API = {
            index: '/api/nas/index',
            realtime: '/api/nas/realtime',
            history: '/api/nas/history',
            probe: '/api/nas/probe',
            register: '/api/nas/register',
            unregister: '/api/nas/unregister'
        };
        const NAS_POLL_INTERVAL = 5000;     // 工作台激活且可见时 5s 一次
        const MAX_NET_BPS = 5e9;            // 物理上限：速率 >5GB/s 视为"不可能"读数，丢弃
        const originalTitle = document.title;

        let realtimeTimer = null;
        let nasDevices = [];                 // [{device_id,url,ts,cpu,mem,up,down,temp,fs}]
        let totalSpeeds = { up: 0, down: 0 };
        let probeLast = {};                  // device_id -> { ts, bootTime, cpuIdle, cpuTotal, netRecv, netSent }
        let moduleActive = false;            // 工作台当前是否激活（由路由设置）
        let settingsOpen = false;
        let lastFocusBeforeModal = null;
        let openDialog = () => {};
        let closeDialog = () => {};

        // ============ NAS 格式工具（实时卡片/标题用） ============
        function nas_formatSize(bytes, sizes, decimals = 1) {
            if (bytes == null || bytes <= 0) return sizes[0] === 'B' ? `0 ${sizes[0]}` : `0 ${sizes[1]}`;
            const k = 1024;
            let v = bytes, i = 0;
            while (v >= k && i < sizes.length - 1) { v /= k; i++; }
            return `${parseFloat(v.toFixed(decimals))} ${sizes[i]}`;
        }
        function nas_formatSpeed(bytesPerSecond, decimals = 2) { return nas_formatSize(bytesPerSecond, ['B/s','KB/s','MB/s','GB/s'], decimals); }
        function nas_formatUptime(bootTime, nowTs) {
            if (!bootTime || bootTime <= 0 || !nowTs) return null;
            let s = Math.max(0, nowTs - bootTime);
            const d = Math.floor(s / 86400); s %= 86400;
            const h = Math.floor(s / 3600); s %= 3600;
            const m = Math.floor(s / 60);
            if (d > 0) return `${d}天${h}时`;
            if (h > 0) return `${h}时${m}分`;
            return `${Math.max(1, m)}分`;
        }

        // ============ 顶部实时卡片 ============
        async function fetchRealtime() {
            const res = await apiFetch(NAS_API.realtime, { cache: 'no-store' }, 15000);
            if (!res.ok) throw new Error(`realtime ${res.status}`);
            const data = await res.json();
            return (data && Array.isArray(data.devices)) ? data.devices : [];
        }
        function deviceLabel(dev) {
            if (dev.device_id) return dev.device_id;
            try { return new URL(dev.url).hostname; } catch (e) { return dev.url || '设备'; }
        }
        function createNasCardHtml(dev) {
            const label = escapeHtml(deviceLabel(dev));
            const cpuText = dev.cpu == null ? '--' : Number(dev.cpu).toFixed(1) + '%';
            const memText = dev.mem == null ? '--' : Number(dev.mem).toFixed(1) + '%';
            const tempTile = (dev.temp != null)
                ? `<div class="nas-metric-card"><div class="nas-metric-icon"><i class="fas fa-thermometer-half"></i></div><div class="nas-metric-details"><span class="nas-metric-label">温度</span><div class="nas-metric-value" title="${Number(dev.temp).toFixed(1)}°C">${Number(dev.temp).toFixed(1)}°C</div></div></div>`
                : '';
            const fsPct = (dev.fs && dev.fs.total > 0) ? Math.max(0, Math.min(100, (dev.fs.total - dev.fs.avail) / dev.fs.total * 100)) : null;
            const fsTile = (fsPct != null)
                ? `<div class="nas-metric-card"><div class="nas-metric-icon"><i class="fas fa-hdd"></i></div><div class="nas-metric-details"><span class="nas-metric-label">存储</span><div class="nas-metric-value" title="${fsPct.toFixed(1)}%">${fsPct.toFixed(1)}%</div></div></div>`
                : '';
            const uptimeText = nas_formatUptime(dev.bootTime, dev.ts || Math.floor(Date.now() / 1000));
            const uptimeLine = uptimeText ? `<div class="nas-metric-subvalue" title="已运行 ${uptimeText}">运行 ${uptimeText}</div>` : '';
            const staleBadge = dev.stale ? ' <span class="nas-card-stale-badge">数据延迟</span>' : '';
            const upText = nas_formatSpeed(dev.up || 0);
            const downText = nas_formatSpeed(dev.down || 0);
            return `<div class="nas-card-container${dev.stale ? ' nas-card-stale' : ''}" data-device="${escapeHtml(dev.device_id||'')}" data-url="${escapeHtml(dev.url||'')}">
  <div class="nas-card-header">
    <span class="nas-card-title">${label}</span>
    <span class="nas-card-updated">${dev.ts ? ('更新: ' + new Date(dev.ts*1000).toLocaleTimeString()) : '等待数据...'}${staleBadge}</span>
  </div>
  <div class="nas-card-grid">
    <div class="nas-metric-card"><div class="nas-metric-icon"><i class="fas fa-microchip"></i></div><div class="nas-metric-details"><span class="nas-metric-label">CPU</span><div class="nas-metric-value" title="${cpuText}">${cpuText}</div>${uptimeLine}</div></div>
    <div class="nas-metric-card"><div class="nas-metric-icon"><i class="fas fa-memory"></i></div><div class="nas-metric-details"><span class="nas-metric-label">内存</span><div class="nas-metric-value" title="${memText}">${memText}</div></div></div>
    ${tempTile}
    ${fsTile}
    <div class="nas-metric-card"><div class="nas-metric-icon"><i class="fas fa-arrow-up"></i></div><div class="nas-metric-details"><span class="nas-metric-label">上传</span><div class="nas-metric-value small-font" title="${upText}">${upText}</div></div></div>
    <div class="nas-metric-card"><div class="nas-metric-icon"><i class="fas fa-arrow-down"></i></div><div class="nas-metric-details"><span class="nas-metric-label">下载</span><div class="nas-metric-value small-font" title="${downText}">${downText}</div></div></div>
  </div>
</div>`;
        }
        function renderRealtimeCards() {
            const container = document.getElementById('nas-grid-container');
            if (!container) return;
            container.innerHTML = nasDevices.length
                ? nasDevices.map(createNasCardHtml).join('')
                : `<div style="padding:20px;text-align:center;color:var(--text-secondary);">暂无 NAS 数据，点击右上角 <i class="fas fa-cog"></i> 在设置里添加 metrics 链接</div>`;
        }
        // 合并新响应与本地已有数据：本轮缺失的设备保留最近一次数据（卡片不消失），
        // 前台(probe)超过 3 分钟未更新标记"数据延迟"；后台(snapshot)快照本身最长 40min 旧，不标记。
        function mergeDevices(fresh, probeMode) {
            const byId = {};
            for (const d of nasDevices) if (d && d.device_id) byId[d.device_id] = d;
            for (const d of fresh) { if (!d || !d.device_id) continue; byId[d.device_id] = d; }
            const now = Math.floor(Date.now() / 1000);
            return Object.values(byId).map(d => {
                d.stale = probeMode && (now - (d.ts || 0)) > 180;
                return d;
            });
        }
        function updatePageTitle() {
            if (document.hidden) return;
            document.title = `↑${nas_formatSpeed(totalSpeeds.up,1)} / ↓${nas_formatSpeed(totalSpeeds.down,1)} | ${originalTitle}`;
        }
        // 前台 probe：即时抓源 + 前端差分算速率/CPU，不写 DB
        async function updateViaProbe() {
            try {
                const res = await apiFetch(NAS_API.probe, { cache: 'no-store' }, 15000);
                if (res.status === 401) {
                    const box = document.getElementById('nas-grid-container');
                    if (box && !nasDevices.length) {
                        box.innerHTML = `<div class="nas-empty-text">接口需要访问令牌：请点击右上角 <i class="fas fa-cog"></i>，在设置里填入访问令牌后重试。</div>`;
                    }
                    return;
                }
                if (!res.ok) throw new Error(`probe ${res.status}`);
                const data = await res.json();
                const devices = (data && Array.isArray(data.devices)) ? data.devices : [];

                const merged = devices.map(dev => {
                    const prev = probeLast[dev.device_id];
                    let cpuPct = null, upSpeed = 0, downSpeed = 0;

                    if (prev && dev.bootTime === prev.bootTime) {
                        const dt = dev.ts - prev.ts;
                        if (dt > 0) {
                            if (dev.cpu.idleValid && prev.cpuIdle > 0 && dev.cpu.total > prev.cpuTotal) {
                                const idleDiff = dev.cpu.idle - prev.cpuIdle;
                                const totalDiff = dev.cpu.total - prev.cpuTotal;
                                if (totalDiff > 0) cpuPct = Math.max(0, Math.min(100, 100 * (1 - idleDiff / totalDiff)));
                            }
                            try {
                                const recvNew = BigInt(dev.net.recv), recvOld = BigInt(prev.netRecv);
                                if (recvNew >= recvOld) { const d = Number(recvNew - recvOld) / dt; if (d <= MAX_NET_BPS) downSpeed = d; }
                            } catch(e) {}
                            try {
                                const sentNew = BigInt(dev.net.sent), sentOld = BigInt(prev.netSent);
                                if (sentNew >= sentOld) { const d = Number(sentNew - sentOld) / dt; if (d <= MAX_NET_BPS) upSpeed = d; }
                            } catch(e) {}
                        }
                    }

                    probeLast[dev.device_id] = {
                        ts: dev.ts,
                        bootTime: dev.bootTime,
                        cpuIdle: dev.cpu.idle,
                        cpuTotal: dev.cpu.total,
                        netRecv: dev.net.recv,
                        netSent: dev.net.sent,
                    };

                    return {
                        device_id: dev.device_id,
                        url: dev.url,
                        ts: dev.ts,
                        bootTime: dev.bootTime || 0,
                        cpu: cpuPct != null ? Math.round(cpuPct * 10) / 10 : null,
                        mem: dev.mem,
                        memTotal: dev.memTotal || 0,
                        up: Math.round(upSpeed),
                        down: Math.round(downSpeed),
                        temp: dev.temp,
                        fs: dev.fs || null,
                    };
                });

                nasDevices = mergeDevices(merged, true);
                renderRealtimeCards();
                totalSpeeds = { up: 0, down: 0 };
                merged.forEach(d => { totalSpeeds.up += d.up || 0; totalSpeeds.down += d.down || 0; });
                updatePageTitle();
            } catch (e) {
                if (e.name === 'AbortError') return;
                console.error('NAS probe 刷新失败:', e);
            }
        }
        // P3-3：轮询随「工作台激活 + 页面可见」启停；离开工作台或切到后台即停，回来立即补一次
        function stopRealtime() {
            if (realtimeTimer) { clearInterval(realtimeTimer); realtimeTimer = null; }
        }
        function startRealtime() {
            stopRealtime();
            if (!moduleActive || document.hidden) return;
            updateViaProbe();
            realtimeTimer = setInterval(updateViaProbe, NAS_POLL_INTERVAL);
        }
        function refreshRealtimeNow() {
            if (moduleActive && !document.hidden) updateViaProbe();
        }
        function setActive(active) {
            active = !!active;
            if (moduleActive === active) return;
            moduleActive = active;
            if (active) {
                startRealtime();
            } else {
                stopRealtime();
                if (document.title !== originalTitle) document.title = originalTitle;
            }
        }
        function onVisibilityChange() {
            if (document.hidden) {
                if (document.title !== originalTitle) document.title = originalTitle;
                stopRealtime();
            } else if (moduleActive) {
                startRealtime();
            }
        }
        document.addEventListener('visibilitychange', onVisibilityChange);

        // ============ 设置弹窗：设备注册/注销（写入服务器 KV） ============
        async function postJson(url, body) {
            try {
                const res = await apiFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 15000);
                const data = await res.json().catch(() => ({}));
                if (!res.ok && data && !data.error) data.error = `HTTP ${res.status}`;
                return data;
            } catch (e) { return { ok: false, error: e.message }; }
        }
        async function loadDeviceList() {
            try {
                const res = await apiFetch(NAS_API.index, { cache: 'no-store' }, 15000);
                const data = res.ok ? await res.json() : {};
                return (data && Array.isArray(data.devices)) ? data.devices : [];
            } catch (e) { return []; }
        }
        async function renderUrlListInModal() {
            const listContainer = document.getElementById('nas-url-list');
            if (!listContainer) return;
            listContainer.innerHTML = '';
            const devices = await loadDeviceList();
            if (!devices.length) {
                listContainer.textContent = '（暂无设备，可在下方添加 metrics 链接）';
                return;
            }
            const frag = document.createDocumentFragment();
            devices.forEach((dev) => {
                const item = document.createElement('div');
                item.className = 'nas-url-item';
                const span = document.createElement('span');
                span.setAttribute('title', dev.url || '');
                span.textContent = `${dev.id}  ${dev.url || ''}`;
                const btn = document.createElement('button');
                btn.className = 'delete-nas-button';
                btn.setAttribute('data-device', dev.id);
                btn.textContent = '删除';
                item.appendChild(span); item.appendChild(btn);
                frag.appendChild(item);
            });
            listContainer.appendChild(frag);
        }
        function setupSettingsModal() {
            const icon = document.getElementById('settings-icon');
            const overlay = document.getElementById('settings-modal-overlay');
            const closeButton = document.getElementById('settings-close-button');
            const addButton = document.getElementById('add-nas-button');
            const urlInput = document.getElementById('new-nas-url');
            const urlListContainer = document.getElementById('nas-url-list');
            const tokenInput = document.getElementById('api-token-input');
            const saveTokenBtn = document.getElementById('save-token-button');
            if (!icon || !overlay || !closeButton || !addButton || !urlInput || !urlListContainer) return;
            // P3：设置弹窗由路由（#/settings）驱动；这里只负责打开/关闭的 DOM 行为
            openDialog = () => {
                if (settingsOpen) return;
                lastFocusBeforeModal = document.activeElement;
                if (tokenInput) tokenInput.value = getApiToken();
                renderUrlListInModal();
                overlay.style.display = 'flex';
                settingsOpen = true;
                try { closeButton.focus(); } catch (e) {}
            };
            closeDialog = () => {
                if (!settingsOpen) return;
                overlay.style.display = 'none';
                settingsOpen = false;
                try { if (lastFocusBeforeModal && typeof lastFocusBeforeModal.focus === 'function') lastFocusBeforeModal.focus(); } catch (e) {}
            };
            icon.addEventListener('click', () => navigateTo('settings'));
            closeButton.addEventListener('click', () => closeSettings());
            overlay.addEventListener('click', (e) => { if (e.target === overlay) closeSettings(); });
            if (saveTokenBtn && tokenInput) {
                saveTokenBtn.addEventListener('click', () => {
                    setApiToken(tokenInput.value.trim());
                    renderUrlListInModal();
                    refreshRealtimeNow();
                });
            }
            addButton.addEventListener('click', async () => {
                const newUrl = urlInput.value.trim();
                if (!newUrl) return;
                const r = await postJson(NAS_API.register, { url: newUrl });
                if (r.ok) {
                    urlInput.value = '';
                    renderUrlListInModal();
                    refreshRealtimeNow();
                    if (typeof loadNasMonitoring === 'function') loadNasMonitoring();
                } else {
                    alert('登记失败: ' + (r.message || r.error || '未知错误'));
                }
            });
            urlListContainer.addEventListener('click', async (e) => {
                const btn = e.target.closest('.delete-nas-button');
                if (!btn) return;
                const deviceId = btn.getAttribute('data-device');
                const r = await postJson(NAS_API.unregister, { device_id: deviceId });
                if (r.ok) {
                    // 手动注销：从本地缓存移除，卡片才真正消失（区别于临时抓取失败）
                    nasDevices = nasDevices.filter(d => d.device_id !== deviceId);
                    delete probeLast[deviceId];
                    renderRealtimeCards();
                }
                renderUrlListInModal();
                refreshRealtimeNow();
                if (typeof loadNasMonitoring === 'function') loadNasMonitoring();
            });
        }

        setupSettingsModal();
        return {
            setActive: setActive,
            openSettings: () => openDialog(),
            closeSettings: () => closeDialog(),
            isSettingsOpen: () => settingsOpen,
            refreshNow: refreshRealtimeNow
        };
    }

    // ---- 手机端自动收起第三方音乐播放器（myhkw） ----
    // 该播放器是 300px 宽的 fixed 浮层（z-index 极大），在 ≤767px 手机上会盖住底栏与
    // 聊天室 / 精灵语音 iframe 内容页底部的输入区。这里只在其展开（.myhkshow）时
    // 点它自带的收起按钮（.switch-player）：音乐继续播放、左缘保留一个小把手；
    // 用户手动点过开关后（isTrusted 的真实点击）不再自动收起。
    function initMobileMusicPlayerCollapse() {
        if (typeof window.matchMedia !== 'function' || !window.matchMedia('(max-width: 767px)').matches) return;
        let userControlled = false;
        let attempts = 0;
        let ticks = 0;
        document.addEventListener('click', (e) => {
            const t = e.target;
            if (e.isTrusted && t && typeof t.closest === 'function' && t.closest('#myhkplayer .switch-player')) userControlled = true;
        }, true);
        const timer = setInterval(() => {
            ticks++;
            if (userControlled) { clearInterval(timer); return; }
            const player = document.getElementById('myhkplayer');
            if (player && player.classList.contains('myhkshow')) {
                // 首次点击可能早于播放器脚本完成初始化（未绑定事件），故最多连续尝试 6 次
                if (attempts < 6) {
                    const sw = player.querySelector('.switch-player');
                    if (sw) { attempts++; try { sw.click(); } catch (e) {} }
                }
            } else if (player) {
                attempts = 0;
            }
            if (ticks > 60) clearInterval(timer); // 最多观察 30s（播放器脚本异步注入）
        }, 500);
    }

    // --- 主应用初始化 ---
    function initialize() {
        updateTime();
        setInterval(updateTime, 1000);
        countSites();
        nasModule = initNasModule(); // 先初始化 NAS 模块句柄（弹窗/轮询启停）
        initRouter();                 // 再启动路由：按 hash 激活视图并触发生命周期
        initMobileMusicPlayerCollapse();
        const refreshBtn = document.getElementById('refresh-notifications-btn');
        if (refreshBtn) refreshBtn.addEventListener('click', fetchNotifications);
    }

    initialize();
});
