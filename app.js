// ==========================================
// SOLAR ENERGY FORECAST & SMART ADVISOR
// ==========================================

const API_BASE = window.SOLAR_API_BASE || '';
let yieldChartInstance = null;

const byId = id => document.getElementById(id);
const setText = (id, value) => {
    const el = byId(id);
    if (el) el.textContent = value;
};
const fmt = (n, digits = 2) => Number(n).toFixed(digits);

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, char => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[char]);
}

// ------------------------------------------
// 1. LOCAL DATABASE (IndexedDB + Fallback)
// ------------------------------------------
const SolarLocalDB = (() => {
    const DB_NAME = 'SolarForecastLocalDB';
    const DB_VERSION = 1;
    const PROFILE_STORE = 'system_profile';
    const HISTORY_STORE = 'predictions';
    const LS_PROFILE_KEY = 'solar_local_profile_v1';
    const LS_HISTORY_KEY = 'solar_local_history_v1';

    let dbPromise = null;

    function openDB() {
        if (dbPromise) return dbPromise;
        dbPromise = new Promise((resolve, reject) => {
            if (!('indexedDB' in window)) {
                reject(new Error('IndexedDB unavailable'));
                return;
            }
            const req = indexedDB.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = event => {
                const db = event.target.result;
                if (!db.objectStoreNames.contains(PROFILE_STORE)) {
                    db.createObjectStore(PROFILE_STORE, { keyPath: 'id' });
                }
                if (!db.objectStoreNames.contains(HISTORY_STORE)) {
                    const store = db.createObjectStore(HISTORY_STORE, { keyPath: 'id', autoIncrement: true });
                    store.createIndex('createdAt', 'createdAt', { unique: false });
                    store.createIndex('date', 'date', { unique: false });
                }
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
        });
        return dbPromise;
    }

    async function saveProfile(profile) {
        const record = { id: 'default', ...profile, updatedAt: new Date().toISOString() };
        try {
            const db = await openDB();
            await new Promise((resolve, reject) => {
                const tx = db.transaction(PROFILE_STORE, 'readwrite');
                tx.objectStore(PROFILE_STORE).put(record);
                tx.oncomplete = () => resolve();
                tx.onerror = () => reject(tx.error);
            });
        } catch (_) {
            localStorage.setItem(LS_PROFILE_KEY, JSON.stringify(record));
        }
        return record;
    }

    async function getProfile() {
        try {
            const db = await openDB();
            return await new Promise((resolve, reject) => {
                const tx = db.transaction(PROFILE_STORE, 'readonly');
                const req = tx.objectStore(PROFILE_STORE).get('default');
                req.onsuccess = () => resolve(req.result || null);
                req.onerror = () => reject(req.error);
            });
        } catch (_) {
            try {
                const raw = localStorage.getItem(LS_PROFILE_KEY);
                return raw ? JSON.parse(raw) : null;
            } catch {
                return null;
            }
        }
    }

    async function addPrediction(entry) {
        const record = { ...entry, createdAt: new Date().toISOString() };
        try {
            const db = await openDB();
            const id = await new Promise((resolve, reject) => {
                const tx = db.transaction(HISTORY_STORE, 'readwrite');
                const req = tx.objectStore(HISTORY_STORE).add(record);
                req.onsuccess = () => resolve(req.result);
                tx.onerror = () => reject(tx.error);
            });
            return { ...record, id };
        } catch (_) {
            const list = JSON.parse(localStorage.getItem(LS_HISTORY_KEY) || '[]');
            const id = Date.now();
            const saved = { ...record, id };
            list.unshift(saved);
            localStorage.setItem(LS_HISTORY_KEY, JSON.stringify(list.slice(0, 50)));
            return saved;
        }
    }

    async function getPredictions() {
        try {
            const db = await openDB();
            const items = await new Promise((resolve, reject) => {
                const tx = db.transaction(HISTORY_STORE, 'readonly');
                const req = tx.objectStore(HISTORY_STORE).getAll();
                req.onsuccess = () => resolve(req.result || []);
                req.onerror = () => reject(req.error);
            });
            return items.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        } catch (_) {
            try {
                return JSON.parse(localStorage.getItem(LS_HISTORY_KEY) || '[]');
            } catch {
                return [];
            }
        }
    }

    async function deletePrediction(id) {
        try {
            const db = await openDB();
            await new Promise((resolve, reject) => {
                const tx = db.transaction(HISTORY_STORE, 'readwrite');
                tx.objectStore(HISTORY_STORE).delete(id);
                tx.oncomplete = () => resolve();
                tx.onerror = () => reject(tx.error);
            });
        } catch (_) {
            const list = JSON.parse(localStorage.getItem(LS_HISTORY_KEY) || '[]');
            localStorage.setItem(LS_HISTORY_KEY, JSON.stringify(list.filter(item => item.id !== id)));
        }
    }

    async function clearPredictions() {
        try {
            const db = await openDB();
            await new Promise((resolve, reject) => {
                const tx = db.transaction(HISTORY_STORE, 'readwrite');
                tx.objectStore(HISTORY_STORE).clear();
                tx.oncomplete = () => resolve();
                tx.onerror = () => reject(tx.error);
            });
        } catch (_) {
            localStorage.removeItem(LS_HISTORY_KEY);
        }
    }

    return { saveProfile, getProfile, addPrediction, getPredictions, deletePrediction, clearPredictions };
})();

// ------------------------------------------
// 2. WEATHER & DATE HELPERS
// ------------------------------------------
const WEATHER_VARIABLES = [
    'temperature_2m', 'relative_humidity_2m', 'cloud_cover',
    'shortwave_radiation', 'direct_normal_irradiance', 'diffuse_radiation',
    'global_tilted_irradiance', 'wind_speed_10m', 'precipitation'
];

let forecastBundle = null;
let forecastBundles = {};
let forecastLoadPromise = null;
let selectedForecastDate = null;
let latestPrediction = null;
let predictionRequestVersion = 0;

function weatherDescription(code) {
    if (code === 0) return ['Clear sky', '☀️'];
    if ([1, 2].includes(code)) return ['Partly cloudy', '⛅'];
    if (code === 3) return ['Overcast', '☁️'];
    if (code >= 45 && code <= 48) return ['Foggy', '🌫️'];
    if (code >= 51 && code <= 67) return ['Rainy', '🌧️'];
    if (code >= 95) return ['Thunderstorm', '⛈️'];
    return ['Forecast available', '🌤️'];
}

function updateOutlook(data) {
    if (!data) return;
    const [description, icon] = weatherDescription(Number(data.weather_code));
    setText('weather_description', description);
    setText('weather_icon', icon);
    setText('temp_display', `${fmt(data.max_temperature_c, 1)} °C`);
    setText('precip_display', `${fmt(data.precipitation_mm, 1)} mm`);
}

function dateInPakistan(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
}

function addDaysToDate(dateString, days) {
    const [year, month, day] = dateString.split('-').map(Number);
    const date = new Date(Date.UTC(year, month - 1, day + days));
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

function todayInPakistan() {
    return dateInPakistan();
}

function forecastDateForOffset(offset) {
    return addDaysToDate(todayInPakistan(), offset);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function fetchWithRetry(url, options = {}, label = 'Weather request') {
    const maxAttempts = 3;
    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 15000);
        try {
            const response = await fetch(url, { ...options, signal: controller.signal });
            clearTimeout(timeoutId);
            if (response.ok) return response;
            const retryable = response.status === 429 || [500, 502, 503, 504].includes(response.status);
            if (!retryable || attempt === maxAttempts) {
                throw new Error(`${label} failed (HTTP ${response.status}).`);
            }
            await sleep(attempt * 2000);
        } catch (error) {
            clearTimeout(timeoutId);
            lastError = error.name === 'AbortError' ? new Error(`${label} timed out.`) : error;
            if (attempt === maxAttempts) throw lastError;
            await sleep(attempt * 2000);
        }
    }
    throw lastError;
}

function splitFourDayForecast(payload, startDate) {
    if (!payload.hourly || !Array.isArray(payload.hourly.time) || !payload.daily) {
        throw new Error('Open-Meteo returned an incomplete 4-day forecast.');
    }
    const numDays = 4;
    const expectedHours = 24 * numDays;
    if (payload.hourly.time.length !== expectedHours) {
        throw new Error(`Expected ${expectedHours} hourly records; received ${payload.hourly.time.length}.`);
    }
    for (const name of WEATHER_VARIABLES) {
        if (!Array.isArray(payload.hourly[name]) || payload.hourly[name].length !== expectedHours ||
            payload.hourly[name].some(v => v === null || !Number.isFinite(Number(v)))) {
            throw new Error(`Incomplete hourly weather data: ${name}`);
        }
    }

    const bundles = {};
    for (let dayIndex = 0; dayIndex < numDays; dayIndex++) {
        const date = addDaysToDate(startDate, dayIndex);
        const from = dayIndex * 24;
        const to = from + 24;
        const hourly = {};
        for (const [key, values] of Object.entries(payload.hourly)) {
            hourly[key] = values.slice(from, to);
        }
        const daily = {};
        for (const [key, values] of Object.entries(payload.daily)) {
            daily[key] = [values[dayIndex]];
        }
        bundles[date] = { date, hourly, daily };
    }
    return bundles;
}

async function fetchWeatherBundles() {
    const startDate = todayInPakistan();
    const endDate = forecastDateForOffset(3);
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
    const response = await fetchWithRetry(`https://api.open-meteo.com/v1/forecast?${params}`, {}, 'Open-Meteo 4-day forecast');
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload.error) throw new Error(payload.reason || `Open-Meteo error ${response.status}`);
    return splitFourDayForecast(payload, startDate);
}

