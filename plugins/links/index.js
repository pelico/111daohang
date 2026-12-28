/* plugins/links/index.js — 常用网站（P4-1 自 script.js 迁出）
 * 链接本身是 index.html 里的静态 DOM；本插件负责：
 *   - 站点计数（#site-count）与页脚年份（#footer-year）
 *   - 工作台「快捷链接」卡片（#home-quick-links）：复用 #tab-links 前 8 个 .nav-link，避免再维护一份链接表
 */
(function () {
    'use strict';

    window.AppPlugins.register('links', {
        init: function (ctx) {
            countSites();
            renderQuickLinks(ctx);
        }
    });

    function countSites() {
        const sites = document.querySelectorAll('.nav-link');
        const siteCountEl = document.getElementById('site-count');
        if (siteCountEl) siteCountEl.textContent = sites.length;
        const yearEl = document.getElementById('footer-year');
        if (yearEl) yearEl.textContent = String(new Date().getFullYear());
    }

    function renderQuickLinks(ctx) {
        const box = document.getElementById('home-quick-links');
        if (!box) return;
        const el = ctx.ui.el;
        const iconEl = ctx.ui.iconEl;
        box.innerHTML = '';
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
})();
