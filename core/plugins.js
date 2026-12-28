/* core/plugins.js — 插件注册表（P4-1）
 * 插件目录 plugins/<id>/index.js 在脚本加载时调用 AppPlugins.register(id, def)；
 * 外壳（script.js）在 DOMContentLoaded 后创建 ctx 并依次调用 def.init(ctx)。
 * def.init(ctx) 的返回值作为该插件的对外能力对象，挂到 ctx.plugins[id]（可选）。
 *
 * def 可选钩子：
 *   init(ctx)                        一次性初始化；返回值 = ctx.plugins[id]
 *   onActivate(ctx)                  路由切到本插件时触发（由插件自己判断缓存是否过期）
 *   onMessage(msg, sourceFrame, ctx) 同源 iframe 子页 postMessage（layout=frame 的模块）
 *
 * 新增一个插件 = 在 plugins/manifest.js 加一行 + 建 plugins/<id>/index.js（+ 需要时加视图容器），外壳零改动。
 */
(function (root) {
    'use strict';

    const defs = Object.create(null);

    function register(id, def) {
        if (typeof id !== 'string' || !id || !def || typeof def !== 'object') return false;
        if (defs[id]) {
            try { console.warn('[AppPlugins] 重复注册插件: ' + id); } catch (e) {}
        }
        defs[id] = def;
        return true;
    }
    function get(id) { return defs[id] || null; }
    function ids() { return Object.keys(defs); }

    const api = { register, get, ids };
    root.AppPlugins = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
