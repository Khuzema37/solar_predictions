// ==========================================
// SOLAR FORECAST — FIREBASE + XGBOOST CLIENT
// ==========================================

import { initializeApp } from "https://www.gstatic.com/firebasejs/13.5.0/firebase-app.js";
import {
    getAuth,
    onAuthStateChanged,
    signInWithEmailAndPassword,
    createUserWithEmailAndPassword,
    signOut
} from "https://www.gstatic.com/firebasejs/13.5.0/firebase-auth.js";
import {
    getFirestore,
    doc,
    getDoc,
    setDoc,
    updateDoc,
    deleteDoc,
    collection,
    getDocs,
    query,
    orderBy,
    increment
} from "https://www.gstatic.com/firebasejs/13.5.0/firebase-firestore.js";

const firebaseConfig = {
    apiKey: "AIzaSyAxpi23AAyurbkZNXlIgRthPciOhCszKf8",
    authDomain: "solarai-fbbf2.firebaseapp.com",
    projectId: "solarai-fbbf2",
    storageBucket: "solarai-fbbf2.firebasestorage.app",
    messagingSenderId: "150094367090",
    appId: "1:150094367090:web:359dfd11bd9cc3bc3275eb",
    measurementId: "G-1B4TBE78M6"
};

const fbApp = initializeApp(firebaseConfig);
const auth = getAuth(fbApp);
const db = getFirestore(fbApp);

const API_BASE = window.SOLAR_API_BASE || '';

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

function toAuthEmail(input) {
    const clean = String(input || '').trim().toLowerCase();
    return clean.includes('@') ? clean : `${clean}@solar.local`;
}

function toDisplayUsername(input) {
    const clean = String(input || '').trim();
    return clean.includes('@') ? clean.split('@')[0] : clean;
}

let currentUser = null;
let currentView = 'dashboard';
let siteConfig = {
    maintenance_mode: false,
    registration_enabled: true,
    announcement: '',
    drop_threshold_pct: 25
};
let forecastBundles = {};
let selectedDayOffset = 0;
let latestPrediction = null;
let yieldChartInstance = null;
let adminTrafficChart = null;
let adminCapacityChart = null;
let adminUsersChart = null;
let lastAdminData = null;

async function trackAnalytics(field) {
    try {
        const today = todayPK();
        await setDoc(doc(db, 'analytics_daily', today), {
            date: today,
            [field]: increment(1)
        }, { merge: true });
    } catch (_) {
        // Silently ignore if Firestore rules haven't enabled analytics_daily yet
    }
}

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

function formatDayTabLabel(dateStr) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return new Intl.DateTimeFormat('en-US', {
        weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC'
    }).format(dt);
}