function ensureForecastBundles() {
    const today = todayInPakistan();
    if (forecastBundles[today] && forecastBundles[forecastDateForOffset(3)]) {
        return Promise.resolve(forecastBundles);
    }
    if (!forecastLoadPromise) {
        forecastLoadPromise = fetchWeatherBundles()
            .then(bundles => {
                forecastBundles = bundles;
                return bundles;
            })
            .finally(() => { forecastLoadPromise = null; });
    }
    return forecastLoadPromise;
}

function outlookFromBundle(bundle) {
    return {
        max_temperature_c: Number(bundle.daily.temperature_2m_max[0]),
        precipitation_mm: Number(bundle.daily.precipitation_sum[0]),
        weather_code: Number(bundle.daily.weather_code[0])
    };
}

function updateForecastDayLabels() {
    const select = byId('forecastDaySelect');
    if (!select) return;
    const labels = ['Today', 'Tomorrow', 'Day after tomorrow', 'In 3 days'];
    const dates = [0, 1, 2, 3].map(offset => forecastDateForOffset(offset));
    select.replaceChildren();
    dates.forEach((date, idx) => {
        const option = document.createElement('option');
        option.value = date;
        option.textContent = `${labels[idx]} (${date})`;
        select.appendChild(option);
    });
    const preferred = selectedForecastDate && forecastBundles[selectedForecastDate] ? selectedForecastDate : dates[0];
    select.value = preferred;
    select.disabled = false;
}

