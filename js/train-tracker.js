/**
 * Lean Live Train Tracker  —  js/train-tracker.js
 * Polls GET /api/trains every 20s, renders zoom-aware directional arrowheads on
 * trainsPane (zIndex 500), operator filter strip, selected-train card, and
 * full-journey corridor highlight on trainHighlightPane (zIndex 475).
 * Exposes: window.trainTracker = { start, stop, toggle, clearSelection }
 */
(function () {
    'use strict';

    const API_BASE = location.port === '8000' ? '' : 'http://localhost:8000';
    const API_TRAINS = API_BASE + '/api/trains';
    const POLL_MS = 20000;

    // Leaflet pane z-indexes (routesPane: 450, highlight: 475, trains: 500)
    const PANE_HIGHLIGHT_Z = 475;
    const PANE_TRAINS_Z = 500;

    // Visual constants
    const HIGHLIGHT_COLOR = '#a855f7';
    const HIGHLIGHT_WEIGHT = 4.5;
    const DIM_PANE_OPACITY = '0.32';
    const DIM_TRAIN_OPACITY = 0.24;
    const ARROW_MIN_PX = 11;
    const ARROW_MAX_PX = 24;

    // Explicit high-contrast palette for major UK TOCs + deterministic fallback
    const TOC_COLORS = {
        GW: '#0f766e', // Great Western Railway
        GR: '#dc2626', // LNER
        VT: '#0284c7', // Avanti West Coast
        XC: '#9333ea', // CrossCountry
        NT: '#2563eb', // Northern
        TP: '#0891b2', // TransPennine Express
        EM: '#7c3aed', // East Midlands Railway
        SE: '#1d4ed8', // Southeastern
        SW: '#ea580c', // South Western Railway
        SN: '#16a34a', // Southern
        TL: '#db2777', // Thameslink
        GX: '#e11d48', // Gatwick Express
        LE: '#b91c1c', // Greater Anglia
        CH: '#0ea5e9', // Chiltern Railways
        SR: '#0369a1', // ScotRail
        AW: '#be123c', // Transport for Wales
        LM: '#f59e0b', // West Midlands / LNR
        CC: '#991b1b', // c2c
        LO: '#f97316', // London Overground
        XR: '#6d28d9', // Elizabeth line
        CS: '#1e3a8a', // Caledonian Sleeper
        HX: '#4f46e5', // Heathrow Express
        HT: '#0d9488', // Hull Trains
        GC: '#334155', // Grand Central
        LD: '#0284c7', // Lumo
        ME: '#eab308', // Merseyrail
        IL: '#059669'  // Island Line
    };
    const FALLBACK_PALETTE = [
        '#0284c7', '#16a34a', '#d97706', '#dc2626', '#7c3aed',
        '#0d9488', '#db2777', '#ea580c', '#2563eb', '#059669'
    ];

    function getOperatorColor(toc, name) {
        if (toc && TOC_COLORS[toc]) return TOC_COLORS[toc];
        const key = toc || name || 'NR';
        let hash = 0;
        for (let i = 0; i < key.length; i++) {
            hash = ((hash << 5) - hash + key.charCodeAt(i)) | 0;
        }
        return FALLBACK_PALETTE[Math.abs(hash) % FALLBACK_PALETTE.length];
    }

    function arrowSizeForZoom(zoom) {
        const z = typeof zoom === 'number' ? zoom : 6;
        return Math.max(ARROW_MIN_PX, Math.min(ARROW_MAX_PX, Math.round(6 + z * 1.15)));
    }

    // State
    const markers = new Map();    // trainId -> L.marker
    const trainData = new Map();  // trainId -> latest train payload
    let timer = null;
    let visible = true;
    let panesReady = false;
    let inFlight = false;
    let selectedToc = null;
    let selectedTrainId = null;
    let highlightLine = null;
    let highlightReqToken = 0;
    let customTime = null; // ISO local string e.g. '2026-11-30T13:42:15' or null for live
    let clockTickTimer = null;
    let scrubDebounceTimer = null;

    const pad2 = n => String(n).padStart(2, '0');
    const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const DAYS_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

    function ukNowLocalInput() {
        const parts = new Intl.DateTimeFormat('sv-SE', {
            timeZone: 'Europe/London',
            year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', second: '2-digit',
            hour12: false
        }).formatToParts(new Date());
        const m = {};
        parts.forEach(p => { m[p.type] = p.value; });
        return `${m.year}-${m.month}-${m.day}T${m.hour}:${m.minute}:${m.second}`;
    }

    function parseIsoParts(iso) {
        const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(iso || '');
        if (!m) return parseIsoParts(ukNowLocalInput());
        return {
            year: parseInt(m[1], 10),
            month: parseInt(m[2], 10),
            day: parseInt(m[3], 10),
            hour: parseInt(m[4], 10),
            minute: parseInt(m[5], 10),
            second: parseInt(m[6] || '0', 10)
        };
    }

    function partsToIso(p) {
        return `${String(p.year).padStart(4, '0')}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`;
    }

    function formatClockDisplay(iso) {
        const p = parseIsoParts(iso);
        const dt = new Date(Date.UTC(p.year, p.month - 1, p.day));
        const dow = DAYS_SHORT[dt.getUTCDay()];
        const mon = MONTHS_SHORT[p.month - 1] || '';
        return `${dow} ${pad2(p.day)} ${mon} · ${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`;
    }

    function daysInMonth(year, month) {
        return new Date(Date.UTC(year, month, 0)).getUTCDate();
    }

    function syncScrubberPopup(iso) {
        const p = parseIsoParts(iso || customTime || ukNowLocalInput());
        const mapIds = {
            'csp-hour': pad2(p.hour),
            'csp-minute': pad2(p.minute),
            'csp-second': pad2(p.second),
            'csp-day': pad2(p.day),
            'csp-month': pad2(p.month),
            'csp-year': String(p.year).padStart(4, '0')
        };
        Object.entries(mapIds).forEach(([id, val]) => {
            const el = document.getElementById(id);
            if (el && document.activeElement !== el) el.value = val;
        });
        const slider = document.getElementById('csp-day-slider');
        if (slider) {
            slider.value = p.hour * 3600 + p.minute * 60 + p.second;
        }
    }

    function setClockPopupOpen(open) {
        const popup = document.getElementById('clock-scrubber-popup');
        if (!popup) return;
        popup.classList.toggle('open', open);
        popup.setAttribute('aria-hidden', open ? 'false' : 'true');
        if (open) syncScrubberPopup();
    }

    function syncClockUI() {
        const bar = document.getElementById('train-clock-bar');
        const badge = document.getElementById('train-clock-badge');
        const display = document.getElementById('train-clock-display');
        const hints = document.getElementById('train-keybind-hints');
        if (hints) {
            hints.classList.toggle('open', visible);
            hints.setAttribute('aria-hidden', visible ? 'false' : 'true');
        }
        if (!bar) return;
        bar.style.display = visible ? 'flex' : 'none';
        if (!visible) setClockPopupOpen(false);

        const isSim = Boolean(customTime);
        bar.classList.toggle('is-sim', isSim);
        if (badge) {
            badge.textContent = isSim ? 'SIM' : 'LIVE';
            badge.classList.toggle('is-sim', isSim);
            badge.classList.toggle('is-live', !isSim);
        }
        const activeIso = customTime || ukNowLocalInput();
        if (display) display.textContent = formatClockDisplay(activeIso);
        const popup = document.getElementById('clock-scrubber-popup');
        if (popup && popup.classList.contains('open')) {
            syncScrubberPopup(activeIso);
        }
    }

    function setTime(isoStr, debouncePoll = false) {
        const val = (isoStr || '').trim();
        customTime = val || null;
        if (customTime) {
            if (timer) { clearInterval(timer); timer = null; }
        } else if (visible && !timer) {
            timer = setInterval(poll, POLL_MS);
        }
        syncClockUI();
        if (!visible) return;
        if (debouncePoll) {
            if (scrubDebounceTimer) clearTimeout(scrubDebounceTimer);
            scrubDebounceTimer = setTimeout(() => { if (visible) poll(); }, 140);
        } else {
            if (scrubDebounceTimer) { clearTimeout(scrubDebounceTimer); scrubDebounceTimer = null; }
            poll();
        }
    }

    function stepScrubberUnit(unit, delta) {
        const p = parseIsoParts(customTime || ukNowLocalInput());
        if (unit === 'second') p.second = (p.second + delta + 60) % 60;
        else if (unit === 'minute') p.minute = (p.minute + delta + 60) % 60;
        else if (unit === 'hour') p.hour = (p.hour + delta + 24) % 24;
        else if (unit === 'month') {
            p.month = ((p.month - 1 + delta + 12) % 12) + 1;
            p.day = Math.min(p.day, daysInMonth(p.year, p.month));
        } else if (unit === 'year') {
            p.year = Math.max(2026, Math.min(2027, p.year + delta));
            p.day = Math.min(p.day, daysInMonth(p.year, p.month));
        } else if (unit === 'day') {
            const dim = daysInMonth(p.year, p.month);
            p.day = ((p.day - 1 + delta + dim) % dim) + 1;
        }
        setTime(partsToIso(p), true);
    }

    function shiftScrubberSeconds(deltaSec) {
        const p = parseIsoParts(customTime || ukNowLocalInput());
        const dt = new Date(Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second + deltaSec));
        setTime(partsToIso({
            year: dt.getUTCFullYear(),
            month: dt.getUTCMonth() + 1,
            day: dt.getUTCDate(),
            hour: dt.getUTCHours(),
            minute: dt.getUTCMinutes(),
            second: dt.getUTCSeconds()
        }), false);
    }

    function applyScrubberInputs() {
        const getVal = (id, min, max, fallback) => {
            const el = document.getElementById(id);
            const raw = el ? parseInt(el.value, 10) : NaN;
            if (Number.isNaN(raw)) return fallback;
            return Math.max(min, Math.min(max, raw));
        };
        const cur = parseIsoParts(customTime || ukNowLocalInput());
        const year = getVal('csp-year', 2026, 2027, cur.year);
        const month = getVal('csp-month', 1, 12, cur.month);
        const day = getVal('csp-day', 1, daysInMonth(year, month), cur.day);
        const hour = getVal('csp-hour', 0, 23, cur.hour);
        const minute = getVal('csp-minute', 0, 59, cur.minute);
        const second = getVal('csp-second', 0, 59, cur.second);
        setTime(partsToIso({ year, month, day, hour, minute, second }), false);
    }

    function startClockDisplayTick() {
        if (clockTickTimer) return;
        clockTickTimer = setInterval(() => {
            if (visible && !customTime) syncClockUI();
        }, 1000);
    }

    function ensurePanes() {
        if (panesReady || !window.map) return;
        if (!window.map.getPane('trainHighlightPane')) {
            const hp = window.map.createPane('trainHighlightPane');
            hp.style.zIndex = PANE_HIGHLIGHT_Z;
            hp.style.pointerEvents = 'none';
        }
        if (!window.map.getPane('trainsPane')) {
            const tp = window.map.createPane('trainsPane');
            tp.style.zIndex = PANE_TRAINS_Z;
        }
        window.map.on('zoomend', syncArrowSizes);
        window.map.on('click', e => {
            const target = e && e.originalEvent && e.originalEvent.target;
            if (target && target.closest && target.closest('.train-arrow-icon, #selected-train-card, #station-board-card, #operator-filter-strip, #train-clock-wrap')) {
                return;
            }
            setClockPopupOpen(false);
            clearSelection();
        });
        ['selected-train-card', 'station-board-card'].forEach(id => {
            const el = document.getElementById(id);
            if (el) {
                L.DomEvent.disableClickPropagation(el);
                L.DomEvent.disableScrollPropagation(el);
            }
        });
        const strip = document.getElementById('operator-filter-strip');
        if (strip) L.DomEvent.disableClickPropagation(strip);

        const clockWrap = document.getElementById('train-clock-wrap');
        if (clockWrap) {
            L.DomEvent.disableClickPropagation(clockWrap);
            L.DomEvent.disableScrollPropagation(clockWrap);
            const trigger = document.getElementById('train-clock-trigger');
            const popup = document.getElementById('clock-scrubber-popup');
            const closeBtn = document.getElementById('csp-close');
            const liveBtn = document.getElementById('train-time-live');
            const cspLiveBtn = document.getElementById('csp-live-btn');
            const daySlider = document.getElementById('csp-day-slider');

            if (trigger && popup) {
                trigger.addEventListener('click', () => {
                    setClockPopupOpen(!popup.classList.contains('open'));
                });
            }
            if (closeBtn) closeBtn.addEventListener('click', () => setClockPopupOpen(false));
            if (liveBtn) liveBtn.addEventListener('click', () => setTime(null));
            if (cspLiveBtn) cspLiveBtn.addEventListener('click', () => setTime(null));

            if (popup) {
                popup.querySelectorAll('.csp-drum').forEach(drum => {
                    const unit = drum.getAttribute('data-unit');
                    drum.addEventListener('wheel', e => {
                        e.preventDefault();
                        stepScrubberUnit(unit, e.deltaY < 0 ? 1 : -1);
                    }, { passive: false });

                    drum.querySelectorAll('.csp-step').forEach(btn => {
                        btn.addEventListener('click', () => {
                            const dir = parseInt(btn.getAttribute('data-dir') || '1', 10);
                            stepScrubberUnit(unit, dir);
                        });
                    });

                    const numInput = drum.querySelector('.csp-num');
                    if (numInput) {
                        numInput.addEventListener('focus', () => numInput.select());
                        numInput.addEventListener('input', () => {
                            numInput.value = numInput.value.replace(/\D/g, '');
                        });
                        numInput.addEventListener('keydown', e => {
                            if (e.key === 'ArrowUp') {
                                e.preventDefault();
                                stepScrubberUnit(unit, 1);
                            } else if (e.key === 'ArrowDown') {
                                e.preventDefault();
                                stepScrubberUnit(unit, -1);
                            } else if (e.key === 'Enter') {
                                e.preventDefault();
                                applyScrubberInputs();
                                numInput.blur();
                            } else if (e.key === 'Escape') {
                                setClockPopupOpen(false);
                                numInput.blur();
                            }
                        });
                        numInput.addEventListener('change', applyScrubberInputs);
                        numInput.addEventListener('blur', applyScrubberInputs);
                    }
                });

                popup.querySelectorAll('.csp-quick[data-delta]').forEach(btn => {
                    btn.addEventListener('click', () => {
                        const delta = parseInt(btn.getAttribute('data-delta') || '0', 10);
                        shiftScrubberSeconds(delta);
                    });
                });
            }

            if (daySlider) {
                daySlider.addEventListener('input', () => {
                    const secs = parseInt(daySlider.value, 10) || 0;
                    const p = parseIsoParts(customTime || ukNowLocalInput());
                    p.hour = Math.floor(secs / 3600);
                    p.minute = Math.floor((secs % 3600) / 60);
                    p.second = 0;
                    setTime(partsToIso(p), true);
                });
            }

            document.addEventListener('click', e => {
                const popupEl = document.getElementById('clock-scrubber-popup');
                if (popupEl && popupEl.classList.contains('open') && !clockWrap.contains(e.target)) {
                    setClockPopupOpen(false);
                }
            });
        }
        startClockDisplayTick();
        document.addEventListener('keydown', handleKeydown);
        panesReady = true;
    }

    function renderStationBoard(board) {
        const el = document.getElementById('station-board-card');
        if (!el) return;
        if (!board) {
            el.classList.remove('open');
            el.setAttribute('aria-hidden', 'true');
            el.innerHTML = '';
            return;
        }
        const renderRow = r => {
            const col = getOperatorColor(r.toc, r.operator);
            return `<div class="sbc-row" data-train-id="${r.id}">
                <span class="sbc-time">${r.time}</span>
                <span class="sbc-toc" style="background:${col}">${r.toc || 'NR'}</span>
                <span class="sbc-dest" title="${r.origin} → ${r.destination}">${r.destination}</span>
                <span class="sbc-plat">${r.platform ? 'P' + r.platform : ''}</span>
            </div>`;
        };
        const prev = board.prev || [];
        const next = board.next || [];
        el.innerHTML = `
            <div class="stc-header">
                <div class="stc-badges">
                    <span class="stc-toc" style="background:#7c3aed">${board.crs}</span>
                    <span class="stc-headcode">${board.name}</span>
                </div>
                <button class="stc-close" id="sbc-close-btn" title="Close">×</button>
            </div>
            <div class="stc-operator">Connections around ${(board.at || '').slice(11, 16)}</div>
            <div class="stc-stops-scroll">
                <div class="stc-section-title">Previous (${prev.length})</div>
                ${prev.length ? prev.map(renderRow).join('') : '<div class="stc-empty">No recent services</div>'}
                <div class="stc-section-title">Upcoming (${next.length})</div>
                ${next.length ? next.map(renderRow).join('') : '<div class="stc-empty">No upcoming services</div>'}
            </div>`;
        el.classList.add('open');
        el.setAttribute('aria-hidden', 'false');
        const closeBtn = document.getElementById('sbc-close-btn');
        if (closeBtn) closeBtn.addEventListener('click', () => renderStationBoard(null));
        el.querySelectorAll('.sbc-row').forEach(row => {
            row.addEventListener('click', () => {
                const tid = row.getAttribute('data-train-id');
                if (tid && trainData.has(tid)) {
                    selectTrain(tid);
                    const tr = trainData.get(tid);
                    if (tr && window.map) window.map.panTo([tr.lat, tr.lng], { animate: true });
                }
            });
        });
    }

    function visibleTrains() {
        const out = [];
        trainData.forEach(t => {
            if (!selectedToc || t.toc === selectedToc) out.push(t);
        });
        return out;
    }

    function boardClosestToCenter() {
        if (!window.map) return;
        const c = window.map.getCenter();
        let best = null;
        let bestD2 = Infinity;
        for (const t of visibleTrains()) {
            const d2 = (t.lat - c.lat) ** 2 + (t.lng - c.lng) ** 2;
            if (d2 < bestD2) { bestD2 = d2; best = t; }
        }
        if (best) selectTrain(best.id);
    }

    function hopAlongCorridor(dir) {
        const cur = trainData.get(selectedTrainId);
        if (!cur || !window.map) return;
        const rad = (cur.bearing || 0) * Math.PI / 180;
        const cosLat = Math.cos(cur.lat * Math.PI / 180);
        const fwdLat = Math.cos(rad);
        const fwdLng = Math.sin(rad);

        let bestSame = null, bestSameScore = Infinity;
        let bestAlign = null, bestAlignScore = Infinity;
        let bestAny = null, bestAnyScore = Infinity;

        for (const cand of visibleTrains()) {
            if (cand.id === cur.id) continue;
            const dLat = cand.lat - cur.lat;
            const dLng = (cand.lng - cur.lng) * cosLat;
            const proj = dLat * fwdLat + dLng * fwdLng;
            if (dir * proj <= 0.0005) continue;

            const perp = Math.abs(dLat * fwdLng - dLng * fwdLat);
            const headingCos = Math.cos(((cand.bearing || 0) - (cur.bearing || 0)) * Math.PI / 180);
            const score = Math.abs(proj) + perp * 2.5;

            if (cand.toc === cur.toc && headingCos > 0.5 && perp < 0.15 && score < bestSameScore) {
                bestSameScore = score; bestSame = cand;
            } else if (headingCos > 0.35 && score < bestAlignScore) {
                bestAlignScore = score; bestAlign = cand;
            } else if (score < bestAnyScore) {
                bestAnyScore = score; bestAny = cand;
            }
        }
        const next = bestSame || bestAlign || bestAny;
        if (next) {
            selectTrain(next.id);
            window.map.panTo([next.lat, next.lng], { animate: true });
        }
    }

    function shiftDateStr(dateStr, deltaDays) {
        const [y, m, d] = dateStr.split('-').map(Number);
        const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
        return dt.toISOString().slice(0, 10);
    }

    async function jumpToEndpointBoard(isTerminus) {
        const cur = trainData.get(selectedTrainId);
        if (!cur || !cur.stops || !cur.stops.length) return;
        const stop = isTerminus ? cur.stops[cur.stops.length - 1] : cur.stops[0];
        const hhmm = isTerminus ? (stop.arr || stop.dep) : (stop.dep || stop.arr);
        if (!stop.crs || !hhmm) return;

        const nowIso = customTime || ukNowLocalInput();
        let dateStr = nowIso.slice(0, 10);
        const nowHHMM = nowIso.slice(11, 16);
        const firstHHMM = cur.stops[0].dep || cur.stops[0].arr || nowHHMM;
        const lastHHMM = cur.stops[cur.stops.length - 1].arr || cur.stops[cur.stops.length - 1].dep || nowHHMM;
        if (lastHHMM < firstHHMM) {
            if (isTerminus && nowHHMM >= firstHHMM) dateStr = shiftDateStr(dateStr, 1);
            if (!isTerminus && nowHHMM <= lastHHMM) dateStr = shiftDateStr(dateStr, -1);
        }

        const targetIso = `${dateStr}T${hhmm}:00`;
        setTime(targetIso);
        try {
            const res = await fetch(`${API_BASE}/api/stations/${encodeURIComponent(stop.crs)}/board?at=${encodeURIComponent(targetIso)}`);
            if (!res.ok) return;
            const board = await res.json();
            renderStationBoard(board);
            if (window.map && Number.isFinite(board.lat) && Number.isFinite(board.lon)) {
                window.map.panTo([board.lat, board.lon], { animate: true });
            }
        } catch (err) {
            console.warn('[train-tracker] Station board failed:', err);
        }
    }

    function handleKeydown(e) {
        if (!visible) return;
        const tag = e.target && e.target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable)) {
            return;
        }
        if (e.key === 'Escape') {
            if (document.querySelector('#clock-scrubber-popup.open')) {
                setClockPopupOpen(false);
                return;
            }
            if (selectedTrainId || document.querySelector('#station-board-card.open')) {
                clearSelection();
                renderStationBoard(null);
                return;
            }
        }
        if (e.code === 'Space') {
            e.preventDefault();
            if (selectedTrainId) {
                clearSelection();
                renderStationBoard(null);
            } else {
                boardClosestToCenter();
            }
            return;
        }
        if (!selectedTrainId) return;
        if (e.key === 'ArrowRight') {
            e.preventDefault();
            hopAlongCorridor(1);
        } else if (e.key === 'ArrowLeft') {
            e.preventDefault();
            hopAlongCorridor(-1);
        } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            jumpToEndpointBoard(false);
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            jumpToEndpointBoard(true);
        }
    }

    function buildArrowSvg(bearing, color, size) {
        return `<svg class="train-arrow-svg" width="${size}" height="${size}" viewBox="0 0 24 24" style="transform:rotate(${bearing || 0}deg)"><polygon points="12,2 21,21 12,16.5 3,21" fill="${color}" stroke="#ffffff" stroke-width="1.7" stroke-linejoin="round"/></svg>`;
    }

    function makeArrowIcon(bearing, color, size, isSelected) {
        return L.divIcon({
            className: 'train-arrow-icon' + (isSelected ? ' is-selected' : ''),
            html: buildArrowSvg(bearing, color, size),
            iconSize: [size, size],
            iconAnchor: [size / 2, size / 2]
        });
    }

    function updateMarkerVisual(marker, t, size) {
        const color = getOperatorColor(t.toc, t.operator);
        const isSel = t.id === selectedTrainId;
        const el = marker.getElement();

        if (el) {
            el.classList.toggle('is-selected', isSel);
            el.style.width = size + 'px';
            el.style.height = size + 'px';
            el.style.marginLeft = -(size / 2) + 'px';
            el.style.marginTop = -(size / 2) + 'px';
            const svg = el.querySelector('.train-arrow-svg');
            if (svg) {
                svg.setAttribute('width', size);
                svg.setAttribute('height', size);
                svg.style.transform = `rotate(${t.bearing || 0}deg)`;
                const poly = svg.querySelector('polygon');
                if (poly) poly.setAttribute('fill', color);
            } else {
                marker.setIcon(makeArrowIcon(t.bearing, color, size, isSel));
            }
        } else {
            marker.setIcon(makeArrowIcon(t.bearing, color, size, isSel));
        }

        const dimmed = selectedTrainId && !isSel;
        marker.setOpacity(dimmed ? DIM_TRAIN_OPACITY : 1);
        marker.setZIndexOffset(isSel ? 1000 : 0);
    }

    function syncArrowSizes() {
        if (!window.map) return;
        const size = arrowSizeForZoom(window.map.getZoom());
        markers.forEach((marker, id) => {
            const t = trainData.get(id);
            if (t) updateMarkerVisual(marker, t, size);
        });
    }

    function tooltipText(t) {
        return `<b>${t.headcode || 'Train'}</b> · ${t.operator}<br>${t.origin} → ${t.destination}<br>${t.status}${t.nextStop ? ` · Next: ${t.nextStop}` : ''}`;
    }

    function applyFilterToMarkers() {
        if (!window.map) return;
        let shown = 0;
        markers.forEach((marker, id) => {
            const t = trainData.get(id);
            const match = visible && (!selectedToc || (t && t.toc === selectedToc));
            if (match) {
                if (!window.map.hasLayer(marker)) marker.addTo(window.map);
                shown++;
            } else {
                if (window.map.hasLayer(marker)) marker.remove();
            }
        });
        updateToggleUI(shown);
    }

    function renderOperatorStrip(trains) {
        const strip = document.getElementById('operator-filter-strip');
        if (!strip) return;
        if (!visible || !trains.length) {
            strip.innerHTML = '';
            strip.style.display = 'none';
            return;
        }

        const counts = new Map();
        const names = new Map();
        for (let i = 0; i < trains.length; i++) {
            const t = trains[i];
            const toc = t.toc || 'NR';
            counts.set(toc, (counts.get(toc) || 0) + 1);
            if (!names.has(toc)) names.set(toc, t.operator || toc);
        }

        const sorted = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
        let html = `<button class="op-pill${selectedToc === null ? ' active' : ''}" data-toc="">All <span>${trains.length}</span></button>`;
        for (let i = 0; i < sorted.length; i++) {
            const [toc, cnt] = sorted[i];
            const col = getOperatorColor(toc, names.get(toc));
            const active = selectedToc === toc ? ' active' : '';
            html += `<button class="op-pill${active}" data-toc="${toc}" title="${names.get(toc)}"><span class="op-dot" style="background:${col}"></span>${toc} <span>${cnt}</span></button>`;
        }
        strip.innerHTML = html;
        strip.style.display = 'flex';

        strip.querySelectorAll('.op-pill').forEach(btn => {
            btn.addEventListener('click', () => {
                const toc = btn.getAttribute('data-toc') || null;
                selectedToc = (selectedToc === toc) ? null : toc;
                if (selectedTrainId) {
                    const sel = trainData.get(selectedTrainId);
                    if (selectedToc && sel && sel.toc !== selectedToc) clearSelection();
                }
                renderOperatorStrip(Array.from(trainData.values()));
                applyFilterToMarkers();
            });
        });
    }

    function setBackgroundDimming(dimmed) {
        if (!window.map) return;
        ['overlayPane', 'routesPane'].forEach(name => {
            const p = window.map.getPane(name);
            if (p) p.style.opacity = dimmed ? DIM_PANE_OPACITY : '1';
        });
    }

    function renderSelectedCard(t) {
        const card = document.getElementById('selected-train-card');
        if (!card) return;
        if (!t) {
            card.classList.remove('open');
            card.setAttribute('aria-hidden', 'true');
            card.innerHTML = '';
            return;
        }

        const col = getOperatorColor(t.toc, t.operator);
        const stops = t.stops || [];
        const prevStops = stops.filter(s => s.passed);
        const nextStops = stops.filter(s => !s.passed);

        const renderStopRow = (s, isPrev) => {
            const time = s.dep || s.arr || '';
            return `<div class="stc-stop ${isPrev ? 'is-prev' : 'is-next'}">
                <span class="stc-stop-dot"></span>
                <span class="stc-stop-name">${s.name}</span>
                <span class="stc-stop-time">${time}</span>
            </div>`;
        };

        card.innerHTML = `
            <div class="stc-header">
                <div class="stc-badges">
                    <span class="stc-toc" style="background:${col}">${t.toc || 'NR'}</span>
                    <span class="stc-headcode">${t.headcode || 'Train'}</span>
                    <span class="stc-status">${t.status || 'On time'}</span>
                </div>
                <button class="stc-close" id="stc-close-btn" title="Close (Esc)">×</button>
            </div>
            <div class="stc-route">${t.origin} <span class="stc-arrow">→</span> <b>${t.destination}</b></div>
            <div class="stc-operator">${t.operator}${t.platform ? ` · Platform ${t.platform}` : ''}</div>
            <div class="stc-stops-scroll">
                <div class="stc-section-title">Previous Stations (${prevStops.length})</div>
                ${prevStops.length ? prevStops.map(s => renderStopRow(s, true)).join('') : '<div class="stc-empty">Originating here — no previous stops</div>'}
                <div class="stc-section-title">Following Stations (${nextStops.length})</div>
                ${nextStops.length ? nextStops.map(s => renderStopRow(s, false)).join('') : '<div class="stc-empty">Terminating here — no following stops</div>'}
            </div>`;

        card.classList.add('open');
        card.setAttribute('aria-hidden', 'false');
        const closeBtn = document.getElementById('stc-close-btn');
        if (closeBtn) closeBtn.addEventListener('click', clearSelection);
    }

    async function loadAndDrawHighlight(trainId) {
        const token = ++highlightReqToken;
        if (highlightLine) {
            highlightLine.remove();
            highlightLine = null;
        }

        const url = `${API_BASE}/api/trains/${encodeURIComponent(trainId)}`;
        try {
            const res = await fetch(url);
            if (!res.ok) {
                console.warn('[train-tracker] Route fetch HTTP error:', res.status, url);
                return;
            }
            const data = await res.json();
            if (!data.route || data.route.length < 2 || token !== highlightReqToken || selectedTrainId !== trainId) {
                console.warn('[train-tracker] Route empty or stale for', trainId, data.route ? data.route.length : 0);
                return;
            }

            highlightLine = L.polyline(data.route, {
                pane: 'trainHighlightPane',
                color: HIGHLIGHT_COLOR,
                weight: HIGHLIGHT_WEIGHT,
                opacity: 0.95,
                lineCap: 'round',
                lineJoin: 'round',
                interactive: false
            }).addTo(window.map);
            console.log(`[train-tracker] route rendered: ${trainId} | ${data.route.length} pts`);
        } catch (err) {
            console.warn('[train-tracker] Route highlight failed:', err && err.message ? err.message : err);
        }
    }

    function selectTrain(trainId) {
        const t = trainData.get(trainId);
        if (!t) return;
        const stopsCount = Array.isArray(t.stops) ? t.stops.length : 0;
        console.log(`[train-tracker] clicked train: ${t.id} (${t.headcode || t.toc}) | stops: ${stopsCount}`);
        selectedTrainId = trainId;
        setBackgroundDimming(true);
        syncArrowSizes();
        renderSelectedCard(t);
        loadAndDrawHighlight(trainId);
    }

    function clearSelection() {
        if (!selectedTrainId && !highlightLine) return;
        selectedTrainId = null;
        highlightReqToken++;
        if (highlightLine) {
            highlightLine.remove();
            highlightLine = null;
        }
        setBackgroundDimming(false);
        syncArrowSizes();
        renderSelectedCard(null);
    }

    function updateToggleUI(count) {
        const btn = document.getElementById('btn-live-trains');
        if (btn) btn.classList.toggle('active', visible);
        const badge = document.getElementById('live-trains-count');
        if (badge && typeof count === 'number') {
            badge.textContent = visible ? `(${count})` : '';
        }
    }

    async function poll() {
        if (!window.map || !visible || inFlight) return;
        inFlight = true;
        ensurePanes();

        const url = customTime ? `${API_TRAINS}?at=${encodeURIComponent(customTime)}` : API_TRAINS;
        let data;
        try {
            const res = await fetch(url);
            if (!res.ok) {
                console.warn('[train-tracker] HTTP error:', res.status, url);
                return;
            }
            data = await res.json();
        } catch (err) {
            console.warn('[train-tracker] Fetch failed:', url, err && err.message ? err.message : err);
            return;
        } finally {
            inFlight = false;
        }

        const trains = data.trains || [];
        const activeIds = new Set();
        const size = arrowSizeForZoom(window.map.getZoom());

        for (let i = 0; i < trains.length; i++) {
            const t = trains[i];
            if (!Number.isFinite(t.lat) || !Number.isFinite(t.lng)) continue;
            activeIds.add(t.id);
            trainData.set(t.id, t);

            const pos = [t.lat, t.lng];
            const color = getOperatorColor(t.toc, t.operator);
            const existing = markers.get(t.id);

            if (existing) {
                existing.setLatLng(pos);
                existing.setTooltipContent(tooltipText(t));
                updateMarkerVisual(existing, t, size);
            } else {
                const m = L.marker(pos, {
                    pane: 'trainsPane',
                    icon: makeArrowIcon(t.bearing, color, size, t.id === selectedTrainId)
                });
                m.bindTooltip(tooltipText(t), { direction: 'top', offset: [0, -8] });
                m.on('click', e => {
                    if (e && e.originalEvent) L.DomEvent.stopPropagation(e.originalEvent);
                    L.DomEvent.stopPropagation(e);
                    selectTrain(t.id);
                });
                markers.set(t.id, m);
            }
        }

        markers.forEach((m, id) => {
            if (!activeIds.has(id)) {
                m.remove();
                markers.delete(id);
                trainData.delete(id);
                if (id === selectedTrainId) clearSelection();
            }
        });

        if (selectedTrainId && trainData.has(selectedTrainId)) {
            renderSelectedCard(trainData.get(selectedTrainId));
        }

        renderOperatorStrip(trains);
        applyFilterToMarkers();
    }

    function start() {
        if (visible && (timer || customTime)) return;
        visible = true;
        ensurePanes();
        syncClockUI();
        poll();
        if (!customTime && !timer) timer = setInterval(poll, POLL_MS);
        updateToggleUI();
    }

    function stop() {
        visible = false;
        if (timer) { clearInterval(timer); timer = null; }
        clearSelection();
        renderStationBoard(null);
        markers.forEach(m => m.remove());
        markers.clear();
        trainData.clear();
        renderOperatorStrip([]);
        syncClockUI();
        updateToggleUI(0);
    }

    function toggle() {
        if (visible) {
            stop();
        } else {
            start();
        }
    }

    window.trainTracker = { start, stop, toggle, clearSelection, setTime };

    window.addEventListener('raildata:ready', () => setTimeout(start, 300));
    if (window.map && window.allStations && window.allStations.length) {
        setTimeout(start, 300);
    }
})();
