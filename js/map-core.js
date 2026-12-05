/**
 * UK Rail Explorer - Map Core Engine
 * Manages Leaflet map viewport, tile providers, station markers, track corridors, and UI interactions.
 */

(function() {
    // --- 1. GLOBAL STATE & MAP INITIALIZATION ---
    window.allStations = window.UK_STATIONS || [];
    window.stationMarkersMap = {};
    window.selectedOrigin = null;
    window.selectedDestination = null;
    window.activeRouteLine = null;
    window.activeThemeIndex = null;
    window.currentCountryFilter = 'all';
    window.currentSortOrder = 'alpha';
    window.searchQuery = '';
    window.isJourneyMode = false;
    window.isScotlandMode = false;

    // Map Viewport (GB Center)
    const GB_CENTER = [54.5, -2.5];
    const GB_DEFAULT_ZOOM = 6;

    const map = L.map('map', {
        center: GB_CENTER,
        zoom: GB_DEFAULT_ZOOM,
        minZoom: 5,
        maxZoom: 18,
        zoomControl: false
    });
    window.map = map;

    // Reposition zoom control to top-left
    L.control.zoom({ position: 'topleft' }).addTo(map);

    // Ensure custom panes for routes/rovers
    if (!map.getPane('routesPane')) {
        const routesPane = map.createPane('routesPane');
        routesPane.style.zIndex = 450;
    }

    // --- 2. BASEMAP LAYER (SHADED RELIEF + LAND USE / LAND COVER) ---
    const BASEMAPS = [
        {
            name: 'Shaded Relief & Land Cover',
            url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
            options: {
                maxZoom: 19,
                attribution: '© Esri, DeLorme, USGS, NPS, Ordnance Survey'
            }
        }
    ];

    let currentBasemapIdx = 0;
    let activeTileLayer = L.tileLayer(BASEMAPS[0].url, BASEMAPS[0].options).addTo(map);

    window.cycleBasemap = function() {
        const label = document.getElementById('basemap-label');
        if (label) label.textContent = BASEMAPS[0].name;
        if (typeof showToast === 'function') {
            showToast('🗺️ Topography: Shaded Relief & Land Cover');
        }
    };

    // --- 3. LAYER GROUPS ---
    const corridorsLayer = L.layerGroup().addTo(map);
    const stationsLayer = L.layerGroup().addTo(map);
    const routesLayer = L.layerGroup().addTo(map);

    // --- 4. TRACK CORRIDORS RENDERING ---
    function renderCorridors() {
        corridorsLayer.clearLayers();
        if (typeof NWR_CORRIDORS !== 'undefined' && NWR_CORRIDORS.features && NWR_CORRIDORS.features.length) {
            L.geoJSON(NWR_CORRIDORS, {
                style: {
                    color: '#1e40af',
                    weight: 2.2,
                    opacity: 0.85
                }
            }).addTo(corridorsLayer);
        }
    }
    window.renderCorridors = renderCorridors;

    window.addEventListener('raildata:ready', function() {
        renderCorridors();
        if (!window.stationMarkersMap || Object.keys(window.stationMarkersMap).length === 0) {
            renderStations();
            renderStationList();
        }
    });

    // --- 5. STATIONS RENDERING ---
    const TIER_COLORS = {
        5: '#15803d',
        4: '#84cc16',
        3: '#eab308',
        2: '#f97316',
        1: '#ef4444'
    };

    function getStationMarkerStyle(st) {
        if (window.activeThemeIndex !== null && st.r && st.r[window.activeThemeIndex] !== undefined) {
            const score = st.r[window.activeThemeIndex];
            const col = TIER_COLORS[score] || '#1d4ed8';
            return {
                radius: score >= 4 ? 6 : 4,
                fillColor: col,
                color: '#ffffff',
                weight: 1.5,
                opacity: 0.95,
                fillOpacity: 0.9
            };
        }
        return {
            radius: 4,
            fillColor: '#1d4ed8',
            color: '#ffffff',
            weight: 1.5,
            opacity: 0.95,
            fillOpacity: 0.88
        };
    }

    function renderStations() {
        stationsLayer.clearLayers();
        window.stationMarkersMap = {};

        const stations = window.allStations;
        if (!stations || !stations.length) return;

        stations.forEach(st => {
            const marker = L.circleMarker([st.lat, st.lon], getStationMarkerStyle(st));
            marker.bindTooltip(`<strong>${st.n}</strong> (${st.c})<br><span style="color:#94a3b8">${st.co}</span>`, {
                direction: 'top',
                offset: [0, -4]
            });

            marker.on('click', () => {
                handleStationSelect(st);
            });

            marker.addTo(stationsLayer);
            window.stationMarkersMap[st.c] = marker;
        });

        const statHeader = document.getElementById('header-stat-counts');
        if (statHeader) statHeader.textContent = `${stations.length.toLocaleString()} Stations`;
    }

    // --- 6. ROUTE & SELECTION LOGIC ---
    function handleStationSelect(st) {
        if (window.logbookPlanner && window.logbookPlanner.isActive()) {
            window.logbookPlanner.handleMapStationClick(st);
            return;
        }
        if (!window.selectedOrigin) {
            // Pick Origin
            window.selectedOrigin = st;
            updateStationSelectionUI();
        } else if (!window.selectedDestination && window.selectedOrigin.c !== st.c) {
            // Pick Destination
            window.selectedDestination = st;
            drawRoute();
            updateStationSelectionUI();
        } else {
            // Reset and start fresh from clicked station
            window.selectedOrigin = st;
            window.selectedDestination = null;
            clearRouteGraphics();
            updateStationSelectionUI();
        }
    }

    function drawRoute() {
        clearRouteGraphics();
        const o = window.selectedOrigin;
        const d = window.selectedDestination;
        if (!o || !d) return;

        // Draw glowing purple route line between stations
        const latlngs = [[o.lat, o.lon], [d.lat, d.lon]];

        // Glow layer
        L.polyline(latlngs, {
            color: '#d946ef',
            weight: 7,
            opacity: 0.4
        }).addTo(routesLayer);

        // Core line
        window.activeRouteLine = L.polyline(latlngs, {
            color: '#c084fc',
            weight: 3.5,
            opacity: 0.95,
            dashArray: '6, 6'
        }).addTo(routesLayer);

        map.fitBounds(L.latLngBounds(latlngs), { padding: [80, 80], animate: true });

        // Update fares
        if (typeof window.updateFaresCard === 'function') {
            window.updateFaresCard(o, d);
        }
    }

    function clearRouteGraphics() {
        routesLayer.clearLayers();
        window.activeRouteLine = null;
    }

    function updateStationSelectionUI() {
        const o = window.selectedOrigin;
        const d = window.selectedDestination;

        // Reset marker visuals
        Object.keys(window.stationMarkersMap).forEach(crs => {
            const marker = window.stationMarkersMap[crs];
            if (marker && marker.setStyle) {
                marker.setStyle({
                    fillColor: (o && o.c === crs) ? '#22c55e' : (d && d.c === crs) ? '#c084fc' : '#1d4ed8',
                    radius: (o && o.c === crs) || (d && d.c === crs) ? 8 : 4,
                    weight: (o && o.c === crs) || (d && d.c === crs) ? 2.5 : 1
                });
            }
        });

        // Banner 1
        const banner1 = document.getElementById('station1-banner');
        const bName = document.getElementById('banner-station1-name');
        const bCrs = document.getElementById('banner-station1-crs');

        if (o && !d) {
            if (banner1) banner1.style.display = 'block';
            if (bName) bName.textContent = o.n;
            if (bCrs) bCrs.textContent = o.c;
        } else {
            if (banner1) banner1.style.display = 'none';
        }

        // Route Card
        const routeCard = document.getElementById('route-ab-card');
        if (o && d) {
            if (routeCard) routeCard.style.display = 'block';
        } else {
            if (routeCard) routeCard.style.display = 'none';
        }

        renderStationList();
    }

    window.clearBothStations = function() {
        window.selectedOrigin = null;
        window.selectedDestination = null;
        clearRouteGraphics();
        updateStationSelectionUI();
    };

    window.swapStationDirection = function() {
        if (!window.selectedOrigin || !window.selectedDestination) return;
        const temp = window.selectedOrigin;
        window.selectedOrigin = window.selectedDestination;
        window.selectedDestination = temp;
        drawRoute();
        updateStationSelectionUI();
    };

    // --- 7. SIDEBAR & NAVIGATION ---
    window.toggleSidebar = function(show) {
        const sb = document.getElementById('sidebar');
        const btn = document.getElementById('toggle-view-btn');
        if (!sb) return;

        if (show === undefined) {
            sb.classList.toggle('collapsed');
        } else if (show) {
            sb.classList.remove('collapsed');
        } else {
            sb.classList.add('collapsed');
        }

        if (btn) {
            btn.style.display = sb.classList.contains('collapsed') ? 'flex' : 'none';
        }
    };

    window.switchSidebarTab = function(tabName) {
        ['stations', 'themes', 'journey', 'rovers'].forEach(t => {
            const btn = document.getElementById(`tab-btn-${t}`);
            const pane = document.getElementById(`pane-${t}`);
            if (btn) btn.classList.toggle('active', t === tabName);
            if (pane) pane.classList.toggle('active', t === tabName);
        });

        // If switching to rovers, render rovers pane
        if (tabName === 'rovers' && typeof window.renderRoversPane === 'function') {
            window.renderRoversPane();
        }
    };

    window.resetToInitialScreen = function() {
        window.selectedOrigin = null;
        window.selectedDestination = null;
        window.searchQuery = '';
        window.currentCountryFilter = 'all';
        window.activeThemeIndex = null;
        clearRouteGraphics();
        map.setView(GB_CENTER, GB_DEFAULT_ZOOM);
        const searchBox = document.getElementById('station-search');
        if (searchBox) searchBox.value = '';
        const navHeader = document.getElementById('list-nav-header');
        if (navHeader) navHeader.style.display = 'none';

        // Reset theme legend
        const leg = document.getElementById('thematic-legend');
        if (leg) leg.style.display = 'none';

        updateStationSelectionUI();
        renderStations();
        renderStationList();
    };

    window.toggleJourneyMode = function() {
        window.isJourneyMode = !window.isJourneyMode;
        const btn = document.getElementById('btn-journey-mode');
        if (btn) btn.classList.toggle('active', window.isJourneyMode);
        window.switchSidebarTab(window.isJourneyMode ? 'journey' : 'stations');
    };

    window.toggleScotlandMode = function() {
        window.isScotlandMode = !window.isScotlandMode;
        const btn = document.getElementById('btn-scotland-mode');
        if (btn) btn.classList.toggle('active', window.isScotlandMode);
        document.body.classList.toggle('scotland-mode', window.isScotlandMode);

        if (window.isScotlandMode) {
            window.filterCountry('Scotland');
            map.flyTo([56.8, -4.2], 7, { duration: 1.2 });
        } else {
            window.filterCountry('all');
            map.flyTo(GB_CENTER, GB_DEFAULT_ZOOM, { duration: 1.2 });
        }
    };

    window.showScotlandStations = function() {
        window.toggleSidebar(true);
        window.filterCountry('Scotland');
        window.switchSidebarTab('stations');
    };

    window.toggleFullscreen = function() {
        if (!document.fullscreenElement) {
            document.documentElement.requestFullscreen().catch(() => {});
        } else {
            document.exitFullscreen().catch(() => {});
        }
    };

    // --- 8. SEARCH & FILTERS ---
    window.handleSearch = function(query) {
        window.searchQuery = query.toLowerCase().trim();
        renderStationList();
    };

    window.filterCountry = function(country, elem) {
        window.currentCountryFilter = country;
        const chips = document.querySelectorAll('#filter-bar .filter-chip');
        chips.forEach(c => c.classList.remove('active'));
        if (elem) {
            elem.classList.add('active');
        } else {
            chips.forEach(c => {
                if (c.textContent.toLowerCase().includes(country.toLowerCase())) {
                    c.classList.add('active');
                }
            });
        }
        renderStationList();
    };

    window.changeSortOrder = function(order) {
        window.currentSortOrder = order;
        renderStationList();
    };

    function renderStationList() {
        const container = document.getElementById('station-list');
        if (!container) return;

        let list = [...window.allStations];

        // Country filter
        if (window.currentCountryFilter !== 'all') {
            list = list.filter(st => st.co && st.co.toLowerCase() === window.currentCountryFilter.toLowerCase());
        }

        // Search query
        if (window.searchQuery) {
            list = list.filter(st =>
                st.n.toLowerCase().includes(window.searchQuery) ||
                st.c.toLowerCase().includes(window.searchQuery)
            );
        }

        // Sorting
        if (window.currentSortOrder === 'alpha') {
            list.sort((a, b) => a.n.localeCompare(b.n));
        } else if (window.currentSortOrder === 'distance' && window.selectedOrigin) {
            list.sort((a, b) => {
                const da = window.getDistanceKm(window.selectedOrigin.lat, window.selectedOrigin.lon, a.lat, a.lon);
                const db = window.getDistanceKm(window.selectedOrigin.lat, window.selectedOrigin.lon, b.lat, b.lon);
                return da - db;
            });
        }

        // Update count label
        const countLabel = document.getElementById('stations-count-label');
        if (countLabel) {
            countLabel.textContent = `${list.length.toLocaleString()} Stations:`;
        }

        // Slice to render first 100 for fast UI response
        const renderSlice = list.slice(0, 100);

        container.innerHTML = renderSlice.map(st => {
            const isO = window.selectedOrigin && window.selectedOrigin.c === st.c;
            const isD = window.selectedDestination && window.selectedDestination.c === st.c;
            let cls = 'station-card';
            if (isO) cls += ' is-station1';
            if (isD) cls += ' is-station2';

            return `
                <div class="${cls}" onclick="handleStationCardClick('${st.c}')">
                    <div class="station-card-top">
                        <span class="station-name">${st.n}</span>
                        <span class="station-crs">${st.c}</span>
                    </div>
                    <div style="font-size:0.75rem; color:var(--text-muted); display:flex; justify-content:space-between;">
                        <span>${st.co}</span>
                        <span>Rating: ${st.r ? st.r[0] : 3}/5</span>
                    </div>
                </div>
            `;
        }).join('');
    }

    window.handleStationCardClick = function(crs) {
        const st = window.allStations.find(s => s.c === crs);
        if (st) {
            handleStationSelect(st);
            map.flyTo([st.lat, st.lon], 13, { duration: 0.8 });
        }
    };

    // --- 9. 10 THEMATIC CATEGORIES ---
    const THEMES = [
        { name: "Spectacular Local Landscapes", icon: "🏔️" },
        { name: "Coastal & Maritime Escapes", icon: "🌊" },
        { name: "Historic Castles & Heritage", icon: "🏰" },
        { name: "Woodland & Forest Trails", icon: "🌲" },
        { name: "Cycling & Active Pursuits", icon: "🚴" },
        { name: "National Parks & Scenic Dales", icon: "🏞️" },
        { name: "Historic Cities & Architecture", icon: "🏛️" },
        { name: "Wild Remote Tranquility", icon: "🌄" },
        { name: "Mountain Trails & Wintersports", icon: "🎿" },
        { name: "Outstanding Station Walkability", icon: "🚶" }
    ];

    function renderThemeCards() {
        const container = document.getElementById('theme-cards-container');
        if (!container) return;

        container.innerHTML = THEMES.map((t, idx) => `
            <div class="theme-card ${window.activeThemeIndex === idx ? 'active-theme' : ''}" onclick="selectTheme(${idx})">
                <div class="theme-card-left">
                    <div class="theme-icon-box">${t.icon}</div>
                    <div class="theme-title">${t.name}</div>
                </div>
                <span style="font-size:0.75rem; color:#4ade80; font-weight:700;">Explore ➔</span>
            </div>
        `).join('');
    }

    window.selectTheme = function(index) {
        window.activeThemeIndex = index;
        const theme = THEMES[index];
        map.setView(GB_CENTER, 6);

        // Update Legend
        const leg = document.getElementById('thematic-legend');
        const legIcon = document.getElementById('thematic-legend-icon');
        const legName = document.getElementById('thematic-legend-name');
        if (leg) leg.style.display = 'block';
        if (legIcon) legIcon.textContent = theme.icon;
        if (legName) legName.textContent = theme.name;

        // Re-color markers
        renderStations();
        renderThemeCards();
    };

    window.resetThemeMode = function() {
        window.activeThemeIndex = null;
        const leg = document.getElementById('thematic-legend');
        if (leg) leg.style.display = 'none';
        renderStations();
        renderThemeCards();
    };

    // --- 10. BOOT MAP CORE ---
    function initMapCore() {
        renderCorridors();
        renderStations();
        renderStationList();
        renderThemeCards();
    }

    window.initMapCore = initMapCore;

    // Run automatically if DOM is already parsed
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initMapCore);
    } else {
        initMapCore();
    }
})();