function selectForecastDay(date) {
    const bundle = forecastBundles[date];
    if (!bundle) {
        setText('weather_description', 'Forecast unavailable');
        setText('weather_icon', '⚠️');
        return;
    }
    selectedForecastDate = date;
    forecastBundle = bundle;
    updateOutlook(outlookFromBundle(bundle));
    setText('weather_forecast_date', date);
    const labelMap = {
        [forecastDateForOffset(0)]: "Today's Outlook",
        [forecastDateForOffset(1)]: "Tomorrow's Outlook"
    };
    setText('weatherOutlookHeading', labelMap[date] || `Outlook (${date})`);
}

// ------------------------------------------
// 3. PREDICTION ANALYSIS & PEAK WINDOWS
// ------------------------------------------
function analyzeHourlyPrediction(hourly, capacityKwp) {
    const valid = hourly.map(row => ({
        time: row.time,
        energy: Math.max(0, Number(row.predicted_energy_kwh) || 0),
        irradiance: Math.max(0, Number(row.irradiance_w_m2) || 0),
        cloud: Number(row.cloud_cover_pct),
        temp: Number(row.temperature_c)
    }));

    const peak = valid.reduce((best, r) => (r.energy > best.energy ? r : best), valid[0]);
    const peakHour = peak.energy > 0 ? peak.time.slice(11, 16) : 'None';

    let bestStart = 0;
    let bestWindowTotal = -1;
    const windowSize = 3;
    for (let i = 0; i <= valid.length - windowSize; i++) {
        const total = valid.slice(i, i + windowSize).reduce((s, r) => s + r.energy, 0);
        if (total > bestWindowTotal) {
            bestWindowTotal = total;
            bestStart = i;
        }
    }
    const windowStart = valid[bestStart].time.slice(11, 16);
    const lastHour = Number(valid[bestStart + windowSize - 1].time.slice(11, 13));
    const windowEnd = `${String((lastHour + 1) % 24).padStart(2, '0')}:00`;
    const peakWindow = `${windowStart}–${windowEnd}`;

    const daylight = valid.filter(r => r.irradiance >= 50);
    const avgCloud = daylight.length
        ? daylight.reduce((s, r) => s + (Number.isFinite(r.cloud) ? r.cloud : 0), 0) / daylight.length
        : 0;

    // Estimate clear-sky baseline for Bahawalpur (~4.6 peak sun hours * PR 0.85)
    const expectedClearSkyKwh = capacityKwp * 4.55;
    const totalKwh = valid.reduce((s, r) => s + r.energy, 0);
    const reductionPct = expectedClearSkyKwh > 0
        ? Math.max(0, ((expectedClearSkyKwh - totalKwh) / expectedClearSkyKwh) * 100)
        : 0;

    return {
        peak,
        peakHour,
        peakWindow,
        bestWindowTotal,
        avgCloud,
        expectedClearSkyKwh,
        totalKwh,
        reductionPct,
        bestStartIndex: bestStart
    };
}

// ------------------------------------------
// 4. SMART NOTIFICATIONS & BROWSER ALERTS
// ------------------------------------------
function updateAlertButtonUI() {
    const btn = byId('enableAlertsBtn');
    const label = byId('enableAlertsLabel');
    if (!btn || !label) return;
    if (!('Notification' in window)) {
        label.textContent = 'Alerts Unsupported';
        btn.disabled = true;
        return;
    }
    if (Notification.permission === 'granted') {
        label.textContent = 'Desktop Alerts On';
        btn.classList.remove('bg-teal-50', 'text-teal-800');
        btn.classList.add('bg-emerald-100', 'text-emerald-900', 'border-emerald-300');
    } else if (Notification.permission === 'denied') {
        label.textContent = 'Alerts Blocked';
    } else {
        label.textContent = 'Enable Alerts';
    }
}

async function requestBrowserNotifications() {
    if (!('Notification' in window)) return;
    if (Notification.permission === 'default') {
        await Notification.requestPermission();
    }
    updateAlertButtonUI();
}

function sendDesktopNotification(title, body, tagKey) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const sentKey = `solar_notified_${tagKey}`;
    if (sessionStorage.getItem(sentKey)) return;
    try {
        new Notification(title, { body, tag: tagKey });
        sessionStorage.setItem(sentKey, '1');
    } catch (_) {}
}

