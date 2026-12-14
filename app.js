// ==========================================
// SOLAR FORECAST — CLEAN CLIENT APPLICATION
// ==========================================

const API_BASE = window.SOLAR_API_BASE || '';
const TOKEN_KEY = 'solar_auth_token';

const byId = id => document.getElementById(id);
const setText = (id, val) => {
    const el = byId(id);
    if (el) el.textContent = val;
};
const fmt = (n, d = 2) => Number(n).toFixed(d);

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, ch => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[ch]);
}

let currentUser = null;
let currentView = 'dashboard';
let forecastBundles = {}; // date -> { date, hourly, daily }
let selectedDayOffset = 0; // 0=Today, 1=Tomorrow, 2=Day+2, 3=Day+3
let latestPrediction = null;
let yieldChartInstance = null;

const WEATHER_VARIABLES = [
    'temperature_2m', 'relative_humidity_2m', 'cloud_cover',
    'shortwave_radiation', 'direct_normal_irradiance', 'diffuse_radiation',
    'global_tilted_irradiance', 'wind_speed_10m', 'precipitation'
];

// ------------------------------------------
// 1. DATE & WEATHER HELPERS
// ------------------------------------------
function dateInPakistan(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(date);
    const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
    return `${map.year}-${map.month}-${map.day}`;
}

function addDays(dateStr, days) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + days));
    return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function todayPK() {
    return dateInPakistan();
}

function weatherDescription(code) {
    if (code === 0) return 'Clear sky';
    if ([1, 2].includes(code)) return 'Partly cloudy';
    if (code === 3) return 'Overcast';
    if (code >= 45 && code <= 48) return 'Fog';
    if (code >= 51 && code <= 67) return 'Rain';
    if (code >= 95) return 'Thunderstorm';
    return 'Cloudy';
}

function splitWeatherRange(payload, startDate, numDays) {
    const bundles = {};
    for (let i = 0; i < numDays; i++) {
        const date = addDays(startDate, i);
        const from = i * 24;
        const to = from + 24;
        const hourly = {};
        for (const [k, vals] of Object.entries(payload.hourly)) {
            hourly[k] = vals.slice(from, to);
        }
        const daily = {};
        for (const [k, vals] of Object.entries(payload.daily)) {
            daily[k] = [vals[i]];
        }
        if (hourly.time && hourly.time.length === 24) {
            bundles[date] = { date, hourly, daily };
        }
    }
    return bundles;
}

