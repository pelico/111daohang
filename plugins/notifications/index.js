/* plugins/notifications/index.js — 我的通知（P4-1 自 script.js 迁出）
 * 拉取通知并渲染 #tab-notifications；同时负责工作台「最近通知」摘要（renderHome）。
 * 对外能力（ctx.plugins.notifications）：fetch / getLast / renderHome。
 */
(function () {
    'use strict';

    const NOTIFICATIONS_API = 'https://jy-api.111312.xyz/notifications';
    let ctxRef = null;
    let lastNotifications = [];
    let inflight = null;

    window.AppPlugins.register('notifications', {
        init: function (ctx) {
            ctxRef = ctx;
            return {
                fetch: fetchNotifications,
                getLast: function () { return lastNotifications; },
                renderHome: renderHomeNotifications
            };
        },
        onActivate: function (ctx) {
            if (ctx.state.isStale('tab-notifications')) fetchNotifications();
        }
    });

    function showNotificationStatus(message, type = 'info') {
        const statusEl = document.getElementById('notifications-status-message');
        if (!statusEl) return;
        statusEl.innerHTML = '';
        const div = document.createElement('div');
        div.className = `status-msg ${type}`;
        div.textContent = message;
        statusEl.appendChild(div);
        if (type === 'success') { setTimeout(function () { statusEl.innerHTML = ''; }, 5000); }
    }

    function fetchNotifications() {
        if (inflight) return inflight;
        inflight = doFetchNotifications().finally(function () { inflight = null; });
        return inflight;
    }

    async function doFetchNotifications() {
        const listEl = document.getElementById('notifications-list');
        if (!listEl) return;
        const core = ctxRef.core;
        listEl.innerHTML = `<div class="loading-state"><div class="loading-spinner"></div><div>正在刷新...</div></div>`;
        try {
            // P1-7: 超时 + 指数退避重试
            const response = await core.fetchWithRetry(NOTIFICATIONS_API, {}, { timeout: 15000, retries: 3 });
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
                ctxRef.state.touch('tab-notifications');
            } else {
                const empty = document.createElement('div');
                empty.className = 'empty-state';
                const p = document.createElement('p');
                p.textContent = '暂无通知或短信';
                empty.appendChild(p);
                listEl.appendChild(empty);
                ctxRef.state.touch('tab-notifications');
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

    function renderHomeNotifications(list, isError) {
        const box = document.getElementById('home-notifications');
        if (!box) return;
        const el = ctxRef.ui.el;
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
        const listBox = el('div', 'ws-notify-list');
        recent.forEach(item => {
            const row = el('div', 'ws-notify-item');
            const text = String((item && item.content) || '').trim() || '（空通知）';
            row.appendChild(el('span', 'ws-notify-content', text));
            const ts = item && item.timestamp ? new Date(item.timestamp) : null;
            if (ts && !isNaN(ts.getTime())) {
                row.appendChild(el('time', 'ws-notify-time', ts.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })));
            }
            listBox.appendChild(row);
        });
        box.appendChild(listBox);
    }
})();