async function fetchPredictionForDate(date, capacity, inverter) {
    const bundle = forecastBundles[date];
    if (!bundle) return null;
    const response = await fetch(`${API_BASE}/api/predict`, {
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
    if (!response.ok) return null;
    return await response.json();
}

async function evaluateSmartNotifications(profile) {
    const container = byId('notificationsContainer');
    const badge = byId('alertBadgeCount');
    const sysTag = byId('notificationSystemTag');
    if (!container) return;

    const capacity = Number(profile.capacityKwp);
    const inverter = Number(profile.inverterKw);
    const sysName = profile.systemName || 'My Solar System';
    if (sysTag) sysTag.textContent = `${sysName} • ${fmt(capacity, 1)} kWp / ${fmt(inverter, 1)} kW`;

    const todayDate = forecastDateForOffset(0);
    const tomorrowDate = forecastDateForOffset(1);

    try {
        const [todayPred, tomorrowPred] = await Promise.all([
            fetchPredictionForDate(todayDate, capacity, inverter),
            fetchPredictionForDate(tomorrowDate, capacity, inverter)
        ]);

        const alerts = [];
        let warningCount = 0;

        if (todayPred && Array.isArray(todayPred.hourly)) {
            const stats = analyzeHourlyPrediction(todayPred.hourly, capacity);
            const isMajorDrop = stats.reductionPct >= 25 || stats.avgCloud >= 50 || Number(todayPred.outlook?.precipitation_mm) >= 2;
            if (isMajorDrop) {
                warningCount++;
                alerts.push({
                    type: 'alert-danger',
                    icon: 'fa-triangle-exclamation',
                    title: `Major Production Reduction Today (${todayDate})`,
                    text: `Expected output is ${fmt(stats.totalKwh, 1)} kWh (${fmt(stats.reductionPct, 0)}% below clear-sky potential; ${fmt(stats.avgCloud, 0)}% daylight cloud cover). Heavy appliances: best window is ${stats.peakWindow} (${fmt(stats.bestWindowTotal / 3, 2)} kW avg).`
                });
                sendDesktopNotification(
                    'Solar Alert: Major Drop Today',
                    `Today's output is ~${fmt(stats.totalKwh, 1)} kWh (${fmt(stats.reductionPct, 0)}% drop). Best heavy-appliance hours: ${stats.peakWindow}.`,
                    `drop-${todayDate}-${capacity}`
                );
            } else {
                alerts.push({
                    type: 'alert-success',
                    icon: 'fa-sun',
                    title: `Today's Peak Appliance Window (${todayDate})`,
                    text: `Expected output: ${fmt(stats.totalKwh, 1)} kWh. Run heavy appliances (AC, water pump, washing machine) during ${stats.peakWindow} (peak hour ${stats.peakHour}, avg ${fmt(stats.bestWindowTotal / 3, 2)} kW).`
                });
            }
        }

        if (tomorrowPred && Array.isArray(tomorrowPred.hourly)) {
            const stats = analyzeHourlyPrediction(tomorrowPred.hourly, capacity);
            const todayKwh = todayPred ? Number(todayPred.total_daily_kwh) : null;
            const dayOverDayDrop = todayKwh && todayKwh > 0
                ? ((todayKwh - stats.totalKwh) / todayKwh) * 100
                : 0;
            const isMajorDrop = stats.reductionPct >= 25 || dayOverDayDrop >= 25 || stats.avgCloud >= 50 || Number(tomorrowPred.outlook?.precipitation_mm) >= 2;

            if (isMajorDrop) {
                warningCount++;
                const dropReason = dayOverDayDrop >= 25
                    ? `${fmt(dayOverDayDrop, 0)}% lower than today`
                    : `${fmt(stats.reductionPct, 0)}% below clear-sky potential`;
                alerts.push({
                    type: 'alert-warning',
                    icon: 'fa-cloud-bolt',
                    title: `Major Production Reduction Tomorrow (${tomorrowDate})`,
                    text: `Tomorrow's forecast is ${fmt(stats.totalKwh, 1)} kWh (${dropReason}; ${fmt(stats.avgCloud, 0)}% clouds). Schedule heavy appliances during peak window ${stats.peakWindow}.`
                });
                sendDesktopNotification(
                    'Solar Alert: Major Drop Tomorrow',
                    `Tomorrow (${tomorrowDate}) output is ~${fmt(stats.totalKwh, 1)} kWh (${dropReason}). Best heavy-appliance hours: ${stats.peakWindow}.`,
                    `drop-${tomorrowDate}-${capacity}`
                );
            } else {
                alerts.push({
                    type: 'alert-info',
                    icon: 'fa-plug-circle-bolt',
                    title: `Tomorrow's Peak Appliance Window (${tomorrowDate})`,
                    text: `Expected output: ${fmt(stats.totalKwh, 1)} kWh. Best hours for heavy appliances: ${stats.peakWindow} (peak hour ${stats.peakHour}, avg ${fmt(stats.bestWindowTotal / 3, 2)} kW).`
                });
            }
        }

        if (badge) {
            if (warningCount > 0) {
                badge.textContent = String(warningCount);
                badge.classList.remove('hidden');
            } else {
                badge.classList.add('hidden');
            }
        }

        container.innerHTML = alerts.map(a => `
            <div class="alert-card ${a.type}">
                <i class="fa-solid ${a.icon} text-base mt-0.5 flex-shrink-0"></i>
                <div class="text-xs sm:text-sm leading-relaxed">
                    <p class="font-bold">${escapeHtml(a.title)}</p>
                    <p class="opacity-90 mt-0.5">${escapeHtml(a.text)}</p>
                </div>
            </div>
        `).join('');
    } catch (err) {
        console.error('Notification evaluation failed:', err);
    }
}

// ------------------------------------------
// 5. DASHBOARD RENDERING
// ------------------------------------------
function renderHourlyChart(hourly) {
    const canvas = byId('hourlyYieldChart');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (yieldChartInstance) yieldChartInstance.destroy();

    const gradient = ctx.createLinearGradient(0, 0, 0, 290);
    gradient.addColorStop(0, 'rgba(245, 158, 11, 0.35)');
    gradient.addColorStop(0.65, 'rgba(13, 148, 136, 0.14)');
    gradient.addColorStop(1, 'rgba(13, 148, 136, 0.01)');

    yieldChartInstance = new Chart(ctx, {
        type: 'line',
        data: {
            labels: hourly.map(row => row.time.slice(11, 16)),
            datasets: [{
                label: 'Predicted Energy (kWh)',
                data: hourly.map(row => row.predicted_energy_kwh),
                borderColor: '#d97706',
                backgroundColor: gradient,
                borderWidth: 3,
                fill: true,
                tension: 0.38,
                pointRadius: 3,
                pointHoverRadius: 6,
                pointBackgroundColor: '#0f766e',
                pointBorderColor: '#ffffff',
                pointBorderWidth: 1.5
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { display: false },
                tooltip: {
                    callbacks: {
                        label: ctxItem => `${fmt(ctxItem.parsed.y, 3)} kWh`
                    }
                }
            },
            scales: {
                x: { grid: { display: false }, title: { display: true, text: 'Local Time (Pakistan)' } },
                y: { beginAtZero: true, title: { display: true, text: 'Energy (kWh / hour)' } }
            }
        }
    });
}

function populateHourlyTable(hourly, bestStartIndex) {
    const body = byId('hourlyTableBody');
    if (!body) return;
    body.replaceChildren();
    hourly.forEach((item, index) => {
        const tr = document.createElement('tr');
        const inPeak = index >= bestStartIndex && index < bestStartIndex + 3 && item.predicted_energy_kwh > 0;
        tr.className = inPeak ? 'bg-amber-50/70 font-semibold' : (index % 2 ? 'bg-slate-50/50' : 'bg-white');

        let pillClass = 'night';
        let pillLabel = 'Night';
        if (inPeak) {
            pillClass = 'peak';
            pillLabel = 'Peak Window';
        } else if (item.irradiance_w_m2 > 0 && item.predicted_energy_kwh > 0.2) {
            pillClass = 'generating';
            pillLabel = 'Generating';
        } else if (item.irradiance_w_m2 > 0) {
            pillClass = 'low';
            pillLabel = 'Low Output';
        }

        tr.innerHTML = `
            <td class="py-2 px-3 text-slate-800">${escapeHtml(item.time.slice(11, 16))}</td>
            <td class="py-2 px-3 text-slate-600">${fmt(item.irradiance_w_m2, 0)} W/m²</td>
            <td class="py-2 px-3 text-slate-600">${fmt(item.temperature_c, 1)}°C / ${fmt(item.cloud_cover_pct, 0)}%</td>
            <td class="py-2 px-3 text-slate-900 font-bold">${fmt(item.predicted_energy_kwh, 3)} kWh</td>
            <td class="py-2 px-3 text-right"><span class="status-pill ${pillClass}">${pillLabel}</span></td>
        `;
        body.appendChild(tr);
    });
}

function populateSolarInsights(hourly, outlook, capacityKwp) {
    const stats = analyzeHourlyPrediction(hourly, capacityKwp);

    setText('peakHourValue', stats.peakHour);
    setText('peakHourNote', stats.peak.energy > 0
        ? `${fmt(stats.peak.energy, 2)} kWh during this hour (~${fmt(stats.peak.energy, 2)} kW avg)`
        : 'No meaningful generation predicted.');

    setText('peakWindowValue', stats.peakWindow);
    setText('peakWindowNote', `${fmt(stats.bestWindowTotal, 2)} kWh across 3 hours (~${fmt(stats.bestWindowTotal / 3, 2)} kW avg)`);

    setText('kpiPeakWindow', stats.peakWindow);
    setText('kpiPeakNote', `Peak at ${stats.peakHour} • Ideal for AC, pump & washer`);

    if (stats.reductionPct >= 25) {
        setText('clearSkyComparisonBadge', `⚠️ ${fmt(stats.reductionPct, 0)}% below clear-sky potential`);
    } else {
        setText('clearSkyComparisonBadge', `✅ Strong solar day (${fmt(stats.avgCloud, 0)}% avg clouds)`);
    }

    const rain = Number(outlook?.precipitation_mm);
    let impactTitle = 'Favourable solar conditions';
    let impactNote = 'Low daylight cloud cover; strong solar output expected.';
    if (stats.avgCloud >= 75) {
        impactTitle = 'Significant cloud impact';
        impactNote = 'Heavy daylight cloud cover may substantially reduce solar generation.';
    } else if (stats.avgCloud >= 50) {
        impactTitle = 'Clouds may reduce output';
        impactNote = 'Moderate-to-high cloud cover may lower peak solar generation.';
    } else if (stats.avgCloud >= 25) {
        impactTitle = 'Some cloud variation';
        impactNote = 'Partly cloudy periods may cause minor output fluctuations.';
    }
    if (Number.isFinite(rain) && rain > 0) {
        impactNote += ` Forecast rain: ${fmt(rain, 1)} mm.`;
    }

    setText('weatherImpactValue', impactTitle);
    setText('weatherImpactNote', impactNote);
    setText('daylightCloudValue', `${fmt(stats.avgCloud, 0)}%`);
    setText('rainImpactValue', Number.isFinite(rain) ? `${fmt(rain, 1)} mm` : '0.0 mm');

    return stats;
}

function createDailyConsumptionPlan() {
    const error = byId('dailyPlanError');
    if (error) error.textContent = '';
    const consumption = Number(byId('dailyConsumptionKwh')?.value);

    if (!Number.isFinite(consumption) || consumption <= 0 || consumption > 10000) {
        if (error) error.textContent = 'Enter a valid daily consumption between 0.1 and 10,000 kWh.';
        return;
    }
    if (!latestPrediction || !Array.isArray(latestPrediction.hourly)) {
        if (error) error.textContent = 'Run a prediction first to generate your energy plan.';
        return;
    }

    const generation = Number(latestPrediction.total_daily_kwh);
    const difference = generation - consumption;
    const coveragePct = Math.min(999, (generation / consumption) * 100);

    setText('kpiCoverageValue', `${fmt(coveragePct, 0)}%`);
    setText('kpiCoverageNote', difference >= 0
        ? `Surplus of +${fmt(difference, 2)} kWh vs ${fmt(consumption, 1)} kWh usage`
        : `Deficit of ${fmt(difference, 2)} kWh vs ${fmt(consumption, 1)} kWh usage`);

    setText('dailyPlanGeneration', `${fmt(generation, 2)} kWh`);
    setText('dailyPlanConsumption', `${fmt(consumption, 2)} kWh`);
    setText('dailyPlanDifference', `${difference >= 0 ? '+' : ''}${fmt(difference, 2)} kWh`);
    const diffEl = byId('dailyPlanDifference');
    if (diffEl) diffEl.style.color = difference >= 0 ? '#0f766e' : '#b91c1c';

    const stats = analyzeHourlyPrediction(latestPrediction.hourly, latestPrediction.system?.capacity_kwp || 5);
    const advice = [
        `<article class="planner-recommendation"><strong>Heavy Appliance Schedule: ${escapeHtml(stats.peakWindow)}</strong><p>Run high-draw appliances (water pump, washing machine, iron, AC) during <strong>${escapeHtml(stats.peakWindow)}</strong> when solar output averages <strong>${fmt(stats.bestWindowTotal / 3, 2)} kW</strong>.</p></article>`,
        difference >= 0
            ? `<article class="planner-recommendation planner-neutral"><strong>Surplus Expected (+${fmt(difference, 2)} kWh)</strong><p>Your predicted solar generation exceeds your daily usage. Peak hour is <strong>${escapeHtml(stats.peakHour)}</strong>.</p></article>`
            : `<article class="planner-recommendation planner-warning"><strong>Grid Supplement Needed (${fmt(Math.abs(difference), 2)} kWh)</strong><p>Solar generation is below your daily consumption. Shift flexible loads to <strong>${escapeHtml(stats.peakWindow)}</strong> to minimize grid import.</p></article>`
    ];
    byId('dailyPlanAdvice').innerHTML = advice.join('');
    byId('dailyPlanResults')?.classList.remove('hidden');
}

function displayPredictionPayload(payload, dateLabelOverride = null) {
    latestPrediction = payload;
    const capacity = Number(payload.system?.capacity_kwp || byId('systemKw')?.value || 5);
    setText('finalKwh', fmt(payload.total_daily_kwh, 2));
    setText('forecastDate', dateLabelOverride || payload.date);
    setText('dashboardSubtitle', `Forecast for ${payload.date} • ${fmt(capacity, 1)} kWp / ${fmt(payload.system?.inverter_kw || 5, 1)} kW`);
    setText('methodBadge', payload.method === 'xgboost_scaled_reference' ? 'XGBoost 80/20 Model' : 'Physics Model');

    if (payload.outlook) updateOutlook(payload.outlook);
    const stats = populateSolarInsights(payload.hourly, payload.outlook || {}, capacity);
    renderHourlyChart(payload.hourly);
    populateHourlyTable(payload.hourly, stats.bestStartIndex);
    createDailyConsumptionPlan();

    byId('emptyState')?.classList.add('hidden');
    const populated = byId('populatedState');
    if (populated) {
        populated.classList.remove('hidden');
        populated.classList.add('flex');
    }
    return stats;
}

// ------------------------------------------
// 6. HISTORY TABLE RENDERING
// ------------------------------------------
async function renderPredictionHistory() {
    const emptyEl = byId('historyEmptyState');
    const wrapEl = byId('historyTableWrap');
    const tbody = byId('historyTableBody');
    if (!tbody) return;

    const items = await SolarLocalDB.getPredictions();
    if (!items.length) {
        emptyEl?.classList.remove('hidden');
        wrapEl?.classList.add('hidden');
        tbody.replaceChildren();
        return;
    }

    emptyEl?.classList.add('hidden');
    wrapEl?.classList.remove('hidden');
    tbody.replaceChildren();

    items.forEach(item => {
        const tr = document.createElement('tr');
        tr.className = 'hover:bg-slate-50 transition-colors';
        const savedAt = new Date(item.createdAt).toLocaleString([], {
            month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
        });

        tr.innerHTML = `
            <td class="py-2.5 px-3 text-slate-500 whitespace-nowrap">${escapeHtml(savedAt)}</td>
            <td class="py-2.5 px-3 font-semibold text-slate-800 whitespace-nowrap">${escapeHtml(item.date)}</td>
            <td class="py-2.5 px-3 text-slate-600">${escapeHtml(item.systemName || 'System')} (${fmt(item.capacityKwp, 1)} kWp)</td>
            <td class="py-2.5 px-3 font-bold text-teal-700">${fmt(item.totalDailyKwh, 2)} kWh</td>
            <td class="py-2.5 px-3 text-amber-700 font-semibold">${escapeHtml(item.peakWindow || '--')}</td>
            <td class="py-2.5 px-3 text-right whitespace-nowrap space-x-2">
                <button type="button" class="history-view-btn text-teal-700 hover:underline font-bold" data-id="${item.id}">View</button>
                <button type="button" class="history-del-btn text-red-600 hover:underline font-semibold" data-id="${item.id}">Delete</button>
            </td>
        `;
        tbody.appendChild(tr);
    });

    tbody.querySelectorAll('.history-view-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const id = Number(btn.dataset.id);
            const found = items.find(x => Number(x.id) === id);
            if (found && found.payload) {
                displayPredictionPayload(found.payload);
                byId('resultsContainer')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
        });
    });

    tbody.querySelectorAll('.history-del-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            await SolarLocalDB.deletePrediction(Number(btn.dataset.id));
            await renderPredictionHistory();
        });
    });
}