async function fetchWeatherRange(startDate, endDate) {
    const params = new URLSearchParams({
        latitude: 29.3956,
        longitude: 71.6836,
        hourly: WEATHER_VARIABLES.join(','),
        daily: 'temperature_2m_max,precipitation_sum,weather_code',
        timezone: 'Asia/Karachi',
        tilt: 30,
        azimuth: 0,
        start_date: startDate,
        end_date: endDate
    });
    const res = await fetch(`https://api.open-meteo.com/v1/forecast?${params}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new Error(data.reason || 'Weather forecast unavailable.');
    const diffDays = Math.round((new Date(endDate) - new Date(startDate)) / 86400000) + 1;
    return splitWeatherRange(data, startDate, diffDays);
}

async function ensureForecastBundles() {
    const today = todayPK();
    const end = addDays(today, 3);
    if (forecastBundles[today] && forecastBundles[end]) return forecastBundles;
    const loaded = await fetchWeatherRange(today, end);
    forecastBundles = { ...forecastBundles, ...loaded };
    return forecastBundles;
}

// ------------------------------------------
// 2. API & AUTH HELPERS
// ------------------------------------------
function authHeaders() {
    const token = localStorage.getItem(TOKEN_KEY);
    return token ? { Authorization: `Bearer ${token}` } : {};
}

async function apiPredict(date, capacity, inverter) {
    let bundle = forecastBundles[date];
    if (!bundle) {
        const loaded = await fetchWeatherRange(date, date);
        forecastBundles = { ...forecastBundles, ...loaded };
        bundle = forecastBundles[date];
    }
    if (!bundle) throw new Error(`Weather data unavailable for ${date}.`);

    const res = await fetch(`${API_BASE}/api/predict`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            capacity_kwp: capacity,
            inverter_kw: inverter,
            date: bundle.date,
            hourly: bundle.hourly,
            daily: bundle.daily
        })
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(payload.detail || `Prediction error (${res.status})`);
    return payload;
}

function analyzeHourly(hourly, capacityKwp) {
    const valid = hourly.map(r => ({
        time: r.time,
        energy: Math.max(0, Number(r.predicted_energy_kwh) || 0),
        irradiance: Math.max(0, Number(r.irradiance_w_m2) || 0),
        cloud: Number(r.cloud_cover_pct)
    }));

    const peak = valid.reduce((b, r) => (r.energy > b.energy ? r : b), valid[0]);
    const peakHour = peak.energy > 0 ? peak.time.slice(11, 16) : '--';

    let bestStart = 0;
    let bestTotal = -1;
    for (let i = 0; i <= valid.length - 3; i++) {
        const sum = valid.slice(i, i + 3).reduce((s, r) => s + r.energy, 0);
        if (sum > bestTotal) {
            bestTotal = sum;
            bestStart = i;
        }
    }
    const winStart = valid[bestStart].time.slice(11, 16);
    const lastH = Number(valid[bestStart + 2].time.slice(11, 13));
    const winEnd = `${String((lastH + 1) % 24).padStart(2, '0')}:00`;
    const peakWindow = `${winStart}–${winEnd}`;

    const daylight = valid.filter(r => r.irradiance >= 50);
    const avgCloud = daylight.length
        ? daylight.reduce((s, r) => s + (Number.isFinite(r.cloud) ? r.cloud : 0), 0) / daylight.length
        : 0;
    const totalKwh = valid.reduce((s, r) => s + r.energy, 0);
    const expectedClearSky = capacityKwp * 4.55;
    const reductionPct = expectedClearSky > 0
        ? Math.max(0, ((expectedClearSky - totalKwh) / expectedClearSky) * 100)
        : 0;

    return { peak, peakHour, peakWindow, bestTotal, avgCloud, totalKwh, reductionPct, bestStart };
}

// ------------------------------------------
// 3. SMART ALERTS (DROP + PEAK APPLIANCES)
// ------------------------------------------
async function evaluateAlerts(capacity, inverter, alertsEnabled = true) {
    const container = byId('alertsSection');
    if (!container) return;
    if (!alertsEnabled) {
        container.classList.add('hidden');
        container.replaceChildren();
        return;
    }

    const today = todayPK();
    const tomorrow = addDays(today, 1);

    try {
        const [todayPred, tomorrowPred] = await Promise.all([
            apiPredict(today, capacity, inverter),
            apiPredict(tomorrow, capacity, inverter)
        ]);

        const alerts = [];
        const todayStats = analyzeHourly(todayPred.hourly, capacity);
        const tomStats = analyzeHourly(tomorrowPred.hourly, capacity);

        const todayDrop = todayStats.reductionPct >= 25 || todayStats.avgCloud >= 50 || Number(todayPred.outlook?.precipitation_mm) >= 2;
        const dayOverDayDrop = todayStats.totalKwh > 0 ? ((todayStats.totalKwh - tomStats.totalKwh) / todayStats.totalKwh) * 100 : 0;
        const tomDrop = tomStats.reductionPct >= 25 || dayOverDayDrop >= 25 || tomStats.avgCloud >= 50 || Number(tomorrowPred.outlook?.precipitation_mm) >= 2;

        if (todayDrop) {
            alerts.push({
                cls: 'danger',
                icon: 'fa-triangle-exclamation',
                text: `Major reduction expected today (${today}): ~${fmt(todayStats.totalKwh, 1)} kWh (~${fmt(todayStats.reductionPct, 0)}% below clear-sky). Best heavy-appliance hours: ${todayStats.peakWindow}.`
            });
        }
        if (tomDrop) {
            alerts.push({
                cls: 'warning',
                icon: 'fa-cloud-rain',
                text: `Major reduction expected tomorrow (${tomorrow}): ~${fmt(tomStats.totalKwh, 1)} kWh. Run heavy appliances during ${tomStats.peakWindow}.`
            });
        }
        if (!todayDrop && !tomDrop) {
            alerts.push({
                cls: 'info',
                icon: 'fa-bolt',
                text: `Normal solar production expected. Best hours for heavy appliances: Today ${todayStats.peakWindow} · Tomorrow ${tomStats.peakWindow}.`
            });
        }

        container.innerHTML = alerts.map(a => `
            <div class="alert-banner ${a.cls}">
                <i class="fa-solid ${a.icon} mt-0.5"></i>
                <span>${escapeHtml(a.text)}</span>
            </div>
        `).join('');
        container.classList.remove('hidden');

        if ((todayDrop || tomDrop) && 'Notification' in window && Notification.permission === 'granted') {
            const key = `notified_${today}_${capacity}`;
            if (!sessionStorage.getItem(key)) {
                const msg = todayDrop
                    ? `Today's solar output is reduced (~${fmt(todayStats.totalKwh, 1)} kWh). Peak appliance window: ${todayStats.peakWindow}.`
                    : `Tomorrow's solar output is reduced (~${fmt(tomStats.totalKwh, 1)} kWh). Peak appliance window: ${tomStats.peakWindow}.`;
                new Notification('Solar Production Alert', { body: msg });
                sessionStorage.setItem(key, '1');
            }
        }
    } catch (err) {
        console.error('Alert check error:', err);
    }
}