function daysSinceDate(regDateStr) {
    const reg = new Date(regDateStr);
    const now = new Date(todayPK());
    return Math.max(1, Math.round((now - reg) / 86400000) + 1);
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

function weatherEmoji(code) {
    if (code === 0) return '☀️';
    if ([1, 2].includes(code)) return '⛅';
    if (code === 3) return '☁️';
    if (code >= 45 && code <= 48) return '🌫️';
    if (code >= 51 && code <= 67) return '🌧️';
    if (code >= 95) return '⛈️';
    return '🌤️';
}

function updateWeatherCard(date, payloadFallback = null) {
    const bundle = forecastBundles[date];
    if (bundle) {
        const h = bundle.hourly;
        const d = bundle.daily;
        const code = Number(d.weather_code?.[0] ?? 0);
        const maxTemp = Number(d.temperature_2m_max?.[0] ?? 0);
        const rain = Number(d.precipitation_sum?.[0] ?? 0);

        const gtiArr = (h.global_tilted_irradiance || []).map(Number);
        const cloudArr = (h.cloud_cover || []).map(Number);
        const windArr = (h.wind_speed_10m || []).map(Number);
        const humArr = (h.relative_humidity_2m || []).map(Number);

        const peakGti = gtiArr.length ? Math.max(...gtiArr) : 0;
        const daylightClouds = cloudArr.filter((_, idx) => gtiArr[idx] >= 50);
        const avgClouds = daylightClouds.length
            ? daylightClouds.reduce((a, b) => a + b, 0) / daylightClouds.length
            : (cloudArr.length ? cloudArr.reduce((a, b) => a + b, 0) / cloudArr.length : 0);
        const avgWind = windArr.length ? windArr.reduce((a, b) => a + b, 0) / windArr.length : 0;
        const avgHum = humArr.length ? humArr.reduce((a, b) => a + b, 0) / humArr.length : 0;

        setText('weatherCardIcon', weatherEmoji(code));
        setText('weatherCardDate', date);
        setText('weatherCardCondition', weatherDescription(code));
        setText('weatherCardTemp', `${fmt(maxTemp, 1)} °C`);
        setText('weatherCardClouds', `${fmt(avgClouds, 0)}%`);
        setText('weatherCardPrecip', `${fmt(rain, 1)} mm`);
        setText('weatherCardIrradiance', `${fmt(peakGti, 0)} W/m²`);
        setText('weatherCardWind', `${fmt(avgWind, 1)} km/h`);
        setText('weatherCardHumidity', `${fmt(avgHum, 0)}%`);
        return;
    }

    if (payloadFallback) {
        const out = payloadFallback.outlook || {};
        const hourly = payloadFallback.hourly || [];
        const code = Number(out.weather_code ?? 0);
        const maxTemp = Number(out.max_temperature_c ?? 0);
        const rain = Number(out.precipitation_mm ?? 0);
        const gtiArr = hourly.map(r => Number(r.irradiance_w_m2 || 0));
        const cloudArr = hourly.map(r => Number(r.cloud_cover_pct || 0));
        const peakGti = gtiArr.length ? Math.max(...gtiArr) : 0;
        const daylightClouds = cloudArr.filter((_, idx) => gtiArr[idx] >= 50);
        const avgClouds = daylightClouds.length
            ? daylightClouds.reduce((a, b) => a + b, 0) / daylightClouds.length
            : 0;

        setText('weatherCardIcon', weatherEmoji(code));
        setText('weatherCardDate', date);
        setText('weatherCardCondition', weatherDescription(code));
        setText('weatherCardTemp', `${fmt(maxTemp, 1)} °C`);
        setText('weatherCardClouds', `${fmt(avgClouds, 0)}%`);
        setText('weatherCardPrecip', `${fmt(rain, 1)} mm`);
        setText('weatherCardIrradiance', `${fmt(peakGti, 0)} W/m²`);
        setText('weatherCardWind', '-- km/h');
        setText('weatherCardHumidity', '--%');

        // Also fetch full wind/humidity data for that date in the background
        fetchWeatherRange(date, date).then(loaded => {
            if (loaded[date]) {
                forecastBundles = { ...forecastBundles, ...loaded };
                if (latestPrediction?.date === date) updateWeatherCard(date);
            }
        }).catch(() => { });
    }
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
// 2. SERVER WAKE-UP, PREDICTION API & ANALYSIS
// ------------------------------------------
let serverAwake = false;
let wakePromise = null;

async function wakeUpServer() {
    if (serverAwake) return true;
    if (wakePromise) return wakePromise;
    wakePromise = (async () => {
        for (let attempt = 1; attempt <= 20; attempt++) {
            try {
                const res = await fetch(`${API_BASE}/health`, { headers: { Accept: 'application/json' } });
                const text = await res.text();
                if (res.ok && !text.trimStart().startsWith('<')) {
                    serverAwake = true;
                    return true;
                }
            } catch (_) { }
            if (attempt < 20) {
                await new Promise(r => setTimeout(r, 4000));
            }
        }
        return false;
    })().finally(() => {
        wakePromise = null;
    });
    return wakePromise;
}

async function apiPredict(date, capacity, inverter) {
    if (!serverAwake) {
        await wakeUpServer();
    }
    let bundle = forecastBundles[date];
    if (!bundle) {
        const loaded = await fetchWeatherRange(date, date);
        forecastBundles = { ...forecastBundles, ...loaded };
        bundle = forecastBundles[date];
    }
    if (!bundle) throw new Error(`Weather data unavailable for ${date}.`);

    const body = JSON.stringify({
        capacity_kwp: capacity,
        inverter_kw: inverter,
        date: bundle.date,
        hourly: bundle.hourly,
        daily: bundle.daily
    });

    for (let attempt = 1; attempt <= 6; attempt++) {
        const res = await fetch(`${API_BASE}/api/predict`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body
        });
        const text = await res.text();
        const isHtml = text.trimStart().startsWith('<');
        if (isHtml || res.status === 502 || res.status === 503 || res.status === 504 || res.status === 429) {
            serverAwake = false;
            if (attempt < 6) {
                await new Promise(r => setTimeout(r, 4000));
                continue;
            }
            throw new Error('Forecast server is waking up. Please try again in a moment.');
        }
        const payload = JSON.parse(text);
        if (!res.ok) throw new Error(payload.detail || `Prediction error (${res.status})`);
        serverAwake = true;
        trackAnalytics('predictions_run');
        return payload;
    }
    throw new Error('Forecast server is waking up. Please try again in a moment.');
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
// 3. SMART TOAST NOTIFICATIONS
// ------------------------------------------
function showToast({ type = 'info', icon = 'fa-bolt', title, message, durationMs = 7500 }) {
    const container = byId('toastContainer');
    if (!container) return;

    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.innerHTML = `
        <i class="fa-solid ${icon} mt-0.5 shrink-0"></i>
        <div class="flex-1 min-w-0">
            <p class="font-semibold">${escapeHtml(title)}</p>
            <p class="text-xs opacity-90 mt-0.5">${escapeHtml(message)}</p>
        </div>
        <button type="button" class="text-xs opacity-60 hover:opacity-100 ml-1 shrink-0" aria-label="Close">
            <i class="fa-solid fa-xmark"></i>
        </button>
    `;

    const dismiss = () => {
        if (!toast.parentElement) return;
        toast.classList.add('toast-leaving');
        setTimeout(() => toast.remove(), 200);
    };

    toast.querySelector('button')?.addEventListener('click', dismiss);
    container.appendChild(toast);

    if (durationMs > 0) {
        setTimeout(dismiss, durationMs);
    }
}

async function evaluateAlerts(capacity, inverter, alertsEnabled = true) {
    const container = byId('alertsSection');
    if (container) container.classList.add('hidden');
    if (!alertsEnabled) return;

    const today = todayPK();
    const tomorrow = addDays(today, 1);

    try {
        const [todayPred, tomorrowPred] = await Promise.all([
            apiPredict(today, capacity, inverter),
            apiPredict(tomorrow, capacity, inverter)
        ]);

        const todayStats = analyzeHourly(todayPred.hourly, capacity);
        const tomStats = analyzeHourly(tomorrowPred.hourly, capacity);

        const threshold = Number(siteConfig.drop_threshold_pct || 25);
        const todayDrop = todayStats.reductionPct >= threshold || todayStats.avgCloud >= 50 || Number(todayPred.outlook?.precipitation_mm) >= 2;
        const dayOverDayDrop = todayStats.totalKwh > 0 ? ((todayStats.totalKwh - tomStats.totalKwh) / todayStats.totalKwh) * 100 : 0;
        const tomDrop = tomStats.reductionPct >= threshold || dayOverDayDrop >= threshold || tomStats.avgCloud >= 50 || Number(tomorrowPred.outlook?.precipitation_mm) >= 2;

        if (todayDrop) {
            showToast({
                type: 'danger',
                icon: 'fa-triangle-exclamation',
                title: `Low Solar Today (~${fmt(todayStats.totalKwh, 1)} kWh)`,
                message: `-${fmt(todayStats.reductionPct, 0)}% output. Peak hours: ${todayStats.peakWindow}.`
            });
        }
        if (tomDrop) {
            showToast({
                type: 'warning',
                icon: 'fa-cloud-rain',
                title: `Low Solar Tomorrow (~${fmt(tomStats.totalKwh, 1)} kWh)`,
                message: `Run heavy appliances during ${tomStats.peakWindow}.`
            });
        }
        if (!todayDrop && !tomDrop) {
            showToast({
                type: 'info',
                icon: 'fa-sun',
                title: 'Peak Appliance Hours',
                message: `Today: ${todayStats.peakWindow} · Tomorrow: ${tomStats.peakWindow}`
            });
        }

        if ('Notification' in window && Notification.permission === 'granted') {
            if (todayDrop || tomDrop) {
                const key = `notified_${today}_${capacity}`;
                if (!sessionStorage.getItem(key)) {
                    const msg = todayDrop
                        ? `Low solar today (~${fmt(todayStats.totalKwh, 1)} kWh). Peak: ${todayStats.peakWindow}.`
                        : `Low solar tomorrow (~${fmt(tomStats.totalKwh, 1)} kWh). Peak: ${tomStats.peakWindow}.`;
                    new Notification('Solar Alert', { body: msg });
                    sessionStorage.setItem(key, '1');
                }
            } else if (currentUser) {
                const dailyKey = `solar_daily_peak_${currentUser.uid}_${today}`;
                if (!localStorage.getItem(dailyKey)) {
                    new Notification(`Peak Solar Hours: ${todayStats.peakWindow}`, {
                        body: `Today ~${fmt(todayStats.totalKwh, 1)} kWh. Run heavy appliances during ${todayStats.peakWindow}.`
                    });
                    localStorage.setItem(dailyKey, '1');
                }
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

    const isDark = document.documentElement.classList.contains('dark');
    const tickColor = isDark ? '#94a3b8' : '#64748b';
    const gridColor = isDark ? 'rgba(148, 163, 184, 0.14)' : 'rgba(15, 23, 42, 0.06)';
    const lineColor = isDark ? '#fbbf24' : '#d97706';
    const fillColor = isDark ? 'rgba(251, 191, 36, 0.14)' : 'rgba(217, 119, 6, 0.10)';

    yieldChartInstance = new Chart(ctx, {
        type: 'line',
        data: {
            labels: hourly.map(r => r.time.slice(11, 16)),
            datasets: [{
                label: 'Energy (kWh)',
                data: hourly.map(r => r.predicted_energy_kwh),
                borderColor: lineColor,
                backgroundColor: fillColor,
                borderWidth: 2.5,
                fill: true,
                tension: 0.35,
                pointRadius: 2.5,
                pointHoverRadius: 5,
                pointBackgroundColor: lineColor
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
                x: {
                    grid: { display: false },
                    ticks: { color: tickColor },
                    title: { display: true, text: 'Time (PKT)', color: tickColor }
                },
                y: {
                    beginAtZero: true,
                    grid: { color: gridColor },
                    ticks: { color: tickColor },
                    title: { display: true, text: 'kWh / hour', color: tickColor }
                }
            }
        }
    });
}

function renderDashboard(payload, consumptionKwh) {
    latestPrediction = payload;
    updateWeatherCard(payload.date, payload);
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
    const clampedCov = Math.min(100, Math.max(0, cov));
    setText('resultCoveragePct', `~${fmt(cov, 0)}%`);
    setText('resultCoverageNote', diff >= 0
        ? `~+${fmt(diff, 1)} kWh surplus vs ${fmt(consumptionKwh, 1)} kWh usage`
        : `~${fmt(Math.abs(diff), 1)} kWh below ${fmt(consumptionKwh, 1)} kWh usage`);

    const statusBadge = byId('guidanceStatusBadge');
    if (statusBadge) {
        if (diff >= 0) {
            statusBadge.className = 'status-badge active';
            statusBadge.textContent = 'Surplus Expected';
        } else {
            statusBadge.className = 'status-badge peak';
            statusBadge.textContent = 'Grid-Assisted';
        }
    }
    setText('guidanceCoverageLabel', `~${fmt(cov, 0)}% (~${fmt(payload.total_daily_kwh, 1)} / ${fmt(consumptionKwh, 1)} kWh)`);
    const bar = byId('guidanceProgressBar');
    if (bar) {
        bar.style.width = `${clampedCov}%`;
        bar.className = `h-full rounded-full transition-all duration-500 ${diff >= 0 ? 'bg-emerald-500' : 'bg-amber-500'}`;
    }

    setText('guidancePeakWindow', stats.peakWindow);
    setText('guidanceNetBalance', diff >= 0 ? `~+${fmt(diff, 1)} kWh` : `~-${fmt(Math.abs(diff), 1)} kWh`);
    setText('guidanceNetNote', diff >= 0 ? 'Estimated daily surplus' : 'Estimated grid import needed');

    if (stats.avgCloud >= 50) {
        setText('guidanceTipTitle', 'Stagger Heavy Loads');
        setText('guidanceTipDetail', `Cloudy (~${fmt(stats.avgCloud, 0)}%); avoid running multiple heavy loads at once.`);
    } else if (diff >= 0) {
        setText('guidanceTipTitle', 'Maximize Daytime Use');
        setText('guidanceTipDetail', `Peak hour is ${stats.peakHour}; run flexible tasks before late afternoon.`);
    } else {
        setText('guidanceTipTitle', 'Shift to Peak Window');
        setText('guidanceTipDetail', `Concentrate flexible usage inside ${stats.peakWindow} to cut grid draw.`);
    }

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
        resultsEl.querySelectorAll('.animate-stagger-1, .animate-stagger-2, .animate-stagger-3').forEach(el => {
            el.style.animation = 'none';
            void el.offsetWidth;
            el.style.animation = '';
        });
    }
}

// ------------------------------------------
// 5. FIRESTORE DAILY SYNC & DAY TABS
// ------------------------------------------
async function syncLoggedInHistory() {
    if (!currentUser) return;
    const today = todayPK();
    const regDate = currentUser.registered_at;
    const startFetch = regDate < addDays(today, -14) ? addDays(today, -14) : regDate;

    try {
        const histRef = collection(db, 'users', currentUser.uid, 'history');
        const snap = await getDocs(histRef);
        const existingDates = new Set(snap.docs.map(d => d.id));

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
                await setDoc(doc(db, 'users', currentUser.uid, 'history', d), {
                    date: d,
                    capacity_kwp: currentUser.capacity_kwp,
                    inverter_kw: currentUser.inverter_kw,
                    total_daily_kwh: pred.total_daily_kwh,
                    peak_hour: stats.peakHour,
                    peak_window: stats.peakWindow,
                    weather_code: pred.outlook?.weather_code ?? 0,
                    max_temp_c: pred.outlook?.max_temperature_c ?? 0,
                    payload: pred,
                    updated_at: new Date().toISOString()
                });
            }
            const updatedSnap = await getDocs(histRef);
            await updateDoc(doc(db, 'users', currentUser.uid), {
                prediction_count: updatedSnap.size
            }).catch(() => { });
        }
    } catch (err) {
        console.error('Firestore history sync error:', err);
    }
}

function buildDayTabs() {
    const container = byId('dayTabsContainer');
    if (!container) return;
    const today = todayPK();
    const pastDays = 7;
    // Guests can visit previous 7 days (-7..-1), today (0), and tomorrow (+1).
    // Logged-in users can also access up to +3 days.
    const maxFutureOffset = currentUser ? 3 : 1;
    container.replaceChildren();

    let todayBtn = null;
    for (let offset = -pastDays; offset <= maxFutureOffset; offset++) {
        const date = addDays(today, offset);
        const btn = document.createElement('button');
        btn.type = 'button';
        const isToday = offset === 0;
        btn.className = `day-tab ${offset === selectedDayOffset ? 'active' : ''}`;
        if (isToday) {
            btn.textContent = selectedDayOffset === 0 ? `• ${formatDayTabLabel(date)}` : 'Today';
        } else {
            btn.textContent = formatDayTabLabel(date);
        }
        if (isToday) todayBtn = btn;
        btn.addEventListener('click', async () => {
            selectedDayOffset = offset;
            buildDayTabs();
            if (currentUser) {
                await loadLoggedInDayForecast(date);
            } else {
                await loadGuestDayForecast(date);
            }
        });
        container.appendChild(btn);
    }

    if (todayBtn && selectedDayOffset === 0) {
        requestAnimationFrame(() => {
            container.scrollLeft = Math.max(0, todayBtn.offsetLeft - 8);
        });
    }
}

async function loadGuestDayForecast(date) {
    byId('loadingDashboardContent')?.classList.remove('hidden');
    byId('loadingDashboardError')?.classList.add('hidden');
    byId('loadingDashboardState')?.classList.remove('hidden');
    byId('guestEmptyState')?.classList.add('hidden');
    byId('dashboardResults')?.classList.add('hidden');

    try {
        await ensureForecastBundles();
        if (!forecastBundles[date]) {
            const loaded = await fetchWeatherRange(date, date);
            forecastBundles = { ...forecastBundles, ...loaded };
        }
        updateWeatherCard(date);

        const cap = Number(byId('guestCapacity')?.value || 5.0);
        const inv = Number(byId('guestInverter')?.value || 5.0);
        const cons = Number(byId('guestConsumption')?.value || 12.0);

        const pred = await apiPredict(date, cap, inv);
        renderDashboard(pred, cons);
    } catch (err) {
        byId('loadingDashboardContent')?.classList.add('hidden');
        const errEl = byId('loadingDashboardError');
        if (errEl) {
            errEl.textContent = err.message || 'Prediction failed.';
            errEl.classList.remove('hidden');
        }
    }
}

async function loadLoggedInDayForecast(date) {
    if (!currentUser) return;
    byId('loadingDashboardContent')?.classList.remove('hidden');
    byId('loadingDashboardError')?.classList.add('hidden');
    byId('loadingDashboardState')?.classList.remove('hidden');
    byId('dashboardResults')?.classList.add('hidden');
    try {
        await ensureForecastBundles();
        if (!forecastBundles[date]) {
            const loaded = await fetchWeatherRange(date, date);
            forecastBundles = { ...forecastBundles, ...loaded };
        }
        updateWeatherCard(date);
        const pred = await apiPredict(date, currentUser.capacity_kwp, currentUser.inverter_kw);
        renderDashboard(pred, currentUser.daily_consumption_kwh);
    } catch (err) {
        byId('loadingDashboardContent')?.classList.add('hidden');
        const errEl = byId('loadingDashboardError');
        if (errEl) {
            errEl.textContent = err.message || 'Prediction failed.';
            errEl.classList.remove('hidden');
        }
    }
}

// ------------------------------------------
// 6. HISTORY VIEW (FIRESTORE VS GUEST 7 DAYS)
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
            const daysSince = daysSinceDate(currentUser.registered_at);
            setText('historyHeading', `${currentUser.system_name} — Daily History`);
            setText('historySubheading', `Tracked daily since registration (${currentUser.registered_at}).`);
            await syncLoggedInHistory();

            const histQuery = query(collection(db, 'users', currentUser.uid, 'history'), orderBy('date', 'desc'));
            const snap = await getDocs(histQuery);
            const items = snap.docs.map(d => d.data());

            badge.textContent = `Day ${daysSince} since registration`;
            badge.classList.remove('hidden');

            items.forEach((item, idx) => {
                const tr = document.createElement('tr');
                tr.className = 'hover:bg-gray-50';
                const dayNum = Math.max(1, Math.round((new Date(item.date) - new Date(currentUser.registered_at)) / 86400000) + 1);
                tr.innerHTML = `
                    <td class="py-2.5 px-3 font-medium text-gray-900 whitespace-nowrap">${escapeHtml(item.date)}</td>
                    <td class="py-2.5 px-3 text-gray-500 whitespace-nowrap">Day ${dayNum}</td>
                    <td class="py-2.5 px-3 text-gray-600 whitespace-nowrap">${fmt(item.capacity_kwp, 1)} kWp / ${fmt(item.inverter_kw, 1)} kW</td>
                    <td class="py-2.5 px-3 font-semibold text-gray-900 whitespace-nowrap">~${fmt(item.total_daily_kwh, 2)} kWh</td>
                    <td class="py-2.5 px-3 text-amber-700 font-medium whitespace-nowrap">${escapeHtml(item.peak_window || '--')}</td>
                    <td class="py-2.5 px-3 text-right">
                        <button type="button" class="view-hist-btn text-xs font-semibold text-gray-900 hover:underline" data-idx="${idx}">View</button>
                    </td>
                `;
                tbody.appendChild(tr);
            });

            tbody.querySelectorAll('.view-hist-btn').forEach(btn => {
                btn.addEventListener('click', () => {
                    const item = items[Number(btn.dataset.idx)];
                    switchView('dashboard');
                    renderDashboard(item.payload, currentUser.daily_consumption_kwh);
                });
            });
        } else {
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
                    <td class="py-2.5 px-3 font-medium text-gray-900 whitespace-nowrap">${escapeHtml(r.date)}</td>
                    <td class="py-2.5 px-3 text-gray-500 whitespace-nowrap">${escapeHtml(r.label)}</td>
                    <td class="py-2.5 px-3 text-gray-600 whitespace-nowrap">${fmt(cap, 1)} kWp / ${fmt(inv, 1)} kW</td>
                    <td class="py-2.5 px-3 font-semibold text-gray-900 whitespace-nowrap">~${fmt(r.pred.total_daily_kwh, 2)} kWh</td>
                    <td class="py-2.5 px-3 text-amber-700 font-medium whitespace-nowrap">${escapeHtml(r.stats.peakWindow)}</td>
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
// 7. VIEW, SITE CONFIG & ADMIN PANEL
// ------------------------------------------
function switchView(viewName) {
    currentView = viewName;
    [
        'viewDashboard', 'viewHistory', 'viewProfile', 'viewAdmin',
        'viewGuide', 'viewAbout', 'viewContact', 'viewPrivacy'
    ].forEach(id => byId(id)?.classList.add('hidden'));

    document.querySelectorAll('.nav-tab').forEach(tab => {
        tab.classList.toggle('active', tab.dataset.view === viewName);
    });
    document.querySelectorAll('.mobile-nav-item[data-view]').forEach(tab => {
        tab.classList.toggle('active', tab.dataset.view === viewName);
    });

    closeMobileSidebar();

    if (viewName === 'dashboard') byId('viewDashboard')?.classList.remove('hidden');
    if (viewName === 'history') {
        byId('viewHistory')?.classList.remove('hidden');
        loadHistoryView();
    }
    if (viewName === 'profile' && currentUser) {
        byId('viewProfile')?.classList.remove('hidden');
        populateProfileForm();
    }
    if (viewName === 'admin' && currentUser?.role === 'admin') {
        byId('viewAdmin')?.classList.remove('hidden');
        loadAdminView();
    }
    if (viewName === 'guide') byId('viewGuide')?.classList.remove('hidden');
    if (viewName === 'about') byId('viewAbout')?.classList.remove('hidden');
    if (viewName === 'contact') byId('viewContact')?.classList.remove('hidden');
    if (viewName === 'privacy') byId('viewPrivacy')?.classList.remove('hidden');
    window.scrollTo({ top: 0, behavior: 'smooth' });
}

function openMobileSidebar() {
    byId('mobileSidebar')?.classList.add('open');
    byId('mobileSidebarBackdrop')?.classList.remove('hidden');
    byId('mobileMenuOpenBtn')?.setAttribute('aria-expanded', 'true');
    document.body.style.overflow = 'hidden';
}

function closeMobileSidebar() {
    byId('mobileSidebar')?.classList.remove('open');
    byId('mobileSidebarBackdrop')?.classList.add('hidden');
    byId('mobileMenuOpenBtn')?.setAttribute('aria-expanded', 'false');
    document.body.style.overflow = '';
}

async function fetchAndApplySiteConfig() {
    try {
        const snap = await getDoc(doc(db, 'site_settings', 'config'));
        if (snap.exists()) {
            siteConfig = { ...siteConfig, ...snap.data() };
        }
    } catch (_) { }

    const annBar = byId('siteAnnouncementBar');
    if (siteConfig.announcement) {
        setText('siteAnnouncementText', siteConfig.announcement);
        annBar?.classList.remove('hidden');
    } else {
        annBar?.classList.add('hidden');
    }

    const maintBar = byId('maintenanceBanner');
    const isAdmin = currentUser?.role === 'admin';
    if (siteConfig.maintenance_mode && !isAdmin) {
        maintBar?.classList.remove('hidden');
    } else {
        maintBar?.classList.add('hidden');
    }

    const regBtn = byId('openRegisterBtn');
    const mobileRegBtn = byId('mobileOpenRegisterBtn');
    if (regBtn) regBtn.classList.toggle('hidden', !siteConfig.registration_enabled);
    if (mobileRegBtn) mobileRegBtn.classList.toggle('hidden', !siteConfig.registration_enabled);
}

function renderAdminCharts(users, dailyAnalytics) {
    lastAdminData = { users, dailyAnalytics };
    const isDark = document.documentElement.classList.contains('dark');
    const tickColor = isDark ? '#94a3b8' : '#64748b';
    const gridColor = isDark ? 'rgba(148, 163, 184, 0.14)' : 'rgba(15, 23, 42, 0.06)';

    // 1. Page Views & Forecast Runs (Last 14 Days)
    const today = todayPK();
    const byDate = Object.fromEntries(dailyAnalytics.map(d => [d.date, d]));
    const labels14 = [];
    const viewsData = [];
    const predsData = [];
    for (let i = 13; i >= 0; i--) {
        const d = addDays(today, -i);
        labels14.push(d.slice(5));
        viewsData.push(Number(byDate[d]?.page_views || 0));
        predsData.push(Number(byDate[d]?.predictions_run || 0));
    }

    const trafficCanvas = byId('adminTrafficChart');
    if (trafficCanvas) {
        if (adminTrafficChart) adminTrafficChart.destroy();
        adminTrafficChart = new Chart(trafficCanvas.getContext('2d'), {
            type: 'line',
            data: {
                labels: labels14,
                datasets: [
                    {
                        label: 'Page Views',
                        data: viewsData,
                        borderColor: '#0284c7',
                        backgroundColor: 'rgba(2, 132, 199, 0.12)',
                        borderWidth: 2.5,
                        fill: true,
                        tension: 0.35,
                        pointRadius: 2.5
                    },
                    {
                        label: 'Predictions Run',
                        data: predsData,
                        borderColor: '#d97706',
                        backgroundColor: 'rgba(217, 119, 6, 0.08)',
                        borderWidth: 2,
                        fill: false,
                        tension: 0.35,
                        pointRadius: 2.5
                    }
                ]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                plugins: { legend: { position: 'top', labels: { color: tickColor, boxWidth: 12, font: { size: 11 } } } },
                scales: {
                    x: { grid: { display: false }, ticks: { color: tickColor, font: { size: 10 } } },
                    y: { beginAtZero: true, grid: { color: gridColor }, ticks: { color: tickColor, precision: 0, font: { size: 10 } } }
                }
            }
        });
    }

    // 2. System Capacity Tiers (Doughnut)
    const small = users.filter(u => Number(u.capacity_kwp) < 5).length;
    const medium = users.filter(u => Number(u.capacity_kwp) >= 5 && Number(u.capacity_kwp) <= 10).length;
    const large = users.filter(u => Number(u.capacity_kwp) > 10).length;

    const capCanvas = byId('adminCapacityChart');
    if (capCanvas) {
        if (adminCapacityChart) adminCapacityChart.destroy();
        adminCapacityChart = new Chart(capCanvas.getContext('2d'), {
            type: 'doughnut',
            data: {
                labels: ['< 5 kWp', '5–10 kWp', '> 10 kWp'],
                datasets: [{
                    data: [small, medium, large],
                    backgroundColor: ['#38bdf8', '#f59e0b', '#10b981'],
                    borderWidth: 0
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                cutout: '62%',
                plugins: { legend: { position: 'bottom', labels: { color: tickColor, boxWidth: 10, font: { size: 11 } } } }
            }
        });
    }

    // 3. Users & Alerts Breakdown (Bar)
    const activeCount = users.filter(u => u.is_active !== false).length;
    const suspendedCount = users.length - activeCount;
    const alertsOnCount = users.filter(u => u.alerts_enabled !== false).length;

    const usersCanvas = byId('adminUsersChart');
    if (usersCanvas) {
        if (adminUsersChart) adminUsersChart.destroy();
        adminUsersChart = new Chart(usersCanvas.getContext('2d'), {
            type: 'bar',
            data: {
                labels: ['Active', 'Suspended', 'Alerts On'],
                datasets: [{
                    label: 'Accounts',
                    data: [activeCount, suspendedCount, alertsOnCount],
                    backgroundColor: ['#10b981', '#ef4444', '#0d9488'],
                    borderRadius: 6
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                plugins: { legend: { display: false } },
                scales: {
                    x: { grid: { display: false }, ticks: { color: tickColor, font: { size: 10 } } },
                    y: { beginAtZero: true, grid: { color: gridColor }, ticks: { color: tickColor, precision: 0, font: { size: 10 } } }
                }
            }
        });
    }
}

async function loadAdminView() {
    if (!currentUser || currentUser.role !== 'admin') return;
    try {
        const usersSnap = await getDocs(collection(db, 'users'));
        const users = usersSnap.docs.map(d => ({ id: d.id, ...d.data() }));
        users.sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''));

        let dailyAnalytics = [];
        try {
            const analyticsSnap = await getDocs(collection(db, 'analytics_daily'));
            dailyAnalytics = analyticsSnap.docs.map(d => d.data());
        } catch (_) { }

        const totalViews = dailyAnalytics.reduce((sum, d) => sum + Number(d.page_views || 0), 0);
        const totalPreds = users.reduce((sum, u) => sum + Number(u.prediction_count || 0), 0);
        setText('adminStatUsers', users.length);
        setText('adminStatActive', users.filter(u => u.is_active !== false).length);
        setText('adminStatPreds', totalPreds);
        setText('adminStatViews', totalViews);

        renderAdminCharts(users, dailyAnalytics);

        byId('adminMaintenanceMode').checked = Boolean(siteConfig.maintenance_mode);
        byId('adminRegistrationEnabled').checked = siteConfig.registration_enabled !== false;
        byId('adminDropThreshold').value = Number(siteConfig.drop_threshold_pct || 25);
        byId('adminAnnouncement').value = siteConfig.announcement || '';
        setText('adminSettingsMsg', '');

        const tbody = byId('adminUsersTableBody');
        tbody.replaceChildren();
        users.forEach(u => {
            const tr = document.createElement('tr');
            tr.className = 'hover:bg-gray-50';
            const isSelf = u.uid === currentUser.uid;
            const daysSince = u.registered_at ? daysSinceDate(u.registered_at) : 1;
            const roleBadge = u.role === 'admin'
                ? '<span class="status-badge peak">Admin</span>'
                : '<span class="status-badge low">User</span>';
            const statusBadge = u.is_active !== false
                ? '<span class="status-badge active">Active</span>'
                : '<span class="status-badge night">Suspended</span>';

            tr.innerHTML = `
                <td class="py-2.5 px-3">
                    <div class="font-semibold text-gray-900">${escapeHtml(u.username)} ${roleBadge}</div>
                    <div class="text-[11px] text-gray-500">${Number(u.prediction_count || 0)} saved days</div>
                </td>
                <td class="py-2.5 px-3 text-gray-600">
                    <div>${escapeHtml(u.system_name)}</div>
                    <div class="text-[11px] text-gray-400">${fmt(u.capacity_kwp, 1)} kWp / ${fmt(u.inverter_kw, 1)} kW</div>
                </td>
                <td class="py-2.5 px-3 text-gray-500 whitespace-nowrap">
                    <div>${escapeHtml(u.registered_at)}</div>
                    <div class="text-[11px]">Day ${daysSince}</div>
                </td>
                <td class="py-2.5 px-3">${statusBadge}</td>
                <td class="py-2.5 px-3 text-right whitespace-nowrap space-x-2">
                    ${isSelf ? '<span class="text-[11px] text-gray-400">Current</span>' : `
                        <button type="button" class="admin-toggle-active text-xs font-semibold text-gray-700 hover:underline" data-id="${u.uid}" data-active="${u.is_active !== false}">
                            ${u.is_active !== false ? 'Suspend' : 'Activate'}
                        </button>
                        <button type="button" class="admin-toggle-role text-xs font-semibold text-amber-700 hover:underline" data-id="${u.uid}" data-role="${u.role}">
                            ${u.role === 'admin' ? 'Demote' : 'Make Admin'}
                        </button>
                        <button type="button" class="admin-del-user text-xs font-semibold text-red-600 hover:underline" data-id="${u.uid}" data-name="${escapeHtml(u.username)}">
                            Delete
                        </button>
                    `}
                </td>
            `;
            tbody.appendChild(tr);
        });

        tbody.querySelectorAll('.admin-toggle-active').forEach(btn => {
            btn.addEventListener('click', async () => {
                const uid = btn.dataset.id;
                const currentlyActive = btn.dataset.active === 'true';
                await updateDoc(doc(db, 'users', uid), { is_active: !currentlyActive });
                showToast({ type: 'info', icon: 'fa-user-shield', title: 'User Updated', message: `Account ${!currentlyActive ? 'activated' : 'suspended'}.` });
                await loadAdminView();
            });
        });

        tbody.querySelectorAll('.admin-toggle-role').forEach(btn => {
            btn.addEventListener('click', async () => {
                const uid = btn.dataset.id;
                const newRole = btn.dataset.role === 'admin' ? 'user' : 'admin';
                await updateDoc(doc(db, 'users', uid), { role: newRole });
                showToast({ type: 'info', icon: 'fa-shield-halved', title: 'Role Updated', message: `User role set to ${newRole}.` });
                await loadAdminView();
            });
        });

        tbody.querySelectorAll('.admin-del-user').forEach(btn => {
            btn.addEventListener('click', async () => {
                const uid = btn.dataset.id;
                const uname = btn.dataset.name;
                await deleteDoc(doc(db, 'users', uid));
                showToast({ type: 'warning', icon: 'fa-trash', title: 'User Deleted', message: `Removed ${uname} from Firestore.` });
                await loadAdminView();
            });
        });
    } catch (err) {
        showToast({ type: 'danger', icon: 'fa-circle-exclamation', title: 'Admin Error', message: err.message });
    }
}

function populateProfileForm() {
    if (!currentUser) return;
    const daysSince = daysSinceDate(currentUser.registered_at);
    byId('profSystemName').value = currentUser.system_name;
    byId('profCapacity').value = currentUser.capacity_kwp;
    byId('profInverter').value = currentUser.inverter_kw;
    byId('profConsumption').value = currentUser.daily_consumption_kwh;
    byId('profAlertsEnabled').checked = Boolean(currentUser.alerts_enabled);
    setText('profileMetaInfo', `Signed in as ${currentUser.username} · Registered ${currentUser.registered_at} (Day ${daysSince})`);
    setText('profileStatusMsg', '');
}

async function applyAuthState() {
    await fetchAndApplySiteConfig();
    if (currentUser) {
        byId('guestAuthActions')?.classList.add('hidden');
        byId('userAuthActions')?.classList.remove('hidden');
        byId('navProfileTab')?.classList.remove('hidden');
        byId('navAdminTab')?.classList.toggle('hidden', currentUser.role !== 'admin');
        setText('navUsername', currentUser.role === 'admin' ? `${currentUser.username} (Admin)` : currentUser.username);

        byId('mobileGuestAuthActions')?.classList.add('hidden');
        byId('mobileUserAuthActions')?.classList.remove('hidden');
        byId('mobileNavProfileTab')?.classList.remove('hidden');
        byId('mobileNavAdminTab')?.classList.toggle('hidden', currentUser.role !== 'admin');
        setText('mobileNavUsername', currentUser.role === 'admin' ? `${currentUser.username} (Admin)` : currentUser.username);

        byId('guestSystemCard')?.classList.add('hidden');
        byId('guestEmptyState')?.classList.add('hidden');
        byId('loggedInDayBar')?.classList.remove('hidden');
        byId('loggedInDayBar')?.classList.add('flex');
        setText('loggedInSystemSummary', `${currentUser.system_name} · ${fmt(currentUser.capacity_kwp, 1)} kWp / ${fmt(currentUser.inverter_kw, 1)} kW`);

        selectedDayOffset = 0;
        buildDayTabs();
        if (currentUser.alerts_enabled && 'Notification' in window && Notification.permission === 'default') {
            Notification.requestPermission().catch(() => { });
        }
        await loadLoggedInDayForecast(todayPK());
        await evaluateAlerts(currentUser.capacity_kwp, currentUser.inverter_kw, currentUser.alerts_enabled);
        syncLoggedInHistory();
    } else {
        byId('guestAuthActions')?.classList.remove('hidden');
        byId('userAuthActions')?.classList.add('hidden');
        byId('navProfileTab')?.classList.add('hidden');
        byId('navAdminTab')?.classList.add('hidden');

        byId('mobileGuestAuthActions')?.classList.remove('hidden');
        byId('mobileUserAuthActions')?.classList.add('hidden');
        byId('mobileNavProfileTab')?.classList.add('hidden');
        byId('mobileNavAdminTab')?.classList.add('hidden');

        byId('loggedInDayBar')?.classList.remove('hidden');
        byId('loggedInDayBar')?.classList.add('flex');
        setText('loggedInSystemSummary', 'Guest Mode · Today & Tomorrow forecast, past 7 days history');

        byId('alertsSection')?.classList.add('hidden');
        byId('dashboardResults')?.classList.add('hidden');
        byId('loadingDashboardState')?.classList.add('hidden');
        byId('guestSystemCard')?.classList.remove('hidden');
        byId('guestEmptyState')?.classList.remove('hidden');

        selectedDayOffset = 0;
        buildDayTabs();
        ensureForecastBundles().then(() => updateWeatherCard(todayPK())).catch(() => { });
        if (currentView === 'profile' || currentView === 'admin') switchView('dashboard');
    }
}

// ------------------------------------------
// 8. EXCEL EXPORT, TEST TOAST, THEME & MODAL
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
    const peakText = byId('resultPeakWindow')?.textContent;
    const peakWindow = peakText && peakText !== '--' ? peakText : '11:00–14:00';
    const sampleDropKwh = currentUser ? fmt(currentUser.capacity_kwp * 2.3, 1) : '11.5';

    showToast({
        type: 'warning',
        icon: 'fa-bell',
        title: `Test Alert: Low Solar Tomorrow (~${sampleDropKwh} kWh)`,
        message: `Run heavy appliances during ${peakWindow}.`,
        durationMs: 7500
    });

    if ('Notification' in window) {
        if (Notification.permission === 'default') {
            await Notification.requestPermission().catch(() => { });
        }
        if (Notification.permission === 'granted') {
            new Notification('Test Solar Alert', {
                body: `Low solar tomorrow (~${sampleDropKwh} kWh). Peak hours: ${peakWindow}.`
            });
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

function syncThemeButtonUI() {
    const isDark = document.documentElement.classList.contains('dark');
    const icon = byId('themeToggleIcon');
    const label = byId('themeToggleLabel');
    const mIcon = byId('mobileThemeIcon');
    const mLabel = byId('mobileThemeLabel');
    if (icon) icon.className = isDark ? 'fa-solid fa-sun text-amber-400' : 'fa-solid fa-moon text-indigo-500';
    if (label) label.textContent = isDark ? 'Light' : 'Dark';
    if (mIcon) mIcon.className = isDark ? 'fa-solid fa-sun w-4 text-center text-amber-400' : 'fa-solid fa-moon w-4 text-center text-indigo-500';
    if (mLabel) mLabel.textContent = isDark ? 'Switch to Light Mode' : 'Switch to Dark Mode';
}

function toggleTheme() {
    const isDark = document.documentElement.classList.toggle('dark');
    localStorage.setItem('solar_theme', isDark ? 'dark' : 'light');
    syncThemeButtonUI();
    if (latestPrediction?.hourly) renderChart(latestPrediction.hourly);
    if (lastAdminData && currentView === 'admin') renderAdminCharts(lastAdminData.users, lastAdminData.dailyAnalytics);
}

// ------------------------------------------
// 9. INITIALIZATION
// ------------------------------------------
document.addEventListener('DOMContentLoaded', () => {
    setTimeout(() => {
        byId('siteSplash')?.classList.add('hide');
    }, 1150);
    wakeUpServer();
    syncThemeButtonUI();
    trackAnalytics('page_views');
    byId('themeToggleBtn')?.addEventListener('click', toggleTheme);
    byId('dayTabsScrollLeft')?.addEventListener('click', () => {
        byId('dayTabsContainer')?.scrollBy({ left: -240, behavior: 'smooth' });
    });
    byId('dayTabsScrollRight')?.addEventListener('click', () => {
        byId('dayTabsContainer')?.scrollBy({ left: 240, behavior: 'smooth' });
    });



    document.querySelectorAll('.nav-tab').forEach(btn => {
        btn.addEventListener('click', () => switchView(btn.dataset.view));
    });
    document.querySelectorAll('.mobile-nav-item[data-view], .footer-nav-link[data-view]').forEach(btn => {
        btn.addEventListener('click', () => switchView(btn.dataset.view));
    });
    byId('brandLink')?.addEventListener('click', e => { e.preventDefault(); switchView('dashboard'); });

    byId('mobileMenuOpenBtn')?.addEventListener('click', openMobileSidebar);
    byId('mobileMenuCloseBtn')?.addEventListener('click', closeMobileSidebar);
    byId('mobileSidebarBackdrop')?.addEventListener('click', closeMobileSidebar);
    byId('mobileThemeToggleBtn')?.addEventListener('click', () => { toggleTheme(); closeMobileSidebar(); });
    byId('mobileTestNotificationBtn')?.addEventListener('click', () => { triggerTestNotification(); closeMobileSidebar(); });
    byId('mobileOpenLoginBtn')?.addEventListener('click', () => { closeMobileSidebar(); openAuthModal('login'); });
    byId('mobileOpenRegisterBtn')?.addEventListener('click', () => { closeMobileSidebar(); openAuthModal('register'); });
    byId('mobileLogoutBtn')?.addEventListener('click', async () => {
        closeMobileSidebar();
        await signOut(auth);
        currentUser = null;
        await applyAuthState();
    });

    byId('contactForm')?.addEventListener('submit', e => {
        e.preventDefault();
        const name = byId('contactName')?.value.trim() || 'User';
        setText('contactStatusMsg', 'Thank you! Your message has been recorded.');
        showToast({ type: 'info', icon: 'fa-envelope-circle-check', title: 'Message Sent', message: `Thanks ${name}, we received your inquiry.` });
        e.target.reset();
    });

    byId('openLoginBtn')?.addEventListener('click', () => openAuthModal('login'));
    byId('openRegisterBtn')?.addEventListener('click', () => openAuthModal('register'));
    byId('closeAuthModalBtn')?.addEventListener('click', () => byId('authModal')?.classList.add('hidden'));
    byId('tabLoginMode')?.addEventListener('click', () => setAuthModalMode('login'));
    byId('tabRegisterMode')?.addEventListener('click', () => setAuthModalMode('register'));

    // Firebase Login
    byId('loginForm')?.addEventListener('submit', async e => {
        e.preventDefault();
        setText('loginError', '');
        try {
            const email = toAuthEmail(byId('loginUsername').value);
            const password = byId('loginPassword').value;
            await signInWithEmailAndPassword(auth, email, password);
            byId('authModal')?.classList.add('hidden');
        } catch (err) {
            setText('loginError', 'Invalid email/username or password.');
        }
    });

    // Firebase Register
    byId('registerForm')?.addEventListener('submit', async e => {
        e.preventDefault();
        setText('registerError', '');
        try {
            await fetchAndApplySiteConfig();
            if (!siteConfig.registration_enabled) {
                throw new Error('New user registrations are currently disabled by the administrator.');
            }
            const rawInput = byId('regUsername').value.trim();
            const email = toAuthEmail(rawInput);
            const username = toDisplayUsername(rawInput);
            const password = byId('regPassword').value;
            const alertsChecked = byId('regAlerts').checked;
            if (alertsChecked && 'Notification' in window && Notification.permission === 'default') {
                Notification.requestPermission().catch(() => { });
            }

            const cred = await createUserWithEmailAndPassword(auth, email, password);
            const userDoc = {
                uid: cred.user.uid,
                username,
                email,
                role: 'user',
                is_active: true,
                system_name: byId('regSystemName').value.trim() || 'Home Solar',
                capacity_kwp: Number(byId('regCapacity').value),
                inverter_kw: Number(byId('regInverter').value),
                daily_consumption_kwh: Number(byId('regConsumption').value),
                alerts_enabled: alertsChecked,
                registered_at: todayPK(),
                created_at: new Date().toISOString(),
                prediction_count: 0
            };
            await setDoc(doc(db, 'users', cred.user.uid), userDoc);
            currentUser = userDoc;
            byId('authModal')?.classList.add('hidden');
            await applyAuthState();
        } catch (err) {
            setText('registerError', err.message || 'Registration failed.');
        }
    });

    // Firebase Logout
    byId('logoutBtn')?.addEventListener('click', async () => {
        await signOut(auth);
        currentUser = null;
        await applyAuthState();
    });

    // Profile Update
    byId('profileForm')?.addEventListener('submit', async e => {
        e.preventDefault();
        if (!currentUser) return;
        const alertsChecked = byId('profAlertsEnabled').checked;
        if (alertsChecked && 'Notification' in window && Notification.permission === 'default') {
            Notification.requestPermission().catch(() => { });
        }
        const updates = {
            system_name: byId('profSystemName').value.trim(),
            capacity_kwp: Number(byId('profCapacity').value),
            inverter_kw: Number(byId('profInverter').value),
            daily_consumption_kwh: Number(byId('profConsumption').value),
            alerts_enabled: alertsChecked
        };
        await updateDoc(doc(db, 'users', currentUser.uid), updates);
        currentUser = { ...currentUser, ...updates };
        setText('profileStatusMsg', 'Settings saved.');
        setText('loggedInSystemSummary', `${currentUser.system_name} · ${fmt(currentUser.capacity_kwp, 1)} kWp / ${fmt(currentUser.inverter_kw, 1)} kW`);
        await evaluateAlerts(currentUser.capacity_kwp, currentUser.inverter_kw, currentUser.alerts_enabled);
        await loadLoggedInDayForecast(addDays(todayPK(), selectedDayOffset));
    });

    // Guest Prediction Submit
    byId('guestPredictionForm')?.addEventListener('submit', async e => {
        e.preventDefault();
        setText('guestErrorMsg', '');
        const btn = byId('guestPredictBtn');
        const loader = byId('guestBtnLoader');
        btn.disabled = true;
        loader.style.display = 'inline-block';

        try {
            const today = todayPK();
            const targetDate = addDays(today, selectedDayOffset > 1 ? 0 : selectedDayOffset);
            await loadGuestDayForecast(targetDate);
            const cap = Number(byId('guestCapacity').value);
            const inv = Number(byId('guestInverter').value);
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
    byId('refreshAdminBtn')?.addEventListener('click', loadAdminView);

    // Admin Site Settings
    byId('adminSettingsForm')?.addEventListener('submit', async e => {
        e.preventDefault();
        if (!currentUser || currentUser.role !== 'admin') return;
        const newSettings = {
            maintenance_mode: byId('adminMaintenanceMode').checked,
            registration_enabled: byId('adminRegistrationEnabled').checked,
            drop_threshold_pct: Number(byId('adminDropThreshold').value),
            announcement: byId('adminAnnouncement').value.trim()
        };
        await setDoc(doc(db, 'site_settings', 'config'), newSettings, { merge: true });
        setText('adminSettingsMsg', 'Settings saved.');
        await fetchAndApplySiteConfig();
        showToast({ type: 'info', icon: 'fa-check', title: 'Site Settings Updated', message: 'Saved to Firestore.' });
    });

    // Auth State Listener
    onAuthStateChanged(auth, async fbUser => {
        if (fbUser) {
            const userSnap = await getDoc(doc(db, 'users', fbUser.uid));
            if (userSnap.exists()) {
                const data = userSnap.data();
                if (data.is_active === false) {
                    await signOut(auth);
                    currentUser = null;
                    showToast({ type: 'danger', icon: 'fa-ban', title: 'Account Suspended', message: 'Contact an administrator.' });
                } else {
                    currentUser = { uid: fbUser.uid, ...data };
                }
            } else {
                // Fallback if Auth user exists without Firestore profile doc
                currentUser = {
                    uid: fbUser.uid,
                    username: toDisplayUsername(fbUser.email),
                    email: fbUser.email,
                    role: 'user',
                    is_active: true,
                    system_name: 'My Solar System',
                    capacity_kwp: 5.0,
                    inverter_kw: 5.0,
                    daily_consumption_kwh: 12.0,
                    alerts_enabled: true,
                    registered_at: todayPK(),
                    created_at: new Date().toISOString(),
                    prediction_count: 0
                };
                await setDoc(doc(db, 'users', fbUser.uid), currentUser);
            }
        } else {
            currentUser = null;
        }
        await applyAuthState();
    });
});