// ------------------------------------------
// 7. RUN PREDICTION & EXCEL EXPORT
// ------------------------------------------
async function executePrediction({ saveToHistory = true, saveProfile = true } = {}) {
    const systemName = (byId('systemName')?.value || 'My Home Solar').trim();
    const capacity = Number(byId('systemKw')?.value);
    const inverter = Number(byId('inverterKw')?.value);
    const dailyConsumption = Number(byId('dailyConsumptionKwh')?.value || 12);

    if (!Number.isFinite(capacity) || !Number.isFinite(inverter) || capacity <= 0 || inverter <= 0 || capacity > 1000 || inverter > 1000) {
        setText('errorMessage', 'Enter valid panel and inverter capacities between 0.1 and 1000.');
        return;
    }

    const submit = byId('predictButton');
    const requestVersion = ++predictionRequestVersion;
    setText('errorMessage', '');
    if (byId('btnLoader')) byId('btnLoader').style.display = 'block';
    byId('btnIcon')?.classList.add('hidden');
    byId('apiStatusText')?.classList.remove('hidden');
    if (submit) submit.disabled = true;

    try {
        if (saveProfile) {
            const savedProfile = await SolarLocalDB.saveProfile({
                systemName,
                capacityKwp: capacity,
                inverterKw: inverter,
                dailyConsumptionKwh: dailyConsumption
            });
            const badge = byId('dbStatusBadge');
            if (badge) {
                badge.textContent = 'Saved in Local DB';
                badge.className = 'text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-200';
            }
            evaluateSmartNotifications(savedProfile);
        }

        const requestedDate = byId('forecastDaySelect')?.value || selectedForecastDate || todayInPakistan();
        const bundle = forecastBundles[requestedDate];
        if (!bundle) {
            throw new Error('Weather forecast for the selected day is not ready yet.');
        }
        forecastBundle = bundle;
        selectedForecastDate = requestedDate;

        const response = await fetch(`${API_BASE}/api/predict`, {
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
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.detail || `API error ${response.status}`);
        if (requestVersion !== predictionRequestVersion) return;

        const stats = displayPredictionPayload(payload);

        if (saveToHistory) {
            await SolarLocalDB.addPrediction({
                date: payload.date,
                systemName,
                capacityKwp: capacity,
                inverterKw: inverter,
                totalDailyKwh: payload.total_daily_kwh,
                peakHour: stats.peakHour,
                peakWindow: stats.peakWindow,
                payload
            });
            await renderPredictionHistory();
        }
    } catch (error) {
        setText('errorMessage', error.message || 'Could not run prediction.');
        console.error(error);
    } finally {
        if (requestVersion === predictionRequestVersion) {
            if (byId('btnLoader')) byId('btnLoader').style.display = 'none';
            byId('btnIcon')?.classList.remove('hidden');
            byId('apiStatusText')?.classList.add('hidden');
            if (submit) submit.disabled = false;
        }
    }
}

async function exportFourDayForecast() {
    const button = byId('exportThreeDayButton');
    const capacity = Number(byId('systemKw')?.value);
    const inverter = Number(byId('inverterKw')?.value);
    if (!Number.isFinite(capacity) || capacity <= 0 || !Number.isFinite(inverter) || inverter <= 0) {
        setText('exportForecastStatus', 'Enter valid panel and inverter capacities first.');
        return;
    }
    if (!window.XLSX) {
        setText('exportForecastStatus', 'Excel library failed to load.');
        return;
    }
    if (button) button.disabled = true;
    setText('exportForecastStatus', 'Exporting 4-day Excel workbook...');

    try {
        const dates = [0, 1, 2, 3].map(offset => forecastDateForOffset(offset));
        const dayNames = ['Today', 'Tomorrow', 'Day 2', 'Day 3'];
        const predictions = [];
        for (const date of dates) {
            const pred = await fetchPredictionForDate(date, capacity, inverter);
            if (!pred) throw new Error(`Failed to predict for ${date}`);
            predictions.push(pred);
        }

        const workbook = XLSX.utils.book_new();
        const summaryRows = predictions.map((p, i) => ({
            Day: dayNames[i],
            Date: p.date,
            'Predicted Generation (kWh)': Number(p.total_daily_kwh),
            'Max Temp (°C)': Number(p.outlook?.max_temperature_c),
            'Precipitation (mm)': Number(p.outlook?.precipitation_mm),
            'Panels (kWp)': capacity,
            'Inverter (kW)': inverter
        }));
        XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(summaryRows), 'Summary');

        predictions.forEach((p, i) => {
            const rows = p.hourly.map(h => ({
                Date: p.date,
                Time: h.time.slice(11, 16),
                'Predicted (kWh)': Number(h.predicted_energy_kwh),
                'GTI (W/m²)': Number(h.irradiance_w_m2),
                'Temp (°C)': Number(h.temperature_c),
                'Cloud (%)': Number(h.cloud_cover_pct)
            }));
            XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(rows), dayNames[i]);
        });

        XLSX.writeFile(workbook, `solar_forecast_${dates[0]}_to_${dates[3]}.xlsx`);
        setText('exportForecastStatus', 'Excel workbook exported!');
    } catch (err) {
        setText('exportForecastStatus', err.message || 'Export failed.');
    } finally {
        if (button) button.disabled = false;
    }
}

