/**
 * UK Railway Journey & Fares Engine
 * Computes realistic distances, journey times, and National Rail tariff estimates.
 */
(function() {
    let currentRailcard = 'none'; // 'none', 'railcard_34', 'railcard_50'
    let currentOrigin = null;
    let currentDestination = null;
    let currentDistKm = 0;

    // Haversine distance formula in kilometers
    function getDistanceKm(lat1, lon1, lat2, lon2) {
        const R = 6371; // Earth's radius in km
        const dLat = (lat2 - lat1) * Math.PI / 180;
        const dLon = (lon2 - lon1) * Math.PI / 180;
        const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
                  Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
                  Math.sin(dLon / 2) * Math.sin(dLon / 2);
        const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
        return R * c;
    }

    // Convert straight-line km to realistic rail network miles & km
    function estimateRailDistance(straightKm) {
        // Railway tracks have curvature, factor approx 1.25x
        const railKm = straightKm * 1.25;
        const railMiles = railKm * 0.621371;
        return { km: railKm, miles: railMiles };
    }

    // Estimate realistic journey time based on speed profile
    function estimateJourneyTime(railMiles) {
        // Average speed ~ 55mph including stops
        const hours = railMiles / 55;
        const totalMinutes = Math.max(12, Math.round(hours * 60));
        const h = Math.floor(totalMinutes / 60);
        const m = totalMinutes % 60;
        const formatted = h > 0 ? `${h}h ${m}m` : `${m} mins`;
        return { minutes: totalMinutes, formatted };
    }

    // Calculate UK walk-up fares and advance tiers based on distance
    function computeFares(railMiles, railcard) {
        let discount = 1.0;
        if (railcard === 'railcard_34') discount = 0.66;
        if (railcard === 'railcard_50') discount = 0.50;

        // Base rate ~ £0.32 per mile for Anytime Single with a minimum flag fall of £4.20
        const rawAnytimeSingle = Math.max(4.20, railMiles * 0.32);
        const rawOffPeakSingle = rawAnytimeSingle * 0.78;
        const rawAnytimeReturn = rawAnytimeSingle * 1.65;

        const anytimeSingle = (rawAnytimeSingle * discount).toFixed(2);
        const offpeakSingle = (rawOffPeakSingle * discount).toFixed(2);
        const anytimeReturn = (rawAnytimeReturn * discount).toFixed(2);

        // Generate 3 quota tiers for Advance tickets
        const advanceTiers = [
            { tier: 'Advance Tier 1 (Super Saver)', price: Math.max(3.50, rawAnytimeSingle * 0.38 * discount).toFixed(2), quota: 'Limited' },
            { tier: 'Advance Tier 2 (Standard Advance)', price: Math.max(5.80, rawAnytimeSingle * 0.55 * discount).toFixed(2), quota: 'Available' },
            { tier: 'Advance Tier 3 (Late Advance)', price: Math.max(8.00, rawAnytimeSingle * 0.72 * discount).toFixed(2), quota: 'Filling Fast' }
        ];

        return { anytimeSingle, offpeakSingle, anytimeReturn, advanceTiers };
    }

    // Update Fares Card UI
    function updateFaresCard(st1, st2) {
        currentOrigin = st1;
        currentDestination = st2;

        if (!st1 || !st2) return;

        const straightKm = getDistanceKm(st1.lat, st1.lon, st2.lat, st2.lon);
        const railDist = estimateRailDistance(straightKm);
        currentDistKm = railDist.km;
        const timeObj = estimateJourneyTime(railDist.miles);

        // Update telemetry elements
        const elTime = document.getElementById('route-time');
        const elDist = document.getElementById('route-distance');
        const elOp = document.getElementById('route-operator');
        const elFrom = document.getElementById('route-from-name');
        const elTo = document.getElementById('route-to-name');
        const elBooking = document.getElementById('btn-official-booking');

        if (elTime) elTime.textContent = timeObj.formatted;
        if (elDist) elDist.textContent = `${railDist.miles.toFixed(1)} mi (${railDist.km.toFixed(0)} km)`;
        if (elFrom) elFrom.textContent = `${st1.n} (${st1.c})`;
        if (elTo) elTo.textContent = `${st2.n} (${st2.c})`;

        if (elOp) {
            let op = "National Rail";
            if (st1.co === "Scotland" && st2.co === "Scotland") op = "ScotRail";
            else if (st1.co === "Wales" && st2.co === "Wales") op = "Transport for Wales";
            else if (railDist.miles > 150) op = "LNER / Avanti / CrossCountry";
            elOp.textContent = op;
        }

        if (elBooking) {
            elBooking.href = `https://www.nationalrail.co.uk/journey-planner/?orig=${st1.c}&dest=${st2.c}`;
        }

        // Compute prices
        const fares = computeFares(railDist.miles, currentRailcard);

        const elAnySingle = document.getElementById('fare-anytime-single');
        const elOffSingle = document.getElementById('fare-offpeak-single');
        const elAnyReturn = document.getElementById('fare-anytime-return');
        const elTiersList = document.getElementById('advance-tiers-list');

        if (elAnySingle) elAnySingle.textContent = `£${fares.anytimeSingle}`;
        if (elOffSingle) elOffSingle.textContent = `£${fares.offpeakSingle}`;
        if (elAnyReturn) elAnyReturn.textContent = `£${fares.anytimeReturn}`;

        if (elTiersList) {
            elTiersList.innerHTML = fares.advanceTiers.map(t => `
                <div class="advance-tier-row" style="display:flex; justify-content:space-between; padding:4px 0; font-size:0.75rem; border-bottom:1px solid rgba(255,255,255,0.06);">
                    <span style="color:var(--text-secondary);">${t.tier}</span>
                    <span style="font-weight:700; color:#4ade80;">£${t.price}</span>
                </div>
            `).join('');
        }
    }

    // Change Railcard selection
    window.setFaresRailcard = function(cardType) {
        currentRailcard = cardType;
        ['rc-none', 'rc-34', 'rc-50'].forEach(id => {
            const btn = document.getElementById(id);
            if (btn) btn.classList.remove('active');
        });

        const activeMap = { 'none': 'rc-none', 'railcard_34': 'rc-34', 'railcard_50': 'rc-50' };
        const activeBtn = document.getElementById(activeMap[cardType]);
        if (activeBtn) activeBtn.classList.add('active');

        if (currentOrigin && currentDestination) {
            updateFaresCard(currentOrigin, currentDestination);
        }
    };

    window.updateFaresCard = updateFaresCard;
    window.getDistanceKm = getDistanceKm;
})();
