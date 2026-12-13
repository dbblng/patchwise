const weatherModule = initWeatherModule();

const statusEl = document.getElementById('status');
const resultEl = document.getElementById('result');
const copyRowEl = document.getElementById('copy-row');
const copyConfirmEl = document.getElementById('copy-confirm');
const searchResultsEl = document.getElementById('search-results');
const forecastStripEl = document.getElementById('forecast-strip');
const forecastDetailEl = document.getElementById('forecast-detail');
const observedBlockEl = document.getElementById('observed-block');
const notesInputEl = document.getElementById('notes-input');

// Algo build identifier for scoring consistency and on-page display — reads
// weatherModule.ALGO_VERSION, which only changes when the actual scoring logic
// changes (unlike index.html's ?v= cache-bust, which bumps on every push
// including UI-only ones and would conflate the two).
const ALGO_VERSION = weatherModule.ALGO_VERSION || 'unknown';
document.getElementById('algo-version').textContent = `algo build ${ALGO_VERSION}`;

let lastCheck = null; // { lat, lng, label, road, hrsVal, slotStatus, checkedAt }
let selectedObserved = null;
let rawHourly = null;
let allHourScores = null; // unified hour-score lookup from processForecast, covers every hour
let lastSunExposureText = ''; // plain-text sun/road exposure line, for the Trello summary

// Mirrors weatherModule.js's internal parseLocalTime — replicated here rather than
// touching the shared algorithm file for a display-only lookup.
function parseLocalTime(raw) {
    if (!raw) return new Date(NaN);
    if (raw.includes('Z') || raw.includes('+')) return new Date(raw);
    const [datePart, timePart = '00:00'] = raw.split('T');
    const [yr, mo, dy] = datePart.split('-').map(Number);
    const [hr, mn] = timePart.split(':').map(Number);
    return new Date(yr, mo - 1, dy, hr, mn, 0, 0);
}

// ============================================================================
// EXPERIMENTAL — sun/road exposure (added 2026-11-15, display-only for now).
// Not wired into the WET/PATCHY/DRY prediction yet — this is purely informational
// until field-tested against real observations, same discipline as every other
// change to this algorithm: validate against reality before trusting it.
//
// Idea: a road's own compass bearing, compared against the sun's azimuth at the
// checked time, approximates whether the sun shines "down the road" (more likely
// exposed) or "across it" (more likely blocked by whatever's alongside it — this
// is a proxy, not real shadow-casting against actual buildings/terrain, which
// would need a paid/gated third-party service we don't have access to).
// ============================================================================

// Sun position (altitude + azimuth) for a given moment/location. Standard
// astronomical formulas (the same ones behind the widely-used SunCalc library) —
// public-domain math, no external API, accurate to well within what this needs.
function getSunPosition(date, lat, lng) {
    const rad = Math.PI / 180;
    const dayMs = 86400000;
    const J2000 = 2451545;
    const toDays = (d) => (d.valueOf() / dayMs - 0.5 + 2440588) - J2000;

    const d = toDays(date);
    const M = rad * (357.5291 + 0.98560028 * d);
    const C = rad * (1.9148 * Math.sin(M) + 0.0200 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
    const P = rad * 102.9372;
    const L = M + C + P + Math.PI;
    const e = rad * 23.4397;
    const dec = Math.asin(Math.sin(e) * Math.sin(L));
    const ra = Math.atan2(Math.sin(L) * Math.cos(e), Math.cos(L));

    const lw = rad * -lng;
    const theta = rad * (280.1600 + 360.9856235 * d) - lw;
    const H = theta - ra;

    const phi = rad * lat;
    const altitude = Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(H));
    const azimuthFromSouth = Math.atan2(Math.sin(H), Math.cos(H) * Math.sin(phi) - Math.tan(dec) * Math.cos(phi));

    // Convert from "measured from south, clockwise toward west" to standard
    // compass bearing (0=N, 90=E, 180=S, 270=W).
    let azimuth = (azimuthFromSouth / rad) + 180;
    azimuth = ((azimuth % 360) + 360) % 360;

    return { altitude: altitude / rad, azimuth };
}

// Great-circle bearing from point 1 to point 2, as a compass bearing (0-360).
function computeBearing(lat1, lng1, lat2, lng2) {
    const rad = Math.PI / 180;
    const phi1 = lat1 * rad, phi2 = lat2 * rad, dLng = (lng2 - lng1) * rad;
    const y = Math.sin(dLng) * Math.cos(phi2);
    const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLng);
    let theta = Math.atan2(y, x) / rad;
    return (theta + 360) % 360;
}

// How closely the sun's azimuth aligns with the road's own orientation. A road is
// a line, not a one-way arrow, so bearing and bearing+180 are equivalent — this
// folds everything down to a single 0-90 scale: 0 = sun shines straight down the
// road (either direction), 90 = sun crosses the road at a right angle.
function sunRoadAlignment(sunAzimuth, roadBearing) {
    let diff = Math.abs(sunAzimuth - roadBearing) % 360;
    if (diff > 180) diff = 360 - diff;
    if (diff > 90) diff = 180 - diff;
    return diff;
}