// ------------------------------------------
// 8. INITIALIZATION
// ------------------------------------------
async function initializeApp() {
    updateAlertButtonUI();

    // Load saved system profile from Local DB
    const savedProfile = await SolarLocalDB.getProfile();
    const badge = byId('dbStatusBadge');
    if (savedProfile) {
        if (byId('systemName')) byId('systemName').value = savedProfile.systemName || 'My Home Solar';
        if (byId('systemKw')) byId('systemKw').value = savedProfile.capacityKwp || 5.0;
        if (byId('inverterKw')) byId('inverterKw').value = savedProfile.inverterKw || 5.0;
        if (byId('dailyConsumptionKwh')) byId('dailyConsumptionKwh').value = savedProfile.dailyConsumptionKwh || 12.0;
        if (badge) {
            badge.textContent = 'Saved in Local DB';
            badge.className = 'text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-200';
        }
    } else if (badge) {
        badge.textContent = 'Default (Not Saved)';
    }

    await renderPredictionHistory();

    // Load 4-day weather and run default prediction for Today
    try {
        await ensureForecastBundles();
        updateForecastDayLabels();
        const todayDate = todayInPakistan();
        selectForecastDay(todayDate);

        const activeProfile = savedProfile || {
            systemName: byId('systemName')?.value || 'My Home Solar',
            capacityKwp: Number(byId('systemKw')?.value || 5.0),
            inverterKw: Number(byId('inverterKw')?.value || 5.0),
            dailyConsumptionKwh: Number(byId('dailyConsumptionKwh')?.value || 12.0)
        };

        // Run today's prediction by default (without cluttering history until user submits)
        await executePrediction({ saveToHistory: false, saveProfile: false });
        // Evaluate Today & Tomorrow alerts using system profile
        await evaluateSmartNotifications(activeProfile);
    } catch (err) {
        setText('weather_description', 'Forecast temporarily unavailable');
        setText('weather_icon', '⚠️');
        byId('retryWeatherButton')?.classList.remove('hidden');
        console.error(err);
    }
}

