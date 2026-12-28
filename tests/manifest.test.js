import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import '../core/route.js';
import '../plugins/manifest.js';

const { AppRoute } = globalThis;
const PLUGINS = globalThis.APP_PLUGINS;
const GROUPS = globalThis.APP_GROUPS;
const MOBILE_NAV = globalThis.APP_MOBILE_NAV;
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

const ids = PLUGINS.map(p => p.id);

test('route: parseHash 解析路径与查询', () => {
	assert.equal(AppRoute.parseHash('#/home'), 'home');
	assert.equal(AppRoute.parseHash('#/links?x=1'), 'links');
	assert.equal(AppRoute.parseHash('  #/monitor/  '), 'monitor');
	assert.equal(AppRoute.parseHash(''), '');
	assert.equal(AppRoute.parseHash(null), '');
});

test('route: resolveRoute 命中 / 兜底', () => {
	assert.equal(AppRoute.resolveRoute('#/links', PLUGINS, 'home'), 'links');
	assert.equal(AppRoute.resolveRoute('#/settings', PLUGINS, 'home'), 'settings');
	assert.equal(AppRoute.resolveRoute('', PLUGINS, 'home'), 'home');
	assert.equal(AppRoute.resolveRoute('#/not-exist', PLUGINS, 'home'), 'home');
	assert.equal(AppRoute.resolveRoute('#/home', PLUGINS, 'links'), 'home');
	assert.equal(AppRoute.resolveRoute('#/home', [], 'links'), 'links');
});

test('manifest: 字段齐全、id 与路由唯一', () => {
	assert.ok(PLUGINS.length >= 8, '至少包含工作台 + 6 模块 + 设置');
	assert.equal(new Set(ids).size, ids.length, 'id 不能重复');
	const routes = PLUGINS.map(p => p.route);
	assert.equal(new Set(routes).size, routes.length, 'route 不能重复');
	const layouts = new Set(['page', 'module', 'frame', 'modal']);
	for (const p of PLUGINS) {
		assert.ok(p.id && p.title && p.icon, `${p.id} 缺少基础字段`);
		assert.ok(p.route.startsWith('#/'), `${p.id} 路由必须以 #/ 开头`);
		assert.ok(layouts.has(p.layout), `${p.id} layout 非法: ${p.layout}`);
		assert.equal(typeof p.order, 'number');
		assert.equal(typeof p.writesPerDay, 'number');
		if (p.layout === 'frame') {
			assert.ok(p.frame && p.frame.length > 0, `${p.id} layout=frame 必须提供 frame`);
		}
		if (p.layout !== 'modal') {
			assert.ok(p.entry, `${p.id} 必须提供 entry 视图容器 id`);
			assert.ok(html.includes(`id="${p.entry}"`), `index.html 缺少视图容器 #${p.entry}`);
		}
	}
});

test('manifest: 分组与移动端底栏配置自洽', () => {
	for (const p of PLUGINS.filter(x => x.nav !== false)) {
		assert.ok(GROUPS.includes(p.group), `${p.id} 的 group「${p.group}」不在 APP_GROUPS`);
	}
	assert.equal(new Set(MOBILE_NAV).size, MOBILE_NAV.length, 'MOBILE_NAV 不能重复');
	assert.equal(MOBILE_NAV.length, 5, '移动端底栏 = 4 主入口 + 更多');
	for (const id of MOBILE_NAV) {
		assert.ok(ids.includes(id), `MOBILE_NAV 引用了不存在的模块: ${id}`);
	}
	assert.ok(MOBILE_NAV.includes('more'));
	assert.ok(!PLUGINS.find(p => p.id === 'more').nav, '更多页不进侧栏');
});

test('index.html: 主结构与资源引用完整', () => {
	for (const marker of [
		'id="sidebar-nav"', 'id="sidebar-toggle"', 'id="tabs"', 'id="mobile-nav"', 'id="more-grid"',
		'id="view-home"', 'id="view-more"', 'id="home-weather"', 'id="home-notifications"', 'id="home-quick-links"',
		'id="nas-realtime-wrapper"', 'id="settings-modal-overlay"', 'id="settings-icon"',
		'href="css/core.css', 'href="css/modules.css', 'src="core/route.js', 'src="plugins/manifest.js', 'src="script.js'
	]) {
		assert.ok(html.includes(marker), `index.html 缺少: ${marker}`);
	}
	assert.ok(!/style\.css/.test(html), 'index.html 不应再引用 style.css');
	// 所有 tab-content 面板都必须带 route-view，路由才能控制显隐
	const panels = html.match(/class="tab-content[^"]*"/g) || [];
	assert.ok(panels.length >= 6, '应有 6 个模块面板');
	for (const cls of panels) assert.ok(cls.includes('route-view'), `面板缺少 route-view: ${cls}`);
});

test('manifest: 静态资源带版本号，避免 immutable 缓存陈旧', () => {
	const refs = html.match(/(?:src|href)="(?:css\/|core\/|plugins\/|script\.js)[^"]*"/g) || [];
	assert.ok(refs.length >= 5, '应引用 css/core、css/modules、core/route、plugins/manifest、script.js');
	for (const ref of refs) assert.ok(/\?v=/.test(ref), `缺少 ?v= 版本号: ${ref}`);
});

test('P4-1: 基础层与插件脚本独立成文件并被 index.html 引用', () => {
	const files = [
		'core/util.js', 'core/plugins.js',
		'plugins/links/index.js', 'plugins/notifications/index.js', 'plugins/weather/index.js',
		'plugins/monitor/index.js', 'plugins/nas/index.js', 'plugins/chat/index.js',
		'plugins/voice/index.js', 'plugins/home/index.js'
	];
	for (const f of files) {
		assert.ok(existsSync(new URL('../' + f, import.meta.url)), `缺少文件: ${f}`);
		assert.ok(html.includes(`src="${f}?v=`), `index.html 未引用: ${f}`);
	}
	// 脚本顺序：util / plugins 在功能插件之前，script.js 最后
	assert.ok(html.indexOf('core/util.js') < html.indexOf('plugins/links/index.js'));
	assert.ok(html.indexOf('core/plugins.js') < html.indexOf('plugins/links/index.js'));
	assert.ok(html.indexOf('plugins/home/index.js') < html.indexOf('src="script.js'));
});