// Single Overpass attempt — returns the local road bearing, or null if no road
// is found nearby, or throws on network/HTTP failure (caller handles retries).
async function _tryFetchNearestRoadBearing(lat, lng) {
    const query = `[out:json][timeout:8];way(around:40,${lat},${lng})["highway"];out geom;`;
    const url = 'https://overpass-api.de/api/interpreter?data=' + encodeURIComponent(query);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 9000);
    const resp = await fetch(url, { signal: controller.signal });
    clearTimeout(timeoutId);
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const data = await resp.json();
    if (!data.elements || !data.elements.length) return null;

    // Pick the way with the geometry point closest to our location, then use
    // the bearing between that point's neighbours as the local road direction.
    let best = null;
    for (const way of data.elements) {
        if (!way.geometry || way.geometry.length < 2) continue;
        for (let i = 0; i < way.geometry.length; i++) {
            const p = way.geometry[i];
            const dLat = p.lat - lat, dLng = p.lon - lng;
            const distSq = dLat * dLat + dLng * dLng; // fine for comparing, this close
            if (!best || distSq < best.distSq) best = { distSq, way, idx: i };
        }
    }
    if (!best) return null;

    const g = best.way.geometry;
    const i = best.idx;
    const prev = g[i - 1] || null;
    const next = g[i + 1] || null;
    const a = prev || g[i];
    const b = next || g[i];
    if (a === b) return null; // single-point way, no direction to compute
    return computeBearing(a.lat, a.lon, b.lat, b.lon);
}

// Finds the nearest road to a point via Overpass (same free OSM data source Find
// Steep already uses in the main app) and returns its local bearing, or null if
// no road is found nearby or every attempt fails. The public Overpass endpoint
// round-robins across several independently-run mirror servers, some of which can
// intermittently fail/reject requests (confirmed 2026-11-15) — the main app's Find
// Steep already retries for exactly this reason, so this does too, just lighter
// since it's one small lookup rather than a bulk area search.
async function fetchNearestRoadBearing(lat, lng) {
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            return await _tryFetchNearestRoadBearing(lat, lng);
        } catch (e) {
            if (attempt === 2) return null; // out of retries — degrade silently
            await new Promise(r => setTimeout(r, 1500));
        }
    }
    return null;
}

const compassLabel = (deg) => ['N','NNE','NE','ENE','E','ESE','SE','SSE','S','SSW','SW','WSW','W','WNW','NW','NNW'][Math.round(deg / 22.5) % 16];

// Fills in the #sun-exposure block after the main result is already shown —
// progressive enhancement, never blocks or slows down the core weather check.
// EXPERIMENTAL / display-only (see block comment above) — not used in the
// road-condition prediction yet.
async function renderSunExposure(lat, lng) {
    const now = new Date();
    const sun = getSunPosition(now, lat, lng);
    const el = document.getElementById('sun-exposure');
    if (!el) return; // user navigated away / re-checked before this resolved

    if (sun.altitude <= 0) {
        el.innerHTML = `☀️ Sun below horizon right now — no direct sun regardless of road direction`;
        lastSunExposureText = 'Sun below horizon';
        return;
    }

    const roadBearing = await fetchNearestRoadBearing(lat, lng);
    const freshEl = document.getElementById('sun-exposure');
    if (!freshEl) return; // still guard — the await may have taken a moment

    const sunLine = `Sun: ${Math.round(sun.altitude)}&deg; above horizon, from ${compassLabel(sun.azimuth)}`;
    const sunLineText = `sun ${Math.round(sun.altitude)}deg from ${compassLabel(sun.azimuth)}`;

    if (roadBearing === null) {
        freshEl.innerHTML = `☀️ ${sunLine} &middot; <span class="rdv-grey">no nearby road found</span>`;
        lastSunExposureText = `${sunLineText}, no nearby road found`;
        return;
    }

    const alignment = sunRoadAlignment(sun.azimuth, roadBearing);
    let label, cls;
    if (alignment < 30)      { label = 'likely exposed (sun down the road)';        cls = 'rdv-green'; }
    else if (alignment < 60) { label = 'partial exposure';                          cls = 'rdv-yellow'; }
    else                     { label = 'may be blocked (sun crosses the road)';     cls = 'rdv-red'; }

    freshEl.innerHTML = `☀️ ${sunLine} &middot; road runs ${compassLabel(roadBearing)}&ndash;${compassLabel((roadBearing + 180) % 360)} &middot; <span class="${cls}">${label}</span>`;
    lastSunExposureText = `${sunLineText}, road runs ${compassLabel(roadBearing)}-${compassLabel((roadBearing + 180) % 360)}, ${label} (alignment ${Math.round(alignment)}deg)`;
}