// ------------------------------------------
// 4. DASHBOARD RENDERING
// ------------------------------------------
function renderChart(hourly) {
    const canvas = byId('hourlyYieldChart');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (yieldChartInstance) yieldChartInstance.destroy();

    yieldChartInstance = new Chart(ctx, {
        type: 'line',
        data: {
            labels: hourly.map(r => r.time.slice(11, 16)),
            datasets: [{
                label: 'Energy (kWh)',
                data: hourly.map(r => r.predicted_energy_kwh),
                borderColor: '#d97706',
                backgroundColor: 'rgba(217, 119, 6, 0.10)',
                borderWidth: 2.5,
                fill: true,
                tension: 0.35,
                pointRadius: 2.5,
                pointHoverRadius: 5,
                pointBackgroundColor: '#d97706'
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { display: false },
                tooltip: { callbacks: { label: c => `~${fmt(c.parsed.y, 3)} kWh` } }
            },
            scales: {
                x: { grid: { display: false }, title: { display: true, text: 'Time (PKT)' } },
                y: { beginAtZero: true, title: { display: true, text: 'kWh / hour' } }
            }
        }
    });
}

function renderDashboard(payload, consumptionKwh) {
    latestPrediction = payload;
    const capacity = payload.system.capacity_kwp;
    const stats = analyzeHourly(payload.hourly, capacity);
    const outlook = payload.outlook || {};

    setText('resultTotalKwh', `~${fmt(payload.total_daily_kwh, 2)}`);
    setText('resultDateSubtitle', `${payload.date} · ${fmt(capacity, 1)} kWp / ${fmt(payload.system.inverter_kw, 1)} kW`);
    setText('weatherBadge', `${weatherDescription(Number(outlook.weather_code))} · ${fmt(outlook.max_temperature_c, 0)}°C`);
    setText('weatherSummaryShort', `Clouds ${fmt(stats.avgCloud, 0)}% · Rain ${fmt(outlook.precipitation_mm, 1)} mm`);

    setText('resultPeakWindow', stats.peakWindow);
    setText('resultPeakNote', `Peak hour at ${stats.peakHour} (~${fmt(stats.bestTotal / 3, 2)} kW avg)`);

    const diff = payload.total_daily_kwh - consumptionKwh;
    const cov = consumptionKwh > 0 ? (payload.total_daily_kwh / consumptionKwh) * 100 : 0;
    setText('resultCoveragePct', `~${fmt(cov, 0)}%`);
    setText('resultCoverageNote', diff >= 0
        ? `~+${fmt(diff, 1)} kWh surplus vs ${fmt(consumptionKwh, 1)} kWh usage`
        : `~${fmt(Math.abs(diff), 1)} kWh below ${fmt(consumptionKwh, 1)} kWh usage`);

    setText('dailyAdviceText',
        `Run heavy appliances (washing machine, water pump, AC, iron) between ${stats.peakWindow} for maximum solar utilization. ` +
        (diff >= 0
            ? `Predicted output covers ~100% of your ${fmt(consumptionKwh, 1)} kWh daily usage with an estimated ~${fmt(diff, 1)} kWh surplus.`
            : `Predicted output covers ~${fmt(cov, 0)}% of your ${fmt(consumptionKwh, 1)} kWh daily usage; shift flexible loads to ${stats.peakWindow} to minimize grid draw.`));

    renderChart(payload.hourly);

    const tbody = byId('hourlyTableBody');
    tbody.replaceChildren();
    payload.hourly.forEach((h, i) => {
        const tr = document.createElement('tr');
        const inPeak = i >= stats.bestStart && i < stats.bestStart + 3 && h.predicted_energy_kwh > 0;
        let badgeCls = 'night', badgeText = 'Night';
        if (inPeak) { badgeCls = 'peak'; badgeText = 'Peak'; }
        else if (h.irradiance_w_m2 > 0 && h.predicted_energy_kwh > 0.2) { badgeCls = 'active'; badgeText = 'Active'; }
        else if (h.irradiance_w_m2 > 0) { badgeCls = 'low'; badgeText = 'Low'; }

        tr.innerHTML = `
            <td class="py-2 px-2.5 text-gray-800 font-medium">${escapeHtml(h.time.slice(11, 16))}</td>
            <td class="py-2 px-2.5 text-gray-500">${fmt(h.irradiance_w_m2, 0)} W/m²</td>
            <td class="py-2 px-2.5 text-gray-900 font-semibold">~${fmt(h.predicted_energy_kwh, 3)} kWh</td>
            <td class="py-2 px-2.5 text-right"><span class="status-badge ${badgeCls}">${badgeText}</span></td>
        `;
        tbody.appendChild(tr);
    });

    byId('guestEmptyState')?.classList.add('hidden');
    byId('loadingDashboardState')?.classList.add('hidden');
    const resultsEl = byId('dashboardResults');
    if (resultsEl) {
        resultsEl.classList.remove('hidden');
        // Re-trigger staggered animations when day tab changes
        resultsEl.querySelectorAll('.animate-stagger-1, .animate-stagger-2, .animate-stagger-3').forEach(el => {
            el.style.animation = 'none';
            void el.offsetWidth;
            el.style.animation = '';
        });
    }
}

// ------------------------------------------
// 5. LOGGED-IN DAILY SYNC & DAY TABS
// ------------------------------------------
async function syncLoggedInHistory() {
    if (!currentUser) return;
    const today = todayPK();
    const regDate = currentUser.registered_at;
    const startFetch = regDate < addDays(today, -14) ? addDays(today, -14) : regDate;

    try {
        const res = await fetch(`${API_BASE}/api/history`, { headers: authHeaders() });
        if (!res.ok) return;
        const data = await res.json();
        const existingDates = new Set(data.items.map(i => i.date));

        // Fetch weather for any missing dates from startFetch..today
        const missingDates = [];
        let cursor = startFetch;
        while (cursor <= today) {
            if (!existingDates.has(cursor) || cursor === today) {
                missingDates.push(cursor);
            }
            cursor = addDays(cursor, 1);
        }

        if (missingDates.length > 0) {
            const bundles = await fetchWeatherRange(missingDates[0], missingDates[missingDates.length - 1]);
            forecastBundles = { ...forecastBundles, ...bundles };

            for (const d of missingDates) {
                if (!forecastBundles[d]) continue;
                const pred = await apiPredict(d, currentUser.capacity_kwp, currentUser.inverter_kw);
                const stats = analyzeHourly(pred.hourly, currentUser.capacity_kwp);
                await fetch(`${API_BASE}/api/history`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', ...authHeaders() },
                    body: JSON.stringify({
                        date: d,
                        capacity_kwp: currentUser.capacity_kwp,
                        inverter_kw: currentUser.inverter_kw,
                        total_daily_kwh: pred.total_daily_kwh,
                        peak_hour: stats.peakHour,
                        peak_window: stats.peakWindow,
                        weather_code: pred.outlook?.weather_code,
                        max_temp_c: pred.outlook?.max_temperature_c,
                        payload: pred
                    })
                });
            }
        }
    } catch (err) {
        console.error('History sync error:', err);
    }
}

