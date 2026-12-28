/* plugins/manifest.js — 模块注册表（P3-7，P4 插件化基础）
 * 外壳（侧栏 / 顶部标签 / 移动底栏 / hash 路由）只读取本表，不再硬编码模块清单。
 * 新增一个站内模块 = 在下面加一行 + 提供一个视图容器（entry 对应的 DOM id）。
 *
 * 字段：
 *   id              唯一标识，同时是路由参数（#/<id>）
 *   title           导航与页面标题
 *   icon            Font Awesome 类名（站点已加载 FA 6.4）
 *   group           侧栏分组（见 APP_GROUPS；空串表示不进侧栏）
 *   order           排序权重，越小越靠前
 *   route           hash 路由（#/xxx）
 *   layout          'page'（外壳整页：工作台/更多）| 'module'（站内模块视图）| 'frame'（iframe 模块）| 'modal'（弹层，如设置）
 *   entry           视图容器 DOM id（layout=modal 时为空）
 *   frame           iframe 地址（layout=frame 时必填，可带 ?v= 版本号）
 *   css             模块可选样式（预留；P3-6 起模块样式统一在 css/modules.css）
 *   settingsSchema  设置项声明（预留；P4-2 设置中心按此渲染）
 *   writesPerDay    该模块预计产生的后端写入量/天（写入预算核对用；0=前端不写库）
 *   nav             是否进入侧栏与标签栏（默认 true）
 *   mobileNav       移动端底部导航（由 APP_MOBILE_NAV 显式列 4 主入口 + 更多）
 */
(function (root) {
    'use strict';

    const PLUGINS = [
        {
            id: 'home', title: '工作台', icon: 'fas fa-gauge-high', group: '工作台', order: 0,
            route: '#/home', layout: 'page', entry: 'view-home', nav: true, writesPerDay: 0
        },
        {
            id: 'links', title: '常用网站', icon: 'fas fa-star', group: '服务', order: 10,
            route: '#/links', layout: 'module', entry: 'tab-links', nav: true, writesPerDay: 0
        },
        {
            id: 'monitor', title: '服务监控', icon: 'fas fa-heartbeat', group: '服务', order: 20,
            route: '#/monitor', layout: 'module', entry: 'tab-monitoring', nav: true, writesPerDay: 0
        },
        {
            id: 'notifications', title: '我的通知', icon: 'fas fa-bell', group: '消息', order: 30,
            route: '#/notifications', layout: 'module', entry: 'tab-notifications', nav: true, writesPerDay: 0
        },
        {
            id: 'chat', title: '聊天室', icon: 'fas fa-comments', group: '消息', order: 40,
            route: '#/chat', layout: 'frame', entry: 'tab-chat', frame: 'yychat-chat/index.html?v=20261228p3d', nav: true, writesPerDay: 0
        },
        {
            id: 'voice', title: '精灵语音', icon: 'fas fa-microphone', group: '消息', order: 50,
            route: '#/voice', layout: 'frame', entry: 'tab-voice', frame: 'tmjlchat.html?v=20261228p3d', nav: true, writesPerDay: 0
        },
        {
            id: 'weather', title: '天气仪表盘', icon: 'fas fa-cloud-sun', group: '工具', order: 60,
            route: '#/weather', layout: 'module', entry: 'tab-weather', nav: true, writesPerDay: 0
        },
        {
            id: 'settings', title: '设置', icon: 'fas fa-cog', group: '设置', order: 90,
            route: '#/settings', layout: 'modal', entry: '', nav: true, writesPerDay: 0,
            settingsSchema: [
                { key: 'nas.url', label: 'Node Exporter metrics 地址', type: 'url' },
                { key: 'api.token', label: '接口访问令牌（SITE_API_TOKEN）', type: 'password' }
            ]
        },
        {
            id: 'more', title: '更多', icon: 'fas fa-ellipsis', group: '', order: 999,
            route: '#/more', layout: 'page', entry: 'view-more', nav: false, writesPerDay: 0
        }
    ];

    // 侧栏分组顺序（未列出的分组按出现顺序追加到末尾）
    const GROUPS = ['工作台', '服务', '消息', '工具', '设置'];
    // 移动端底部导航：4 个主入口 + 更多
    const MOBILE_NAV = ['home', 'links', 'monitor', 'notifications', 'more'];

    root.APP_PLUGINS = PLUGINS;
    root.APP_GROUPS = GROUPS;
    root.APP_MOBILE_NAV = MOBILE_NAV;
})(typeof window !== 'undefined' ? window : globalThis);