// Builds the 2h-paired slots for a given calendar day, matching uiModule.js exactly:
// precip summed, humidity/dew taken as the max (worst case) across the pair.
// skStart/skEnd (optional) mark the day's skating window for the inSkWin flag.
function buildDaySlots(dayDate, now, skStart, skEnd) {
    const dayEnd = new Date(dayDate.getTime() + 24 * 3600000);
    const rawSlots = [];
    for (let i = 0; i < rawHourly.time.length; i++) {
        const t = parseLocalTime(rawHourly.time[i]);
        if (t < dayDate || t >= dayEnd) continue;
        const rawHour = parseInt(rawHourly.time[i].slice(11, 13), 10);
        if (rawHour % 2 !== 0) continue;
        rawSlots.push({
            t, i,
            precip: rawHourly.precipitation[i] || 0,
            hum: rawHourly.relative_humidity_2m[i] || 0,
            dew: rawHourly.dewpoint_2m ? (rawHourly.dewpoint_2m[i] != null ? Math.round(rawHourly.dewpoint_2m[i]) : null) : null
        });
    }

    return rawSlots.map(h0 => {
        const nextI = h0.i + 1;
        const h1 = (nextI < rawHourly.time.length) ? {
            t: parseLocalTime(rawHourly.time[nextI]),
            i: nextI,
            precip: rawHourly.precipitation[nextI] || 0,
            hum: rawHourly.relative_humidity_2m[nextI] || 0,
            dew: rawHourly.dewpoint_2m ? (rawHourly.dewpoint_2m[nextI] != null ? Math.round(rawHourly.dewpoint_2m[nextI]) : null) : null
        } : null;
        const precip = h0.precip + (h1 ? h1.precip : 0);
        const hum = h1 ? Math.max(h0.hum, h1.hum) : h0.hum;
        const dew = (h0.dew !== null && h1 && h1.dew !== null)
            ? Math.max(h0.dew, h1.dew)
            : (h0.dew !== null ? h0.dew : (h1 ? h1.dew : null));
        const inSkWin = skStart && skEnd
            ? (h0.t >= skStart && h0.t < skEnd) || (h1 && h1.t >= skStart && h1.t < skEnd)
            : false;
        return { t: h0.t, precip, hum, dew, isFuture: h0.t > now, inSkWin, i0: h0.i };
    });
}

function setStatus(msg, isError) {
    statusEl.textContent = msg;
    statusEl.classList.toggle('status-error', !!isError);
}

function resetUI(clearSearch) {
    resultEl.classList.add('hidden');
    resultEl.innerHTML = '';
    copyRowEl.classList.add('hidden');
    copyConfirmEl.classList.add('hidden');
    observedBlockEl.classList.add('hidden');
    forecastStripEl.classList.add('hidden');
    forecastStripEl.innerHTML = '';
    forecastDetailEl.classList.add('hidden');
    forecastDetailEl.innerHTML = '';
    searchResultsEl.classList.add('hidden');
    searchResultsEl.innerHTML = '';
    notesInputEl.value = '';
    selectedObserved = null;
    lastCheck = null;
    rawHourly = null;
    allHourScores = null;
    lastSunExposureText = '';
    openDayIdx = null;
    setStatus('');
    if (clearSearch) document.getElementById('search-input').value = '';
}

async function checkLocation(lat, lng, label) {
    resetUI(false);
    setStatus('Checking…');

    const data = await weatherModule.getForecast(lat, lng);
    if (!data || !data.roadCondition) {
        setStatus('Could not fetch weather data — try again.', true);
        return;
    }

    rawHourly = data.roadCondition.rawData ? data.roadCondition.rawData.hourly : null;
    allHourScores = (data.forecast && data.forecast.allHourScores) || null;

    setStatus('');
    renderResult(lat, lng, label, data);
    renderForecastStrip(data);
}

// Big-box dot color + message: derives from the unified hour-score lookup (the
// SINGLE hour "now" actually falls within), same source of truth as the hourly
// strip — not from calculateRoadCondition's own independent status/message. Returns
// {color, message} or null if the lookup has no data (e.g. incomplete API response),
// in which case callers fall back to road.color/road.message.
//
// Does NOT take the worse of the 2-hour display pair — that "worse of pair" logic
// is for the hourly strip's non-live boxes, where it's a reasonable visual summary.
// For the LIVE reading, pairing has no sense of where "now" sits inside the box, so
// it could show a stale worse hour that had already passed and genuinely improved
// (field case 2026-11-19), or a not-yet-started worse hour that hadn't begun yet
// (field case 2026-11-21) — both confirmed via code replay against real field data.
function getCurrentSlotColor(data, now) {
    if (!rawHourly || !data.forecast || !data.forecast.allHourScores) return null;
    const allHourScores = data.forecast.allHourScores;
    const makeKey = (t) => t.getFullYear() + '-' +
        String(t.getMonth()+1).padStart(2,'0') + '-' +
        String(t.getDate()).padStart(2,'0') + 'T' +
        String(t.getHours()).padStart(2,'0');

    for (let i = 0; i < rawHourly.time.length; i++) {
        const t = parseLocalTime(rawHourly.time[i]);
        const rawHour = parseInt(rawHourly.time[i].slice(11, 13), 10);
        if (rawHour % 2 !== 0) continue;
        const slotEnd = new Date(t.getTime() + 2 * 3600000);
        if (t <= now && now < slotEnd) {
            const nextI = i + 1 < rawHourly.time.length ? i + 1 : null;
            const t1 = nextI !== null ? parseLocalTime(rawHourly.time[nextI]) : null;
            const inSecondHour = t1 !== null && now >= t1;
            const curI = inSecondHour ? nextI : i;
            const curT = inSecondHour ? t1 : t;
            const cur = allHourScores[makeKey(curT)];
            let col = cur ? cur.color : null;
            let message = cur ? cur.message : null;
            const curPrecip = rawHourly.precipitation[curI] || 0;
            // Live current-conditions reading can catch light/local drizzle the
            // hourly forecast grid missed for this slot (found 2026-11-28: a real
            // field drizzle wasn't in the forecast's precip value for that hour).
            const livePrecip = data.current ? (data.current.precipitation || 0) : 0;
            if (curPrecip >= 0.1 || livePrecip >= 0.1) {
                col = 'red';
                message = livePrecip >= 0.1 && curPrecip < 0.1 ? 'Raining now' : (cur && cur.message) || message;
            }
            return { color: col, message };
        }
    }
    return null;
}

