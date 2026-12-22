// ==========================================
// SOLAR FORECAST — FIREBASE + XGBOOST CLIENT
// ==========================================

import { initializeApp } from "https://www.gstatic.com/firebasejs/13.5.0/firebase-app.js";
import {
    getAuth,
    onAuthStateChanged,
    signInWithEmailAndPassword,
    createUserWithEmailAndPassword,
    sendPasswordResetEmail,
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
let latestConsumptionKwh = 12.0;
let chartUnit = 'kwh';
let yieldChartInstance = null;
let genVsConsChartInstance = null;
let analyticsTrendChartInstance = null;
let adminTrafficChart = null;
let adminCapacityChart = null;
let adminUsersChart = null;
let lastAdminData = null;
let cachedHistoryRows = [];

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

        const tempArr = (h.temperature_2m || []).map(Number).filter(Number.isFinite);
        const minTemp = tempArr.length ? Math.min(...tempArr) : null;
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

        const impactEl = byId('weatherImpactSummary');
        if (impactEl) {
            let msg = '';
            if (rain >= 2) {
                msg = `Rainfall (${fmt(rain, 1)} mm) and cloud cover (${fmt(avgClouds, 0)}%) are likely to lower daytime solar output.`;
            } else if (avgClouds >= 60) {
                msg = `Heavy daylight cloud cover (~${fmt(avgClouds, 0)}%) is expected to reduce irradiance and solar generation.`;
            } else if (avgClouds >= 30) {
                msg = `Partly cloudy conditions (~${fmt(avgClouds, 0)}%) may cause moderate fluctuations around peak hours.`;
            } else {
                msg = `Mostly clear skies (~${fmt(avgClouds, 0)}% clouds) with peak GTI of ${fmt(peakGti, 0)} W/m² favor strong generation.`;
            }
            if (maxTemp >= 38) msg += ` High heat (${fmt(maxTemp, 1)} °C) can slightly reduce panel efficiency.`;
            const span = impactEl.querySelector('span');
            if (span) span.textContent = msg;
        }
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

const WEATHER_CACHE_KEY = 'solar_weather_cache_v1';
let weatherLastFetchedAt = null;

function readWeatherCache() {
    try {
        return JSON.parse(localStorage.getItem(WEATHER_CACHE_KEY) || '{}');
    } catch (_) {
        return {};
    }
}

function writeWeatherCache(cache) {
    try {
        const keys = Object.keys(cache).sort().slice(-30);
        const pruned = {};
        for (const k of keys) pruned[k] = cache[k];
        localStorage.setItem(WEATHER_CACHE_KEY, JSON.stringify(pruned));
    } catch (_) { }
}

function weatherCacheTtlMs(dateStr) {
    // Only previous days are stored permanently; today/tomorrow/future are not cached
    return dateStr < todayPK() ? Infinity : 0;
}

function formatWeatherTimestamp(isoOrMs) {
    if (!isoOrMs) return '--';
    return new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Karachi', hour: '2-digit', minute: '2-digit'
    }).format(new Date(isoOrMs));
}

