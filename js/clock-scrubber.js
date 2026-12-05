/* Clock pill & scroll/type date-time scrubber popup */
(function () {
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
        return `${DAYS_SHORT[dt.getUTCDay()]} ${pad2(p.day)} ${MONTHS_SHORT[p.month - 1] || ''} · ${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`;
    }

    function daysInMonth(year, month) {
        return new Date(Date.UTC(year, month, 0)).getUTCDate();
    }

    window.createClockScrubber = function createClockScrubber({ getVisible, onTimeChange }) {
        let customTime = null;
        let tickTimer = null;
        let debounceTimer = null;
        let initialized = false;

        function getActiveIso() {
            return customTime || ukNowLocalInput();
        }

        function syncPopup(iso) {
            const p = parseIsoParts(iso || getActiveIso());
            const fields = {
                'csp-hour': pad2(p.hour),
                'csp-minute': pad2(p.minute),
                'csp-second': pad2(p.second),
                'csp-day': pad2(p.day),
                'csp-month': pad2(p.month),
                'csp-year': String(p.year).padStart(4, '0')
            };
            Object.entries(fields).forEach(([id, val]) => {
                const el = document.getElementById(id);
                if (el && document.activeElement !== el) el.value = val;
            });
            const slider = document.getElementById('csp-day-slider');
            if (slider) slider.value = p.hour * 3600 + p.minute * 60 + p.second;
        }

        function setPopupOpen(open) {
            const popup = document.getElementById('clock-scrubber-popup');
            if (!popup) return;
            popup.classList.toggle('open', open);
            popup.setAttribute('aria-hidden', open ? 'false' : 'true');
            if (open) syncPopup();
        }

        function isPopupOpen() {
            return Boolean(document.querySelector('#clock-scrubber-popup.open'));
        }

        function sync() {
            const visible = Boolean(getVisible());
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
            if (!visible) setPopupOpen(false);

            const isSim = Boolean(customTime);
            bar.classList.toggle('is-sim', isSim);
            if (badge) {
                badge.textContent = isSim ? 'SIM' : 'LIVE';
                badge.classList.toggle('is-sim', isSim);
                badge.classList.toggle('is-live', !isSim);
            }
            const activeIso = getActiveIso();
            if (display) display.textContent = formatClockDisplay(activeIso);
            if (isPopupOpen()) syncPopup(activeIso);
        }

        function setTime(isoStr, debouncePoll = false) {
            const val = (isoStr || '').trim();
            customTime = val || null;
            sync();
            if (debouncePoll) {
                if (debounceTimer) clearTimeout(debounceTimer);
                debounceTimer = setTimeout(() => onTimeChange(customTime), 140);
            } else {
                if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
                onTimeChange(customTime);
            }
        }

        function stepUnit(unit, delta) {
            const p = parseIsoParts(getActiveIso());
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

        function shiftSeconds(deltaSec) {
            const p = parseIsoParts(getActiveIso());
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

        function applyInputs() {
            const getVal = (id, min, max, fallback) => {
                const el = document.getElementById(id);
                const raw = el ? parseInt(el.value, 10) : NaN;
                return Number.isNaN(raw) ? fallback : Math.max(min, Math.min(max, raw));
            };
            const cur = parseIsoParts(getActiveIso());
            const year = getVal('csp-year', 2026, 2027, cur.year);
            const month = getVal('csp-month', 1, 12, cur.month);
            const day = getVal('csp-day', 1, daysInMonth(year, month), cur.day);
            const hour = getVal('csp-hour', 0, 23, cur.hour);
            const minute = getVal('csp-minute', 0, 59, cur.minute);
            const second = getVal('csp-second', 0, 59, cur.second);
            setTime(partsToIso({ year, month, day, hour, minute, second }), false);
        }

        function init() {
            if (initialized) return;
            initialized = true;
            const clockWrap = document.getElementById('train-clock-wrap');
            if (clockWrap) {
                if (window.L && L.DomEvent) {
                    L.DomEvent.disableClickPropagation(clockWrap);
                    L.DomEvent.disableScrollPropagation(clockWrap);
                }
                const trigger = document.getElementById('train-clock-trigger');
                const popup = document.getElementById('clock-scrubber-popup');
                const closeBtn = document.getElementById('csp-close');
                const liveBtn = document.getElementById('train-time-live');
                const cspLiveBtn = document.getElementById('csp-live-btn');
                const daySlider = document.getElementById('csp-day-slider');

                if (trigger && popup) {
                    trigger.addEventListener('click', () => setPopupOpen(!popup.classList.contains('open')));
                }
                if (closeBtn) closeBtn.addEventListener('click', () => setPopupOpen(false));
                if (liveBtn) liveBtn.addEventListener('click', () => setTime(null));
                if (cspLiveBtn) cspLiveBtn.addEventListener('click', () => setTime(null));

                if (popup) {
                    popup.querySelectorAll('.csp-drum').forEach(drum => {
                        const unit = drum.getAttribute('data-unit');
                        drum.addEventListener('wheel', e => {
                            e.preventDefault();
                            stepUnit(unit, e.deltaY < 0 ? 1 : -1);
                        }, { passive: false });

                        drum.querySelectorAll('.csp-step').forEach(btn => {
                            btn.addEventListener('click', () => {
                                stepUnit(unit, parseInt(btn.getAttribute('data-dir') || '1', 10));
                            });
                        });

                        const numInput = drum.querySelector('.csp-num');
                        if (numInput) {
                            numInput.addEventListener('focus', () => numInput.select());
                            numInput.addEventListener('input', () => {
                                numInput.value = numInput.value.replace(/\D/g, '');
                            });
                            numInput.addEventListener('keydown', e => {
                                if (e.key === 'ArrowUp') { e.preventDefault(); stepUnit(unit, 1); }
                                else if (e.key === 'ArrowDown') { e.preventDefault(); stepUnit(unit, -1); }
                                else if (e.key === 'Enter') { e.preventDefault(); applyInputs(); numInput.blur(); }
                                else if (e.key === 'Escape') { setPopupOpen(false); numInput.blur(); }
                            });
                            numInput.addEventListener('change', applyInputs);
                            numInput.addEventListener('blur', applyInputs);
                        }
                    });

                    popup.querySelectorAll('.csp-quick[data-delta]').forEach(btn => {
                        btn.addEventListener('click', () => {
                            shiftSeconds(parseInt(btn.getAttribute('data-delta') || '0', 10));
                        });
                    });
                }

                if (daySlider) {
                    daySlider.addEventListener('input', () => {
                        const secs = parseInt(daySlider.value, 10) || 0;
                        const p = parseIsoParts(getActiveIso());
                        p.hour = Math.floor(secs / 3600);
                        p.minute = Math.floor((secs % 3600) / 60);
                        p.second = 0;
                        setTime(partsToIso(p), true);
                    });
                }

                document.addEventListener('click', e => {
                    if (isPopupOpen() && !clockWrap.contains(e.target)) setPopupOpen(false);
                });
            }

            if (!tickTimer) {
                tickTimer = setInterval(() => {
                    if (getVisible() && !customTime) sync();
                }, 1000);
            }
        }

        return { init, sync, setTime, getTime: () => customTime, getActiveIso, setPopupOpen, isPopupOpen };
    };
})();
