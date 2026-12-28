/* plugins/nas/index.js — NAS 实时动态监控 + 设置弹窗里的设备登记/注销（P4-1 自 script.js 迁出，P4-2 接入设置中心）
 * 负责顶部实时卡片（#nas-grid-container）；设置弹窗由 plugins/settings 按 settingsSchema 渲染，
 * 这里通过 #settings-modal-content 上的 settings:open / settings:submit 事件处理设备增删与令牌保存。
 * 对外能力（ctx.plugins.nas）：setActive / refreshNow。
 */
(function () {
    'use strict';

    window.AppPlugins.register('nas', {
        init: function (ctx) { return initNasModule(ctx); }
    });

    function initNasModule(ctx) {
        const core = ctx.core;
        // 实时数据走本站 Pages Function：前台用 /api/nas/probe（即时抓源、前端差分算速率/CPU），
        // 仅在工作台激活且页面可见时轮询（P3-3），离开即停
        const NAS_API = {
            devices: '/api/nas/devices',
            realtime: '/api/nas/realtime',
            history: '/api/nas/history',
            probe: '/api/nas/probe'
        };
        const NAS_POLL_INTERVAL = 5000;     // 工作台激活且可见时 5s 一次
        const MAX_NET_BPS = 5e9;            // 物理上限：速率 >5GB/s 视为"不可能"读数，丢弃
        const originalTitle = document.title;

        let realtimeTimer = null;
        let nasDevices = [];                 // [{device_id,url,ts,cpu,mem,up,down,temp,fs}]
        let totalSpeeds = { up: 0, down: 0 };
        let probeLast = {};                  // device_id -> { ts, bootTime, cpuIdle, cpuTotal, netRecv, netSent }
        let moduleActive = false;            // 工作台当前是否激活（由路由设置）

        // 设置弹窗登记/注销设备后，通知监控页刷新 NAS 历史区（monitor 插件提供）
        function refreshMonitoring() {
            const mon = ctx.plugins.monitor;
            if (mon && typeof mon.loadNasMonitoring === 'function') mon.loadNasMonitoring();
        }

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
            const res = await core.apiFetch(NAS_API.realtime, { cache: 'no-store' }, 15000);
            if (!res.ok) throw new Error(`realtime ${res.status}`);
            const data = await res.json();
            return (data && Array.isArray(data.devices)) ? data.devices : [];
        }
        function deviceLabel(dev) {
            if (dev.device_id) return dev.device_id;
            try { return new URL(dev.url).hostname; } catch (e) { return dev.url || '设备'; }
        }
        function createNasCardHtml(dev) {
            const label = core.escapeHtml(deviceLabel(dev));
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
            return `<div class="nas-card-container${dev.stale ? ' nas-card-stale' : ''}" data-device="${core.escapeHtml(dev.device_id||'')}" data-url="${core.escapeHtml(dev.url||'')}">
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
                const res = await core.apiFetch(NAS_API.probe, { cache: 'no-store' }, 15000);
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

        // ============ 设置弹窗：设备注册/注销（P4-2 由设置中心渲染，这里只处理事件） ============
        async function requestJson(url, method, body) {
            try {
                const init = { method: method, cache: 'no-store', headers: {} };
                if (body !== undefined) {
                    init.headers['Content-Type'] = 'application/json';
                    init.body = JSON.stringify(body);
                }
                const res = await core.apiFetch(url, init, 15000);
                const data = await res.json().catch(() => ({}));
                if (!res.ok && data && !data.error) data.error = `HTTP ${res.status}`;
                return data;
            } catch (e) { return { ok: false, error: e.message }; }
        }
        async function loadDeviceList() {
            try {
                const res = await core.apiFetch(NAS_API.devices, { cache: 'no-store' }, 15000);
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
                listContainer.textContent = '（暂无设备，可在上方添加 metrics 链接）';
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
        function fillTokenInput() {
            const content = document.getElementById('settings-modal-content');
            const tokenInput = content ? content.querySelector('[data-setting-input="api.token"]') : null;
            if (tokenInput) tokenInput.value = core.getApiToken();
        }
        function setupSettingsBindings() {
            const content = document.getElementById('settings-modal-content');
            if (!content) return;
            // 弹窗打开：回填令牌并刷新设备列表（由 plugins/settings 在渲染完成后派发）
            content.addEventListener('settings:open', () => {
                fillTokenInput();
                renderUrlListInModal();
            });
            // 字段提交：由设置中心按 settingsSchema 渲染表单后冒泡上来
            content.addEventListener('settings:submit', async (e) => {
                const detail = (e && e.detail) || {};
                if (detail.key === 'nas.url') {
                    const newUrl = String(detail.value || '').trim();
                    if (!newUrl) return;
                    const r = await requestJson(NAS_API.devices, 'POST', { url: newUrl });
                    if (r.ok) {
                        if (detail.input) detail.input.value = '';
                        renderUrlListInModal();
                        refreshRealtimeNow();
                        refreshMonitoring();
                    } else {
                        alert('登记失败: ' + (r.message || r.error || '未知错误'));
                    }
                } else if (detail.key === 'api.token') {
                    core.setApiToken(String(detail.value || '').trim());
                    renderUrlListInModal();
                    refreshRealtimeNow();
                }
            });
            // 设备列表「删除」按钮（列表内容动态生成，事件委托到弹窗内容容器）
            content.addEventListener('click', async (e) => {
                const btn = e.target && e.target.closest ? e.target.closest('.delete-nas-button') : null;
                if (!btn) return;
                const deviceId = btn.getAttribute('data-device');
                const r = await requestJson(NAS_API.devices, 'DELETE', { device_id: deviceId });
                if (r.ok) {
                    // 手动注销：从本地缓存移除，卡片才真正消失（区别于临时抓取失败）
                    nasDevices = nasDevices.filter(d => d.device_id !== deviceId);
                    delete probeLast[deviceId];
                    renderRealtimeCards();
                }
                renderUrlListInModal();
                refreshRealtimeNow();
                refreshMonitoring();
            });
        }

        setupSettingsBindings();
        return {
            setActive: setActive,
            refreshNow: refreshRealtimeNow
        };
    }
})();
