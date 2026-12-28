/* plugins/home/index.js — 工作台（P4-1 自 script.js 迁出）
 * 仅负责问候语（#home-greeting）与摘要调度：快捷链接在 links 插件，天气/通知摘要由对应插件渲染。
 */
(function () {
    'use strict';

    let ctxRef = null;

    window.AppPlugins.register('home', {
        init: function (ctx) { ctxRef = ctx; },
        onActivate: function () {
            updateHomeGreeting();
            loadHomeSummaries();
        }
    });

    function updateHomeGreeting() {
        const node = document.getElementById('home-greeting');
        if (!node) return;
        const h = new Date().getHours();
        const word = h < 6 ? '夜深了' : h < 12 ? '上午好' : h < 14 ? '中午好' : h < 18 ? '下午好' : '晚上好';
        node.textContent = `${word}，欢迎回到你的导航中心`;
    }

    function loadHomeSummaries() {
        if (!ctxRef) return;
        // 通知：复用 notifications 插件的拉取（成功后回填摘要并写 tabLastLoaded，打开模块时不必再请求）
        const notif = ctxRef.plugins.notifications;
        if (notif && notif.fetch && notif.getLast && notif.renderHome) {
            if (ctxRef.state.isStale('tab-notifications')) notif.fetch();
            else notif.renderHome(notif.getLast());
        }
        // 天气摘要：轻量请求，缓存 10 分钟（refreshHome 内部判断缓存是否过期）
        const weather = ctxRef.plugins.weather;
        if (weather && weather.refreshHome) weather.refreshHome();
    }
})();