function renderResult(lat, lng, label, data) {
    const road = data.roadCondition;
    const current = data.current;

    const hrsVal = road.hoursSinceRain !== null && road.hoursSinceRain !== undefined
        ? (road.hoursSinceRain === 0 ? 'now' : road.hoursSinceRain + 'h')
        : '3d+';
    // "{hrsVal} dry" reads as a contradiction when it's actively raining (e.g.
    // "now dry") — word it conditionally instead (found 2026-11-15).
    const hrsLabel = road.hoursSinceRain === 0 ? 'raining now' : `${hrsVal} since rain`;

    const slot = getCurrentSlotColor(data, new Date());
    const slotColor   = (slot && slot.color) || road.color;
    const slotEmoji   = { green: '🟢', yellow: '🟡', red: '🔴' }[slotColor] || road.emoji;
    const slotStatus  = { green: 'DRY', yellow: 'PATCHY', red: 'WET' }[slotColor] || road.status;
    const slotMessage = (slot && slot.message) || road.message;

    const lagNote = road.hourlyLagged ? ` <span class="road-lag-inline">⚠️ +${road.unaccountedRain}mm lag</span>` : '';
    const skWin = (road.todaySkatingStart && road.todaySkatingEnd)
        ? new Date(road.todaySkatingStart).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit'}) + '–' + new Date(road.todaySkatingEnd).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit'})
        : null;
    const omLink = `<a class="road-detail-link" href="https://open-meteo.com/en/docs#latitude=${lat}&longitude=${lng}" target="_blank">Open-Meteo →</a>`;

    // Experimental V2 model (continuous wetness decay) — shown for live
    // comparison only, doesn't feed into slotStatus/slotColor above at all.
    // See Patchwise Trello "[HIGH PRIORITY] BIG IDEA" card (2026-11-25/26).
    let v2Html = '';
    try {
        if (road.rawData) {
            const now = new Date();
            const v2Scores = weatherModule.computeWetnessV2(road.rawData);
            const v2Key = now.getFullYear() + '-' +
                String(now.getMonth() + 1).padStart(2, '0') + '-' +
                String(now.getDate()).padStart(2, '0') + 'T' +
                String(now.getHours()).padStart(2, '0');
            const v2 = v2Scores[v2Key];
            if (v2) {
                v2Html = `<div class="v2-experimental" title="Experimental decay-based model — not used for the main prediction above, shown for live comparison only">🧪 V2 (experimental): <strong>${v2.status}</strong> &middot; wetness ${v2.wetness}</div>`;
            }
        }
    } catch (e) {
        console.warn('V2 model display failed:', e.message);
    }

    resultEl.innerHTML = `
        <div class="location-name">${label || 'Selected location'}</div>
        <div class="coords">${lat.toFixed(5)}, ${lng.toFixed(5)}</div>
        <div class="result-row">
            <div class="road-box road-${slotColor}">
                <div class="road-dot">${slotEmoji}</div>
                <div class="road-status">${slotStatus}</div>
                <div class="road-message">${slotMessage || ''}</div>
            </div>
            <div class="chips-col">
                <div class="weather-line">
                    ${current ? `${current.weatherEmoji || ''} ${current.temp}°C &middot; ${current.humidity}% &middot; ${current.windSpeed}km/h` : ''}
                </div>
                <div class="chips">
                    <span class="chip ${hrsC(road.hoursSinceRain)}">💧 ${hrsLabel}</span>${lagNote}
                    <span class="chip ${rain12C(road.totalRain12h)}">12h ${road.totalRain12h != null ? road.totalRain12h + 'mm' : '--'}</span>
                    <span class="chip ${rain48C(road.accumulatedRain)}">48h ${road.accumulatedRain != null ? road.accumulatedRain + 'mm' : '--'}</span>
                    <span class="chip ${sev3C(road.rainSeverity)}">sev ${road.rainSeverity != null ? road.rainSeverity + '/3' : '--'}</span>
                    <span class="chip ${peakC(road.maxRainAmount)}">peak ${road.maxRainAmount != null ? road.maxRainAmount + 'mm/h' : '--'}</span>
                    <span class="chip ${humC(road.minDaytimeHumidity)}">hum ${road.minDaytimeHumidity != null ? road.minDaytimeHumidity + '%' : '--'}</span>
                    <span class="chip ${deltaC(road.humidityDelta)}">&Delta;${road.humidityDelta != null ? road.humidityDelta : '--'}</span>
                    <span class="chip ${dewC(road.minDaytimeDewpoint)}">dew ${road.minDaytimeDewpoint != null ? road.minDaytimeDewpoint + '&deg;C' : '--'}${road.frostWarning ? ' ⚠️' : ''}</span>
                    <span class="chip ${windC(road.avgSkatingWind, road.windMod)}">💨 ${road.avgSkatingWind != null ? road.avgSkatingWind + 'km/h' : '--'}${road.windMod === -1 ? ' dry↑' : road.windMod === 1 ? ' still↓' : ''}</span>
                    ${skWin ? `<span class="chip rdv-grey">🛹 ${skWin}</span>` : ''}
                    ${omLink}
                </div>
            </div>
        </div>
        ${v2Html}
        <div id="sun-exposure" class="sun-exposure">☀️ Checking sun exposure…</div>
    `;
    resultEl.classList.remove('hidden');
    renderSunExposure(lat, lng);

    lastCheck = { lat, lng, label, road, hrsVal, slotStatus, slotMessage, checkedAt: new Date() };

    selectedObserved = null;
    notesInputEl.value = '';
    document.querySelectorAll('.obs-btn').forEach(b => b.classList.remove('obs-selected'));
    observedBlockEl.classList.remove('hidden');

    copyRowEl.classList.remove('hidden');
    copyConfirmEl.classList.add('hidden');
}

