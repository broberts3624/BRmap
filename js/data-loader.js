/**
 * Bentraincode Data Loader
 * Asynchronously loads UK stations, track corridors, and rovers datasets.
 */
(function() {
    window.UK_STATIONS = window.UK_STATIONS || [];
    window.NWR_CORRIDORS = window.NWR_CORRIDORS || { type: 'FeatureCollection', features: [] };
    window.GB_ROVERS = window.GB_ROVERS || [];

    window.loadRailData = async function() {
        const tasks = [];

        // 1. UK Stations (fallback if not loaded by station-bank.js)
        if (!window.UK_STATIONS || window.UK_STATIONS.length === 0) {
            tasks.push(
                fetch('data/uk_stations.json')
                    .then(r => r.json())
                    .then(data => {
                        window.UK_STATIONS = data;
                        window.allStations = data;
                        if (typeof window.renderStations === 'function') {
                            window.renderStations();
                        }
                    })
                    .catch(err => console.warn('Could not load data/uk_stations.json:', err))
            );
        }

        // 2. Network Rail Track Corridors
        if (!window.NWR_CORRIDORS || !window.NWR_CORRIDORS.features || window.NWR_CORRIDORS.features.length === 0) {
            tasks.push(
                fetch('data/nwr_corridors.json')
                    .then(r => r.json())
                    .then(data => {
                        window.NWR_CORRIDORS = data;
                        // Build O(1) indexed Map for instant corridor retrieval by ID
                        const cmap = new Map();
                        if (data && data.features) {
                            data.features.forEach(f => {
                                if (f.properties && f.properties.id) {
                                    cmap.set(String(f.properties.id), f);
                                }
                            });
                        }
                        window._corridorMap = cmap;

                        if (typeof window.renderCorridors === 'function') {
                            window.renderCorridors();
                        }
                    })
                    .catch(err => console.warn('Could not load data/nwr_corridors.json:', err))
            );
        }

        // 3. Rovers & Rangers Catalog
        tasks.push(
            fetch('data/rovers.json')
                .then(r => r.json())
                .then(rovers => {
                    window.GB_ROVERS = rovers;
                    if (typeof window.loadRoversFromData === 'function') {
                        window.loadRoversFromData(rovers);
                    }
                })
                .catch(err => console.warn('Could not load data/rovers.json:', err))
        );

        await Promise.all(tasks);

        window.dispatchEvent(new CustomEvent('raildata:ready', {
            detail: {
                stationsCount: (window.UK_STATIONS && window.UK_STATIONS.length) || 0,
                corridorsCount: (window.NWR_CORRIDORS && window.NWR_CORRIDORS.features && window.NWR_CORRIDORS.features.length) || 0,
                roversCount: (window.GB_ROVERS && window.GB_ROVERS.length) || 0
            }
        }));
    };

    // Auto-trigger load
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => window.loadRailData());
    } else {
        window.loadRailData();
    }
})();