function buildDayTabs() {
    const container = byId('dayTabsContainer');
    if (!container) return;
    const today = todayPK();
    const labels = ['Today', 'Tomorrow', 'Day After Tomorrow', 'In 3 Days'];
    container.replaceChildren();

    labels.forEach((label, offset) => {
        const date = addDays(today, offset);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `day-tab ${offset === selectedDayOffset ? 'active' : ''}`;
        btn.textContent = `${label} (${date.slice(5)})`;
        btn.addEventListener('click', async () => {
            selectedDayOffset = offset;
            buildDayTabs();
            await loadLoggedInDayForecast(date);
        });
        container.appendChild(btn);
    });
}

async function loadLoggedInDayForecast(date) {
    if (!currentUser) return;
    byId('loadingDashboardState')?.classList.remove('hidden');
    byId('dashboardResults')?.classList.add('hidden');
    try {
        await ensureForecastBundles();
        const pred = await apiPredict(date, currentUser.capacity_kwp, currentUser.inverter_kw);
        renderDashboard(pred, currentUser.daily_consumption_kwh);
    } catch (err) {
        byId('loadingDashboardState').innerHTML = `<p class="text-sm text-red-600">${escapeHtml(err.message)}</p>`;
    }
}

// ------------------------------------------
// 6. HISTORY VIEW (LOGGED-IN VS GUEST 7 DAYS)
// ------------------------------------------
async function loadHistoryView() {
    const loading = byId('historyLoading');
    const tableWrap = byId('historyTableContainer');
    const tbody = byId('historyTableBody');
    const badge = byId('daysSinceBadge');

    loading.classList.remove('hidden');
    tableWrap.classList.add('hidden');
    tbody.replaceChildren();

    try {
        if (currentUser) {
            setText('historyHeading', `${currentUser.system_name} — Daily History`);
            setText('historySubheading', `Tracked daily since registration (${currentUser.registered_at}).`);
            await syncLoggedInHistory();

            const res = await fetch(`${API_BASE}/api/history`, { headers: authHeaders() });
            const data = await res.json();
            badge.textContent = `Day ${data.days_since_registered} since registration`;
            badge.classList.remove('hidden');

            data.items.forEach((item, idx) => {
                const tr = document.createElement('tr');
                tr.className = 'hover:bg-gray-50';
                const dayNum = Math.max(1, Math.round((new Date(item.date) - new Date(data.registered_at)) / 86400000) + 1);
                tr.innerHTML = `
                    <td class="py-2.5 px-3 font-medium text-gray-900">${escapeHtml(item.date)}</td>
                    <td class="py-2.5 px-3 text-gray-500">Day ${dayNum}</td>
                    <td class="py-2.5 px-3 text-gray-600">${fmt(item.capacity_kwp, 1)} kWp / ${fmt(item.inverter_kw, 1)} kW</td>
                    <td class="py-2.5 px-3 font-semibold text-gray-900">~${fmt(item.total_daily_kwh, 2)} kWh</td>
                    <td class="py-2.5 px-3 text-amber-700 font-medium">${escapeHtml(item.peak_window || '--')}</td>
                    <td class="py-2.5 px-3 text-right">
                        <button type="button" class="view-hist-btn text-xs font-semibold text-gray-900 hover:underline" data-idx="${idx}">View</button>
                    </td>
                `;
                tbody.appendChild(tr);
            });

            tbody.querySelectorAll('.view-hist-btn').forEach(btn => {
                btn.addEventListener('click', () => {
                    const item = data.items[Number(btn.dataset.idx)];
                    switchView('dashboard');
                    renderDashboard(item.payload, currentUser.daily_consumption_kwh);
                });
            });
        } else {
            // Guest mode: Previous 7 days
            badge.classList.add('hidden');
            const cap = Number(byId('guestCapacity')?.value) || 5.0;
            const inv = Number(byId('guestInverter')?.value) || 5.0;
            const cons = Number(byId('guestConsumption')?.value) || 12.0;

            setText('historyHeading', 'Previous 7 Days Solar History');
            setText('historySubheading', `Bahawalpur estimated generation for a ${fmt(cap, 1)} kWp / ${fmt(inv, 1)} kW system.`);

            const today = todayPK();
            const start7 = addDays(today, -7);
            const end7 = addDays(today, -1);
            const bundles = await fetchWeatherRange(start7, end7);
            forecastBundles = { ...forecastBundles, ...bundles };

            const rows = [];
            for (let i = 1; i <= 7; i++) {
                const d = addDays(today, -i);
                const pred = await apiPredict(d, cap, inv);
                const stats = analyzeHourly(pred.hourly, cap);
                rows.push({ date: d, label: `${i} day${i > 1 ? 's' : ''} ago`, pred, stats });
            }

            rows.forEach((r, idx) => {
                const tr = document.createElement('tr');
                tr.className = 'hover:bg-gray-50';
                tr.innerHTML = `
                    <td class="py-2.5 px-3 font-medium text-gray-900">${escapeHtml(r.date)}</td>
                    <td class="py-2.5 px-3 text-gray-500">${escapeHtml(r.label)}</td>
                    <td class="py-2.5 px-3 text-gray-600">${fmt(cap, 1)} kWp / ${fmt(inv, 1)} kW</td>
                    <td class="py-2.5 px-3 font-semibold text-gray-900">~${fmt(r.pred.total_daily_kwh, 2)} kWh</td>
                    <td class="py-2.5 px-3 text-amber-700 font-medium">${escapeHtml(r.stats.peakWindow)}</td>
                    <td class="py-2.5 px-3 text-right">
                        <button type="button" class="view-guest-hist text-xs font-semibold text-gray-900 hover:underline" data-idx="${idx}">View</button>
                    </td>
                `;
                tbody.appendChild(tr);
            });

            tbody.querySelectorAll('.view-guest-hist').forEach(btn => {
                btn.addEventListener('click', () => {
                    const row = rows[Number(btn.dataset.idx)];
                    switchView('dashboard');
                    renderDashboard(row.pred, cons);
                });
            });
        }

        loading.classList.add('hidden');
        tableWrap.classList.remove('hidden');
    } catch (err) {
        loading.textContent = err.message || 'Unable to load history.';
    }
}

