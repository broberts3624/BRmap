// ========================================================
// RANGERS & ROVERS SYSTEM (GB RAIL ROVER GUIDE)
// Renovated & Lean: Data loaded from data/rovers.json
// ========================================================

(function() {
    // --- 1. ROVER CATALOG STATE ---
    const GB_ROVERS_CATALOG = window.GB_ROVERS_CATALOG || {};

    // Initial seed for North East Rover so UI is instantly responsive before fetch completes
    if (!GB_ROVERS_CATALOG["north_east_rover"]) {
        GB_ROVERS_CATALOG["north_east_rover"] = {
            key: "north_east_rover",
            id: "north_east_rover",
            name: "North East Rover",
            icon: "🟣",
            type: "Rover",
            region: "North East England & Yorkshire",
            desc: "Unlimited travel across the North East, Yorkshire, Humber, and trans-Pennine routes. Covers Newcastle, Leeds, Sheffield, Hull, Harrogate, Carlisle and beyond.",
            pricing: [
                { label: "4-in-8 Days Adult", value: "£126.90" },
                { label: "4-in-8 Railcard", value: "£84.60", sub: "16-25 / Senior / etc." },
                { label: "7-Day Adult", value: "£145.70" },
                { label: "7-Day Railcard", value: "£97.10", sub: "1/3 off adult" },
                { label: "Child (5-15)", value: "50% off adult" },
                { label: "16-17 Saver", value: "50% off adult" }
            ],
            restrictions: "⏰ Mon–Fri: valid after 09:00 only. Weekends & Bank Holidays: anytime. Not valid on Grand Central or Hull Trains.",
            url: "https://www.railrover.org/north-east-rover",
            stations: [],
            corridorIds: []
        };
    }

    // Function to populate / update catalog from JSON dataset
    function loadRoversFromData(roversList) {
        if (!roversList || !Array.isArray(roversList)) return;
        roversList.forEach(r => {
            const key = r.key || r.id;
            if (!key) return;
            GB_ROVERS_CATALOG[key] = Object.assign({}, GB_ROVERS_CATALOG[key] || {}, r, { key: key });
        });
        renderRoversPane();
        // If an active rover was waiting on stations/corridors data, refresh its display
        if (activeRoverSlots.length > 0) {
            rebuildStationStyles();
            redrawActiveRoverLines();
        }
    }
    window.loadRoversFromData = loadRoversFromData;

    // --- 2. MULTI-ROVER COLOUR SLOTS ---
    // Slot 0: Bright Purple (primary)
    // Slot 1: Hot Pink (secondary)
    // Slot 2: Bright Red (tertiary)
    const ROVER_COLORS = [
        { core: '#c084fc', glow: '#d946ef', label: 'Purple' },
        { core: '#f472b6', glow: '#ec4899', label: 'Hot Pink' },
        { core: '#f87171', glow: '#ef4444', label: 'Bright Red' }
    ];

    let activeRoverSlots = []; // Array of up to 3 rover keys
    let isRoversMode = false;

    // Map & Layer groups per slot
    const mapObj = window.map;
    const roverLineGroups = [
        L.layerGroup().addTo(mapObj),
        L.layerGroup().addTo(mapObj),
        L.layerGroup().addTo(mapObj)
    ];

    // Helper: redraw all active rover lines
    function redrawActiveRoverLines() {
        activeRoverSlots.forEach((roverKey, slot) => {
            drawRoverTracks(roverKey, slot);
        });
    }

    // Draw track corridors for a specific rover and slot
    function drawRoverTracks(roverKey, slot) {
        const rover = GB_ROVERS_CATALOG[roverKey];
        if (!rover) return;
        const color = ROVER_COLORS[slot] || ROVER_COLORS[0];
        const lg = roverLineGroups[slot];
        lg.clearLayers();

        let drawnSegments = 0;

        // Fast path: Draw using pre-computed corridor segment IDs from data/rovers.json
        if (rover.corridorIds && rover.corridorIds.length > 0 && window.NWR_CORRIDORS && window.NWR_CORRIDORS.features) {
            if (!window._corridorMap) {
                window._corridorMap = new Map();
                window.NWR_CORRIDORS.features.forEach(f => {
                    if (f.properties && f.properties.id) window._corridorMap.set(String(f.properties.id), f);
                });
            }
            rover.corridorIds.forEach(id => {
                const feat = window._corridorMap.get(String(id));
                if (!feat || !feat.geometry || !feat.geometry.coordinates) return;
                const latlngs = feat.geometry.coordinates.map(c => [c[1], c[0]]);
                if (latlngs.length < 2) return;

                // Outer glow
                L.polyline(latlngs, {
                    color: color.glow,
                    weight: 6,
                    opacity: 0.5,
                    lineCap: 'round',
                    lineJoin: 'round',
                    pane: 'routesPane'
                }).addTo(lg);

                // Core line
                L.polyline(latlngs, {
                    color: color.core,
                    weight: 3.5,
                    opacity: 0.95,
                    lineCap: 'round',
                    lineJoin: 'round',
                    pane: 'routesPane'
                }).addTo(lg);

                drawnSegments++;
            });
        }

        // Fallback: If no corridor IDs, use spatial Voronoi clipper
        if (drawnSegments === 0 && window.NWR_CORRIDORS && window.NWR_CORRIDORS.features && rover.stations) {
            const roverCRSSet = new Set(rover.stations);
            const result = getRoverCorridorSegments(roverCRSSet);
            result.segments.forEach(seg => {
                L.polyline(seg, {
                    color: color.glow,
                    weight: 6,
                    opacity: 0.45,
                    lineCap: 'round',
                    lineJoin: 'round',
                    pane: 'routesPane'
                }).addTo(lg);
                L.polyline(seg, {
                    color: color.core,
                    weight: 3.5,
                    opacity: 0.95,
                    lineCap: 'round',
                    lineJoin: 'round',
                    pane: 'routesPane'
                }).addTo(lg);
            });
        }
    }

    // --- 3. TOGGLE ROVERS MODE ---
    function toggleRoversMode() {
        const btn = document.getElementById('btn-rovers-mode');
        if (btn) btn.classList.add('active');

        const sb = document.getElementById('sidebar');
        if (sb && sb.classList.contains('collapsed')) {
            sb.classList.remove('collapsed');
        }

        if (typeof switchSidebarTab === 'function') {
            switchSidebarTab('rovers');
        } else if (typeof window.switchSidebarTab === 'function') {
            window.switchSidebarTab('rovers');
        } else {
            document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
            document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
            const roversTabBtn = document.getElementById('tab-btn-rovers');
            const roversPane = document.getElementById('pane-rovers');
            if (roversTabBtn) roversTabBtn.classList.add('active');
            if (roversPane) roversPane.classList.add('active');
        }

        renderRoversPane();
        const pane = document.getElementById('pane-rovers');
        if (pane) pane.scrollTop = 0;

        if (typeof showToast === 'function') {
            showToast('🟣 Rangers & Rovers List');
        }
    }

    // --- 4. ACTIVATE / TOGGLE A ROVER ---
    function activateRover(roverKey) {
        const rover = GB_ROVERS_CATALOG[roverKey];
        if (!rover) return;

        // If already active, toggle off
        const existingSlot = activeRoverSlots.indexOf(roverKey);
        if (existingSlot !== -1) {
            deactivateRoverSlot(existingSlot);
            return;
        }

        // Up to 3 simultaneous rovers
        const slot = activeRoverSlots.length;
        if (slot >= ROVER_COLORS.length) {
            if (typeof showToast === 'function') {
                showToast('⚠️ Maximum 3 rovers can be shown at once. Clear one first.');
            }
            return;
        }

        activeRoverSlots.push(roverKey);

        const btnRoversMode = document.getElementById('btn-rovers-mode');
        if (btnRoversMode) btnRoversMode.classList.add('active');
        isRoversMode = true;

        renderRoverDetailPanel(rover, slot);
        refreshRoverCards();

        // 1. Highlight stations
        rebuildStationStyles();

        // 2. Draw track lines in slot color (purple for slot 0)
        drawRoverTracks(roverKey, slot);

        // 3. Zoom map to fit rover stations (filtering extreme outliers for zoom framing)
        if (slot === 0 && rover.stations && rover.stations.length > 0) {
            const allStns = window.allStations || window.UK_STATIONS || [];
            const stnsMap = new Map(allStns.map(s => [s.c, s]));
            const coords = [];
            rover.stations.forEach(crs => {
                const s = stnsMap.get(crs);
                if (s) coords.push([s.lat, s.lon]);
            });

            if (coords.length > 0 && window.map) {
                const sortedLat = coords.map(c => c[0]).sort((a, b) => a - b);
                const sortedLon = coords.map(c => c[1]).sort((a, b) => a - b);
                const medLat = sortedLat[Math.floor(sortedLat.length / 2)];
                const medLon = sortedLon[Math.floor(sortedLon.length / 2)];
                const cosLat = Math.cos(medLat * Math.PI / 180);

                // Cluster filter: keep points within reasonable regional radius for framing
                const coreCoords = coords.filter(c => {
                    const d = Math.hypot((c[0] - medLat) * 111.2, (c[1] - medLon) * 111.2 * cosLat);
                    return d <= 260;
                });
                const fitList = coreCoords.length >= 5 ? coreCoords : coords;

                let minLat = 90, maxLat = -90, minLon = 180, maxLon = -180;
                fitList.forEach(c => {
                    if (c[0] < minLat) minLat = c[0];
                    if (c[0] > maxLat) maxLat = c[0];
                    if (c[1] < minLon) minLon = c[1];
                    if (c[1] > maxLon) maxLon = c[1];
                });

                window.map.fitBounds([[minLat - 0.08, minLon - 0.08], [maxLat + 0.08, maxLon + 0.08]], {
                    padding: [50, 50],
                    animate: true
                });
            }
        }

        // 4. Update HUD and Floating badge
        const slotLabel = ROVER_COLORS[slot].label;
        const badgeEl = document.getElementById('badge-mode');
        if (badgeEl) badgeEl.innerText = rover.name;
        const hudEl = document.getElementById('hud-status-text');
        if (hudEl) {
            hudEl.innerText = `Rover ${slot + 1} [${slotLabel}]: ${rover.name} (${(rover.stations || []).length} stns)`;
        }

        const floatBadge = document.getElementById('rover-floating-badge');
        if (floatBadge) {
            const badgeName = document.getElementById('rover-badge-name');
            const badgePrice = document.getElementById('rover-badge-price');
            const badgeStations = document.getElementById('rover-badge-stations');
            if (badgeName) badgeName.innerText = rover.name;
            if (badgePrice) {
                const firstPrice = (rover.pricing && rover.pricing[0]) ? rover.pricing[0].value : '';
                badgePrice.innerText = firstPrice ? `from ${firstPrice}` : '';
            }
            if (badgeStations) badgeStations.innerText = `${(rover.stations || []).length} stations`;
            floatBadge.classList.add('active');
        }

        if (typeof showToast === 'function') {
            showToast(`✅ ${rover.name} loaded in ${slotLabel} (slot ${slot + 1}/3)`);
        }
    }

    // Deactivate a specific slot
    function deactivateRoverSlot(slot) {
        if (slot < 0 || slot >= activeRoverSlots.length) return;
        roverLineGroups[slot].clearLayers();
        activeRoverSlots.splice(slot, 1);

        // Re-draw remaining slots with adjusted colors
        for (let i = slot; i < activeRoverSlots.length; i++) {
            drawRoverTracks(activeRoverSlots[i], i);
        }

        rebuildStationStyles();
        refreshRoverCards();

        if (activeRoverSlots.length === 0) {
            isRoversMode = false;
            const btnRovers = document.getElementById('btn-rovers-mode');
            if (btnRovers) btnRovers.classList.remove('active');
            const floatBadge = document.getElementById('rover-floating-badge');
            if (floatBadge) floatBadge.classList.remove('active');
            const detailContainer = document.getElementById('rover-detail-container');
            if (detailContainer) detailContainer.innerHTML = '';
            const badgeEl2 = document.getElementById('badge-mode');
            if (badgeEl2) badgeEl2.innerText = 'Rover Mode';
        }
    }

    // Rebuild station marker styles based on all active rover slots
    function rebuildStationStyles() {
        const stations = window.allStations || window.UK_STATIONS || [];
        const markers = window.stationMarkersMap || {};
        const map = window.map;
        const getRadius = (typeof getStationRadius === 'function') ? getStationRadius : (window.getStationRadius || function() { return 4; });

        const slotSets = activeRoverSlots.map(key => {
            const rover = GB_ROVERS_CATALOG[key];
            return rover ? new Set(rover.stations || []) : new Set();
        });

        stations.forEach(st => {
            const marker = markers[st.c];
            if (!marker) return;

            let matchSlot = -1;
            let countSlots = 0;
            for (let i = 0; i < slotSets.length; i++) {
                if (slotSets[i].has(st.c)) {
                    if (matchSlot === -1) matchSlot = i;
                    countSlots++;
                }
            }

            if (matchSlot === -1) {
                // Dim non-rover stations when any rover is active
                if (activeRoverSlots.length > 0) {
                    marker.setStyle({ fillColor: '#334155', color: '#1e293b', weight: 1, fillOpacity: 0.22 });
                    marker.setRadius(3);
                } else {
                    marker.setStyle({ fillColor: '#ffffff', color: '#1d4ed8', weight: 2, fillOpacity: 0.95 });
                    if (map && marker.setRadius) marker.setRadius(getRadius(map.getZoom(), st));
                }
            } else {
                const color = ROVER_COLORS[matchSlot] || ROVER_COLORS[0];
                if (countSlots > 1) {
                    // Shared interchange station
                    marker.setStyle({
                        fillColor: color.core,
                        color: '#fbbf24',
                        weight: 3.5,
                        fillOpacity: 1
                    });
                    marker.setRadius(8.5);
                } else {
                    marker.setStyle({
                        fillColor: color.core,
                        color: '#ffffff',
                        weight: 2.5,
                        fillOpacity: 1
                    });
                    marker.setRadius(7);
                }
            }
        });
    }

    function refreshRoverCards() {
        document.querySelectorAll('.rover-card').forEach(el => {
            const roverKey = el.dataset.roverKey;
            const slotIdx = activeRoverSlots.indexOf(roverKey);
            el.classList.remove('active', 'active-pink', 'active-red');
            if (slotIdx === 0) el.classList.add('active');
            else if (slotIdx === 1) el.classList.add('active-pink');
            else if (slotIdx === 2) el.classList.add('active-red');
        });
    }

    // --- 5. CLEAR ALL ROVERS ---
    function clearAllRovers() {
        const stations = window.allStations || window.UK_STATIONS || [];
        const markers = window.stationMarkersMap || {};
        const map = window.map;
        const getRadius = (typeof getStationRadius === 'function') ? getStationRadius : (window.getStationRadius || function() { return 4; });

        roverLineGroups.forEach(lg => { if (lg && lg.clearLayers) lg.clearLayers(); });
        activeRoverSlots = [];
        isRoversMode = false;

        stations.forEach(st => {
            const marker = markers[st.c];
            if (marker) {
                marker.setStyle({ fillColor: '#ffffff', color: '#1d4ed8', weight: 2, fillOpacity: 0.95 });
                if (map && marker.setRadius) marker.setRadius(getRadius(map.getZoom(), st));
            }
        });

        refreshRoverCards();

        const btnRovers = document.getElementById('btn-rovers-mode');
        if (btnRovers) btnRovers.classList.remove('active');
        const floatBadge = document.getElementById('rover-floating-badge');
        if (floatBadge) floatBadge.classList.remove('active');
        const detailContainer = document.getElementById('rover-detail-container');
        if (detailContainer) detailContainer.innerHTML = '';
        const badgeEl2 = document.getElementById('badge-mode');
        if (badgeEl2) badgeEl2.innerText = 'Rover Mode';

        if (typeof showToast === 'function') {
            showToast('All rovers cleared');
        }
    }
    window.clearAllRovers = clearAllRovers;
    window.clearRoverWeb = clearAllRovers; // Alias for badge close button

    // --- 6. UNIVERSAL ROVER TRACK CLIPPER (Fallback) ---
    function getRoverCorridorSegments(roverCRSSet) {
        if (!window.NWR_CORRIDORS || !window.NWR_CORRIDORS.features) return { segments: [], bounds: null };

        const stations = window.allStations || window.UK_STATIONS || [];
        let minLat = 90, maxLat = -90, minLon = 180, maxLon = -180;
        const roverStationObjects = [];
        stations.forEach(st => {
            if (roverCRSSet.has(st.c)) {
                roverStationObjects.push(st);
                if (st.lat < minLat) minLat = st.lat;
                if (st.lat > maxLat) maxLat = st.lat;
                if (st.lon < minLon) minLon = st.lon;
                if (st.lon > maxLon) maxLon = st.lon;
            }
        });

        if (roverStationObjects.length === 0) return { segments: [], bounds: null };

        const pad = 0.25;
        const bMinLat = minLat - pad, bMaxLat = maxLat + pad;
        const bMinLon = minLon - pad, bMaxLon = maxLon + pad;

        const localStations = [];
        stations.forEach(st => {
            if (st.lat >= (bMinLat - 0.5) && st.lat <= (bMaxLat + 0.5) &&
                st.lon >= (bMinLon - 0.5) && st.lon <= (bMaxLon + 0.5)) {
                localStations.push({
                    lat: st.lat,
                    lon: st.lon,
                    cosLat: Math.cos(st.lat * Math.PI / 180),
                    isRover: roverCRSSet.has(st.c)
                });
            }
        });

        function classifyPoint(lat, lon) {
            if (lat < bMinLat || lat > bMaxLat || lon < bMinLon || lon > bMaxLon) return false;
            let bestDSq = 1e9;
            let bestIsRover = false;
            for (let i = 0; i < localStations.length; i++) {
                const s = localStations[i];
                const dLat = (lat - s.lat) * 111.2;
                const dLon = (lon - s.lon) * 111.2 * s.cosLat;
                const dSq = dLat * dLat + dLon * dLon;
                if (dSq < bestDSq) {
                    bestDSq = dSq;
                    bestIsRover = s.isRover;
                    if (dSq < 0.09) break;
                }
            }
            return bestIsRover && bestDSq < 400;
        }

        const segments = [];
        window.NWR_CORRIDORS.features.forEach(feat => {
            if (!feat.geometry) return;
            const coords = feat.geometry.coordinates;
            if (!coords || coords.length < 2) return;

            let inBbox = false;
            for (let i = 0; i < coords.length; i++) {
                if (coords[i][1] >= bMinLat && coords[i][1] <= bMaxLat &&
                    coords[i][0] >= bMinLon && coords[i][0] <= bMaxLon) {
                    inBbox = true; break;
                }
            }
            if (!inBbox) return;

            let run = [];
            for (let i = 0; i < coords.length; i++) {
                const lon = coords[i][0], lat = coords[i][1];
                if (classifyPoint(lat, lon)) {
                    run.push([lat, lon]);
                } else {
                    if (run.length >= 2) segments.push(run);
                    run = [];
                }
            }
            if (run.length >= 2) segments.push(run);
        });

        return {
            segments,
            bounds: [[minLat - 0.1, minLon - 0.1], [maxLat + 0.1, maxLon + 0.1]]
        };
    }

    // --- 7. RENDER ROVER DETAIL PANEL ---
    function renderRoverDetailPanel(rover, slot) {
        const container = document.getElementById('rover-detail-container');
        if (!container) return;
        const color = ROVER_COLORS[slot] || ROVER_COLORS[0];
        const slotLabel = color.label;

        const pricingHTML = (rover.pricing || []).map(p => `
            <div class="rover-price-item">
                <div class="rover-price-label">${p.label}</div>
                <div class="rover-price-value">${p.value}</div>
                ${p.sub ? '<div class="rover-price-sub">' + p.sub + '</div>' : ''}
            </div>
        `).join('');

        const stationCount = (rover.stations ? rover.stations.length : 0) + ' stations';
        const corridorCount = (rover.corridorIds ? rover.corridorIds.length : 0) + ' track sections';
        const slotIndicator = `<span style="display:inline-block;width:12px;height:12px;border-radius:50%;background:${color.core};vertical-align:middle;margin-right:4px;box-shadow:0 0 6px ${color.core};"></span>Slot ${slot + 1} – ${slotLabel}`;

        container.innerHTML = `
            <div class="rover-detail-panel">
                <div style="font-size:0.65rem;color:#a855f7;margin-bottom:4px;">${slotIndicator}</div>
                <div class="rover-detail-name">
                    <span>${rover.icon || '🟣'}</span>
                    <span>${rover.name}</span>
                    <span class="rover-type-badge">${rover.type || 'Rover'}</span>
                </div>
                <div class="rover-detail-desc">${rover.desc || ''}</div>
                <div style="font-size:0.65rem; font-weight:700; text-transform:uppercase; color:var(--text-muted); letter-spacing:0.5px; margin-top:4px;">PRICING</div>
                <div class="rover-pricing-table">${pricingHTML}</div>
                <div class="rover-restrictions">${rover.restrictions || ''}</div>
                <div class="rover-station-count-bar">
                    🚉 <span class="rover-station-count-val">${stationCount}</span> &bull; 🛤️ ${corridorCount}
                    <span style="flex:1"></span>
                    <span style="font-size:0.65rem; color:#a855f7;">${rover.region || ''}</span>
                </div>
                <div style="display:flex;gap:6px;margin-top:6px;">
                    <button class="rover-btn-clear" style="flex:1" onclick="deactivateRoverSlot(${slot})">✕ Remove This Rover</button>
                    <button class="rover-btn-clear" style="flex:1;background:rgba(239,68,68,0.2);border-color:#ef4444;" onclick="clearAllRovers()">✕ Clear All</button>
                </div>
            </div>
        `;
    }

    // --- 8. RENDER ROVER GRID LIST ---
    function renderRoversPane() {
        const grid = document.getElementById('rover-grid-list');
        if (!grid) return;

        const typeFilter = window._roverTypeFilter || 'all';
        const nameFilter = (window._roverNameFilter || '').toLowerCase();

        const filtered = Object.values(GB_ROVERS_CATALOG).filter(rover => {
            if (typeFilter !== 'all' && rover.type !== typeFilter) return false;
            if (nameFilter && !rover.name.toLowerCase().includes(nameFilter) &&
                !(rover.region || '').toLowerCase().includes(nameFilter)) return false;
            return true;
        });

        if (filtered.length === 0) {
            grid.innerHTML = '<p style="color:var(--text-muted);font-size:0.8rem;padding:10px 0;">No rovers match your search.</p>';
            return;
        }

        grid.innerHTML = filtered.map(rover => {
            const stnsCount = (rover.stations && Array.isArray(rover.stations)) ? rover.stations.length : 0;
            const stnsLabel = stnsCount + ' stns';
            const pricingVal = (rover.pricing && rover.pricing[0] && rover.pricing[0].value) ? rover.pricing[0].value : 'N/A';
            const icon = rover.icon || '🟣';
            const rType = rover.type || 'Rover';
            const region = rover.region || '';
            return `
            <div class="rover-card" data-rover-key="${rover.key}" onclick="activateRover('${rover.key}')">
                <div class="rover-card-header">
                    <span class="rover-icon">${icon}</span>
                    <span class="rover-name">${rover.name}</span>
                    <span class="rover-type-badge">${rType}</span>
                </div>
                <div class="rover-meta">
                    <span class="rover-meta-chip">📍 ${region}</span>
                    <span class="rover-meta-chip">🚉 ${stnsLabel}</span>
                    <span class="rover-meta-chip">💷 from ${pricingVal}</span>
                </div>
            </div>`;
        }).join('');

        refreshRoverCards();
    }

    // --- 9. SEARCH & FILTER INTERACTION HELPERS ---
    window.filterRoverGrid = function(val) {
        window._roverNameFilter = val || '';
        renderRoversPane();
    };

    window.filterRoverType = function(type, btn) {
        window._roverTypeFilter = type || 'all';
        document.querySelectorAll('#rover-type-chips .filter-chip').forEach(c => c.classList.remove('active'));
        if (btn) btn.classList.add('active');
        renderRoversPane();
    };

    // --- 10. EXPOSE GLOBALS ---
    window.activateRover = activateRover;
    window.deactivateRoverSlot = deactivateRoverSlot;
    window.toggleRoversMode = toggleRoversMode;
    window.renderRoversPane = renderRoversPane;
    window.GB_ROVERS_CATALOG = GB_ROVERS_CATALOG;

    // Boot UI on ready
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', renderRoversPane);
    } else {
        renderRoversPane();
    }

    // Keyboard Shortcut R for Rovers Mode
    window.addEventListener("keydown", (ev) => {
        if (ev.target && ev.target.tagName === "INPUT") return;
        if (ev.key === "r" || ev.key === "R") toggleRoversMode();
    });
})();
