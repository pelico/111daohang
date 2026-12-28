/* plugins/chat/index.js — 聊天室（P4-1：iframe 模块）
 * 页面本体在 yychat-chat/index.html（同源 iframe），由外壳 ctx.frame.ensure() 懒加载；
 * 本文件只声明插件生命周期，后续子页协议（theme/notify/badge）在 onMessage 里扩展。
 */
(function () {
    'use strict';

    window.AppPlugins.register('chat', {
        init: function (ctx) {
            ctx.frame.declare('chat');
        },
        onActivate: function (ctx) {
            ctx.frame.ensure('chat');
        },
        onMessage: function (msg, sourceFrame, ctx) {
            // 预留：聊天室子页 → 外壳 的自定义消息（app:notify / app:badge 等）在此处理
        }
    });
})();