// ------------------------------------------
// 7. VIEW & AUTH UI STATE MANAGEMENT
// ------------------------------------------
function switchView(viewName) {
    currentView = viewName;
    ['viewDashboard', 'viewHistory', 'viewProfile'].forEach(id => byId(id)?.classList.add('hidden'));
    document.querySelectorAll('.nav-tab').forEach(tab => {
        tab.classList.toggle('active', tab.dataset.view === viewName);
    });

    if (viewName === 'dashboard') byId('viewDashboard')?.classList.remove('hidden');
    if (viewName === 'history') {
        byId('viewHistory')?.classList.remove('hidden');
        loadHistoryView();
    }
    if (viewName === 'profile' && currentUser) {
        byId('viewProfile')?.classList.remove('hidden');
        populateProfileForm();
    }
}

function populateProfileForm() {
    if (!currentUser) return;
    byId('profSystemName').value = currentUser.system_name;
    byId('profCapacity').value = currentUser.capacity_kwp;
    byId('profInverter').value = currentUser.inverter_kw;
    byId('profConsumption').value = currentUser.daily_consumption_kwh;
    byId('profAlertsEnabled').checked = Boolean(currentUser.alerts_enabled);
    setText('profileMetaInfo', `Signed in as ${currentUser.username} · Registered ${currentUser.registered_at} (Day ${currentUser.days_since_registered})`);
    setText('profileStatusMsg', '');
}

