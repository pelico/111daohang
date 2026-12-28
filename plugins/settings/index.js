/* plugins/settings/index.js — 设置中心（P4-2）
 * 按 plugins/manifest.js 中 id='settings' 的 settingsSchema 自动渲染设置弹窗（#settings-modal-content）：
 *   settingsSchema 字段：key / label / type('url' | 'password' | 'text' | 'devices')
 *                        domId?（保留既有 DOM id）/ placeholder? / hint? / actionLabel? / buttonId?
 * 业务插件不改弹窗 DOM，只在 #settings-modal-content 上监听冒泡事件：
 *   settings:open                                 → 弹窗已显示并渲染完成（回填输入框 / 拉取列表）
 *   settings:submit { key, value, input, form }   → 某字段表单提交（按 key 处理自己的业务）
 * 开关由外壳路由（#/settings）驱动：ctx.route.navigateTo('settings') / ctx.route.closeSettings()。
 * 对外能力（ctx.plugins.settings）：open / close / isOpen / render。
 */
(function () {
    'use strict';

    window.AppPlugins.register('settings', {
        init: function (ctx) { return initSettings(ctx); }
    });

    function fieldId(key) {
        return 'setting-' + String(key || '').replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase();
    }

    function initSettings(ctx) {
        const overlay = document.getElementById('settings-modal-overlay');
        const content = document.getElementById('settings-modal-content');
        const closeButton = document.getElementById('settings-close-button');
        const def = (Array.isArray(window.APP_PLUGINS) ? window.APP_PLUGINS : []).find(p => p && p.id === 'settings');
        const schema = (def && Array.isArray(def.settingsSchema)) ? def.settingsSchema : [];
        let isOpen = false;
        let lastFocus = null;

        function buildField(item) {
            const block = document.createElement('div');
            block.className = 'settings-field';
            block.dataset.settingKey = item.key;
            block.dataset.settingType = item.type || 'text';

            if (item.label) {
                const h = document.createElement('h3');
                h.textContent = item.label;
                if (item.domId || item.key) h.id = (item.domId || fieldId(item.key)) + '-label';
                block.appendChild(h);
            }
            if (item.hint) {
                const p = document.createElement('p');
                p.className = 'settings-hint';
                p.textContent = item.hint;
                block.appendChild(p);
            }

            // 列表型字段（非表单）：只渲染容器，内容由所属业务插件填充
            if (item.type === 'devices') {
                const list = document.createElement('div');
                list.className = 'nas-url-list';
                list.id = item.domId || fieldId(item.key);
                block.appendChild(list);
                return block;
            }

            const form = document.createElement('form');
            form.className = 'add-nas-form';
            form.dataset.settingForm = item.key;

            const input = document.createElement('input');
            input.id = item.domId || fieldId(item.key);
            input.dataset.settingInput = item.key;
            input.type = item.type === 'password' ? 'password' : (item.type === 'url' ? 'url' : 'text');
            if (item.placeholder) input.placeholder = item.placeholder;
            if (item.type === 'url') input.required = true;
            if (item.type === 'password') input.autocomplete = 'off';
            if (item.label) input.setAttribute('aria-label', item.label);

            const btn = document.createElement('button');
            btn.type = 'submit';
            btn.dataset.settingSubmit = item.key;
            if (item.buttonId) btn.id = item.buttonId;
            btn.textContent = item.actionLabel || '保存';

            form.appendChild(input);
            form.appendChild(btn);
            block.appendChild(form);
            return block;
        }

        function render() {
            if (!content) return;
            content.innerHTML = '';
            if (!schema.length) {
                const p = document.createElement('p');
                p.className = 'settings-empty';
                p.textContent = '暂无可配置项';
                content.appendChild(p);
                return;
            }
            schema.forEach(item => {
                if (!item || !item.key) return;
                content.appendChild(buildField(item));
            });
        }

        function open() {
            if (!overlay || isOpen) return;
            lastFocus = document.activeElement;
            render(); // 每次打开按最新 schema 重建字段；值回填由各插件的 settings:open 处理器完成
            overlay.style.display = 'flex';
            isOpen = true;
            if (content) {
                try { content.dispatchEvent(new CustomEvent('settings:open', { bubbles: true })); } catch (e) {}
            }
            try { if (closeButton) closeButton.focus(); } catch (e) {}
        }

        function close() {
            if (!overlay || !isOpen) return;
            overlay.style.display = 'none';
            isOpen = false;
            if (content) {
                try { content.dispatchEvent(new CustomEvent('settings:close', { bubbles: true })); } catch (e) {}
            }
            try { if (lastFocus && typeof lastFocus.focus === 'function') lastFocus.focus(); } catch (e) {}
            lastFocus = null;
        }

        if (content) {
            content.addEventListener('submit', function (e) {
                const form = e.target && e.target.closest ? e.target.closest('form[data-setting-form]') : null;
                if (!form) return;
                e.preventDefault();
                const input = form.querySelector('[data-setting-input]');
                content.dispatchEvent(new CustomEvent('settings:submit', {
                    bubbles: true,
                    detail: {
                        key: form.dataset.settingForm,
                        value: input ? input.value : '',
                        input: input,
                        form: form
                    }
                }));
            });
        }
        if (closeButton) closeButton.addEventListener('click', function () { ctx.route.closeSettings(); });
        if (overlay) overlay.addEventListener('click', function (e) { if (e.target === overlay) ctx.route.closeSettings(); });

        render();
        return {
            open: open,
            close: close,
            isOpen: function () { return isOpen; },
            render: render
        };
    }
})();