function buildSummary() {
    if (!lastCheck) return '';
    const { lat, lng, label, road, hrsVal, slotStatus, slotMessage, checkedAt } = lastCheck;
    const notes = notesInputEl.value.trim();
    return `Patchwise — ${checkedAt.toLocaleString()}\n` +
        `Location: ${label ? label + ' — ' : ''}${lat.toFixed(5)}, ${lng.toFixed(5)}\n` +
        `Predicted: ${slotStatus} (${slotMessage || ''})\n` +
        `hoursSinceRain: ${hrsVal}, sev: ${road.rainSeverity}/3, hum: ${road.minDaytimeHumidity}%, ` +
        `dew: ${road.minDaytimeDewpoint}°C, wind: ${road.avgSkatingWind}km/h, Δ: ${road.humidityDelta}\n` +
        `Sun exposure (experimental, not in prediction): ${lastSunExposureText || 'n/a'}\n` +
        `Observed: ${selectedObserved || '(not set)'}\n` +
        `Notes: ${notes}`;
}

// One-tap field-observation submission, straight to a Google Form's public
// formResponse endpoint — no Trello account needed for whoever is submitting,
// no backend to host/maintain (just a fetch at a public, pre-existing Google
// URL), and no third-party page is ever shown to the user. Responses land as
// rows in a linked Sheet for later scoring + occasional manual import into
// Trello's Field Log. Field order here must match the live form's questions —
// see https://docs.google.com/forms/d/1orkKFGC2glro5wIUOKs0Tbwd8fqXA89hAPFUCWizKsE/edit
const FORM_RESPONSE_URL = 'https://docs.google.com/forms/d/e/1FAIpQLSe5Ve9vDPkIBb6hWzeQhFn6aUYNEHHwZI-sUwXDihXzMIKFvQ/formResponse';
const FORM_ENTRY_IDS = {
    timestamp: 'entry.634053571',
    lat: 'entry.1461580274',
    lng: 'entry.483605770',
    predictedStatus: 'entry.1513791070',
    hoursSinceRain: 'entry.1051012896',
    rainSeverity: 'entry.1939293918',
    humidity: 'entry.1303763267',
    dewpoint: 'entry.1493940544',
    wind: 'entry.108841274',
    humidityDelta: 'entry.1914609970',
    observedStatus: 'entry.633492427',
    notes: 'entry.375802214',
    algoVersion: 'entry.715720663'
};

async function sendObservation() {
    if (!lastCheck) return;
    if (!selectedObserved) {
        setStatus('Tap Dry / Patchy / Wet above first.', true);
        return;
    }
    const { lat, lng, road, hrsVal, slotStatus, checkedAt } = lastCheck;
    let notes = notesInputEl.value.trim();

    // V1 original (pre-decay band logic) + experimental V2 model (continuous
    // wetness decay) — both computed silently and appended to notes for
    // comparison, with zero effect on anything shown in the UI. "Predicted"
    // above is now V1.5 (the live decay-patched model, 2026-12-13); V1 is
    // recomputed fresh here the same way V2 already was, piggybacking on
    // notes rather than editing the Google Form (2026-11-26 precedent, see
    // Patchwise Trello "[HIGH PRIORITY] BIG IDEA" card).
    try {
        if (road.rawData) {
            const key = checkedAt.getFullYear() + '-' +
                String(checkedAt.getMonth() + 1).padStart(2, '0') + '-' +
                String(checkedAt.getDate()).padStart(2, '0') + 'T' +
                String(checkedAt.getHours()).padStart(2, '0');

            const freshForecast = weatherModule.processForecast(road.rawData, road);
            const v1 = freshForecast.allHourScoresV1 ? freshForecast.allHourScoresV1[key] : null;
            if (v1) {
                const v1Tag = `[V1: ${v1.status}]`;
                notes = notes ? `${notes} ${v1Tag}` : v1Tag;
            }

            const v2Scores = weatherModule.computeWetnessV2(road.rawData);
            const v2 = v2Scores[key];
            if (v2) {
                const v2Tag = `[V2: ${v2.status}, wetness=${v2.wetness}]`;
                notes = notes ? `${notes} ${v2Tag}` : v2Tag;
            }
        }
    } catch (e) {
        console.warn('V1/V2 model comparison failed:', e.message);
    }

    const body = new URLSearchParams();
    body.set(FORM_ENTRY_IDS.timestamp, checkedAt.toLocaleString());
    body.set(FORM_ENTRY_IDS.lat, lat.toFixed(5));
    body.set(FORM_ENTRY_IDS.lng, lng.toFixed(5));
    body.set(FORM_ENTRY_IDS.predictedStatus, slotStatus);
    body.set(FORM_ENTRY_IDS.hoursSinceRain, String(hrsVal));
    body.set(FORM_ENTRY_IDS.rainSeverity, String(road.rainSeverity));
    body.set(FORM_ENTRY_IDS.humidity, String(road.minDaytimeHumidity));
    body.set(FORM_ENTRY_IDS.dewpoint, String(road.minDaytimeDewpoint));
    body.set(FORM_ENTRY_IDS.wind, String(road.avgSkatingWind));
    body.set(FORM_ENTRY_IDS.humidityDelta, String(road.humidityDelta));
    body.set(FORM_ENTRY_IDS.observedStatus, selectedObserved);
    body.set(FORM_ENTRY_IDS.notes, notes);
    body.set(FORM_ENTRY_IDS.algoVersion, ALGO_VERSION);

    const sendBtn = document.getElementById('send-btn');
    sendBtn.disabled = true;
    sendBtn.textContent = 'Sending…';
    try {
        await fetch(FORM_RESPONSE_URL, { method: 'POST', mode: 'no-cors', body });
        sendBtn.textContent = 'Sent ✓';
        setTimeout(() => {
            sendBtn.textContent = '✅ Send observation';
            sendBtn.disabled = false;
        }, 2500);
    } catch (e) {
        setStatus('Could not send — check your connection and try again.', true);
        sendBtn.textContent = '✅ Send observation';
        sendBtn.disabled = false;
    }
}