async function applyAuthState() {
    if (currentUser) {
        byId('guestAuthActions')?.classList.add('hidden');
        byId('userAuthActions')?.classList.remove('hidden');
        byId('navProfileTab')?.classList.remove('hidden');
        setText('navUsername', currentUser.username);

        // Hide guest form; show day tabs
        byId('guestSystemCard')?.classList.add('hidden');
        byId('guestEmptyState')?.classList.add('hidden');
        byId('loggedInDayBar')?.classList.remove('hidden');
        byId('loggedInDayBar')?.classList.add('flex');
        setText('loggedInSystemSummary', `${currentUser.system_name} · ${fmt(currentUser.capacity_kwp, 1)} kWp / ${fmt(currentUser.inverter_kw, 1)} kW`);

        selectedDayOffset = 0;
        buildDayTabs();
        await loadLoggedInDayForecast(todayPK());
        await evaluateAlerts(currentUser.capacity_kwp, currentUser.inverter_kw, currentUser.alerts_enabled);
        syncLoggedInHistory();
    } else {
        byId('guestAuthActions')?.classList.remove('hidden');
        byId('userAuthActions')?.classList.add('hidden');
        byId('navProfileTab')?.classList.add('hidden');

        byId('loggedInDayBar')?.classList.add('hidden');
        byId('alertsSection')?.classList.add('hidden');
        byId('dashboardResults')?.classList.add('hidden');
        byId('loadingDashboardState')?.classList.add('hidden');
        byId('guestSystemCard')?.classList.remove('hidden');
        byId('guestEmptyState')?.classList.remove('hidden');

        // Populate guest day dropdown
        const select = byId('guestForecastDay');
        if (select) {
            const today = todayPK();
            const labels = ['Today', 'Tomorrow', 'Day after tomorrow', 'In 3 days'];
            select.replaceChildren();
            labels.forEach((lbl, i) => {
                const d = addDays(today, i);
                const opt = document.createElement('option');
                opt.value = d;
                opt.textContent = `${lbl} (${d})`;
                select.appendChild(opt);
            });
        }
        if (currentView === 'profile') switchView('dashboard');
    }
}

