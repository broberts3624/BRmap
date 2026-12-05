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
    const trainData = new Map();  // trainId -> latest train payload
    let canvasEl = null;
    let canvasCtx = null;
    let drawnPts = [];            // [{ id, x, y }] in container px for fast hit-testing
    let hoverTooltip = null;
    let hoveredTrainId = null;
    let timer = null;
    let visible = true;
    let panesReady = false;
    let inFlight = false;
    let selectedToc = null;
    let selectedTrainId = null;
    let highlightLine = null;
    let highlightReqToken = 0;
    const clock = window.createClockScrubber({
        getVisible: () => visible,
        onTimeChange: nextTime => {
            if (nextTime) {
                if (timer) { clearInterval(timer); timer = null; }
            } else if (visible && !timer) {
                timer = setInterval(poll, POLL_MS);
            }
            if (visible) poll();
        }
    });

    function setTime(isoStr) {
        clock.setTime(isoStr);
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
            tp.style.pointerEvents = 'none';
        }
        if (!canvasEl) {
            canvasEl = document.createElement('canvas');
            canvasEl.className = 'train-canvas-layer';
            canvasEl.style.position = 'absolute';
            canvasEl.style.top = '0';
            canvasEl.style.left = '0';
            canvasEl.style.pointerEvents = 'none';
            window.map.getPane('trainsPane').appendChild(canvasEl);
            canvasCtx = canvasEl.getContext('2d');
        }
        window.map.on('move zoomend resize viewreset', drawTrains);
        window.map.on('mousemove', handleMapMouseMove);
        window.map.on('mouseout', () => {
            if (hoveredTrainId) {
                hoveredTrainId = null;
                if (hoverTooltip) window.map.closeTooltip(hoverTooltip);
                window.map.getContainer().style.cursor = '';
            }
        });
        window.map.on('click', e => {
            const target = e && e.originalEvent && e.originalEvent.target;
            if (target && target.closest && target.closest('#selected-train-card, #station-board-card, #operator-filter-strip, #train-clock-wrap')) {
                return;
            }
            clock.setPopupOpen(false);
            const hit = visible && e.containerPoint ? hitTestTrain(e.containerPoint) : null;
            if (hit) {
                if (window.logbookPlanner && window.logbookPlanner.isActive()) {
                    window.logbookPlanner.handleMapTrainClick(hit);
                    return;
                }
                selectTrain(hit.id);
                return;
            }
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

        clock.init();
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

        const nowIso = clock.getActiveIso();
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
        if (window.logbookPlanner && window.logbookPlanner.isActive()) return;
        const tag = e.target && e.target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable)) {
            return;
        }
        if (e.key === 'Escape') {
            if (clock.isPopupOpen()) {
                clock.setPopupOpen(false);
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

    function tooltipText(t) {
        return `<b>${t.headcode || 'Train'}</b> · ${t.operator}<br>${t.origin} → ${t.destination}<br>${t.status}${t.nextStop ? ` · Next: ${t.nextStop}` : ''}`;
    }

    function drawArrow(ctx, x, y, bearing, color, size, isSelected, alpha) {
        const s = size / 24;
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.translate(x, y);
        if (isSelected) {
            ctx.beginPath();
            ctx.arc(0, 0, size * 0.62, 0, Math.PI * 2);
            ctx.fillStyle = 'rgba(168, 85, 247, 0.2)';
            ctx.fill();
            ctx.lineWidth = 2.5;
            ctx.strokeStyle = 'rgba(168, 85, 247, 0.95)';
            ctx.stroke();
        }
        ctx.rotate(((bearing || 0) * Math.PI) / 180);
        ctx.scale(s, s);
        ctx.beginPath();
        ctx.moveTo(0, -10);
        ctx.lineTo(9, 9);
        ctx.lineTo(0, 4.5);
        ctx.lineTo(-9, 9);
        ctx.closePath();
        ctx.fillStyle = color;
        ctx.fill();
        ctx.lineWidth = 1.7;
        ctx.lineJoin = 'round';
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();
        ctx.restore();
    }

    function drawTrains() {
        if (!window.map || !canvasEl || !canvasCtx) return;
        const mapSize = window.map.getSize();
        const dpr = window.devicePixelRatio || 1;
        const topLeft = window.map.containerPointToLayerPoint([0, 0]);
        L.DomUtil.setPosition(canvasEl, topLeft);

        const w = Math.max(1, mapSize.x);
        const h = Math.max(1, mapSize.y);
        if (canvasEl.width !== Math.round(w * dpr) || canvasEl.height !== Math.round(h * dpr)) {
            canvasEl.width = Math.round(w * dpr);
            canvasEl.height = Math.round(h * dpr);
            canvasEl.style.width = w + 'px';
            canvasEl.style.height = h + 'px';
        }

        canvasCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
        canvasCtx.clearRect(0, 0, w, h);
        drawnPts = [];
        if (!visible) return;

        const size = arrowSizeForZoom(window.map.getZoom());
        const pad = size + 8;
        let selectedDraw = null;

        trainData.forEach(t => {
            if (selectedToc && t.toc !== selectedToc) return;
            const pt = window.map.latLngToContainerPoint([t.lat, t.lng]);
            if (pt.x < -pad || pt.x > w + pad || pt.y < -pad || pt.y > h + pad) return;
            drawnPts.push({ id: t.id, x: pt.x, y: pt.y });
            if (t.id === selectedTrainId) {
                selectedDraw = { t, pt };
                return;
            }
            const color = getOperatorColor(t.toc, t.operator);
            drawArrow(canvasCtx, pt.x, pt.y, t.bearing, color, size, false, selectedTrainId ? DIM_TRAIN_OPACITY : 1);
        });

        if (selectedDraw) {
            const { t, pt } = selectedDraw;
            drawArrow(canvasCtx, pt.x, pt.y, t.bearing, getOperatorColor(t.toc, t.operator), size, true, 1);
        }
    }

    function hitTestTrain(containerPt) {
        if (!window.map || !drawnPts.length) return null;
        const radius = Math.max(12, arrowSizeForZoom(window.map.getZoom()) * 0.65);
        const r2 = radius * radius;
        let bestId = null;
        let bestD2 = r2;
        for (let i = drawnPts.length - 1; i >= 0; i--) {
            const p = drawnPts[i];
            const dx = p.x - containerPt.x;
            const dy = p.y - containerPt.y;
            const d2 = dx * dx + dy * dy;
            if (d2 <= bestD2) {
                bestD2 = d2;
                bestId = p.id;
            }
        }
        return bestId ? trainData.get(bestId) : null;
    }

    function handleMapMouseMove(e) {
        if (!visible || !window.map) return;
        const hit = e.containerPoint ? hitTestTrain(e.containerPoint) : null;
        if (hit) {
            window.map.getContainer().style.cursor = 'pointer';
            if (!hoverTooltip) {
                hoverTooltip = L.tooltip({ direction: 'top', offset: [0, -10] });
            }
            hoverTooltip.setLatLng([hit.lat, hit.lng]).setContent(tooltipText(hit));
            if (!window.map.hasLayer(hoverTooltip)) hoverTooltip.addTo(window.map);
            hoveredTrainId = hit.id;
        } else if (hoveredTrainId) {
            hoveredTrainId = null;
            if (hoverTooltip) window.map.closeTooltip(hoverTooltip);
            window.map.getContainer().style.cursor = '';
        }
    }

    function applyFilterAndDraw() {
        if (!window.map) return;
        let shown = 0;
        if (visible) {
            trainData.forEach(t => {
                if (!selectedToc || t.toc === selectedToc) shown++;
            });
        }
        drawTrains();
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
                applyFilterAndDraw();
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
        drawTrains();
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
        drawTrains();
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

        const t = clock.getTime();
        const url = t ? `${API_TRAINS}?at=${encodeURIComponent(t)}` : API_TRAINS;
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

        for (let i = 0; i < trains.length; i++) {
            const t = trains[i];
            if (!Number.isFinite(t.lat) || !Number.isFinite(t.lng)) continue;
            activeIds.add(t.id);
            trainData.set(t.id, t);
        }

        trainData.forEach((_, id) => {
            if (!activeIds.has(id)) {
                trainData.delete(id);
                if (id === selectedTrainId) clearSelection();
            }
        });

        if (selectedTrainId && trainData.has(selectedTrainId)) {
            renderSelectedCard(trainData.get(selectedTrainId));
        }

        renderOperatorStrip(trains);
        applyFilterAndDraw();
    }

    function start() {
        const t = clock.getTime();
        if (visible && (timer || t)) return;
        visible = true;
        ensurePanes();
        clock.sync();
        poll();
        if (!t && !timer) timer = setInterval(poll, POLL_MS);
        updateToggleUI();
    }

    function stop() {
        visible = false;
        if (timer) { clearInterval(timer); timer = null; }
        clearSelection();
        renderStationBoard(null);
        trainData.clear();
        if (hoverTooltip && window.map) window.map.closeTooltip(hoverTooltip);
        hoveredTrainId = null;
        drawTrains();
        renderOperatorStrip([]);
        clock.sync();
        updateToggleUI(0);
    }

    function toggle() {
        if (visible) {
            stop();
        } else {
            start();
        }
    }

    window.trainTracker = {
        start,
        stop,
        toggle,
        clearSelection,
        setTime,
        getTrains: () => Array.from(trainData.values()),
        getSelectedTrain: () => (selectedTrainId ? trainData.get(selectedTrainId) || null : null),
        getActiveIso: () => clock.getActiveIso(),
        getOperatorColor
    };

    window.addEventListener('raildata:ready', () => setTimeout(start, 300));
    if (window.map && window.allStations && window.allStations.length) {
        setTimeout(start, 300);
    }
})();