document.addEventListener('DOMContentLoaded', () => {
    initializeApp();

    byId('predictionForm')?.addEventListener('submit', e => {
        e.preventDefault();
        executePrediction({ saveToHistory: true, saveProfile: true });
    });

    byId('forecastDaySelect')?.addEventListener('change', e => {
        selectForecastDay(e.target.value);
    });

    byId('retryWeatherButton')?.addEventListener('click', async () => {
        forecastBundles = {};
        await initializeApp();
    });

    byId('enableAlertsBtn')?.addEventListener('click', requestBrowserNotifications);
    byId('scrollToAlertsBtn')?.addEventListener('click', () => {
        byId('smartNotificationsSection')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });

    byId('exportThreeDayButton')?.addEventListener('click', exportFourDayForecast);
    byId('calculateDailyPlanButton')?.addEventListener('click', createDailyConsumptionPlan);

    byId('clearHistoryBtn')?.addEventListener('click', async () => {
        await SolarLocalDB.clearPredictions();
        await renderPredictionHistory();
    });

    const updateClock = () => {
        const clock = byId('current_time_display');
        if (clock) {
            clock.textContent = new Intl.DateTimeFormat('en-US', {
                timeZone: 'Asia/Karachi',
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit'
            }).format(new Date());
        }
    };
    updateClock();
    setInterval(updateClock, 1000);
});