// ------------------------------------------
// 8. EXCEL EXPORT & AUTH MODAL
// ------------------------------------------
async function exportExcel() {
    if (!window.XLSX) return;
    const cap = currentUser ? currentUser.capacity_kwp : Number(byId('guestCapacity').value);
    const inv = currentUser ? currentUser.inverter_kw : Number(byId('guestInverter').value);
    const today = todayPK();
    const dates = [0, 1, 2, 3].map(i => addDays(today, i));
    const names = ['Today', 'Tomorrow', 'Day 2', 'Day 3'];

    await ensureForecastBundles();
    const wb = XLSX.utils.book_new();
    const summary = [];
    for (let i = 0; i < dates.length; i++) {
        const pred = await apiPredict(dates[i], cap, inv);
        summary.push({ Day: names[i], Date: pred.date, 'Predicted (kWh)': pred.total_daily_kwh });
        const rows = pred.hourly.map(h => ({
            Time: h.time.slice(11, 16),
            'Energy (kWh)': h.predicted_energy_kwh,
            'Irradiance (W/m²)': h.irradiance_w_m2,
            'Temp (°C)': h.temperature_c,
            'Cloud (%)': h.cloud_cover_pct
        }));
        XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), names[i]);
    }
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(summary), 'Summary');
    XLSX.writeFile(wb, `solar_forecast_${dates[0]}.xlsx`);
}

async function triggerTestNotification() {
    if (currentView !== 'dashboard') {
        switchView('dashboard');
    }

    const alertsSection = byId('alertsSection');
    const peakText = byId('resultPeakWindow')?.textContent;
    const peakWindow = peakText && peakText !== '--' ? peakText : '11:00–14:00';
    const sampleDropKwh = currentUser ? fmt(currentUser.capacity_kwp * 2.3, 1) : '11.5';
    const message = `Test Alert: Major production reduction (~${sampleDropKwh} kWh) simulated for tomorrow due to cloud cover. Best heavy-appliance hours: ${peakWindow}.`;

    if (alertsSection) {
        const existingTest = byId('testAlertBanner');
        if (existingTest) existingTest.remove();

        const banner = document.createElement('div');
        banner.id = 'testAlertBanner';
        banner.className = 'alert-banner warning justify-between';
        banner.innerHTML = `
            <div class="flex items-start gap-2.5">
                <i class="fa-solid fa-bell mt-0.5"></i>
                <span>${escapeHtml(message)}</span>
            </div>
            <button type="button" class="text-xs font-semibold underline ml-3 shrink-0" onclick="this.parentElement.remove()">Dismiss</button>
        `;
        alertsSection.prepend(banner);
        alertsSection.classList.remove('hidden');
    }

    if ('Notification' in window) {
        if (Notification.permission === 'default') {
            await Notification.requestPermission().catch(() => {});
        }
        if (Notification.permission === 'granted') {
            new Notification('Solar Forecast — Test Alert', { body: message });
        }
    }
}

function openAuthModal(mode = 'login') {
    byId('authModal')?.classList.remove('hidden');
    setAuthModalMode(mode);
}

function setAuthModalMode(mode) {
    const isLogin = mode === 'login';
    byId('loginForm')?.classList.toggle('hidden', !isLogin);
    byId('registerForm')?.classList.toggle('hidden', isLogin);
    byId('tabLoginMode').className = isLogin
        ? 'pb-2.5 text-sm font-semibold border-b-2 border-gray-900 text-gray-900'
        : 'pb-2.5 text-sm font-medium border-b-2 border-transparent text-gray-500';
    byId('tabRegisterMode').className = !isLogin
        ? 'pb-2.5 text-sm font-semibold border-b-2 border-gray-900 text-gray-900'
        : 'pb-2.5 text-sm font-medium border-b-2 border-transparent text-gray-500';
    setText('loginError', '');
    setText('registerError', '');
}

