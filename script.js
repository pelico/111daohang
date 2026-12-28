/* script.js — 应用外壳（P4-1 插件化后）
 * 职责：通用工具来自 core/util.js（window.AppCore），插件注册表来自 core/plugins.js（window.AppPlugins），
 * 业务模块在 plugins/<id>/index.js。本文件只保留：
 *   - 路由与外壳（侧栏 / 顶部标签 / 移动底栏 / 更多页 / hash 路由 / 设置弹层路由）
 *   - iframe 懒加载与 postMessage 协议（app:ready / app:open-tab / app:resize → 再分发 onMessage）
 *   - 插件生命周期（init / onActivate / onMessage）
 *   - 时间显示、手机端音乐播放器自动收起
 */
document.addEventListener('DOMContentLoaded', function() {

    // ==================== 通用工具（P4-1：已收敛到 core/util.js） ====================
    const core = window.AppCore;

    // --- API Endpoints（模块自身用到的端点在各自插件内；外壳不再持有业务端点） ---
    // --- 全局变量 ---
    // P1-5 / P3-2: 每个模块上次成功加载时间戳（key 为模块视图容器 id），超时自动补刷
    const tabLastLoaded = { 'tab-monitoring': 0, 'tab-notifications': 0, 'tab-weather': 0 };
    const TAB_STALE_MS = 10 * 60 * 1000; // 10 分钟视为过期

    // --- 1. 基础功能 ---
    function updateTime() {
        const now = new Date();
        const timeEl = document.getElementById('current-time');
        const dateEl = document.getElementById('current-date');
        if (timeEl) timeEl.textContent = now.toLocaleTimeString('zh-CN', { hour12: false });
        if (dateEl) dateEl.textContent = `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日 ${['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'][now.getDay()]}`;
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

    // ---- 插件上下文（P4-1）：外壳向插件暴露的稳定接口，插件不直接读外壳内部变量 ----
    const ctx = {
        core: core,
        api: {
            apiFetch: core.apiFetch,
            getApiToken: core.getApiToken,
            setApiToken: core.setApiToken
        },
        ui: {
            el: el,
            iconEl: iconEl,
            escapeHtml: core.escapeHtml
        },
        charts: {
            registerChart: core.registerChart,
            destroyChartById: core.destroyChartById,
            destroyChartsWithPrefix: core.destroyChartsWithPrefix,
            destroyAllCharts: core.destroyAllCharts
        },
        frame: {
            // 声明 iframe 模块：把 data-plugin 打到 iframe 上（postMessage 分发用）
            declare: function (id) {
                const p = pluginById[id];
                if (!p || !p.entry) return null;
                const panel = document.getElementById(p.entry);
                if (!panel) return null;
                const iframe = panel.querySelector('iframe.embedded-iframe');
                if (iframe) iframe.dataset.plugin = id;
                return iframe;
            },
            // 按需懒加载 iframe（首次进入该模块时才设置 src）
            ensure: function (id) {
                const p = pluginById[id];
                if (p) lazyLoadFrame(p);
            },
            getIframe: function (id) {
                const p = pluginById[id];
                if (!p || !p.entry) return null;
                const panel = document.getElementById(p.entry);
                return panel ? panel.querySelector('iframe.embedded-iframe') : null;
            }
        },
        route: {
            navigateTo: function (id) { navigateTo(id); },
            openSettings: function () { openSettingsRoute(); },
            closeSettings: function () { closeSettings(); },
            resolveRouteId: resolveRouteId,
            isLegacyTabs: function () { return LEGACY_TABS; }
        },
        state: {
            isStale: function (entry) { return Date.now() - (tabLastLoaded[entry] || 0) > TAB_STALE_MS; },
            touch: function (entry) { tabLastLoaded[entry] = Date.now(); }
        },
        plugins: {}
    };

    function nasHandle() { return ctx.plugins.nas || null; }
    function settingsHandle() { return ctx.plugins.settings || null; }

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
    // 处理完内置协议后，再按 iframe.dataset.plugin 分发给对应插件的 onMessage(msg, sourceFrame, ctx)。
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
        const pluginId = sourceFrame.dataset.plugin;
        const def = pluginId && window.AppPlugins ? window.AppPlugins.get(pluginId) : null;
        if (def && typeof def.onMessage === 'function') {
            try { def.onMessage(msg, sourceFrame, ctx); } catch (err) { console.error('[plugin:' + pluginId + '] onMessage 失败:', err); }
        }
    });

    // ---- 路由生命周期（P4-1：交给插件 onActivate；NAS 轮询随后台激活启停） ----
    function runPluginLifecycle(plugin) {
        if (!plugin) return;
        const nas = nasHandle();
        if (nas && typeof nas.setActive === 'function') nas.setActive(LEGACY_TABS || plugin.id === 'home');
        const def = window.AppPlugins ? window.AppPlugins.get(plugin.id) : null;
        if (def && typeof def.onActivate === 'function') {
            try { def.onActivate(ctx); } catch (err) { console.error('[plugin:' + plugin.id + '] onActivate 失败:', err); }
        }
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
        const settings = settingsHandle();
        if (settings && settings.isOpen && settings.isOpen()) settings.close();
        activePlugin = plugin;
        lastNonModalRoute = plugin.id;
        try { localStorage.setItem(ROUTE_STORAGE_KEY, plugin.id); } catch (e) {}
        showView(plugin, opts);
    }
    function openSettingsRoute() {
        if (activePlugin && activePlugin.id !== 'settings') lastNonModalRoute = activePlugin.id;
        activePlugin = pluginById.settings;
        updateActiveNav('settings');
        const settings = settingsHandle();
        if (settings && settings.open) settings.open();
    }
    // 由弹窗关闭按钮 / 遮罩 / Esc 调用：收起弹窗并回到进入设置前的路由
    function closeSettings() {
        const settings = settingsHandle();
        if (settings && settings.close) settings.close();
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
        const settings = settingsHandle();
        if (settings && settings.isOpen && settings.isOpen()) settings.close();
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
        initSidebar();
        // 顶栏齿轮 → 设置路由（弹窗开关由 plugins/settings 负责）
        const settingsIcon = document.getElementById('settings-icon');
        if (settingsIcon) settingsIcon.addEventListener('click', () => navigateTo('settings'));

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
        // P4-1：按注册顺序初始化所有插件（links / notifications / weather / monitor / nas / chat / voice / home）
        // init 返回值（若有）挂到 ctx.plugins[id]，供其他插件/外壳按需调用
        if (window.AppPlugins && typeof window.AppPlugins.ids === 'function') {
            window.AppPlugins.ids().forEach(id => {
                const def = window.AppPlugins.get(id);
                if (!def || typeof def.init !== 'function') return;
                try {
                    const handle = def.init(ctx);
                    if (handle) ctx.plugins[id] = handle;
                } catch (err) {
                    console.error('[plugin:' + id + '] init 失败:', err);
                }
            });
        }
        updateTime();
        setInterval(updateTime, 1000);
        initRouter();                 // 启动路由：按 hash 激活视图并触发生命周期
        initMobileMusicPlayerCollapse();
        const refreshBtn = document.getElementById('refresh-notifications-btn');
        if (refreshBtn) refreshBtn.addEventListener('click', () => {
            const notifications = ctx.plugins.notifications;
            if (notifications && typeof notifications.fetch === 'function') notifications.fetch();
        });
    }

    initialize();
});
