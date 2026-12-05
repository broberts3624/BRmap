/* Log Book Planner — alternating Train <-> Station chaining, two-click map preview/commit, plain-English timing, & time-sync */
(function () {
    const API_BASE = window.location.protocol === 'file:' ? 'http://localhost:8000' : '';
    const PURPLE_COLOR = '#a855f7';
    const PREVIEW_COLOR = '#d8b4fe';

    const state = {
        active: false,
        startType: 'train',   // 'train' | 'station' when entries is empty
        entries: [],          // alternating { type: 'train'|'station', ... }
        selectedEntryIdx: -1, // highlighted entry synced to map time
        options: [],          // candidate next options for current step
        routeGroups: [],      // [{ id, label }]
        activeGroup: 'all',   // 'all' | groupId
        cursorIdx: 0,
        filterText: '',
        loading: false,
        preview: null         // { type: 'train'|'station', key, opt, route? }
    };

    const routeCache = new Map(); // trainId -> { route: [[lat,lng],...], stops: [...] }
    let mapLayer = null;
    let renderToken = 0;

    function esc(str) {
        return String(str || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function getTracker() { return window.trainTracker || null; }

    function getActiveIso() {
        const tr = getTracker();
        return tr && tr.getActiveIso ? tr.getActiveIso() : new Date().toISOString().slice(0, 19);
    }

    function getActiveDatePrefix() { return getActiveIso().slice(0, 10); }

    function tocColor(toc, operator) {
        const tr = getTracker();
        return tr && tr.getOperatorColor ? tr.getOperatorColor(toc, operator) : '#7c3aed';
    }

    function findStationByCrs(crs) {
        return (window.allStations || []).find(s => s.c === crs) || null;
    }

    function findStationByName(name) {
        const q = String(name || '').trim().toLowerCase();
        if (!q) return null;
        const list = window.allStations || [];
        return list.find(s => s.n.toLowerCase() === q) || list.find(s => s.n.toLowerCase().includes(q)) || null;
    }

    function nextExpectedType() {
        if (!state.entries.length) return state.startType;
        return state.entries[state.entries.length - 1].type === 'train' ? 'station' : 'train';
    }

    function parseHHMM(str) {
        const m = /^(\d{2}):(\d{2})/.exec(str || '');
        return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : null;
    }

    function diffMinutes(fromStr, toStr) {
        const a = parseHHMM(fromStr);
        const b = parseHHMM(toStr);
        if (a === null || b === null) return null;
        let d = b - a;
        if (d < -720) d += 1440; // midnight rollover
        return d;
    }

    function formatWaitPhrase(fromStr, toStr, atStationName) {
        const mins = diffMinutes(fromStr, toStr);
        if (mins === null || mins < 0) return '';
        const place = atStationName ? ` at ${atStationName}` : '';
        if (mins === 0) return `Immediate connection${place} (0 mins)`;
        if (mins <= 3) return `Tight connection${place} (+${mins} min${mins === 1 ? '' : 's'})`;
        if (mins < 60) return `Wait ${mins} mins${place}`;
        const h = Math.floor(mins / 60);
        const m = mins % 60;
        return `Wait ${h} hr${h > 1 ? 's' : ''}${m ? ` ${m} min${m === 1 ? '' : 's'}` : ''}${place}`;
    }

    function shiftHHMM(hhmm, deltaMin) {
        const mins = parseHHMM(hhmm);
        if (mins === null) return hhmm;
        const total = ((mins + deltaMin) % 1440 + 1440) % 1440;
        return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
    }

    function shiftDateStr(dateStr, days) {
        const dt = new Date(`${dateStr}T12:00:00Z`);
        dt.setUTCDate(dt.getUTCDate() + days);
        return dt.toISOString().slice(0, 10);
    }

    function syncMapTimeToEntry(entry) {
        const tr = getTracker();
        if (!entry || !tr || !tr.setTime) return;
        const raw = entry.type === 'train' ? (entry.depTime || entry.arrTime) : entry.time;
        const m = /^(\d{2}):(\d{2})/.exec(raw || '');
        if (m) tr.setTime(`${getActiveDatePrefix()}T${m[1]}:${m[2]}:00`);
    }

    function selectEntry(idx) {
        if (idx < 0 || idx >= state.entries.length) return;
        state.selectedEntryIdx = idx;
        const entry = state.entries[idx];
        syncMapTimeToEntry(entry);
        if (entry.type === 'station' && window.map && Number.isFinite(entry.lat) && Number.isFinite(entry.lon)) {
            window.map.panTo([entry.lat, entry.lon], { animate: true });
        }
        renderPanel();
    }

    function filteredOptions() {
        let list = state.options;
        if (state.activeGroup !== 'all') list = list.filter(o => o.groupId === state.activeGroup);
        const q = state.filterText.trim().toLowerCase();
        if (q) list = list.filter(o => o.search.includes(q));
        return list;
    }

    async function fetchTrainDetails(trainId) {
        if (routeCache.has(trainId)) return routeCache.get(trainId);
        const tr = getTracker();
        const liveMatch = tr && tr.getTrains ? tr.getTrains().find(t => t.id === trainId) : null;
        try {
            const res = await fetch(`${API_BASE}/api/trains/${encodeURIComponent(trainId)}`);
            if (!res.ok) return liveMatch ? { route: [], stops: liveMatch.stops || [] } : null;
            const data = await res.json();
            let stops = (data.stops && data.stops.length) ? data.stops : ((liveMatch && liveMatch.stops) || []);
            stops = stops.map(s => {
                if (Number.isFinite(s.lat) && Number.isFinite(s.lon)) return s;
                const st = findStationByCrs(s.crs);
                return st ? { ...s, lat: st.lat, lon: st.lon } : s;
            });
            const val = { route: data.route || [], stops };
            routeCache.set(trainId, val);
            return val;
        } catch (_) {
            return liveMatch ? { route: [], stops: liveMatch.stops || [] } : null;
        }
    }

    async function fetchStationDepartures(crs, hhmm) {
        const atTime = hhmm && /^\d{2}:\d{2}/.test(hhmm) ? hhmm.slice(0, 5) : getActiveIso().slice(11, 16);
        const date = getActiveDatePrefix();
        const query = async (dStr, tStr) => {
            const res = await fetch(`${API_BASE}/api/stations/${encodeURIComponent(crs)}/board?at=${encodeURIComponent(`${dStr}T${tStr}:00`)}`);
            return res.ok ? res.json() : null;
        };
        try {
            const board = await query(date, atTime);
            let rows = board && board.next && board.next.length ? board.next : [];
            if (!rows.length) {
                const later = await query(date, shiftHHMM(atTime, 120));
                if (later && later.next && later.next.length) rows = later.next;
                else if (atTime >= '22:00') {
                    const nextDay = await query(shiftDateStr(date, 1), '00:00');
                    if (nextDay && nextDay.next && nextDay.next.length) rows = nextDay.next;
                }
            }
            if (!rows.length && board && board.prev && board.prev.length) {
                rows = board.prev.slice().reverse();
            }
            return rows;
        } catch (_) {
            return [];
        }
    }

    function buildTrainOptionsFromBoard(rows, fromStation) {
        const fromCrs = fromStation ? fromStation.crs : null;
        const fromTime = fromStation ? fromStation.time : '';
        const fromName = fromStation ? fromStation.name : '';
        const destMap = new Map();
        const opts = rows.map(r => {
            const gid = r.destination || 'svc';
            if (!destMap.has(gid)) destMap.set(gid, `Route ${destMap.size + 1}: ${gid}`);
            const dep = r.dep || r.time || '';
            const waitTxt = formatWaitPhrase(fromTime, dep, fromName);
            const sub = [waitTxt, dep ? `Depart at ${dep} toward ${r.destination}` : `Toward ${r.destination}`]
                .filter(Boolean).join(' • ');
            return {
                type: 'train',
                groupId: gid,
                id: r.id,
                headcode: r.headcode || r.toc || 'Train',
                toc: r.toc || 'NR',
                operator: r.operator || 'National Rail',
                origin: r.origin,
                destination: r.destination,
                depTime: dep,
                fromCrs,
                title: `${r.headcode || r.toc} toward ${r.destination}`,
                sub,
                meta: `${dep}${r.platform ? ' · P' + r.platform : ''}`,
                search: `${r.headcode} ${r.toc} ${r.destination} ${r.origin}`.toLowerCase()
            };
        });
        return { opts, groups: Array.from(destMap.entries()).slice(0, 6).map(([id, label]) => ({ id, label })) };
    }

    async function loadNextOptions() {
        const expected = nextExpectedType();
        state.activeGroup = 'all';
        state.cursorIdx = 0;

        if (!state.entries.length) {
            if (expected === 'train') {
                const tr = getTracker();
                const sel = tr && tr.getSelectedTrain ? tr.getSelectedTrain() : null;
                const trains = tr && tr.getTrains ? tr.getTrains() : [];
                const sorted = [...trains].sort((a, b) => {
                    if (sel && a.id === sel.id) return -1;
                    if (sel && b.id === sel.id) return 1;
                    return (a.headcode || '').localeCompare(b.headcode || '');
                });
                const tocMap = new Map();
                state.options = sorted.map(t => {
                    const gid = t.toc || 'NR';
                    if (!tocMap.has(gid)) tocMap.set(gid, `Route ${tocMap.size + 1} (${gid})`);
                    const dep = (t.stops && t.stops[0] && (t.stops[0].dep || t.stops[0].arr)) || '';
                    return {
                        type: 'train',
                        groupId: gid,
                        id: t.id,
                        headcode: t.headcode || t.toc || 'Train',
                        toc: t.toc || 'NR',
                        operator: t.operator || 'National Rail',
                        origin: t.origin,
                        destination: t.destination,
                        depTime: dep,
                        stops: t.stops || null,
                        title: `${t.origin} → ${t.destination}`,
                        sub: dep ? `Depart at ${dep} toward ${t.destination}` : `Toward ${t.destination}`,
                        meta: t.nextStop ? `Next ${t.nextStop}` : '',
                        search: `${t.headcode} ${t.toc} ${t.operator} ${t.origin} ${t.destination}`.toLowerCase()
                    };
                });
                state.routeGroups = Array.from(tocMap.entries()).slice(0, 6).map(([id, label]) => ({ id, label }));
            } else {
                const stations = Array.isArray(window.allStations) ? window.allStations : [];
                const byCountry = new Map();
                const nowTime = getActiveIso().slice(11, 16);
                state.options = stations.map(s => {
                    const gid = s.co || 'UK';
                    if (!byCountry.has(gid)) byCountry.set(gid, `Route ${byCountry.size + 1} (${gid})`);
                    return {
                        type: 'station',
                        groupId: gid,
                        crs: s.c,
                        name: s.n,
                        lat: s.lat,
                        lon: s.lon,
                        time: nowTime,
                        title: `${s.n} (${s.c})`,
                        sub: `Start here at ${nowTime}`,
                        meta: s.co || '',
                        search: `${s.n} ${s.c} ${s.co}`.toLowerCase()
                    };
                });
                state.routeGroups = Array.from(byCountry.entries()).map(([id, label]) => ({ id, label }));
            }
            renderPanel();
            return;
        }

        const last = state.entries[state.entries.length - 1];
        state.loading = true;
        renderPanel();

        if (last.type === 'train') {
            let stops = last.stops;
            if (!stops || !stops.length) {
                const details = await fetchTrainDetails(last.id);
                if (details && details.stops) {
                    stops = details.stops;
                    last.stops = stops;
                }
            }
            stops = stops || [];
            let startIdx = 0;
            if (last.fromCrs) {
                const foundIdx = stops.findIndex(s => s.crs === last.fromCrs);
                if (foundIdx >= 0) startIdx = foundIdx + 1;
            }
            const onward = stops.slice(startIdx);

            // Auto-advance to destination station's onward departures if no intermediate/onward stops exist
            if (!onward.length) {
                const destSt = findStationByName(last.destination);
                if (destSt) {
                    const arrGuess = last.arrTime || last.depTime || getActiveIso().slice(11, 16);
                    last.toCrs = destSt.c;
                    last.arrTime = arrGuess;
                    const stEntry = {
                        type: 'station',
                        crs: destSt.c,
                        name: destSt.n,
                        lat: destSt.lat,
                        lon: destSt.lon,
                        time: arrGuess
                    };
                    state.entries.push(stEntry);
                    state.selectedEntryIdx = state.entries.length - 1;
                    syncMapTimeToEntry(stEntry);
                    const rows = await fetchStationDepartures(destSt.c, arrGuess);
                    const built = buildTrainOptionsFromBoard(rows, stEntry);
                    state.options = built.opts;
                    state.routeGroups = built.groups;
                    state.loading = false;
                    renderPanel();
                    renderMap();
                    return;
                }
            }

            const mid = Math.max(1, Math.ceil(onward.length / 2));
            state.options = onward.map((s, idx) => {
                const arr = s.arr || s.dep || '';
                return {
                    type: 'station',
                    groupId: idx < mid ? 'r1' : 'r2',
                    crs: s.crs,
                    name: s.name,
                    lat: s.lat,
                    lon: s.lon,
                    time: arr,
                    title: `${s.name} (${s.crs})`,
                    sub: arr ? `Arrive at ${s.name} at ${arr}` : `Alight at ${s.name}`,
                    meta: arr,
                    search: `${s.name} ${s.crs}`.toLowerCase()
                };
            });
            state.routeGroups = onward.length > 1
                ? [{ id: 'r1', label: 'Route 1 (Earlier stops)' }, { id: 'r2', label: 'Route 2 (Further stops)' }]
                : [];
        } else {
            const rows = await fetchStationDepartures(last.crs, last.time);
            const built = buildTrainOptionsFromBoard(rows, last);
            state.options = built.opts;
            state.routeGroups = built.groups;
        }

        state.loading = false;
        renderPanel();
    }

    async function commitOption(opt) {
        if (!opt) return;
        state.preview = null;
        if (opt.type === 'station') {
            const prev = state.entries[state.entries.length - 1];
            if (prev && prev.type === 'train') {
                prev.toCrs = opt.crs;
                prev.arrTime = opt.time || '';
            }
            const st = (!Number.isFinite(opt.lat) || !Number.isFinite(opt.lon)) ? findStationByCrs(opt.crs) : null;
            const entry = {
                type: 'station',
                crs: opt.crs,
                name: opt.name,
                lat: st ? st.lat : opt.lat,
                lon: st ? st.lon : opt.lon,
                time: opt.time || getActiveIso().slice(11, 16)
            };
            state.entries.push(entry);
            state.selectedEntryIdx = state.entries.length - 1;
            syncMapTimeToEntry(entry);
        } else {
            const prev = state.entries[state.entries.length - 1];
            const fromCrs = (prev && prev.type === 'station') ? prev.crs : (opt.fromCrs || null);
            const entry = {
                type: 'train',
                id: opt.id,
                headcode: opt.headcode,
                toc: opt.toc,
                operator: opt.operator,
                origin: opt.origin,
                destination: opt.destination,
                depTime: opt.depTime || '',
                fromCrs,
                toCrs: null,
                stops: opt.stops || null
            };
            state.entries.push(entry);
            state.selectedEntryIdx = state.entries.length - 1;
            syncMapTimeToEntry(entry);
        }
        state.filterText = '';
        await loadNextOptions();
        renderMap();
    }

    // Two-click map preview/commit helpers (1st click previews, 2nd click commits)
    async function setPreviewTrain(trainOpt) {
        const key = `train:${trainOpt.id}`;
        if (state.preview && state.preview.key === key) {
            await commitOption(state.preview.opt);
            return;
        }
        const details = await fetchTrainDetails(trainOpt.id);
        state.preview = {
            type: 'train',
            key,
            opt: { ...trainOpt, stops: (details && details.stops) || trainOpt.stops || null },
            route: (details && details.route) || []
        };
        renderPanel();
        renderMap();
    }

    async function setPreviewStation(stOpt) {
        const key = `station:${stOpt.crs}`;
        if (state.preview && state.preview.key === key) {
            await commitOption(state.preview.opt);
            return;
        }
        state.preview = { type: 'station', key, opt: stOpt };
        renderPanel();
        renderMap();
    }

    async function handleMapStationClick(st) {
        if (!state.active || !st) return;
        const nowTime = getActiveIso().slice(11, 16);
        const match = state.options.find(o => o.type === 'station' && o.crs === st.c);
        const stOpt = match || {
            type: 'station',
            crs: st.c,
            name: st.n,
            lat: st.lat,
            lon: st.lon,
            time: nowTime,
            title: `${st.n} (${st.c})`,
            sub: state.entries.length ? `Arrive at ${st.n} at ${nowTime}` : `Start at ${st.n} (${nowTime})`
        };
        if (!state.entries.length) {
            await commitOption(stOpt);
            return;
        }
        await setPreviewStation(stOpt);
    }

    async function handleMapTrainClick(train) {
        if (!state.active || !train) return;
        const last = state.entries[state.entries.length - 1];
        let dep = (train.stops && train.stops[0] && (train.stops[0].dep || train.stops[0].arr)) || getActiveIso().slice(11, 16);
        if (last && last.type === 'station' && Array.isArray(train.stops)) {
            const stopAt = train.stops.find(s => s.crs === last.crs);
            if (stopAt) dep = stopAt.dep || stopAt.arr || dep;
        }
        const waitTxt = (last && last.type === 'station') ? formatWaitPhrase(last.time, dep, last.name) : '';
        const trainOpt = {
            type: 'train',
            id: train.id,
            headcode: train.headcode || train.toc || 'Train',
            toc: train.toc || 'NR',
            operator: train.operator || 'National Rail',
            origin: train.origin,
            destination: train.destination,
            depTime: dep,
            fromCrs: (last && last.type === 'station') ? last.crs : null,
            stops: train.stops || null,
            title: `${train.headcode || train.toc} toward ${train.destination}`,
            sub: [waitTxt, `Depart at ${dep} toward ${train.destination}`].filter(Boolean).join(' • ')
        };
        await setPreviewTrain(trainOpt);
    }

    async function stepBack() {
        if (state.preview) {
            state.preview = null;
            renderPanel();
            renderMap();
            return;
        }
        if (!state.entries.length) return;
        state.entries.pop();
        const last = state.entries[state.entries.length - 1];
        if (last && last.type === 'train') last.toCrs = null;
        state.selectedEntryIdx = state.entries.length - 1;
        if (last) syncMapTimeToEntry(last);
        state.filterText = '';
        await loadNextOptions();
        renderMap();
    }

    function clearLog() {
        state.entries = [];
        state.selectedEntryIdx = -1;
        state.preview = null;
        state.filterText = '';
        loadNextOptions();
        clearMapLayer();
    }

    function clearMapLayer() {
        if (mapLayer && window.map) {
            window.map.removeLayer(mapLayer);
            mapLayer = null;
        }
    }

    function nearestIdx(poly, lat, lon) {
        let best = 0, bestD2 = Infinity;
        for (let i = 0; i < poly.length; i++) {
            const dLat = poly[i][0] - lat;
            const dLon = poly[i][1] - lon;
            const d2 = dLat * dLat + dLon * dLon;
            if (d2 < bestD2) { bestD2 = d2; best = i; }
        }
        return best;
    }

    function segmentBearing(p1, p2) {
        const rad = Math.PI / 180;
        const dLon = (p2[1] - p1[1]) * rad;
        const y = Math.sin(dLon) * Math.cos(p2[0] * rad);
        const x = Math.cos(p1[0] * rad) * Math.sin(p2[0] * rad) -
                  Math.sin(p1[0] * rad) * Math.cos(p2[0] * rad) * Math.cos(dLon);
        return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
    }

    function drawFlowArrows(layer, pts) {
        const step = Math.max(8, Math.floor(pts.length / 8));
        for (let k = Math.floor(step / 2); k < pts.length - 1; k += step) {
            const deg = segmentBearing(pts[k], pts[k + 1]);
            L.marker(pts[k], {
                pane: 'trainHighlightPane',
                interactive: false,
                icon: L.divIcon({
                    className: 'lb-flow-arrow',
                    iconSize: [14, 14],
                    iconAnchor: [7, 7],
                    html: `<svg width="14" height="14" viewBox="0 0 24 24" style="transform:rotate(${deg}deg)"><polygon points="12,3 20,19 12,15 4,19" fill="#f3e8ff" stroke="#7e22ce" stroke-width="1.5"/></svg>`
                })
            }).addTo(layer);
        }
    }

    async function renderMap() {
        if (!window.map || !state.active) {
            clearMapLayer();
            return;
        }
        const token = ++renderToken;
        if (!window.map.getPane('trainHighlightPane')) {
            const hp = window.map.createPane('trainHighlightPane');
            hp.style.zIndex = 640;
            hp.style.pointerEvents = 'none';
        }

        const layer = L.layerGroup();

        for (const entry of state.entries) {
            if (entry.type !== 'train') continue;
            const details = await fetchTrainDetails(entry.id);
            if (token !== renderToken || !state.active) return;
            if (!details || details.route.length < 2) continue;

            const pts = details.route;
            const fromSt = entry.fromCrs ? findStationByCrs(entry.fromCrs) : null;
            const toSt = entry.toCrs ? findStationByCrs(entry.toCrs) : null;
            let i0 = fromSt ? nearestIdx(pts, fromSt.lat, fromSt.lon) : 0;
            let i1 = toSt ? nearestIdx(pts, toSt.lat, toSt.lon) : (pts.length - 1);
            if (i1 < i0) { const tmp = i0; i0 = i1; i1 = tmp; }
            const sliced = pts.slice(i0, i1 + 1);
            if (sliced.length < 2) continue;

            L.polyline(sliced, {
                pane: 'trainHighlightPane',
                color: PURPLE_COLOR,
                weight: 4.5,
                opacity: 0.95,
                lineCap: 'round',
                lineJoin: 'round',
                interactive: false
            }).addTo(layer);
            drawFlowArrows(layer, sliced);
        }

        for (const entry of state.entries) {
            if (entry.type === 'station' && Number.isFinite(entry.lat) && Number.isFinite(entry.lon)) {
                L.circleMarker([entry.lat, entry.lon], {
                    pane: 'trainHighlightPane',
                    radius: 6,
                    color: '#f3e8ff',
                    weight: 2.5,
                    fillColor: PURPLE_COLOR,
                    fillOpacity: 1
                }).bindTooltip(`${entry.name} (${entry.crs})${entry.time ? ' · ' + entry.time : ''}`, { direction: 'top' }).addTo(layer);
            }
        }

        // Render two-click preview overlay if active
        if (state.preview) {
            if (state.preview.type === 'train' && state.preview.route && state.preview.route.length >= 2) {
                L.polyline(state.preview.route, {
                    pane: 'trainHighlightPane',
                    color: PREVIEW_COLOR,
                    weight: 3.5,
                    opacity: 0.9,
                    dashArray: '7, 6',
                    interactive: false
                }).addTo(layer);
            } else if (state.preview.type === 'station') {
                const st = state.preview.opt;
                if (Number.isFinite(st.lat) && Number.isFinite(st.lon)) {
                    L.circleMarker([st.lat, st.lon], {
                        pane: 'trainHighlightPane',
                        radius: 9,
                        color: PREVIEW_COLOR,
                        weight: 3,
                        fillColor: '#581c87',
                        fillOpacity: 0.7
                    }).addTo(layer);
                }
            }
        }

        clearMapLayer();
        mapLayer = layer.addTo(window.map);
    }

    function formatEntryLabel(entry, prevEntry) {
        if (entry.type === 'station') {
            if (!prevEntry) return `Start at <b>${esc(entry.name)}</b> (${esc(entry.crs)})`;
            return `Arrive at <b>${esc(entry.name)}</b> (${esc(entry.crs)})`;
        }
        const waitTxt = (prevEntry && prevEntry.type === 'station')
            ? formatWaitPhrase(prevEntry.time, entry.depTime, '')
            : '';
        const prefix = waitTxt ? `${esc(waitTxt)} • ` : '';
        if (entry.toCrs) {
            return `${prefix}<b>${esc(entry.headcode)}</b> ${esc(entry.depTime)} → ${esc(entry.toCrs)}`;
        }
        return `${prefix}Depart ${esc(entry.depTime)} toward <b>${esc(entry.destination)}</b> (${esc(entry.headcode)})`;
    }

    function renderPanel() {
        const panel = document.getElementById('logbook-panel');
        if (!panel) return;
        const expected = nextExpectedType();
        const opts = filteredOptions().slice(0, 60);
        if (state.cursorIdx >= opts.length) state.cursorIdx = Math.max(0, opts.length - 1);

        const chainHtml = state.entries.length
            ? state.entries.map((e, i) => {
                const selCls = i === state.selectedEntryIdx ? ' is-selected' : '';
                const bullet = e.type === 'train'
                    ? `<span class="lb-bullet lb-bullet-train" title="Train">●</span>`
                    : `<span class="lb-bullet lb-bullet-station" title="Station">◆</span>`;
                const time = e.type === 'train' ? (e.arrTime || e.depTime || '') : (e.time || '');
                return `<div class="lb-entry${selCls}" data-entry-idx="${i}" title="Click to sync map time">
                    ${bullet}
                    <span class="lb-entry-main">${formatEntryLabel(e, i > 0 ? state.entries[i - 1] : null)}</span>
                    <span class="lb-entry-time">${esc(time)}</span>
                </div>`;
            }).join('')
            : `<div class="lb-chain-empty">Click a station/train on the map or pick below.</div>`;

        const previewHtml = state.preview
            ? `<div class="lb-preview-bar">
                <div class="lb-preview-text">
                    <div class="lb-preview-title">Preview: ${esc(state.preview.opt.title)}</div>
                    <div class="lb-preview-sub">${esc(state.preview.opt.sub || '')} — Click again or press Enter to add</div>
                </div>
                <button id="lb-preview-cancel" class="lb-btn" type="button">Cancel</button>
               </div>`
            : '';

        const modeSwitchHtml = !state.entries.length
            ? `<div class="lb-mode-switch">
                <button class="lb-mode-pill${state.startType === 'train' ? ' active' : ''}" data-start="train">● Start with Train</button>
                <button class="lb-mode-pill${state.startType === 'station' ? ' active' : ''}" data-start="station">◆ Start with Station</button>
               </div>`
            : '';

        const routesHtml = state.routeGroups.length > 1
            ? `<div class="lb-routes-bar">
                <button class="lb-route-chip${state.activeGroup === 'all' ? ' active' : ''}" data-gid="all">All</button>
                ${state.routeGroups.map(g => `<button class="lb-route-chip${state.activeGroup === g.id ? ' active' : ''}" data-gid="${esc(g.id)}">${esc(g.label)}</button>`).join('')}
               </div>`
            : '';

        const optsHtml = state.loading
            ? `<div class="lb-chain-empty">Loading connections…</div>`
            : (opts.length
                ? opts.map((o, idx) => {
                    const cls = idx === state.cursorIdx ? 'lb-opt is-cursor' : 'lb-opt';
                    const tagBg = o.type === 'train' ? tocColor(o.toc, o.operator) : '#16a34a';
                    const tagTxt = o.type === 'train' ? (o.headcode || o.toc) : o.crs;
                    return `<div class="${cls}" data-opt-idx="${idx}">
                        <span class="lb-opt-tag" style="background:${tagBg}">${esc(tagTxt)}</span>
                        <div class="lb-opt-body">
                            <span class="lb-opt-title">${esc(o.title)}</span>
                            ${o.sub ? `<span class="lb-opt-sub">${esc(o.sub)}</span>` : ''}
                        </div>
                        <span class="lb-opt-meta">${esc(o.meta)}</span>
                    </div>`;
                }).join('')
                : `<div class="lb-chain-empty">No matching ${expected}s found.</div>`);

        panel.innerHTML = `
            <div class="lb-header">
                <span class="lb-title">📓 Log Book Planner</span>
                <div class="lb-actions">
                    <button id="lb-back-step" class="lb-btn" type="button" title="Step back (Backspace)">Undo</button>
                    <button id="lb-clear" class="lb-btn lb-btn-warn" type="button">Clear</button>
                    <button id="lb-exit" class="lb-btn" type="button">← Stations</button>
                </div>
            </div>
            <div class="lb-keys-hint">
                <span><b>W/S</b> select</span>
                <span><b>A/D</b> route</span>
                <span><b>Enter</b> add</span>
                <span><b>Backspace</b> undo</span>
            </div>
            <div class="lb-chain">${chainHtml}</div>
            ${previewHtml}
            ${modeSwitchHtml}
            <input id="lb-filter" class="lb-filter" type="text" placeholder="Filter next ${expected}…" value="${esc(state.filterText)}">
            ${routesHtml}
            <div class="lb-options" id="lb-options">${optsHtml}</div>
        `;

        const filterEl = document.getElementById('lb-filter');
        if (filterEl) {
            filterEl.addEventListener('input', () => {
                state.filterText = filterEl.value;
                state.cursorIdx = 0;
                const pos = filterEl.selectionStart;
                renderPanel();
                const nextEl = document.getElementById('lb-filter');
                if (nextEl) { nextEl.focus(); nextEl.setSelectionRange(pos, pos); }
            });
        }
        document.getElementById('lb-back-step')?.addEventListener('click', stepBack);
        document.getElementById('lb-clear')?.addEventListener('click', clearLog);
        document.getElementById('lb-exit')?.addEventListener('click', close);
        document.getElementById('lb-preview-cancel')?.addEventListener('click', () => {
            state.preview = null;
            renderPanel();
            renderMap();
        });

        panel.querySelectorAll('.lb-entry[data-entry-idx]').forEach(row => {
            row.addEventListener('click', () => selectEntry(parseInt(row.getAttribute('data-entry-idx') || '0', 10)));
        });
        panel.querySelectorAll('.lb-mode-pill').forEach(btn => {
            btn.addEventListener('click', () => {
                state.startType = btn.getAttribute('data-start') || 'train';
                state.filterText = '';
                loadNextOptions();
            });
        });
        panel.querySelectorAll('.lb-route-chip').forEach(btn => {
            btn.addEventListener('click', () => {
                state.activeGroup = btn.getAttribute('data-gid') || 'all';
                state.cursorIdx = 0;
                renderPanel();
            });
        });
        panel.querySelectorAll('.lb-opt').forEach(row => {
            row.addEventListener('click', () => commitOption(opts[parseInt(row.getAttribute('data-opt-idx') || '0', 10)]));
        });

        const curRow = panel.querySelector('.lb-opt.is-cursor');
        if (curRow) curRow.scrollIntoView({ block: 'nearest' });
    }

    function cycleRouteGroup(delta) {
        const ids = ['all', ...state.routeGroups.map(g => g.id)];
        if (ids.length <= 1) return;
        const i = Math.max(0, ids.indexOf(state.activeGroup));
        state.activeGroup = ids[(i + delta + ids.length) % ids.length];
        state.cursorIdx = 0;
        renderPanel();
    }

    function handleKeydown(e) {
        if (!state.active) return;
        const tag = e.target && e.target.tagName;
        const inInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable);
        const opts = filteredOptions().slice(0, 60);

        if (e.key === 'ArrowUp' || (!inInput && (e.key === 'w' || e.key === 'W'))) {
            if (!opts.length) return;
            e.preventDefault();
            state.cursorIdx = (state.cursorIdx - 1 + opts.length) % opts.length;
            renderPanel();
        } else if (e.key === 'ArrowDown' || (!inInput && (e.key === 's' || e.key === 'S'))) {
            if (!opts.length) return;
            e.preventDefault();
            state.cursorIdx = (state.cursorIdx + 1) % opts.length;
            renderPanel();
        } else if (e.key === 'ArrowLeft' || (!inInput && (e.key === 'a' || e.key === 'A'))) {
            e.preventDefault();
            cycleRouteGroup(-1);
        } else if (e.key === 'ArrowRight' || (!inInput && (e.key === 'd' || e.key === 'D'))) {
            e.preventDefault();
            cycleRouteGroup(1);
        } else if (e.key === 'Enter') {
            if (inInput && e.target.id !== 'lb-filter') return;
            if (state.preview) {
                e.preventDefault();
                commitOption(state.preview.opt);
                return;
            }
            if (opts[state.cursorIdx]) {
                e.preventDefault();
                commitOption(opts[state.cursorIdx]);
            }
        } else if (e.key === 'Backspace' && !inInput) {
            e.preventDefault();
            stepBack();
        }
    }

    function open() {
        state.active = true;
        const sidebar = document.getElementById('sidebar');
        if (sidebar && sidebar.classList.contains('collapsed')) sidebar.classList.remove('collapsed');
        if (typeof window.switchSidebarTab === 'function') window.switchSidebarTab('stations');
        const pane = document.getElementById('pane-stations');
        if (pane) pane.classList.add('is-logbook-mode');
        const panel = document.getElementById('logbook-panel');
        if (panel) panel.setAttribute('aria-hidden', 'false');
        document.getElementById('btn-logbook-mode')?.classList.add('active');
        loadNextOptions();
        renderMap();
    }

    function close() {
        state.active = false;
        state.preview = null;
        const pane = document.getElementById('pane-stations');
        if (pane) pane.classList.remove('is-logbook-mode');
        const panel = document.getElementById('logbook-panel');
        if (panel) panel.setAttribute('aria-hidden', 'true');
        document.getElementById('btn-logbook-mode')?.classList.remove('active');
        clearMapLayer();
    }

    function toggle() {
        if (state.active) close();
        else open();
    }

    document.addEventListener('keydown', handleKeydown);
    window.logbookPlanner = {
        open,
        close,
        toggle,
        isActive: () => state.active,
        clear: clearLog,
        handleMapStationClick,
        handleMapTrainClick
    };
})();
