/* plugins/weather/index.js — 天气仪表盘（P4-1 自 script.js 迁出）
 * 负责 #tab-weather 的最新天气卡片 / 温度湿度趋势图，以及工作台「天气摘要」（缓存 10 分钟）。
 * 对外能力（ctx.plugins.weather）：fetch / refreshHome / renderHome。
 */
(function () {
    'use strict';

    const WEATHER_API = 'https://tq-api.111312.xyz';
    const HOME_WEATHER_STALE_MS = 10 * 60 * 1000;
    const sourceStyles = {
        'HefengAPI': { label: 'API', tempColor: 'rgb(255, 99, 132)', humidColor: 'rgb(255, 159, 64)' },
        'ESP8266': { label: '设备', tempColor: 'rgb(54, 162, 235)', humidColor: 'rgb(75, 192, 192)' },
        'default': { label: '其他', tempColor: 'rgb(201, 203, 207)', humidColor: 'rgb(153, 102, 255)' }
    };

    let ctxRef = null;
    let weatherInflight = null;
    let homeWeatherCache = null; // { ts, data }
    let homeWeatherInflight = null;

    window.AppPlugins.register('weather', {
        init: function (ctx) {
            ctxRef = ctx;
            return {
                fetch: fetchWeatherData,
                refreshHome: refreshHome,
                renderHome: renderHomeWeather
            };
        },
        onActivate: function (ctx) {
            if (ctx.state.isStale('tab-weather')) fetchWeatherData();
        }
    });

    // ---- 工作台天气摘要（轻量请求，不渲染图表：隐藏容器宽度为 0） ----
    function loadHomeWeather() {
        if (homeWeatherInflight) return homeWeatherInflight;
        const el = ctxRef.ui.el;
        const box = document.getElementById('home-weather');
        if (box && !homeWeatherCache) {
            box.innerHTML = '';
            box.appendChild(el('p', 'ws-placeholder', '正在加载天气…'));
        }
        homeWeatherInflight = (async function () {
            try {
                const res = await ctxRef.core.fetchWithRetry(WEATHER_API, {}, { timeout: 15000, retries: 2 });
                if (!res.ok) throw new Error('HTTP ' + res.status);
                const data = await res.json();
                homeWeatherCache = { ts: Date.now(), data };
                renderHomeWeather(data);
            } catch (e) {
                console.warn('工作台天气摘要加载失败:', e);
                if (box && !homeWeatherCache) {
                    box.innerHTML = '';
                    box.appendChild(el('p', 'ws-empty', '天气数据暂不可用'));
                }
            } finally { homeWeatherInflight = null; }
        })();
        return homeWeatherInflight;
    }
    function refreshHome() {
        const now = Date.now();
        if (!homeWeatherCache || now - homeWeatherCache.ts > HOME_WEATHER_STALE_MS) loadHomeWeather();
        else renderHomeWeather(homeWeatherCache.data);
    }
    // 天气文案 → Font Awesome 图标（仅用于工作台摘要的视觉提示）
    function weatherIcon(text) {
        const s = String(text || '');
        if (/雷/.test(s)) return 'fas fa-bolt';
        if (/雪|冰|冻/.test(s)) return 'fas fa-snowflake';
        if (/雨/.test(s)) return 'fas fa-cloud-rain';
        if (/雾|霾|沙|尘/.test(s)) return 'fas fa-smog';
        if (/阴/.test(s)) return 'fas fa-cloud';
        if (/云/.test(s)) return 'fas fa-cloud-sun';
        if (/晴/.test(s)) return 'fas fa-sun';
        return 'fas fa-cloud-sun';
    }
    function renderHomeWeather(data) {
        if (!ctxRef) return;
        const el = ctxRef.ui.el;
        const iconEl = ctxRef.ui.iconEl;
        const box = document.getElementById('home-weather');
        if (!box) return;
        const latest = (data && Array.isArray(data.latest)) ? data.latest : [];
        box.innerHTML = '';
        if (!latest.length) { box.appendChild(el('p', 'ws-empty', '暂无天气数据')); return; }
        const list = el('div', 'ws-weather-list');
        latest.slice(0, 2).forEach(c => {
            const row = el('div', 'ws-weather-row');
            const icon = el('span', 'ws-weather-icon');
            icon.appendChild(iconEl(weatherIcon(c.weather_text)));
            row.appendChild(icon);

            const info = el('div', 'ws-weather-info');
            const line = el('div', 'ws-weather-line');
            line.appendChild(el('span', 'ws-weather-city', c.city_name || ''));
            line.appendChild(el('span', 'ws-weather-text', c.weather_text || ''));
            line.appendChild(el('strong', 'ws-weather-temp', c.temperature != null ? `${c.temperature}°C` : '--'));
            info.appendChild(line);

            const sub = [];
            if (c.feels_like != null) sub.push(`体感 ${c.feels_like}°C`);
            if (c.humidity != null) sub.push(`湿度 ${c.humidity}%`);
            if (sub.length) info.appendChild(el('div', 'ws-weather-sub', sub.join(' · ')));

            if (c.humidity != null && !isNaN(Number(c.humidity))) {
                const humid = el('div', 'ws-humid');
                humid.appendChild(el('span', '', '湿度'));
                const bar = el('span', 'ws-humid-bar');
                const fill = el('span');
                fill.style.width = Math.max(0, Math.min(100, Number(c.humidity))) + '%';
                bar.appendChild(fill);
                humid.appendChild(bar);
                info.appendChild(humid);
            }

            row.appendChild(info);
            list.appendChild(row);
        });
        box.appendChild(list);

        const times = latest
            .map(c => (c && c.observation_time ? new Date(c.observation_time).getTime() : 0))
            .filter(t => t > 0);
        if (times.length) {
            const t = new Date(Math.max.apply(null, times));
            if (!isNaN(t.getTime())) {
                box.appendChild(el('div', 'ws-weather-foot', '更新于 ' + t.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })));
            }
        }
    }

    // ---- 天气模块（#tab-weather） ----
    function fetchWeatherData() {
        if (weatherInflight) return weatherInflight;
        weatherInflight = doFetchWeatherData().finally(function () { weatherInflight = null; });
        return weatherInflight;
    }
    async function doFetchWeatherData() {
        const loadingMessage = document.getElementById('weather-loading-message');
        const cardsContainer = document.getElementById('latest-weather-cards');
        const chartsContainer = document.getElementById('weather-charts-container');
        try {
            // P1-7: 超时 + 指数退避重试
            const response = await ctxRef.core.fetchWithRetry(WEATHER_API, {}, { timeout: 15000, retries: 3 });
            if (!response.ok) throw new Error(`无法从 Worker 获取数据，状态码: ${response.status}`);
            const data = await response.json();
            if (loadingMessage) loadingMessage.style.display = 'none';
            if (cardsContainer) cardsContainer.style.display = 'flex';
            if (chartsContainer) chartsContainer.style.display = 'flex';
            // P3: 同一份数据同步给工作台「天气摘要」，避免首页再请求一次
            homeWeatherCache = { ts: Date.now(), data };
            renderHomeWeather(data);
            displayLatestWeather(data.latest);
            displayTrendCharts(data.history);
            ctxRef.state.touch('tab-weather');
        } catch (error) {
            console.error('加载天气数据时发生错误:', error);
            if (loadingMessage) {
                loadingMessage.innerHTML = '';
                const err = document.createElement('div');
                err.className = 'error-state';
                const h2 = document.createElement('h2');
                h2.textContent = '加载天气数据失败';
                const p = document.createElement('p');
                p.textContent = error.message;
                err.appendChild(h2); err.appendChild(p);
                loadingMessage.appendChild(err);
            }
        }
    }
    function displayLatestWeather(latestData) {
        const container = document.getElementById('latest-weather-cards');
        if (!container) return;
        container.innerHTML = '';
        if (!latestData || latestData.length === 0) {
            const p = document.createElement('p');
            p.textContent = '暂无最新的天气数据。';
            container.appendChild(p);
            return;
        }
        const frag = document.createDocumentFragment();
        for (const cityData of latestData) {
            const card = document.createElement('div');
            card.className = 'weather-card';
            const h2 = document.createElement('h2');
            h2.textContent = cityData.city_name || '';
            const pWeather = document.createElement('p');
            pWeather.className = 'weather-text';
            pWeather.textContent = cityData.weather_text || '';
            const pTemp = document.createElement('p');
            const s1 = document.createElement('strong');
            s1.textContent = '温度:';
            pTemp.appendChild(s1);
            pTemp.appendChild(document.createTextNode(` ${cityData.temperature}°C (体感 ${cityData.feels_like}°C)`));
            const pHumid = document.createElement('p');
            const s2 = document.createElement('strong');
            s2.textContent = '相对湿度:';
            pHumid.appendChild(s2);
            pHumid.appendChild(document.createTextNode(` ${cityData.humidity}%`));
            const pTime = document.createElement('p');
            pTime.className = 'timestamp';
            pTime.textContent = `更新于: ${new Date(cityData.observation_time).toLocaleString()}`;
            card.appendChild(h2);
            card.appendChild(pWeather);
            card.appendChild(pTemp);
            card.appendChild(pHumid);
            card.appendChild(pTime);
            frag.appendChild(card);
        }
        container.appendChild(frag);
    }
    // 按小时桶对齐两个数据源（预报/实测），返回公共时刻点 {t(ms), a, b}
    function alignByHour(pointsA, pointsB) {
        const agg = pts => {
            const m = {};
            for (const p of pts) {
                const t = Math.floor(new Date(p.observation_time).getTime() / 3600000);
                if (!m[t]) m[t] = [];
                m[t].push(Number(p.temperature));
            }
            const out = {};
            for (const t in m) out[t] = m[t].reduce((s, v) => s + v, 0) / m[t].length;
            return out;
        };
        const ma = agg(pointsA), mb = agg(pointsB);
        return Object.keys(ma).filter(k => mb[k] != null).sort((a, b) => a - b)
            .map(k => ({ t: Number(k) * 3600000, a: ma[k], b: mb[k] }));
    }
    // ④ tooltip 标题：统一显示"月-日 时:分"
    function tooltipTitle(items) {
        const t = items && items[0] && items[0].parsed && items[0].parsed.x;
        if (!t) return '';
        const d = new Date(t);
        const p = n => String(n).padStart(2, '0');
        return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    }
    function displayTrendCharts(historyData) {
        const container = document.getElementById('weather-charts-container');
        if (!container) return;
        const core = ctxRef.core;
        const isMobile = core.isMobile;
        // P0-1: 每次重建前销毁所有天气图表
        core.destroyChartsWithPrefix('weather-');
        container.innerHTML = '';
        if (!historyData || historyData.length === 0) return;
        const cities = {};
        for (const record of historyData) { if (!cities[record.city_name]) cities[record.city_name] = []; cities[record.city_name].push(record); }
        for (const cityName in cities) {
            const records = cities[cityName];
            const bySource = {};
            for (const r of records) { if (!bySource[r.source]) bySource[r.source] = []; bySource[r.source].push(r); }
            const sourceNames = Object.keys(bySource);

            // ④ 动态标题：按数据实际跨度；点密度低时显示数据点
            const tsList = records.map(r => new Date(r.observation_time).getTime());
            const spanH = (Math.max(...tsList) - Math.min(...tsList)) / 3600000;
            const spanLabel = spanH <= 26 ? '近24小时' : (spanH <= 80 ? '近3天' : '近7天');
            const sparse = records.length < 60;
            // ④ X 轴刻度按跨度自适应：24h 每 2h，3 天每 6h，7 天按天，避免刻度拥挤
            const xScale = {
                type: 'time',
                time: {
                    unit: spanH <= 26 ? 'hour' : (spanH <= 80 ? 'hour' : 'day'),
                    stepSize: spanH <= 26 ? 2 : (spanH <= 80 ? 6 : 1),
                    tooltipFormat: 'MM-dd HH:mm',
                    displayFormats: { hour: 'HH:mm', day: 'MM-dd' },
                },
                title: { display: false },
                ticks: { font: { size: 10 } },
            };

            // ② 偏差：预报(HefengAPI) - 实测(ESP8266)，按小时桶对齐
            const fore = bySource['HefengAPI'] || [];
            const actual = bySource['ESP8266'] || [];
            let latestDiff = null, avgDiff = null;
            if (fore.length && actual.length) {
                const aligned = alignByHour(fore, actual);
                if (aligned.length) {
                    latestDiff = +(aligned[aligned.length - 1].a - aligned[aligned.length - 1].b).toFixed(1);
                    avgDiff = +(aligned.reduce((s, p) => s + (p.a - p.b), 0) / aligned.length).toFixed(1);
                }
            }
            // ④ 单数据源提示 + 均差/最新偏差摘要
            const srcHint = !(fore.length && actual.length) ? (fore.length ? ' · 仅API数据' : (actual.length ? ' · 仅设备数据' : '')) : '';
            const signed = v => (v > 0 ? `+${v.toFixed(1)}` : `${v.toFixed(1)}`);
            const diffText = (latestDiff != null || avgDiff != null)
                ? ` · 均差 ${avgDiff == null ? '—' : signed(avgDiff)}°C · 最新 ${latestDiff == null ? '—' : signed(latestDiff)}°C`
                : '';

            // ---------- 主图：温度(实线) + 湿度(虚线) 合并对比 ----------
            const mainBox = document.createElement('div');
            mainBox.className = 'weather-chart-container';
            const mainCanvas = document.createElement('canvas');
            mainBox.appendChild(mainCanvas);
            container.appendChild(mainBox);

            const datasets = [];
            for (const s of sourceNames) {
                const st = sourceStyles[s] || sourceStyles.default;
                const sd = bySource[s];
                const isFore = s === 'HefengAPI';
                const isAct = s === 'ESP8266';
                // 温度：实线，按数据源颜色区分（预报红/实测蓝）
                datasets.push({
                    label: isFore ? '预报温度' : (isAct ? '实测温度' : `温度 - ${st.label}`),
                    data: sd.map(d => ({ x: new Date(d.observation_time), y: d.temperature })),
                    borderColor: st.tempColor,
                    borderWidth: isAct ? 2 : 1.5,
                    tension: 0.3,
                    pointRadius: sparse ? 2 : 0,
                    pointHoverRadius: 3,
                    fill: false,
                    yAxisID: 'y',
                });
                // 湿度：虚线，按数据源颜色区分（预报橙/实测绿）
                datasets.push({
                    label: isFore ? '预报湿度' : (isAct ? '实测湿度' : `湿度 - ${st.label}`),
                    data: sd.map(d => ({ x: new Date(d.observation_time), y: d.humidity })),
                    borderColor: st.humidColor,
                    borderDash: [5, 4],
                    borderWidth: 1.4,
                    tension: 0.3,
                    pointRadius: sparse ? 2 : 0,
                    fill: false,
                    yAxisID: 'y1',
                });
            }
            // ④ 偏差可视化：实测温度向预报温度区间填充——实测高于预报(预报偏冷)蓝、低于预报(预报偏暖)红
            const foreIdx = datasets.findIndex(ds => ds.label === '预报温度');
            const actIdx = datasets.findIndex(ds => ds.label === '实测温度');
            if (foreIdx >= 0 && actIdx >= 0) {
                datasets[actIdx].fill = { target: foreIdx, above: 'rgba(54,162,235,0.18)', below: 'rgba(255,99,132,0.18)' };
            }
            const mainC = new Chart(mainCanvas, {
                type: 'line',
                data: { datasets },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    interaction: { mode: 'x', intersect: false },
                    plugins: {
                        title: { display: true, text: `${cityName} - 温度·湿度对比 · ${spanLabel}${srcHint}${diffText}`, font: { size: isMobile ? 13 : 15 } },
                        legend: { display: !isMobile, position: 'bottom', labels: { font: { size: 10 }, boxWidth: 10, boxHeight: 10 } },
                        tooltip: {
                            enabled: !isMobile,
                            mode: 'x',
                            intersect: false,
                            callbacks: {
                                title: tooltipTitle,
                                label: ctx => {
                                    const v = ctx.parsed.y;
                                    if (v == null) return '';
                                    return ctx.dataset.yAxisID === 'y1'
                                        ? ` ${ctx.dataset.label}: ${v.toFixed(0)}%`
                                        : ` ${ctx.dataset.label}: ${v.toFixed(1)}°C`;
                                },
                            },
                        },
                    },
                    scales: {
                        x: xScale,
                        y: { display: true, position: 'left', title: { display: !isMobile, text: '温度 (°C)' }, ticks: { font: { size: 10 } } },
                        y1: { display: true, position: 'right', title: { display: !isMobile, text: '湿度 (%)' }, suggestedMin: 0, suggestedMax: 100, grid: { drawOnChartArea: false }, ticks: { font: { size: 10 } } },
                    },
                },
            });
            core.registerChart(`weather-${cityName}-mix`, mainC);
        }
    }
})();
