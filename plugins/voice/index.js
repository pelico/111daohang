/* plugins/voice/index.js — 精灵语音（P4-1：iframe 模块）
 * 页面本体在 tmjlchat.html（同源 iframe），由外壳 ctx.frame.ensure() 懒加载。
 */
(function () {
    'use strict';

    window.AppPlugins.register('voice', {
        init: function (ctx) {
            ctx.frame.declare('voice');
        },
        onActivate: function (ctx) {
            ctx.frame.ensure('voice');
        },
        onMessage: function (msg, sourceFrame, ctx) {
            // 预留：精灵语音子页 → 外壳 的自定义消息（app:notify / app:badge 等）在此处理
        }
    });
})();