async function fetchWeatherRange(startDate, endDate, { forceRefresh = false } = {}) {
    const diffDays = Math.round((new Date(endDate) - new Date(startDate)) / 86400000) + 1;
    const cache = readWeatherCache();
    const now = Date.now();

    if (!forceRefresh) {
        const cachedBundles = {};
        let allFresh = true;
        let newestTs = 0;
        for (let i = 0; i < diffDays; i++) {
            const d = addDays(startDate, i);
            const entry = cache[d];
            if (entry && entry.bundle && (now - Number(entry.fetchedAt || 0)) < weatherCacheTtlMs(d)) {
                cachedBundles[d] = entry.bundle;
                newestTs = Math.max(newestTs, Number(entry.fetchedAt || 0));
            } else {
                allFresh = false;
                break;
            }
        }
        if (allFresh && Object.keys(cachedBundles).length === diffDays) {
            weatherLastFetchedAt = newestTs || now;
            setText('weatherUpdatedLabel', `Updated: ${formatWeatherTimestamp(weatherLastFetchedAt)} (cached)`);
            return cachedBundles;
        }
    }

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
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 12000);
    let res;
    try {
        res = await fetch(`https://api.open-meteo.com/v1/forecast?${params}`, { signal: controller.signal });
    } catch (err) {
        if (err.name === 'AbortError') throw new Error('Weather request timed out. Please retry.');
        throw err;
    } finally {
        clearTimeout(timeoutId);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new Error(data.reason || 'Weather forecast unavailable.');
    const split = splitWeatherRange(data, startDate, diffDays);
    const fetchedAt = Date.now();
    weatherLastFetchedAt = fetchedAt;
    for (const [d, bundle] of Object.entries(split)) {
        cache[d] = { bundle, fetchedAt };
    }
    writeWeatherCache(cache);
    setText('weatherUpdatedLabel', `Updated: ${formatWeatherTimestamp(fetchedAt)}`);
    return split;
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
let apiBlockedByClient = false;

function clientPhysicsEstimate(bundle, capacityKwp, inverterKw) {
    const hourly = bundle.hourly || {};
    const count = hourly.time?.length || 24;
    const PR = 0.85;
    const NOCT = 45.0;
    const TEMP_COEFF = -0.0035;

    const resultHourly = [];
    let totalKwh = 0;

    for (let i = 0; i < count; i++) {
        const time = hourly.time?.[i] || `${bundle.date}T00:00:00`;
        const gti = Math.max(0, Number(hourly.global_tilted_irradiance?.[i]) || 0);
        const temp = Number(hourly.temperature_2m?.[i]) || 25.0;
        const cloud = Number(hourly.cloud_cover?.[i]) || 0;

        const cellTemp = temp + ((NOCT - 20) / 800) * gti;
        const tempFactor = Math.max(0, 1 + TEMP_COEFF * (cellTemp - 25));
        const dc = (capacityKwp * gti / 1000) * PR * tempFactor;
        const ac = Math.min(inverterKw, Math.max(0, dc));

        totalKwh += ac;
        resultHourly.push({
            time: time.length === 16 ? `${time}:00` : time,
            irradiance_w_m2: Math.round(gti * 1000) / 1000,
            temperature_c: Math.round(temp * 100) / 100,
            cloud_cover_pct: Math.round(cloud * 10) / 10,
            predicted_energy_kwh: Math.round(ac * 1000000) / 1000000,
            physics_energy_kwh: Math.round(ac * 1000000) / 1000000
        });
    }

    const d = bundle.daily || {};
    return {
        date: bundle.date,
        timezone: 'Asia/Karachi',
        method: 'client_physics_estimate',
        method_note: 'Client-side physics estimate (API blocked by browser ad blocker or extension).',
        system: { capacity_kwp: capacityKwp, inverter_kw: inverterKw },
        total_daily_kwh: Math.round(totalKwh * 10000) / 10000,
        physics_total_kwh: Math.round(totalKwh * 10000) / 10000,
        hourly: resultHourly,
        outlook: {
            max_temperature_c: Number(d.temperature_2m_max?.[0] ?? 0),
            precipitation_mm: Number(d.precipitation_sum?.[0] ?? 0),
            weather_code: Number(d.weather_code?.[0] ?? 0)
        }
    };
}

async function wakeUpServer() {
    if (serverAwake || apiBlockedByClient) return true;
    if (wakePromise) return wakePromise;
    wakePromise = (async () => {
        let immediateErrors = 0;
        for (let attempt = 1; attempt <= 20; attempt++) {
            try {
                const res = await fetch(`${API_BASE}/health`, { headers: { Accept: 'application/json' } });
                const text = await res.text();
                if (res.ok && !text.trimStart().startsWith('<')) {
                    serverAwake = true;
                    return true;
                }
            } catch (err) {
                immediateErrors++;
                // If the browser/client is blocking the request (e.g. ERR_BLOCKED_BY_CLIENT),
                // fetch throws immediately without any network roundtrip. Stop polling to prevent console flood.
                if (immediateErrors >= 2) {
                    apiBlockedByClient = true;
                    console.warn('API health check blocked by client extension or ad blocker. Fallback enabled.');
                    return false;
                }
            }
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

const PREDICTION_CACHE_KEY = 'solar_prediction_cache_v1';
const PREDICTION_LAT = 29.3956;
const PREDICTION_LON = 71.6836;

function predictionCacheKey(date, capacity, inverter) {
    const cap = Number(capacity || 0).toFixed(2);
    const inv = Number(inverter || 0).toFixed(2);
    return `${PREDICTION_LAT},${PREDICTION_LON}|${cap}|${inv}|${date}`;
}

function readPredictionCache() {
    try {
        return JSON.parse(localStorage.getItem(PREDICTION_CACHE_KEY) || '{}');
    } catch (_) {
        return {};
    }
}

function writePredictionCache(cache) {
    try {
        const today = todayPK();
        const entries = Object.entries(cache)
            .sort((a, b) => {
                // Keep past-day entries permanently prioritized before future entries
                const dateA = a[0].split('|').pop() || '';
                const dateB = b[0].split('|').pop() || '';
                const pastA = dateA < today ? 1 : 0;
                const pastB = dateB < today ? 1 : 0;
                if (pastA !== pastB) return pastB - pastA;
                return Number(b[1]?.fetchedAt || 0) - Number(a[1]?.fetchedAt || 0);
            })
            .slice(0, 120);
        localStorage.setItem(PREDICTION_CACHE_KEY, JSON.stringify(Object.fromEntries(entries)));
    } catch (_) { }
}

function predictionCacheTtlMs(dateStr) {
    // Past days are immutable and saved permanently; today/future refresh every 30 min
    return dateStr < todayPK() ? Infinity : 30 * 60 * 1000;
}

async function fetchServerCachedPrediction(date, capacity, inverter) {
    if (apiBlockedByClient || date >= todayPK()) return null;
    try {
        const params = new URLSearchParams({
            date,
            capacity_kwp: String(Number(capacity || 0).toFixed(2)),
            inverter_kw: String(Number(inverter || 0).toFixed(2))
        });
        const res = await fetch(`${API_BASE}/api/predictions/cached?${params}`, {
            headers: { Accept: 'application/json' }
        });
        if (!res.ok) return null;
        const payload = await res.json();
        if (payload && Array.isArray(payload.hourly)) {
            saveCachedPrediction(date, capacity, inverter, payload);
            return payload;
        }
    } catch (_) { }
    return null;
}

function getCachedPrediction(date, capacity, inverter) {
    // Only previous days are stored/served from cache; today/tomorrow/future always fetch fresh
    if (date >= todayPK()) return null;
    const cache = readPredictionCache();
    const key = predictionCacheKey(date, capacity, inverter);
    const entry = cache[key];
    if (!entry || !entry.payload) return null;
    return entry.payload;
}

function saveCachedPrediction(date, capacity, inverter, payload) {
    // Only save previous days; never cache today, tomorrow, or future days
    if (date >= todayPK()) return;
    if (!payload || !Array.isArray(payload.hourly)) return;
    const cache = readPredictionCache();
    const key = predictionCacheKey(date, capacity, inverter);
    cache[key] = { payload, fetchedAt: Date.now() };
    writePredictionCache(cache);
}

async function apiPredict(date, capacity, inverter, { forceRefresh = false } = {}) {
    if (!forceRefresh) {
        const cached = getCachedPrediction(date, capacity, inverter);
        if (cached) {
            return cached;
        }
        const serverCached = await fetchServerCachedPrediction(date, capacity, inverter);
        if (serverCached) {
            return serverCached;
        }
    }

    if (!serverAwake && !apiBlockedByClient) {
        await wakeUpServer();
    }
    let bundle = forecastBundles[date];
    if (!bundle) {
        const loaded = await fetchWeatherRange(date, date, { forceRefresh });
        forecastBundles = { ...forecastBundles, ...loaded };
        bundle = forecastBundles[date];
    }
    if (!bundle) throw new Error(`Weather data unavailable for ${date}.`);

    if (apiBlockedByClient) {
        const est = clientPhysicsEstimate(bundle, capacity, inverter);
        saveCachedPrediction(date, capacity, inverter, est);
        return est;
    }

    const body = JSON.stringify({
        capacity_kwp: capacity,
        inverter_kw: inverter,
        date: bundle.date,
        hourly: bundle.hourly,
        daily: bundle.daily
    });

    for (let attempt = 1; attempt <= 6; attempt++) {
        try {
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
            saveCachedPrediction(date, capacity, inverter, payload);
            trackAnalytics('predictions_run');
            return payload;
        } catch (err) {
            // Check if blocked by client (ad blocker / privacy extension / network offline)
            if (err.name === 'TypeError' || err.message?.includes('fetch') || err.message?.includes('NetworkError')) {
                apiBlockedByClient = true;
                console.warn('Prediction API blocked or unreachable. Utilizing client physics estimation:', err);
                showToast({
                    type: 'info',
                    icon: 'fa-shield-halved',
                    title: 'Ad Blocker Detected',
                    message: 'API requests are blocked by your browser ad blocker or extension. Using client-side physics estimation. Whitelist solar-predictions.onrender.com for live model predictions.',
                    durationMs: 8000
                });
                const est = clientPhysicsEstimate(bundle, capacity, inverter);
                saveCachedPrediction(date, capacity, inverter, est);
                return est;
            }
            throw err;
        }
    }
    const fallback = clientPhysicsEstimate(bundle, capacity, inverter);
    saveCachedPrediction(date, capacity, inverter, fallback);
    return fallback;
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
function formatShortDayLabel(dateStr, offset) {
    if (offset === -1) return 'Yesterday';
    if (offset === 0) return 'Today';
    if (offset === 1) return 'Tomorrow';
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'UTC' }).format(dt);
}

function formatHour12(hour) {
    const h = Number(hour) % 24;
    if (h === 0) return '12 AM';
    if (h === 12) return '12 PM';
    return h < 12 ? `${h} AM` : `${h - 12} PM`;
}

function hourlyConditionIcon(irradiance, cloud, hour) {
    const isDay = irradiance >= 40 || (hour >= 7 && hour <= 17 && irradiance >= 15);
    if (!isDay) {
        return cloud >= 70 ? '☁️' : '🌙';
    }
    if (cloud >= 75) return '☁️';
    if (cloud >= 35) return '⛅';
    return '☀️';
}

function buildSolarColor(ratio) {
    // 0.0 -> slate-teal (#3b5d7a / #3c6e7c), 0.38 -> sage (#7fae8e), 0.72 -> warm gold (#c99b52), 1.0 -> solar amber (#f5a623)
    const t = Math.max(0, Math.min(1, ratio));
    const stops = [
        { p: 0.0, r: 59, g: 93, b: 122 },
        { p: 0.28, r: 60, g: 110, b: 124 },
        { p: 0.52, r: 127, g: 174, b: 142 },
        { p: 0.78, r: 201, g: 155, b: 82 },
        { p: 1.0, r: 245, g: 166, b: 35 }
    ];
    for (let i = 0; i < stops.length - 1; i++) {
        const a = stops[i];
        const b = stops[i + 1];
        if (t >= a.p && t <= b.p) {
            const local = (t - a.p) / (b.p - a.p);
            const r = Math.round(a.r + (b.r - a.r) * local);
            const g = Math.round(a.g + (b.g - a.g) * local);
            const bl = Math.round(a.b + (b.b - a.b) * local);
            return [r, g, bl];
        }
    }
    return [245, 166, 35];
}

function buildDisplayHourlyRange(hourly, dateStr) {
    // Always expose all 17 hours from 4 AM (04:00) through 8 PM (20:00) inclusive.
    const byHour = new Map();
    (hourly || []).forEach(r => {
        if (!r?.time) return;
        const hr = Number(r.time.slice(11, 13));
        if (Number.isFinite(hr)) byHour.set(hr, r);
    });
    const fallbackDate = dateStr || latestPrediction?.date || todayPK();
    const rows = [];
    for (let hr = 4; hr <= 20; hr++) {
        const existing = byHour.get(hr);
        if (existing) {
            rows.push(existing);
        } else {
            rows.push({
                time: `${fallbackDate}T${String(hr).padStart(2, '0')}:00:00`,
                irradiance_w_m2: 0,
                temperature_c: 0,
                cloud_cover_pct: 0,
                predicted_energy_kwh: 0
            });
        }
    }
    return rows;
}

function renderHourlyHeaderStrip(hourly, peakIdx, isKw) {
    const strip = byId('hourlyHeaderStrip');
    if (!strip) return;
    if (!hourly || !hourly.length) {
        strip.replaceChildren();
        return;
    }
    strip.innerHTML = hourly.map((row, idx) => {
        const hr = Number(row.time.slice(11, 13));
        const val = Math.max(0, Number(row.predicted_energy_kwh || 0));
        const icon = hourlyConditionIcon(Number(row.irradiance_w_m2 || 0), Number(row.cloud_cover_pct || 0), hr);
        const isPeakSlot = peakIdx >= 0 && idx === peakIdx;
        const valLabel = isKw ? `${fmt(val, 2)}` : `${fmt(val, 2)}`;
        return `
            <div class="hourly-strip-item ${isPeakSlot ? 'is-peak' : ''}" title="${escapeHtml(row.time.slice(11, 16))} PKT · GTI ${fmt(row.irradiance_w_m2, 0)} W/m² · ~${fmt(val, 2)} ${isKw ? 'kW' : 'kWh'}">
                <span class="hourly-strip-time">${formatHour12(hr)}</span>
                <span class="hourly-strip-icon" aria-hidden="true">${icon}</span>
                <span class="hourly-strip-val">${valLabel}</span>
            </div>
        `;
    }).join('');
}

function renderChart(hourly) {
    const canvas = byId('hourlyYieldChart');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (yieldChartInstance) yieldChartInstance.destroy();

    const displayHourly = buildDisplayHourlyRange(hourly, latestPrediction?.date);
    const isLight = document.documentElement.classList.contains('light');
    const tickColor = isLight ? '#535a80' : '#a5aac9';
    const gridColor = isLight ? 'rgba(46, 49, 84, 0.10)' : 'rgba(165, 170, 201, 0.12)';
    const fadeBottomColor = isLight ? 'rgba(226, 231, 245, 0.92)' : 'rgba(29, 32, 59, 0.92)';

    const isKw = chartUnit === 'kw';
    setText('hourlyChartSubtitle', isKw
        ? 'Average hourly power output 4 AM – 8 PM (kW = kWh / 1 h, PKT)'
        : 'Predicted energy per hour 4 AM – 8 PM (kWh, PKT)');

    const dataVals = displayHourly.map(r => Math.max(0, Number(r.predicted_energy_kwh || 0)));
    const peakVal = Math.max(...dataVals, 0);
    const peakIdx = peakVal > 0 ? dataVals.indexOf(peakVal) : -1;
    const peakBadge = byId('hourlyPeakBadge');
    if (peakBadge) {
        if (peakIdx >= 0) {
            peakBadge.textContent = `Peak: ${displayHourly[peakIdx].time.slice(11, 16)} · ~${fmt(peakVal, 2)} kW`;
            peakBadge.classList.remove('hidden');
        } else {
            peakBadge.classList.add('hidden');
        }
    }

    renderHourlyHeaderStrip(displayHourly, peakIdx, isKw);

    // Update diagonal-hatched bottom summary strip
    const hatchEl = byId('overviewHatchSummary');
    if (hatchEl && latestPrediction) {
        const cap = Number(latestPrediction.system?.capacity_kwp || 5.0);
        const stats = analyzeHourly(hourly, cap);
        const rain = Number(latestPrediction.outlook?.precipitation_mm ?? 0);
        hatchEl.innerHTML = `
            <span class="overview-hatch-pill"><i class="fa-solid fa-sun text-[#f5a623]"></i> Peak: ${escapeHtml(stats.peakWindow)}</span>
            <span class="overview-hatch-pill"><i class="fa-solid fa-cloud text-[#7fae8e]"></i> Clouds: ${fmt(stats.avgCloud, 0)}%</span>
            <span class="overview-hatch-pill"><i class="fa-solid fa-droplet text-[#5ea0e6]"></i> Rain: ${fmt(rain, 1)} mm</span>
        `;
    }

    // Dynamic horizontal multi-stop gradient (gold/amber peak -> sage transition -> cool slate-teal night/low)
    const getHorizontalGradient = (chart, alpha = 1) => {
        const { ctx: c, chartArea } = chart;
        if (!chartArea) return `rgba(245, 166, 35, ${alpha})`;
        const grad = c.createLinearGradient(chartArea.left, 0, chartArea.right, 0);
        const count = Math.max(1, dataVals.length - 1);
        const maxRef = Math.max(peakVal, 0.1);
        for (let i = 0; i < dataVals.length; i++) {
            const stopPos = i / count;
            const ratio = Math.pow(dataVals[i] / maxRef, 0.78);
            const [r, g, b] = buildSolarColor(ratio);
            grad.addColorStop(stopPos, `rgba(${r}, ${g}, ${b}, ${alpha})`);
        }
        return grad;
    };

    const verticalFadePlugin = {
        id: 'solarVerticalFade',
        afterDatasetsDraw(chart) {
            const { ctx: c, chartArea } = chart;
            if (!chartArea) return;
            const meta = chart.getDatasetMeta(0);
            if (!meta?.data?.length) return;
            c.save();
            // Build clipping path under spline curve
            c.beginPath();
            const first = meta.data[0];
            c.moveTo(first.x, chartArea.bottom);
            for (let i = 0; i < meta.data.length; i++) {
                const p = meta.data[i];
                if (i === 0) {
                    c.lineTo(p.x, p.y);
                } else {
                    const prev = meta.data[i - 1];
                    const cpX = (prev.x + p.x) / 2;
                    c.bezierCurveTo(cpX, prev.y, cpX, p.y, p.x, p.y);
                }
            }
            const last = meta.data[meta.data.length - 1];
            c.lineTo(last.x, chartArea.bottom);
            c.closePath();
            c.clip();

            // Apply smooth vertical fade-down into inner chart backdrop
            const vGrad = c.createLinearGradient(0, chartArea.top, 0, chartArea.bottom);
            vGrad.addColorStop(0.0, 'rgba(29, 32, 59, 0.0)');
            vGrad.addColorStop(0.62, isLight ? 'rgba(226, 231, 245, 0.20)' : 'rgba(29, 32, 59, 0.22)');
            vGrad.addColorStop(1.0, fadeBottomColor);
            c.fillStyle = vGrad;
            c.fillRect(chartArea.left, chartArea.top, chartArea.width, chartArea.height);
            c.restore();
        }
    };

    yieldChartInstance = new Chart(ctx, {
        type: 'line',
        data: {
            labels: displayHourly.map(r => formatHour12(Number(r.time.slice(11, 13)))),
            datasets: [{
                label: isKw ? 'Avg Power (kW)' : 'Energy (kWh)',
                data: dataVals,
                borderColor: context => getHorizontalGradient(context.chart, 0.96),
                backgroundColor: context => getHorizontalGradient(context.chart, isLight ? 0.42 : 0.62),
                borderWidth: 2.5,
                fill: 'origin',
                tension: 0.42,
                pointRadius: dataVals.map((_, i) => (i === peakIdx ? 5 : 2)),
                pointHoverRadius: 6,
                pointBorderWidth: dataVals.map((_, i) => (i === peakIdx ? 2 : 0)),
                pointBorderColor: isLight ? '#ffffff' : '#1d203b',
                pointBackgroundColor: dataVals.map((_, i) => (i === peakIdx ? '#f5a623' : 'rgba(244, 246, 251, 0.55)'))
            }]
        },
        plugins: [verticalFadePlugin],
        options: {
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: {
                legend: { display: false },
                tooltip: {
                    backgroundColor: isLight ? 'rgba(28, 32, 64, 0.94)' : 'rgba(27, 30, 58, 0.95)',
                    titleColor: '#f4f6fb',
                    bodyColor: '#d6daee',
                    borderColor: 'rgba(165, 170, 201, 0.24)',
                    borderWidth: 1,
                    padding: 10,
                    cornerRadius: 10,
                    callbacks: {
                        title: items => {
                            const idx = items[0]?.dataIndex ?? -1;
                            const rawTime = displayHourly[idx]?.time?.slice(11, 16) || items[0]?.label || '';
                            return idx === peakIdx ? `${rawTime} PKT · ★ Peak Hour` : `${rawTime} PKT`;
                        },
                        label: c => {
                            const val = c.parsed.y;
                            return isKw
                                ? `Avg Power: ~${fmt(val, 3)} kW (~${fmt(val, 3)} kWh/h)`
                                : `Energy: ~${fmt(val, 3)} kWh (~${fmt(val, 3)} kW avg)`;
                        },
                        afterLabel: c => {
                            const row = displayHourly[c.dataIndex];
                            if (!row) return '';
                            return `GTI: ${fmt(row.irradiance_w_m2, 0)} W/m² · Clouds: ${fmt(row.cloud_cover_pct, 0)}%`;
                        }
                    }
                }
            },
            scales: {
                x: {
                    grid: { display: false },
                    ticks: {
                        color: tickColor,
                        autoSkip: false,
                        maxRotation: 45,
                        minRotation: 0,
                        font: { size: 10 },
                        callback: function (value) {
                            const label = this.getLabelForValue(value) || '';
                            return window.innerWidth < 640 ? label.replace(' AM', 'a').replace(' PM', 'p') : label;
                        }
                    },
                    title: { display: false }
                },
                y: {
                    beginAtZero: true,
                    grid: { color: gridColor, drawTicks: false },
                    border: { display: false },
                    ticks: { color: tickColor, padding: 8, font: { size: 11 } },
                    title: { display: true, text: isKw ? 'kW' : 'kWh', color: tickColor, font: { size: 11 } }
                }
            }
        }
    });
}

function renderGenVsConsChart(generationKwh, consumptionKwh) {
    const canvas = byId('genVsConsChart');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (genVsConsChartInstance) genVsConsChartInstance.destroy();

    const isLight = document.documentElement.classList.contains('light');
    const tickColor = isLight ? '#535a80' : '#a5aac9';
    const gridColor = isLight ? 'rgba(46, 49, 84, 0.10)' : 'rgba(165, 170, 201, 0.12)';
    const diff = generationKwh - consumptionKwh;

    genVsConsChartInstance = new Chart(ctx, {
        type: 'bar',
        data: {
            labels: ['Predicted Solar', 'Daily Usage', diff >= 0 ? 'Estimated Surplus' : 'Estimated Deficit'],
            datasets: [{
                data: [generationKwh, consumptionKwh, Math.abs(diff)],
                backgroundColor: ['#f5a623', '#3c6e7c', diff >= 0 ? '#7fae8e' : '#f26d6d'],
                borderRadius: 10,
                maxBarThickness: 58
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { display: false },
                tooltip: {
                    backgroundColor: isLight ? 'rgba(28, 32, 64, 0.94)' : 'rgba(27, 30, 58, 0.95)',
                    titleColor: '#f4f6fb',
                    bodyColor: '#d6daee',
                    borderColor: 'rgba(165, 170, 201, 0.24)',
                    borderWidth: 1,
                    cornerRadius: 10,
                    callbacks: { label: c => `~${fmt(c.parsed.y, 2)} kWh` }
                }
            },
            scales: {
                x: { grid: { display: false }, border: { display: false }, ticks: { color: tickColor, font: { size: 11 } } },
                y: { beginAtZero: true, grid: { color: gridColor, drawTicks: false }, border: { display: false }, ticks: { color: tickColor, padding: 6 }, title: { display: true, text: 'kWh', color: tickColor } }
            }
        }
    });
}

function updateDashboardGreeting(targetDate) {
    const hourPK = Number(new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Karachi', hour: '2-digit', hour12: false
    }).format(new Date()));
    const greet = hourPK < 12 ? 'Good morning' : hourPK < 17 ? 'Good afternoon' : 'Good evening';
    const namePart = currentUser?.username ? `, ${currentUser.username}` : '';
    setText('dashboardGreeting', `${greet}${namePart}`);
    setText('dashboardSubtitle', targetDate
        ? `Showing solar forecast for ${formatDayTabLabel(targetDate)} (${targetDate}) · Bahawalpur`
        : 'Here is your solar energy forecast for Bahawalpur.');
    setText('lastUpdatedLabel', new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Karachi', hour: '2-digit', minute: '2-digit'
    }).format(new Date()));
}

function renderDashboard(payload, consumptionKwh) {
    latestPrediction = payload;
    latestConsumptionKwh = Number(consumptionKwh || 12.0);
    updateWeatherCard(payload.date, payload);
    updateDashboardGreeting(payload.date);

    const capacity = payload.system.capacity_kwp;
    const stats = analyzeHourly(payload.hourly, capacity);
    const outlook = payload.outlook || {};
    const peakPowerKw = Math.max(0, Number(stats.peak?.energy || 0));

    // Hero card
    setText('heroForecastDate', `${formatDayTabLabel(payload.date)} · ${payload.date}`);
    setText('resultTotalKwh', `~${fmt(payload.total_daily_kwh, 2)}`);
    setText('resultSummaryLine', `Your ${fmt(capacity, 1)} kWp system is expected to generate approximately ~${fmt(payload.total_daily_kwh, 1)} kWh on ${payload.date}.`);
    setText('weatherBadge', `${weatherDescription(Number(outlook.weather_code))} · ${fmt(outlook.max_temperature_c, 0)}°C`);
    setText('heroPeakHour', stats.peakHour);
    setText('heroMaxPower', `~${fmt(peakPowerKw, 2)} kW`);
    setText('heroCapacity', `${fmt(capacity, 1)} kWp`);
    setText('weatherSummaryShort', `Clouds ${fmt(stats.avgCloud, 0)}% · Rain ${fmt(outlook.precipitation_mm, 1)} mm`);

    // 4 KPI Cards
    const diff = payload.total_daily_kwh - latestConsumptionKwh;
    const cov = latestConsumptionKwh > 0 ? (payload.total_daily_kwh / latestConsumptionKwh) * 100 : 0;

    setText('kpiGeneration', `~${fmt(payload.total_daily_kwh, 2)} kWh`);
    setText('kpiConsumption', `${fmt(latestConsumptionKwh, 1)} kWh`);
    setText('kpiBalance', `~${diff >= 0 ? '+' : '-'}${fmt(Math.abs(diff), 2)} kWh`);

    const balIcon = byId('kpiBalanceIcon');
    if (balIcon) {
        balIcon.className = `icon-badge w-8 h-8 text-xs ${diff >= 0 ? 'badge-green' : 'badge-amber'}`;
    }

    setText('resultPeakWindow', stats.peakWindow);
    setText('guidancePeakWindow', `Peak: ${stats.peakWindow}`);

    // Status badge & surplus explanation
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

    // Solar Insights (computed from real forecast data)
    const insightsEl = byId('solarInsightsList');
    if (insightsEl) {
        const insights = [
            {
                icon: 'fa-chart-simple',
                cls: 'badge-green',
                title: 'Expected Production',
                text: `~${fmt(payload.total_daily_kwh, 2)} kWh forecasted (~${fmt(payload.total_daily_kwh / Math.max(capacity, 0.1), 2)} kWh/kWp specific yield).`
            },
            {
                icon: 'fa-cloud',
                cls: stats.avgCloud >= 50 ? 'badge-amber' : 'badge-blue',
                title: 'Cloud Cover Impact',
                text: `Average daylight cloud cover is ${fmt(stats.avgCloud, 0)}% (${weatherDescription(Number(outlook.weather_code))}).`
            },
            {
                icon: 'fa-clock',
                cls: 'badge-amber',
                title: 'Best 3-Hour Window',
                text: `${stats.peakWindow} is expected to deliver ~${fmt(stats.bestTotal, 2)} kWh (~${fmt(stats.bestTotal / 3, 2)} kW avg).`
            },
            {
                icon: 'fa-scale-balanced',
                cls: diff >= 0 ? 'badge-green' : 'badge-amber',
                title: 'Consumption Balance',
                text: diff >= 0
                    ? `Estimated coverage of ~${fmt(cov, 0)}% with an estimated surplus of ~+${fmt(diff, 1)} kWh.`
                    : `Estimated coverage of ~${fmt(cov, 0)}% with an estimated deficit of ~${fmt(Math.abs(diff), 1)} kWh.`
            }
        ];
        insightsEl.innerHTML = insights.map(it => `
            <div class="sub-tile p-3 flex items-start gap-3">
                <span class="icon-badge ${it.cls} w-8 h-8 text-xs mt-0.5"><i class="fa-solid ${it.icon}"></i></span>
                <div class="min-w-0">
                    <p class="text-xs font-semibold text-gray-900">${escapeHtml(it.title)}</p>
                    <p class="text-xs text-gray-500 mt-0.5">${escapeHtml(it.text)}</p>
                </div>
            </div>
        `).join('');
    }

    // Appliance Scheduling Recommendations
    const appGrid = byId('applianceScheduleGrid');
    if (appGrid) {
        const invKw = Number(payload.system.inverter_kw || capacity);
        const avgPeakKw = stats.bestTotal / 3;
        const appliances = [
            { name: 'Air Conditioner', icon: 'fa-snowflake', estKwh: '1.5–2.2 kWh/hr', reqKw: 1.8 },
            { name: 'Washing Machine', icon: 'fa-shirt', estKwh: '0.5–1.0 kWh/cycle', reqKw: 1.0 },
            { name: 'Water Pump', icon: 'fa-droplet', estKwh: '0.8–1.5 kWh/hr', reqKw: 1.2 },
            { name: 'Electric Iron', icon: 'fa-plug', estKwh: '1.0–1.4 kWh/hr', reqKw: 1.2 }
        ];
        appGrid.innerHTML = appliances.map(ap => {
            const fitsInverter = invKw >= ap.reqKw;
            const goodSolar = avgPeakKw >= ap.reqKw * 0.85;
            const badgeCls = !fitsInverter ? 'danger' : (goodSolar ? 'active' : 'peak');
            const badgeText = !fitsInverter ? 'Exceeds Inverter' : (goodSolar ? 'Good Fit' : 'Partial Solar');
            const reason = !fitsInverter
                ? `Rated ~${ap.reqKw} kW exceeds ${fmt(invKw, 1)} kW inverter limit.`
                : goodSolar
                    ? `Peak window averages ~${fmt(avgPeakKw, 1)} kW, suitable for shifting.`
                    : `Cloudy/moderate peak (~${fmt(avgPeakKw, 1)} kW); stagger with other loads.`;
            return `
                <div class="sub-tile p-3.5 space-y-2">
                    <div class="flex items-center justify-between gap-2">
                        <span class="text-xs font-semibold text-gray-900 flex items-center gap-1.5">
                            <i class="fa-solid ${ap.icon} text-[#16A34A]"></i> ${escapeHtml(ap.name)}
                        </span>
                        <span class="status-badge ${badgeCls}">${badgeText}</span>
                    </div>
                    <p class="text-[11px] text-gray-500">Suggested: <strong class="text-gray-800">${escapeHtml(stats.peakWindow)}</strong> &middot; ${escapeHtml(ap.estKwh)}</p>
                    <p class="text-[11px] text-gray-500">${escapeHtml(reason)}</p>
                </div>
            `;
        }).join('');
    }

    renderChart(payload.hourly);
    renderGenVsConsChart(payload.total_daily_kwh, latestConsumptionKwh);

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
            <td class="py-2 px-2.5 text-gray-800 font-medium tabular-nums">${escapeHtml(h.time.slice(11, 16))}</td>
            <td class="py-2 px-2.5 text-gray-500 tabular-nums">${fmt(h.irradiance_w_m2, 0)} W/m²</td>
            <td class="py-2 px-2.5 text-gray-900 font-semibold tabular-nums">~${fmt(h.predicted_energy_kwh, 3)} kWh</td>
            <td class="py-2 px-2.5 text-right"><span class="status-badge ${badgeCls}">${badgeText}</span></td>
        `;
        tbody.appendChild(tr);
    });

    byId('guestEmptyState')?.classList.add('hidden');
    byId('loadingDashboardState')?.classList.add('hidden');
    byId('expectedGenHeroCard')?.classList.remove('hidden');
    byId('overviewCard')?.classList.remove('hidden');
    byId('forecastFolderGroup')?.classList.remove('standalone');
    const resultsEl = byId('dashboardResults');
    if (resultsEl) resultsEl.classList.remove('hidden');
    buildDayTabs();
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
    const weatherCache = readWeatherCache();
    container.replaceChildren();

    let activeBtn = null;
    for (let offset = -pastDays; offset <= maxFutureOffset; offset++) {
        const date = addDays(today, offset);
        const btn = document.createElement('button');
        btn.type = 'button';
        const isActive = offset === selectedDayOffset;
        btn.className = `day-tab ${isActive ? 'active' : ''}`;
        btn.setAttribute('aria-pressed', String(isActive));

        const dayNum = String(Number(date.slice(8, 10)));
        const dayLabel = formatShortDayLabel(date, offset);
        const bundle = forecastBundles[date] || weatherCache[date]?.bundle || null;

        let icon = '☀️';
        let primaryStat = '--°';
        let secondaryStat = date.slice(5);
        if (bundle?.daily) {
            const code = Number(bundle.daily.weather_code?.[0] ?? 0);
            const maxT = bundle.daily.temperature_2m_max?.[0];
            const temps = (bundle.hourly?.temperature_2m || []).map(Number).filter(Number.isFinite);
            const minT = temps.length ? Math.min(...temps) : null;
            icon = weatherEmoji(code);
            if (Number.isFinite(Number(maxT))) primaryStat = `${fmt(maxT, 0)}°`;
            if (minT !== null && Number.isFinite(minT)) secondaryStat = `${fmt(minT, 0)}°`;
        }
        if (latestPrediction?.date === date && Number.isFinite(Number(latestPrediction.total_daily_kwh))) {
            primaryStat = `${fmt(latestPrediction.total_daily_kwh, 1)} kWh`;
            if (bundle?.daily?.temperature_2m_max?.[0] != null) {
                secondaryStat = `${fmt(bundle.daily.temperature_2m_max[0], 0)}°C`;
            }
        }

        btn.innerHTML = `
            <div class="day-tab-top">
                <span class="day-tab-date">${escapeHtml(dayNum)}</span>
                <span class="day-tab-label">${escapeHtml(dayLabel)}</span>
            </div>
            <div class="day-tab-body">
                <div class="day-tab-icon-wrap">
                    <span class="day-tab-icon" aria-hidden="true">${icon}</span>
                </div>
                <div class="day-tab-stats">
                    <span class="day-tab-primary">${escapeHtml(primaryStat)}</span>
                    <span class="day-tab-secondary">${escapeHtml(secondaryStat)}</span>
                </div>
            </div>
        `;
        if (isActive) activeBtn = btn;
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

    if (activeBtn) {
        requestAnimationFrame(() => {
            const targetLeft = activeBtn.offsetLeft - Math.max(0, (container.clientWidth - activeBtn.clientWidth) / 2);
            container.scrollLeft = Math.max(0, targetLeft);
        });
    }
}

function showDashboardError(message) {
    byId('loadingDashboardContent')?.classList.add('hidden');
    const wrap = byId('loadingDashboardErrorWrap');
    if (wrap) {
        wrap.classList.remove('hidden');
        wrap.classList.add('flex');
    }
    const errEl = byId('loadingDashboardError');
    if (errEl) {
        errEl.textContent = message || 'Prediction failed. Please try again.';
    }
}

function resetDashboardLoading() {
    byId('loadingDashboardContent')?.classList.remove('hidden');
    const wrap = byId('loadingDashboardErrorWrap');
    if (wrap) {
        wrap.classList.add('hidden');
        wrap.classList.remove('flex');
    }
    byId('loadingDashboardState')?.classList.remove('hidden');
    byId('guestEmptyState')?.classList.add('hidden');
    byId('expectedGenHeroCard')?.classList.add('hidden');
    byId('overviewCard')?.classList.add('hidden');
    byId('forecastFolderGroup')?.classList.add('standalone');
    byId('dashboardResults')?.classList.add('hidden');
}

async function loadGuestDayForecast(date, { forceRefresh = false } = {}) {
    resetDashboardLoading();

    try {
        const cap = Number(byId('guestCapacity')?.value || 5.0);
        const inv = Number(byId('guestInverter')?.value || 5.0);
        const cons = Number(byId('guestConsumption')?.value || 12.0);

        // Serve immediately from localStorage or server DB cache for past days (no Open-Meteo/model ping needed)
        if (!forceRefresh) {
            const cachedPred = getCachedPrediction(date, cap, inv)
                || await fetchServerCachedPrediction(date, cap, inv);
            if (cachedPred) {
                if (forecastBundles[date]) updateWeatherCard(date);
                renderDashboard(cachedPred, cons);
                return;
            }
        }

        await ensureForecastBundles();
        if (!forecastBundles[date]) {
            const loaded = await fetchWeatherRange(date, date, { forceRefresh });
            forecastBundles = { ...forecastBundles, ...loaded };
        }
        updateWeatherCard(date);

        const pred = await apiPredict(date, cap, inv, { forceRefresh });
        renderDashboard(pred, cons);
    } catch (err) {
        showDashboardError(err.message || 'Prediction failed.');
    }
}

async function loadLoggedInDayForecast(date, { forceRefresh = false } = {}) {
    if (!currentUser) return;
    resetDashboardLoading();
    try {
        if (!forceRefresh) {
            const cachedPred = getCachedPrediction(date, currentUser.capacity_kwp, currentUser.inverter_kw)
                || await fetchServerCachedPrediction(date, currentUser.capacity_kwp, currentUser.inverter_kw);
            if (cachedPred) {
                if (forecastBundles[date]) updateWeatherCard(date);
                renderDashboard(cachedPred, currentUser.daily_consumption_kwh);
                return;
            }
        }

        await ensureForecastBundles();
        if (!forecastBundles[date]) {
            const loaded = await fetchWeatherRange(date, date, { forceRefresh });
            forecastBundles = { ...forecastBundles, ...loaded };
        }
        updateWeatherCard(date);
        const pred = await apiPredict(date, currentUser.capacity_kwp, currentUser.inverter_kw, { forceRefresh });
        renderDashboard(pred, currentUser.daily_consumption_kwh);
    } catch (err) {
        showDashboardError(err.message || 'Prediction failed.');
    }
}

// ------------------------------------------
// 6. HISTORY VIEW (FIRESTORE VS GUEST 7 DAYS)
// ------------------------------------------
function renderHistoryRows(rows) {
    const tbody = byId('historyTableBody');
    const empty = byId('historyEmpty');
    const tableWrap = byId('historyTableContainer');
    if (!tbody) return;
    tbody.replaceChildren();
    if (!rows.length) {
        tableWrap?.classList.add('hidden');
        empty?.classList.remove('hidden');
        return;
    }
    empty?.classList.add('hidden');
    tableWrap?.classList.remove('hidden');

    rows.forEach((row, idx) => {
        const tr = document.createElement('tr');
        tr.className = 'hover:bg-gray-50';
        const actualText = row.actual_kwh != null ? `${fmt(row.actual_kwh, 2)} kWh` : 'Actual not recorded';
        tr.innerHTML = `
            <td class="py-2.5 px-3 font-medium text-gray-900 whitespace-nowrap tabular-nums">${escapeHtml(row.date)}</td>
            <td class="py-2.5 px-3 text-gray-600 whitespace-nowrap">${fmt(row.capacity_kwp, 1)} kWp / ${fmt(row.inverter_kw, 1)} kW</td>
            <td class="py-2.5 px-3 font-semibold text-gray-900 whitespace-nowrap tabular-nums">~${fmt(row.total_daily_kwh, 2)} kWh</td>
            <td class="py-2.5 px-3 text-gray-500 whitespace-nowrap">${escapeHtml(actualText)}</td>
            <td class="py-2.5 px-3 font-medium text-[#16A34A] whitespace-nowrap tabular-nums">${escapeHtml(row.peak_window || '--')}</td>
            <td class="py-2.5 px-3 text-right">
                <button type="button" class="view-hist-btn text-xs font-semibold text-[#16A34A] hover:underline" data-idx="${idx}">View</button>
            </td>
        `;
        tbody.appendChild(tr);
    });

    tbody.querySelectorAll('.view-hist-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const row = rows[Number(btn.dataset.idx)];
            if (!row?.payload) return;
            switchView('dashboard');
            renderDashboard(row.payload, row.consumption_kwh);
        });
    });
}

async function loadHistoryView() {
    const loading = byId('historyLoading');
    const tableWrap = byId('historyTableContainer');
    const empty = byId('historyEmpty');
    const badge = byId('daysSinceBadge');

    loading?.classList.remove('hidden');
    tableWrap?.classList.add('hidden');
    empty?.classList.add('hidden');

    try {
        if (currentUser) {
            const daysSince = daysSinceDate(currentUser.registered_at);
            setText('historyHeading', `${currentUser.system_name} — Forecast History`);
            setText('historySubheading', `Tracked daily since registration (${currentUser.registered_at}). Actual measured generation is shown only when recorded.`);
            await syncLoggedInHistory();

            const histQuery = query(collection(db, 'users', currentUser.uid, 'history'), orderBy('date', 'desc'));
            const snap = await getDocs(histQuery);
            cachedHistoryRows = snap.docs.map(d => {
                const item = d.data();
                return {
                    date: item.date,
                    capacity_kwp: item.capacity_kwp,
                    inverter_kw: item.inverter_kw,
                    total_daily_kwh: item.total_daily_kwh,
                    actual_kwh: item.actual_kwh ?? null,
                    peak_window: item.peak_window || '--',
                    payload: item.payload,
                    consumption_kwh: currentUser.daily_consumption_kwh
                };
            });
            badge.textContent = `Day ${daysSince}`;
            badge.classList.remove('hidden');
        } else {
            badge.classList.add('hidden');
            const cap = Number(byId('guestCapacity')?.value) || 5.0;
            const inv = Number(byId('guestInverter')?.value) || 5.0;
            const cons = Number(byId('guestConsumption')?.value) || 12.0;

            setText('historyHeading', 'Previous 7 Days Forecast History');
            setText('historySubheading', `Estimated output for a ${fmt(cap, 1)} kWp / ${fmt(inv, 1)} kW system. Actual measured generation is not recorded in guest mode.`);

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
                rows.push({
                    date: d,
                    capacity_kwp: cap,
                    inverter_kw: inv,
                    total_daily_kwh: pred.total_daily_kwh,
                    actual_kwh: null,
                    peak_window: stats.peakWindow,
                    payload: pred,
                    consumption_kwh: cons
                });
            }
            cachedHistoryRows = rows;
        }

        loading?.classList.add('hidden');
        const filterText = (byId('historySearchInput')?.value || '').trim().toLowerCase();
        renderHistoryRows(filterText ? cachedHistoryRows.filter(r => r.date.toLowerCase().includes(filterText)) : cachedHistoryRows);
    } catch (err) {
        if (loading) loading.textContent = err.message || 'Unable to load history.';
    }
}

// ------------------------------------------
// 7. VIEW, SITE CONFIG & ADMIN PANEL
// ------------------------------------------
const VIEW_TITLES = {
    dashboard: 'Dashboard',
    history: 'Forecast History',
    analytics: 'Analytics',
    alerts: 'Alerts & Notifications',
    profile: 'My Solar System',
    admin: 'Admin Console',
    guide: 'App Guide',
    about: 'About',
    contact: 'Contact',
    privacy: 'Privacy Policy'
};

async function loadAnalyticsView() {
    const loading = byId('analyticsLoading');
    const canvas = byId('analyticsTrendChart');
    if (!canvas) return;
    if (loading) loading.classList.remove('hidden');
    try {
        const cap = currentUser ? currentUser.capacity_kwp : (Number(byId('guestCapacity')?.value) || 5.0);
        const inv = currentUser ? currentUser.inverter_kw : (Number(byId('guestInverter')?.value) || 5.0);
        const today = todayPK();
        const start = addDays(today, -6);
        const end = addDays(today, currentUser ? 3 : 1);
        const bundles = await fetchWeatherRange(start, end);
        forecastBundles = { ...forecastBundles, ...bundles };

        const labels = [];
        const values = [];
        let cursor = start;
        while (cursor <= end) {
            if (forecastBundles[cursor]) {
                const pred = await apiPredict(cursor, cap, inv);
                labels.push(formatDayTabLabel(cursor));
                values.push(Number(pred.total_daily_kwh || 0));
            }
            cursor = addDays(cursor, 1);
        }

        if (analyticsTrendChartInstance) analyticsTrendChartInstance.destroy();
        const isLight = document.documentElement.classList.contains('light');
        const tickColor = isLight ? '#535a80' : '#a5aac9';
        const gridColor = isLight ? 'rgba(46, 49, 84, 0.10)' : 'rgba(165, 170, 201, 0.12)';
        analyticsTrendChartInstance = new Chart(canvas.getContext('2d'), {
            type: 'line',
            data: {
                labels,
                datasets: [{
                    label: 'Predicted Daily Energy (kWh)',
                    data: values,
                    borderColor: '#f5a623',
                    backgroundColor: 'rgba(245, 166, 35, 0.16)',
                    borderWidth: 2.5,
                    fill: true,
                    tension: 0.36,
                    pointRadius: 3.5,
                    pointBackgroundColor: '#f5a623'
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                plugins: { legend: { display: false }, tooltip: { callbacks: { label: c => `~${fmt(c.parsed.y, 2)} kWh` } } },
                scales: {
                    x: { grid: { display: false }, ticks: { color: tickColor } },
                    y: { beginAtZero: true, grid: { color: gridColor }, ticks: { color: tickColor }, title: { display: true, text: 'kWh / day', color: tickColor } }
                }
            }
        });
        if (loading) loading.classList.add('hidden');
    } catch (err) {
        if (loading) loading.textContent = err.message || 'Unable to load analytics.';
    }
}

function updateAlertsPermissionUI() {
    const badge = byId('notifPermissionBadge');
    if (!badge) return;
    if (!('Notification' in window)) {
        badge.className = 'status-badge low';
        badge.textContent = 'Unsupported';
    } else if (Notification.permission === 'granted') {
        badge.className = 'status-badge active';
        badge.textContent = 'Enabled';
    } else if (Notification.permission === 'denied') {
        badge.className = 'status-badge danger';
        badge.textContent = 'Blocked';
    } else {
        badge.className = 'status-badge peak';
        badge.textContent = 'Not Requested';
    }
}

function switchView(viewName) {
    if (viewName === 'profile' && !currentUser) {
        showToast({ type: 'warning', icon: 'fa-lock', title: 'Sign In Required', message: 'Please sign in to manage your solar system.' });
        viewName = 'dashboard';
    }
    if (viewName === 'admin' && (!currentUser || currentUser.role !== 'admin')) {
        showToast({ type: 'danger', icon: 'fa-shield-halved', title: 'Access Denied', message: 'Administrator privileges are required.' });
        viewName = 'dashboard';
    }
    currentView = viewName;
    [
        'viewDashboard', 'viewHistory', 'viewAnalytics', 'viewAlerts',
        'viewProfile', 'viewAdmin', 'viewGuide', 'viewAbout', 'viewContact', 'viewPrivacy'
    ].forEach(id => byId(id)?.classList.add('hidden'));

    document.querySelectorAll('.sidebar-item[data-view]').forEach(tab => {
        tab.classList.toggle('active', tab.dataset.view === viewName);
    });
    setText('headerPageTitle', VIEW_TITLES[viewName] || 'Solar Forecast');

    closeMobileSidebar();

    if (viewName === 'dashboard') byId('viewDashboard')?.classList.remove('hidden');
    if (viewName === 'history') {
        byId('viewHistory')?.classList.remove('hidden');
        loadHistoryView();
    }
    if (viewName === 'analytics') {
        byId('viewAnalytics')?.classList.remove('hidden');
        loadAnalyticsView();
    }
    if (viewName === 'alerts') {
        byId('viewAlerts')?.classList.remove('hidden');
        updateAlertsPermissionUI();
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
    byId('appSidebar')?.classList.add('open');
    byId('sidebarBackdrop')?.classList.remove('hidden');
    byId('mobileMenuOpenBtn')?.setAttribute('aria-expanded', 'true');
    document.body.style.overflow = 'hidden';
}

function closeMobileSidebar() {
    byId('appSidebar')?.classList.remove('open');
    byId('sidebarBackdrop')?.classList.add('hidden');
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
        byId('expectedGenHeroCard')?.classList.add('hidden');
        byId('overviewCard')?.classList.add('hidden');
        byId('forecastFolderGroup')?.classList.add('standalone');
        byId('loadingDashboardState')?.classList.add('hidden');
        byId('guestSystemCard')?.classList.remove('hidden');
        byId('guestEmptyState')?.classList.remove('hidden');

        selectedDayOffset = 0;
        buildDayTabs();
        ensureForecastBundles().then(() => { updateWeatherCard(todayPK()); buildDayTabs(); }).catch(() => { });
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
    const isLight = document.documentElement.classList.contains('light');
    const icon = byId('themeToggleIcon');
    const label = byId('themeToggleLabel');
    const mIcon = byId('mobileThemeIcon');
    const mLabel = byId('mobileThemeLabel');
    if (icon) icon.className = isLight ? 'fa-solid fa-moon text-[#3b5d7a]' : 'fa-solid fa-sun text-[#f5a623]';
    if (label) label.textContent = isLight ? 'Dark' : 'Light';
    if (mIcon) mIcon.className = isLight ? 'fa-solid fa-moon w-4 text-center text-[#3b5d7a]' : 'fa-solid fa-sun w-4 text-center text-[#f5a623]';
    if (mLabel) mLabel.textContent = isLight ? 'Switch to Indigo Dark' : 'Switch to Light Mode';
}

function toggleTheme() {
    const isCurrentlyLight = document.documentElement.classList.contains('light');
    if (isCurrentlyLight) {
        document.documentElement.classList.remove('light');
        document.documentElement.classList.add('dark');
        localStorage.setItem('solar_theme', 'dark');
    } else {
        document.documentElement.classList.remove('dark');
        document.documentElement.classList.add('light');
        localStorage.setItem('solar_theme', 'light');
    }
    syncThemeButtonUI();
    if (latestPrediction?.hourly) {
        renderChart(latestPrediction.hourly);
        renderGenVsConsChart(latestPrediction.total_daily_kwh, latestConsumptionKwh);
    }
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

    // Add time update functionality for navbar time display
    function updateCurrentTimeDisplay() {
        const now = new Date();
        const hours = String(now.getHours()).padStart(2, '0');
        const minutes = String(now.getMinutes()).padStart(2, '0');
        setText('current_time_display', `${hours}:${minutes}`);
    }
    setInterval(updateCurrentTimeDisplay, 1000);
    updateCurrentTimeDisplay();

    byId('themeToggleBtn')?.addEventListener('click', toggleTheme);
    byId('dayTabsScrollLeft')?.addEventListener('click', () => {
        byId('dayTabsContainer')?.scrollBy({ left: -240, behavior: 'smooth' });
    });
    byId('dayTabsScrollRight')?.addEventListener('click', () => {
        byId('dayTabsContainer')?.scrollBy({ left: 240, behavior: 'smooth' });
    });

    document.querySelectorAll('.sidebar-item[data-view], .footer-nav-link[data-view]').forEach(btn => {
        btn.addEventListener('click', () => switchView(btn.dataset.view));
    });
    byId('brandLink')?.addEventListener('click', e => { e.preventDefault(); switchView('dashboard'); });

    byId('desktopSidebarToggleBtn')?.addEventListener('click', () => {
        byId('appSidebar')?.classList.toggle('collapsed');
    });
    byId('mobileMenuOpenBtn')?.addEventListener('click', openMobileSidebar);
    byId('mobileSidebarCloseBtn')?.addEventListener('click', closeMobileSidebar);
    byId('sidebarBackdrop')?.addEventListener('click', closeMobileSidebar);

    byId('unitToggleKwh')?.addEventListener('click', () => {
        chartUnit = 'kwh';
        byId('unitToggleKwh')?.classList.add('active');
        byId('unitToggleKw')?.classList.remove('active');
        if (latestPrediction?.hourly) renderChart(latestPrediction.hourly);
    });
    byId('unitToggleKw')?.addEventListener('click', () => {
        chartUnit = 'kw';
        byId('unitToggleKw')?.classList.add('active');
        byId('unitToggleKwh')?.classList.remove('active');
        if (latestPrediction?.hourly) renderChart(latestPrediction.hourly);
    });

    byId('historySearchInput')?.addEventListener('input', e => {
        const q = e.target.value.trim().toLowerCase();
        renderHistoryRows(q ? cachedHistoryRows.filter(r => r.date.toLowerCase().includes(q)) : cachedHistoryRows);
    });
    byId('historyExportBtn')?.addEventListener('click', exportExcel);
    byId('alertsPageTestBtn')?.addEventListener('click', triggerTestNotification);
    byId('retryForecastBtn')?.addEventListener('click', () => {
        const target = addDays(todayPK(), selectedDayOffset);
        if (currentUser) loadLoggedInDayForecast(target, { forceRefresh: true });
        else loadGuestDayForecast(target, { forceRefresh: true });
    });

    byId('forgotPasswordBtn')?.addEventListener('click', async () => {
        setText('loginError', '');
        setText('loginResetMsg', '');
        const raw = byId('loginUsername')?.value.trim();
        if (!raw) {
            setText('loginError', 'Enter your email address first to reset your password.');
            return;
        }
        try {
            await sendPasswordResetEmail(auth, toAuthEmail(raw));
            setText('loginResetMsg', 'Password reset email sent. Check your inbox.');
        } catch (err) {
            setText('loginError', err.message || 'Unable to send password reset email.');
        }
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
// Add time update functionality for current_time_display
function updateCurrentTimeDisplay() {
    const now = new Date();
    const hours = String(now.getHours()).padStart(2, '0');
    const minutes = String(now.getMinutes()).padStart(2, '0');
    setText('current_time_display', `${hours}:${minutes}`);
}

// Update time display every second
const timeDisplayInterval = setInterval(updateCurrentTimeDisplay, 1000);
updateCurrentTimeDisplay(); // Initial update