// ------------------------------------------
// 9. INITIALIZATION
// ------------------------------------------
document.addEventListener('DOMContentLoaded', async () => {
    // Clock
    const updateClock = () => {
        setText('current_time_display', new Intl.DateTimeFormat('en-US', {
            timeZone: 'Asia/Karachi', hour: '2-digit', minute: '2-digit'
        }).format(new Date()));
    };
    updateClock();
    setInterval(updateClock, 30000);

    // Nav tabs
    document.querySelectorAll('.nav-tab').forEach(btn => {
        btn.addEventListener('click', () => switchView(btn.dataset.view));
    });
    byId('brandLink')?.addEventListener('click', e => { e.preventDefault(); switchView('dashboard'); });

    // Auth modal bindings
    byId('openLoginBtn')?.addEventListener('click', () => openAuthModal('login'));
    byId('openRegisterBtn')?.addEventListener('click', () => openAuthModal('register'));
    byId('closeAuthModalBtn')?.addEventListener('click', () => byId('authModal')?.classList.add('hidden'));
    byId('tabLoginMode')?.addEventListener('click', () => setAuthModalMode('login'));
    byId('tabRegisterMode')?.addEventListener('click', () => setAuthModalMode('register'));

    // Login submit
    byId('loginForm')?.addEventListener('submit', async e => {
        e.preventDefault();
        setText('loginError', '');
        try {
            const res = await fetch(`${API_BASE}/api/auth/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    username: byId('loginUsername').value,
                    password: byId('loginPassword').value
                })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.detail || 'Sign in failed.');
            localStorage.setItem(TOKEN_KEY, data.token);
            currentUser = data.user;
            byId('authModal')?.classList.add('hidden');
            await applyAuthState();
        } catch (err) {
            setText('loginError', err.message);
        }
    });

    // Register submit
    byId('registerForm')?.addEventListener('submit', async e => {
        e.preventDefault();
        setText('registerError', '');
        try {
            const alertsChecked = byId('regAlerts').checked;
            if (alertsChecked && 'Notification' in window && Notification.permission === 'default') {
                Notification.requestPermission().catch(() => {});
            }
            const res = await fetch(`${API_BASE}/api/auth/register`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    username: byId('regUsername').value,
                    password: byId('regPassword').value,
                    system_name: byId('regSystemName').value,
                    capacity_kwp: Number(byId('regCapacity').value),
                    inverter_kw: Number(byId('regInverter').value),
                    daily_consumption_kwh: Number(byId('regConsumption').value),
                    alerts_enabled: alertsChecked
                })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.detail || 'Registration failed.');
            localStorage.setItem(TOKEN_KEY, data.token);
            currentUser = data.user;
            byId('authModal')?.classList.add('hidden');
            await applyAuthState();
        } catch (err) {
            setText('registerError', err.message);
        }
    });

    // Logout
    byId('logoutBtn')?.addEventListener('click', async () => {
        await fetch(`${API_BASE}/api/auth/logout`, { method: 'POST', headers: authHeaders() }).catch(() => {});
        localStorage.removeItem(TOKEN_KEY);
        currentUser = null;
        await applyAuthState();
    });

    // Profile save
    byId('profileForm')?.addEventListener('submit', async e => {
        e.preventDefault();
        const alertsChecked = byId('profAlertsEnabled').checked;
        if (alertsChecked && 'Notification' in window && Notification.permission === 'default') {
            Notification.requestPermission().catch(() => {});
        }
        const res = await fetch(`${API_BASE}/api/profile`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', ...authHeaders() },
            body: JSON.stringify({
                system_name: byId('profSystemName').value,
                capacity_kwp: Number(byId('profCapacity').value),
                inverter_kw: Number(byId('profInverter').value),
                daily_consumption_kwh: Number(byId('profConsumption').value),
                alerts_enabled: alertsChecked
            })
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok) {
            currentUser = data.user;
            setText('profileStatusMsg', 'Settings saved.');
            setText('loggedInSystemSummary', `${currentUser.system_name} · ${fmt(currentUser.capacity_kwp, 1)} kWp / ${fmt(currentUser.inverter_kw, 1)} kW`);
            await evaluateAlerts(currentUser.capacity_kwp, currentUser.inverter_kw, currentUser.alerts_enabled);
            await loadLoggedInDayForecast(addDays(todayPK(), selectedDayOffset));
        }
    });

    // Guest prediction submit (waits for user to click Predict)
    byId('guestPredictionForm')?.addEventListener('submit', async e => {
        e.preventDefault();
        setText('guestErrorMsg', '');
        const btn = byId('guestPredictBtn');
        const loader = byId('guestBtnLoader');
        btn.disabled = true;
        loader.style.display = 'inline-block';

        try {
            const cap = Number(byId('guestCapacity').value);
            const inv = Number(byId('guestInverter').value);
            const cons = Number(byId('guestConsumption').value);
            const targetDate = byId('guestForecastDay').value || todayPK();

            await ensureForecastBundles();
            const pred = await apiPredict(targetDate, cap, inv);
            renderDashboard(pred, cons);
            await evaluateAlerts(cap, inv, true);
        } catch (err) {
            setText('guestErrorMsg', err.message || 'Prediction failed.');
        } finally {
            btn.disabled = false;
            loader.style.display = 'none';
        }
    });

    byId('exportExcelBtn')?.addEventListener('click', exportExcel);
    byId('testNotificationBtn')?.addEventListener('click', triggerTestNotification);

    // Check existing session
    const token = localStorage.getItem(TOKEN_KEY);
    if (token) {
        try {
            const res = await fetch(`${API_BASE}/api/auth/me`, { headers: authHeaders() });
            if (res.ok) {
                const data = await res.json();
                currentUser = data.user;
            } else {
                localStorage.removeItem(TOKEN_KEY);
            }
        } catch (_) {}
    }

    await applyAuthState();
});