const TARGET_HOURS = [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22];

let currentDays = []; // unified list: [{...day, isPast}]

function renderForecastStrip(data) {
    if (!data.forecast || !data.forecast.length) return;

    const todayMidnight = new Date(); todayMidnight.setHours(0, 0, 0, 0);
    const isTodayDate = (d) => { const dd = new Date(d); dd.setHours(0, 0, 0, 0); return dd.getTime() === todayMidnight.getTime(); };

    const pastDays = (data.past ? [...data.past].reverse() : []).map(day => ({ ...day, isPast: true, isToday: false }));
    const forecastDays = data.forecast.map(day => ({ ...day, isPast: false, isToday: isTodayDate(day.date) }));
    currentDays = [...pastDays, ...forecastDays];

    forecastStripEl.innerHTML = currentDays.map((day, idx) => {
        const dayName = day.isToday ? 'Today' : day.dayName;
        if (day.isPast) {
            const sub = day.precipitation >= 0.1 ? day.precipitation.toFixed(1) + 'mm' : 'dry';
            return `
                <div class="forecast-day past-day" data-idx="${idx}">
                    <div class="fd-name">${dayName}</div>
                    <div class="fd-weather">${day.weatherEmoji || ''} ${day.tempMin}&ndash;${day.tempMax}&deg;</div>
                    <div class="fd-dot fd-grey">⚪</div>
                    <div class="fd-status">${sub}</div>
                </div>
            `;
        }
        const fc = day.forecastCondition || { color: 'grey', emoji: '⚪', status: '--' };
        return `
            <div class="forecast-day${day.isToday ? ' fd-today' : ''}" data-idx="${idx}">
                <div class="fd-name">${dayName}</div>
                <div class="fd-weather">${day.weatherEmoji || ''} ${day.tempMin}&ndash;${day.tempMax}&deg;</div>
                <div class="fd-dot fd-${fc.color}">${fc.emoji}</div>
                <div class="fd-status">${fc.status}</div>
            </div>
        `;
    }).join('');
    forecastStripEl.classList.remove('hidden');

    forecastStripEl.querySelectorAll('.forecast-day').forEach(el => {
        el.addEventListener('click', () => {
            const idx = parseInt(el.dataset.idx, 10);
            toggleForecastDetail(currentDays[idx], el);
        });
    });
}

let openDayIdx = null;

// Same tiers as uiModule.js's chip colour classifiers
const humC    = h => h == null ? 'rdv-grey' : h < 70 ? 'rdv-green' : h < 78 ? 'rdv-lime' : h < 85 ? 'rdv-yellow' : 'rdv-red';
const dewC    = d => d == null ? 'rdv-grey' : d < 5 ? 'rdv-green' : d < 10 ? 'rdv-lime' : d < 15 ? 'rdv-yellow' : 'rdv-red';
const hrsC    = h => h === null || h === undefined ? 'rdv-grey' : h === 0 ? 'rdv-red' : h < 6 ? 'rdv-red' : h < 12 ? 'rdv-orange' : h < 24 ? 'rdv-yellow' : h < 48 ? 'rdv-lime' : 'rdv-green';
const rain12C = r => r == null ? 'rdv-grey' : r < 1 ? 'rdv-green' : r < 3 ? 'rdv-lime' : r < 8 ? 'rdv-yellow' : 'rdv-red';
const rain48C = r => r == null ? 'rdv-grey' : r < 2 ? 'rdv-green' : r < 8 ? 'rdv-lime' : r < 20 ? 'rdv-yellow' : 'rdv-red';
const sev3C   = s => s == null ? 'rdv-grey' : s === 0 ? 'rdv-green' : s === 1 ? 'rdv-lime' : s === 2 ? 'rdv-yellow' : 'rdv-red';
const peakC   = r => r == null ? 'rdv-grey' : r < 1 ? 'rdv-green' : r < 3 ? 'rdv-lime' : r < 6 ? 'rdv-yellow' : 'rdv-red';
const deltaC  = d => d == null ? 'rdv-grey' : d > 20 ? 'rdv-green' : d > 10 ? 'rdv-lime' : d > 5 ? 'rdv-yellow' : 'rdv-red';
const windC   = (w, wMod) => w == null ? 'rdv-grey' : w > 20 ? 'rdv-green' : w < 5 && wMod === 1 ? 'rdv-red' : 'rdv-grey';

