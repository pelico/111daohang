/* plugins/monitor/index.js — 服务监控（UptimeRobot + NAS 历史趋势）（P4-1 自 script.js 迁出）
 * 渲染 #tab-monitoring；对外能力（ctx.plugins.monitor）：fetch / loadNasMonitoring（供 NAS 设置弹窗登记后刷新）。
 * 注意：window.toggleDetailChart 由卡片内联 onclick 调用，保留为全局函数。
 */
(function () {
    'use strict';

    const MONITORING_PROXY_API = 'https://up-api.111312.xyz/';
    // NAS 数据走本站 Pages Function 内部流转，无需外部 worker 域名
    const NAS_HISTORY_API = '/api/nas/history';
    const NAS_DEVICES_API = '/api/nas/devices';
    const STATUS_MAP = { 0: { text: '暂停中', class: 'status-warning', icon: 'fa-pause-circle' }, 1: { text: '未检查', class: 'status-warning', icon: 'fa-question-circle' }, 2: { text: '运行中', class: 'status-up', icon: 'fa-check-circle' }, 8: { text: '疑似故障', class: 'status-warning', icon: 'fa-exclamation-circle' }, 9: { text: '服务中断', class: 'status-down', icon: 'fa-times-circle' } };
    const NAS_DEVICE_PALETTE = ['rgb(30,136,229)', 'rgb(76,175,80)', 'rgb(255,152,0)', 'rgb(156,39,176)', 'rgb(244,67,54)', 'rgb(0,172,193)', 'rgb(139,195,74)', 'rgb(121,85,72)'];

    let ctxRef = null;
    let monitorDataCache = [];
    let monitoringInflight = null;
    // NAS 历史设备选择状态（监控页用）
    let nasSelectedDevices = [];
    let nasHistoryRange = '7d';

    window.AppPlugins.register('monitor', {
        init: function (ctx) {
            ctxRef = ctx;
            return {
                fetch: initMonitoring,
                loadNasMonitoring: loadNasMonitoring
            };
        },
        onActivate: function (ctx) {
            if (ctx.state.isStale('tab-monitoring')) initMonitoring();
        }
    });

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
    function initMonitoring() {
        if (monitoringInflight) return monitoringInflight;
        monitoringInflight = doInitMonitoring().finally(function () { monitoringInflight = null; });
        return monitoringInflight;
    }
    async function doInitMonitoring() {
        const core = ctxRef.core;
        const container = document.getElementById('tab-monitoring');
        if (container) container.innerHTML = `<div class="loading-state" id="mon-loading"><div class="loading-spinner"></div><p>正在加载服务监控数据...</p></div>`;
        const hideLoading = () => { const n = document.getElementById('mon-loading'); if (n) n.remove(); };
        try {
            // NAS 历史：走本站 Pages Function 内部流转（多设备勾选 + 范围切换）
            await loadNasMonitoring();
            // 核心 NAS 区块已渲染，先撤掉 loading，避免一直挂转圈
            hideLoading();
            // UptimeRobot 网站服务监控：仍从 up-api 聚合器取（只取 monitors，失败不影响 NAS 区）
            try {
                const response = await core.fetchWithRetry(MONITORING_PROXY_API, { method: 'POST', cache: 'no-cache' }, { timeout: 20000, retries: 3 });
                if (!response.ok) throw new Error(`API 请求失败: ${response.status}`);
                const data = await response.json();
                if (data.stat === 'fail') throw new Error(`API 返回错误: ${(data.error || {}).message || '未知'}`);
                renderUptimeMonitoring(data);
            } catch (e) {
                console.error('UptimeRobot 监控获取失败:', e);
            }
            ctxRef.state.touch('tab-monitoring');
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
        const core = ctxRef.core;
        const container = document.getElementById('tab-monitoring');
        if (!container) return;
        // P0-1: 重建 uptime 图前销毁旧图
        core.destroyChartsWithPrefix('mon-');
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
            return `<div class="service-card" id="monitor-card-${monitor.id}"> <div class="service-card-header" onclick="toggleDetailChart(${monitor.id})"> <div class="service-header"> <div class="service-name">${core.escapeHtml(monitor.friendly_name)} <i class="fas fa-chevron-down"></i></div> <div class="service-status ${status.class}"><i class="fas ${status.icon}"></i> ${core.escapeHtml(status.text)}</div> </div> </div> <div class="service-details"> <div class="service-details-content"> <div class="detail-chart-container"><canvas id="detail-chart-${monitor.id}"></canvas></div> </div> </div> </div>`;
        }).join('');
        const uptimeContainer = document.createElement('div');
        uptimeContainer.id = 'uptime-robot-container';
        uptimeContainer.innerHTML = `<h2 class="section-title"><i class="fas fa-network-wired"></i><span>网站服务监控 (UptimeRobot)</span></h2><div class="charts-grid"><div class="summary-card uptime"><div class="card-icon"><i class="fas fa-chart-line"></i></div><div class="card-title">平均正常率 (7天)</div><div class="card-value">${monitors.length > 0 ? (totalUptime / monitors.length).toFixed(2) : '0'}%</div></div><div class="chart-container"><div class="chart-header"><h3 class="chart-title">平均响应时间 (24小时)</h3></div><div class="chart-wrapper"><canvas id="responseTimeChart"></canvas></div></div></div><div class="services-grid" style="margin-top: 30px;"><div id="services-list">${servicesHTML}</div></div>`;
        container.appendChild(uptimeContainer);
        renderOverviewCharts(monitors);
    }

    // ============ NAS 历史（多设备 + 范围切换，服务器内部流转） ============
    function nasChartRateTick(v) {
        if (v == null || v <= 0) return '0';
        const sizes = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
        const k = 1024; let x = v, i = 0;
        while (x >= k && i < sizes.length - 1) { x /= k; i++; }
        return parseFloat(x.toFixed(1)) + ' ' + sizes[i];
    }
    async function loadNasMonitoring() {
        const core = ctxRef.core;
        const container = document.getElementById('tab-monitoring');
        if (!container) return;
        // 每次进入清掉旧 NAS 区块与历史图，避免重复堆叠
        core.destroyChartsWithPrefix('nas-history-');
        const old = document.getElementById('nas-history-section');
        if (old) old.remove();
        let devices = [];
        try {
            const res = await core.apiFetch(NAS_DEVICES_API, { cache: 'no-store' }, 15000);
            const data = res.ok ? await res.json() : {};
            devices = (data && Array.isArray(data.devices)) ? data.devices : [];
        } catch (e) { devices = []; }
        // KV 不可用（如配额超限）时降级：从 D1 历史索引取最近活跃设备，保证历史图仍能展示
        if (!devices.length) {
            try {
                const res = await core.apiFetch(`${NAS_HISTORY_API}?range=${encodeURIComponent(nasHistoryRange)}`, { cache: 'no-store' }, 20000);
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
        const core = ctxRef.core;
        const container = document.getElementById('tab-monitoring');
        if (!container) return;
        const section = document.createElement('div');
        section.id = 'nas-history-section';
        section.className = 'nas-section';
        const cb = devices.map(d => {
            const checked = nasSelectedDevices.includes(d.id) ? ' checked' : '';
            return `<label class="nas-dev-check"><input type="checkbox" data-device="${core.escapeHtml(d.id)}"${checked}> ${core.escapeHtml(d.id)}</label>`;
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
            const res = await ctxRef.core.apiFetch(NAS_HISTORY_API + '?' + qs.toString(), { cache: 'no-store' }, 20000);
            if (res.ok) { const data = await res.json(); points = (data && data.points) || data.devices || []; }
        } catch (e) { console.error('NAS 历史加载失败:', e); }
        renderNasHistoryChartsFromPoints(points, nasHistoryRange);
    }
    function renderNasHistoryChartsFromPoints(points, range) {
        const core = ctxRef.core;
        const isMobile = core.isMobile;
        const chartBox = document.getElementById('nas-history-charts');
        if (!chartBox) return;
        core.destroyChartsWithPrefix('nas-history-');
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
            const c2d = w.querySelector('canvas')?.getContext('2d');
            if (!c2d) return;
            const yTicks = ch.bps ? { font: { size: 10 }, callback: v => nasChartRateTick(v) } : { font: { size: 10 } };
            const c = new Chart(c2d, { type: 'line', data: { datasets }, options: {
                responsive: true, maintainAspectRatio: false,
                scales: {
                    x: { type: 'time', time: { unit: timeUnit }, ticks: { font: { size: 10 } } },
                    y: { beginAtZero: ch.begin0, ticks: yTicks }
                },
                plugins: { legend: { display: ids.length > 1, labels: { font: { size: 10 }, boxWidth: 10, boxHeight: 10 } }, tooltip: { enabled: !isMobile, mode: 'x', intersect: false } }
            } });
            core.registerChart(`nas-history-${ci}`, c);
        });
    }
    window.toggleDetailChart = function (monitorId) {
        const card = document.getElementById(`monitor-card-${monitorId}`);
        if (!card) return;
        const isExpanded = card.classList.toggle('expanded');
        if (isExpanded) {
            const monitor = monitorDataCache.find(m => m.id === monitorId);
            if (monitor && monitor.response_times) createDetailChart(monitor);
        } else {
            // 收起时销毁对应图表，省内存
            ctxRef.core.destroyChartById(`mon-detail-${monitorId}`);
        }
    };
    function createDetailChart(monitor) {
        const core = ctxRef.core;
        const chartId = `mon-detail-${monitor.id}`;
        const canvasId = `detail-chart-${monitor.id}`;
        const c2d = document.getElementById(canvasId)?.getContext('2d');
        if (!c2d) return;
        core.destroyChartById(chartId);
        const chartData = monitor.response_times.map(rt => ({ x: rt.datetime * 1000, y: rt.value })).reverse();
        const c = new Chart(c2d, { type: 'line', data: { datasets: [{ label: '响应时间 (ms)', data: chartData, borderColor: 'rgba(30, 136, 229, 0.5)', backgroundColor: 'rgba(30, 136, 229, 0.1)', borderWidth: 1, tension: 0.3, fill: true, pointRadius: 0 }] }, options: { responsive: true, maintainAspectRatio: false, scales: { x: { type: 'time', time: { unit: 'hour' }, ticks: { font: { size: 10 } } }, y: { beginAtZero: true, ticks: { font: { size: 10 } } } }, plugins: { legend: { display: false }, tooltip: { enabled: !core.isMobile, mode: 'x', intersect: false } } } });
        core.registerChart(chartId, c);
    }
    function renderOverviewCharts(monitors) {
        const core = ctxRef.core;
        const isMobile = core.isMobile;
        const rtCtx = document.getElementById('responseTimeChart')?.getContext('2d');
        if (rtCtx) {
            core.destroyChartById('mon-overview-rt');
            const c = new Chart(rtCtx, { type: 'bar', data: { labels: monitors.map(m => {
                const name = m.friendly_name || '';
                const max = isMobile ? 5 : 12;
                return name.substring(0, max) + (name.length > max ? '...' : '');
            }), datasets: [{ label: '响应时间 (ms)', data: monitors.map(m => m.average_response_time || 0), backgroundColor: 'rgba(30, 136, 229, 0.7)' }] }, options: { responsive: true, maintainAspectRatio: false, scales: { x: { ticks: { font: { size: 10 } } }, y: { beginAtZero: true, ticks: { font: { size: 10 } } } }, plugins: { legend: { display: false }, tooltip: { enabled: !isMobile, mode: 'x', intersect: false } } } });
            core.registerChart('mon-overview-rt', c);
        }
    }
})();