function renderHourBox(hour, slot, hourScores, nowPct) {
    const timeLabel = String(hour).padStart(2, '0') + ':00';
    const nowLineHtml = (nowPct !== null && nowPct !== undefined)
        ? `<div class="now-line" style="left:${nowPct}%"></div>`
        : '';

    if (!slot) {
        return `
            <div class="upcoming-hour upcoming-forecast fh-empty-slot">
                ${nowLineHtml}
                <div class="upcoming-time">${timeLabel}</div>
            </div>
        `;
    }

    // Future slots use the day's own hourScores; past slots now read from the
    // unified allHourScores lookup (built in processForecast with a real 12h-window
    // rainSeverity) instead of the old scorePastSlot re-derivation.
    const source = slot.isFuture ? hourScores : allHourScores;
    const makeKey = (hr) => slot.t.getFullYear() + '-' +
        String(slot.t.getMonth() + 1).padStart(2, '0') + '-' +
        String(slot.t.getDate()).padStart(2, '0') + 'T' +
        String(hr).padStart(2, '0');
    // Two dots, one per real hour, each with its own colour and its own rain
    // hard-floor — a single worst-of-pair dot could disagree with the live
    // current-slot status once that started reading the exact current hour
    // (found 2026-11-21: box showed PATCHY from its second hour while the big
    // dot correctly said DRY for the first hour "now" was actually in).
    const s0 = source ? source[makeKey(slot.t.getHours())] : null;
    const s1 = source ? source[makeKey(slot.t.getHours() + 1)] : null;
    let color0 = s0 ? s0.color : 'green';
    let color1 = s1 ? s1.color : null;
    const precip0 = (slot.i0 !== undefined) ? (rawHourly.precipitation[slot.i0] || 0) : 0;
    const precip1 = (slot.i0 !== undefined) ? (rawHourly.precipitation[slot.i0 + 1] || 0) : 0;
    if (precip0 >= 0.1) color0 = 'red';
    if (color1 !== null && precip1 >= 0.1) color1 = 'red';
    const titleCase = (s) => s ? s.charAt(0) + s.slice(1).toLowerCase() : '?';
    const dotTitle = s1
        ? `${slot.t.getHours()}:00 ${titleCase(s0 && s0.status)} · ${slot.t.getHours() + 1}:00 ${titleCase(s1 && s1.status)}`
        : 'Road condition';

    const hasRain = slot.precip >= 0.1;
    const rainClass = hasRain ? 'upcoming-rain' : (slot.isFuture ? 'upcoming-forecast' : 'upcoming-dry');
    const skClass = slot.inSkWin ? ' road-hour-skwin' : '';

    // Dry boxes show "hours since rain" instead of a dash — only allHourScores
    // carries hoursSinceRain (hourScores, the per-day future object, doesn't), so
    // look it up there regardless of which source drove the dot colour above.
    let precipText = '—';
    if (hasRain) {
        precipText = slot.precip.toFixed(1) + 'mm';
    } else if (allHourScores) {
        const a0 = allHourScores[makeKey(slot.t.getHours())];
        const a1 = allHourScores[makeKey(slot.t.getHours() + 1)];
        const hsr = (a1 && a1.hoursSinceRain !== undefined) ? a1.hoursSinceRain
            : (a0 && a0.hoursSinceRain !== undefined) ? a0.hoursSinceRain : undefined;
        if (hsr === null) precipText = '3d+';
        else if (typeof hsr === 'number') precipText = hsr < 24 ? `${hsr}h` : `${Math.floor(hsr / 24)}d`;
    }

    return `
        <div class="upcoming-hour ${rainClass}${skClass}">
            ${nowLineHtml}
            <div class="upcoming-time">${timeLabel}</div>
            <div class="weather-cond-dot-pair" title="${dotTitle}">
                <div class="weather-cond-dot weather-cond-${color0}"></div>
                ${color1 !== null ? `<div class="weather-cond-dot weather-cond-${color1}"></div>` : ''}
            </div>
            <div class="upcoming-precip" title="${hasRain ? 'Precipitation' : 'Hours since rain'}">${precipText}</div>
            <div class="upcoming-hum ${humC(slot.hum)}" title="Relative humidity">${slot.hum}%</div>
            ${slot.dew !== null ? `<div class="upcoming-dew ${dewC(slot.dew)}" title="Dew point">${slot.dew}&deg;</div>` : ''}
        </div>
    `;
}

function toggleForecastDetail(day, dayEl) {
    const idx = parseInt(dayEl.dataset.idx, 10);
    forecastStripEl.querySelectorAll('.forecast-day').forEach(el => el.classList.remove('fd-open'));

    if (openDayIdx === idx) {
        openDayIdx = null;
        forecastDetailEl.classList.add('hidden');
        forecastDetailEl.innerHTML = '';
        return;
    }
    openDayIdx = idx;
    dayEl.classList.add('fd-open');

    const now = new Date();
    const dayDate = new Date(day.date);
    dayDate.setHours(0, 0, 0, 0);
    const skStart = day.skatingStart ? new Date(day.skatingStart) : null;
    const skEnd   = day.skatingEnd   ? new Date(day.skatingEnd)   : null;
    const slots = rawHourly ? buildDaySlots(dayDate, now, skStart, skEnd) : [];
    const slotByHour = {};
    slots.forEach(s => { slotByHour[s.t.getHours()] = s; });

    // NOW line: find which 2h box (if any, today only) contains the current time,
    // and how far through that box "now" is — ported from the main app's
    // uiModule.js day-detail strip (same nowSlotIdx/nowPct behaviour).
    const todayMidnight = new Date(now); todayMidnight.setHours(0, 0, 0, 0);
    const isToday = dayDate.getTime() === todayMidnight.getTime();
    let nowSlotHour = null, nowPct = null;
    if (isToday) {
        for (const h of TARGET_HOURS) {
            const slotStart = new Date(dayDate); slotStart.setHours(h, 0, 0, 0);
            const slotEnd = new Date(slotStart.getTime() + 2 * 3600000);
            if (now >= slotStart && now < slotEnd) {
                nowSlotHour = h;
                nowPct = Math.round(((now - slotStart) / (2 * 3600000)) * 100);
                break;
            }
        }
        // If now is past all slots (e.g. checked at 23:xx), put the line at the
        // right edge of the last slot instead of showing nothing.
        if (nowSlotHour === null) {
            const lastHour = TARGET_HOURS[TARGET_HOURS.length - 1];
            const lastSlotStart = new Date(dayDate); lastSlotStart.setHours(lastHour, 0, 0, 0);
            if (now >= lastSlotStart) { nowSlotHour = lastHour; nowPct = 100; }
        }
    }

    const hourRows = TARGET_HOURS.map(hour =>
        renderHourBox(hour, slotByHour[hour] || null, day.hourScores, hour === nowSlotHour ? nowPct : null)
    ).join('');

    forecastDetailEl.innerHTML = `
        <div class="fd-detail-header">
            ${day.dayName} &middot; ${day.tempMin}&deg;&ndash;${day.tempMax}&deg;C &middot;
            ${day.precipitation}mm &middot; ${day.windSpeed}km/h ${day.windArrow || ''}
            ${day.skatingStart && day.skatingEnd ? `&middot; skating window ${new Date(day.skatingStart).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit'})}&ndash;${new Date(day.skatingEnd).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit'})}` : ''}
        </div>
        <div class="fh-grid">${hourRows}</div>
    `;
    forecastDetailEl.classList.remove('hidden');
}

// err.message is empty on some browsers/devices (notably several mobile
// webviews) — only err.code reliably carries the actual reason, so fall back
// to a human-readable reason keyed off the code when message is blank
// (found 2026-11-26: Mauro saw a bare "Could not get location:" with nothing
// after it).
function geoErrorMessage(err) {
    if (err.message) return err.message;
    switch (err.code) {
        case 1: return 'Permission denied — allow location access for this site and try again.';
        case 2: return 'Position unavailable — GPS signal not found.';
        case 3: return 'Timed out — try again, ideally outdoors with a clear sky view.';
        default: return 'Unknown error.';
    }
}

document.getElementById('gps-btn').addEventListener('click', () => {
    if (!navigator.geolocation) {
        setStatus('Geolocation not supported on this browser/device.', true);
        return;
    }
    setStatus('Getting your location…');
    navigator.geolocation.getCurrentPosition(
        (pos) => checkLocation(pos.coords.latitude, pos.coords.longitude, 'My Location'),
        (err) => setStatus('Could not get location: ' + geoErrorMessage(err), true),
        { enableHighAccuracy: true, timeout: 10000 }
    );
});

async function searchPlace() {
    const q = document.getElementById('search-input').value.trim();
    if (!q) return;
    setStatus('Searching…');
    searchResultsEl.classList.add('hidden');

    try {
        const url = `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(q)}&limit=5`;
        const res = await fetch(url);
        const results = await res.json();

        if (!results.length) {
            setStatus('No results found.', true);
            return;
        }

        setStatus('');
        searchResultsEl.innerHTML = results.map((r, i) => `
            <div class="search-result" data-idx="${i}">${r.display_name}</div>
        `).join('');
        searchResultsEl.classList.remove('hidden');

        searchResultsEl.querySelectorAll('.search-result').forEach(el => {
            el.addEventListener('click', () => {
                const r = results[parseInt(el.dataset.idx, 10)];
                const name = r.display_name.split(',')[0];
                document.getElementById('search-input').value = name;
                searchResultsEl.classList.add('hidden');
                checkLocation(parseFloat(r.lat), parseFloat(r.lon), name);
            });
        });
    } catch (e) {
        setStatus('Search failed — try again.', true);
    }
}

document.getElementById('search-btn').addEventListener('click', searchPlace);
document.getElementById('search-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') searchPlace();
});

document.querySelectorAll('.obs-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        selectedObserved = btn.dataset.status;
        document.querySelectorAll('.obs-btn').forEach(b => b.classList.remove('obs-selected'));
        btn.classList.add('obs-selected');
    });
});

document.getElementById('send-btn').addEventListener('click', sendObservation);

document.getElementById('copy-btn').addEventListener('click', async () => {
    try {
        await navigator.clipboard.writeText(buildSummary());
        copyConfirmEl.classList.remove('hidden');
        setTimeout(() => copyConfirmEl.classList.add('hidden'), 2000);
    } catch (e) {
        setStatus('Could not copy — select and copy manually.', true);
    }
});

document.getElementById('reset-btn').addEventListener('click', () => {
    resetUI(true);
});
