const socket = io();

let isSoundActive = false;
let lastCalledTruck = null;

// Clock & Date
function updateClock() {
    const now = new Date();
    const clockEl = document.getElementById('tvClock');
    const dateEl = document.getElementById('tvDate');

    if (clockEl) {
        clockEl.textContent = now.toLocaleTimeString('en-US', { timeZone: 'Asia/Manila', hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true });
    }
    if (dateEl) {
        const options = { timeZone: 'Asia/Manila', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' };
        dateEl.textContent = now.toLocaleDateString('en-US', options).toUpperCase();
    }
}
setInterval(updateClock, 1000);
updateClock();

// Fullscreen Toggle for Commercial Outdoor TV
function toggleTvFullscreen() {
    if (!document.fullscreenElement) {
        document.documentElement.requestFullscreen().catch(err => {
            console.log('[TV Fullscreen] Request error:', err);
        });
    } else {
        if (document.exitFullscreen) {
            document.exitFullscreen();
        }
    }
}

// Sound Toggle
function toggleSound() {
    initAudio();
    isSoundActive = true;
    const btn = document.getElementById('soundBtn');
    if (btn) {
        btn.classList.add('audio-on');
        btn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg><span>AUDIO: ON</span>`;
    }
    updateTvVoiceOptions();
    playChime(); // test chime feedback
}

// TV Voice Selector: Populate available female airport voices
function updateTvVoiceOptions() {
    const select = document.getElementById('tvVoiceSelect');
    if (!select || !('speechSynthesis' in window)) return;

    const voices = window.speechSynthesis.getVoices() || [];
    if (voices.length === 0) return;

    const femaleRegex = /zira|jenny|aria|samantha|karen|victoria|sonia|hazel|susan|catherine|stephanie|linda|female/i;
    const maleRegex = /david|george|mark|richard|james|guy|male/i;

    let candidateList = voices.filter(v => v.lang.toLowerCase().startsWith('en') && !maleRegex.test(v.name));
    if (candidateList.length === 0) {
        candidateList = voices.filter(v => !maleRegex.test(v.name));
    }
    if (candidateList.length === 0) candidateList = voices;

    const currentFemale = (typeof getPreferredFemaleVoice === 'function') ? getPreferredFemaleVoice() : null;

    select.innerHTML = '';
    candidateList.forEach(v => {
        const opt = document.createElement('option');
        opt.value = v.voiceURI || v.name;
        const isFem = femaleRegex.test(v.name) || v.name.includes('Google');
        opt.textContent = `${v.name} (${v.lang})${isFem ? ' — Broadcast Voice' : ''}`;
        if (currentFemale && (v.voiceURI === currentFemale.voiceURI || v.name === currentFemale.name)) {
            opt.selected = true;
        }
        select.appendChild(opt);
    });

    select.style.display = 'inline-block';
}

function changeTvVoice(voiceKey) {
    localStorage.setItem('mhc_preferred_voice', voiceKey);
    console.log('[Airport Voice] Switched TV voice to:', voiceKey);
}

if ('speechSynthesis' in window) {
    window.speechSynthesis.onvoiceschanged = updateTvVoiceOptions;
}

// Socket Events (debounced + hidden-tab paused for ultra-low bandwidth)
let displaySyncTimer = null;
let displaySyncPendingHidden = false;
function scheduleFetchQueueData() {
    if (document.hidden) {
        displaySyncPendingHidden = true;
        return;
    }
    if (displaySyncTimer) clearTimeout(displaySyncTimer);
    displaySyncTimer = setTimeout(() => {
        displaySyncTimer = null;
        fetchQueueData();
    }, 250);
}
document.addEventListener('visibilitychange', () => {
    if (!document.hidden && displaySyncPendingHidden) {
        displaySyncPendingHidden = false;
        fetchQueueData();
    }
});

socket.on('truck_called', (truck) => {
    lastCalledTruck = truck;
    displayNowCalling(truck);
    if (isSoundActive) {
        announceTruck(truck);
    }
    scheduleFetchQueueData();
});

socket.on('truck_status_changed', () => {
    scheduleFetchQueueData();
});

socket.on('queue_updated', () => {
    scheduleFetchQueueData();
});

// Fetch Live Display Data
async function fetchQueueData() {
    try {
        const [trucksRes, statsRes] = await Promise.all([
            fetch('/api/trucks/today'),
            fetch('/api/stats/today')
        ]);

        const trucksData = await trucksRes.json();
        const statsData = await statsRes.json();

        if (trucksData.success) {
            const allTrucks = trucksData.trucks || [];
            renderTicker(allTrucks);

            const calledTrucks = allTrucks.filter(t => t.status === 'Called');
            if (calledTrucks.length > 0) {
                const activeCall = calledTrucks[calledTrucks.length - 1];
                lastCalledTruck = activeCall;
                displayNowCalling(activeCall);
            } else {
                lastCalledTruck = null;
                const waitingTrucks = allTrucks.filter(t => t.status === 'Waiting');
                waitingTrucks.sort((a, b) => new Date(a.arrival_timestamp) - new Date(b.arrival_timestamp));

                if (waitingTrucks.length > 0) {
                    displayStandbyNextUp(waitingTrucks[0], waitingTrucks.length, statsData);
                } else {
                    displayAllClear(statsData);
                }
            }
        }

        if (statsData.success) {
            renderDoors(statsData.activeTrucks || []);
        }
    } catch (err) {
        console.error('Error fetching TV display data:', err);
    }
}

function formatDoorCode(doorNum) {
    const n = Number(doorNum);
    if (!n) return 'DISPATCH BAY';
    return `DOOR ${n < 10 ? '0' + n : n}`;
}

const ARROW_SVG = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6"><path d="M5 12h14M13 5l7 7-7 7"/></svg>`;
const BAY_READY_SVG = `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9h10M7 13h10M7 17h10"/></svg>`;

// Update Now Calling Panel (Active Call Mode)
function displayNowCalling(truck) {
    if (!truck) return;

    const panel = document.getElementById('callingPanel');
    if (panel) {
        panel.classList.remove('standby', 'call-flash');
        void panel.offsetWidth;
        panel.classList.add('call-flash');
    }

    const badgeText = document.getElementById('callingBadgeText');
    if (badgeText) badgeText.textContent = 'NOW CALLING';

    const eyebrow = document.getElementById('callingEyebrow');
    if (eyebrow) eyebrow.textContent = 'QUEUE NUMBER';

    document.getElementById('callingQueue').textContent = truck.queue;
    document.getElementById('callingPlate').textContent = truck.truck_number;
    document.getElementById('callingDoor').innerHTML = truck.loading_door
        ? `<span class="tv-door-prefix">PROCEED TO</span>${ARROW_SVG}<span>${formatDoorCode(truck.loading_door)}</span>`
        : `<span class="tv-door-prefix">PROCEED TO</span>${ARROW_SVG}<span>DISPATCH BAY</span>`;
    document.getElementById('callingDriver').textContent = truck.driver_name || '—';
    document.getElementById('callingLoad').textContent = `${truck.load_type || 'Cargo'} · ${truck.destination || '—'}`;

    const countBadge = document.getElementById('callingCountBadge');
    if (countBadge) {
        const count = Number(truck.call_count) || 1;
        countBadge.style.display = 'inline-block';
        if (count === 1) {
            countBadge.style.background = 'rgba(22, 163, 74, 0.16)';
            countBadge.style.color = '#4ADE80';
            countBadge.style.border = '1px solid rgba(34, 197, 94, 0.38)';
            countBadge.textContent = '1ST CALL';
        } else if (count === 2) {
            countBadge.style.background = 'rgba(245, 158, 11, 0.16)';
            countBadge.style.color = '#FCD34D';
            countBadge.style.border = '1px solid rgba(245, 158, 11, 0.42)';
            countBadge.textContent = '2ND CALL';
        } else {
            countBadge.style.background = 'rgba(245, 158, 11, 0.28)';
            countBadge.style.color = '#FEF08A';
            countBadge.style.border = '1px solid #F59E0B';
            countBadge.textContent = `FINAL CALL (${count}X)`;
        }
    }
}

// Standby / Next In Line Mode
function displayStandbyNextUp(truck, waitingCount) {
    const panel = document.getElementById('callingPanel');
    if (panel) {
        panel.classList.remove('call-flash');
        panel.classList.add('standby');
    }

    const badgeText = document.getElementById('callingBadgeText');
    if (badgeText) badgeText.textContent = 'STANDBY · NEXT UP';

    const eyebrow = document.getElementById('callingEyebrow');
    if (eyebrow) eyebrow.textContent = 'NEXT QUEUE NUMBER';

    const countBadge = document.getElementById('callingCountBadge');
    if (countBadge) {
        countBadge.style.display = 'inline-block';
        countBadge.style.background = '#141B24';
        countBadge.style.color = '#94A3B8';
        countBadge.style.border = '1px solid #263242';
        countBadge.textContent = `1ST OF ${waitingCount} IN STAGING`;
    }

    document.getElementById('callingQueue').textContent = truck.queue;
    document.getElementById('callingPlate').textContent = truck.truck_number;
    document.getElementById('callingDoor').innerHTML = `<span class="tv-door-prefix">STAGING AREA</span><span>· PLEASE STANDBY</span>`;
    document.getElementById('callingDriver').textContent = `${truck.driver_name || '—'}${truck.company ? ' · ' + truck.company : ''}`;
    document.getElementById('callingLoad').textContent = `${truck.load_type || 'Cargo'} · ${truck.destination || '—'}`;
}

// All Clear Mode (No trucks waiting)
function displayAllClear() {
    const panel = document.getElementById('callingPanel');
    if (panel) {
        panel.classList.remove('call-flash');
        panel.classList.add('standby');
    }

    const badgeText = document.getElementById('callingBadgeText');
    if (badgeText) badgeText.textContent = 'DOCKS IN OPERATION';

    const eyebrow = document.getElementById('callingEyebrow');
    if (eyebrow) eyebrow.textContent = 'QUEUE STATUS';

    const countBadge = document.getElementById('callingCountBadge');
    if (countBadge) countBadge.style.display = 'none';

    document.getElementById('callingQueue').textContent = '---';
    document.getElementById('callingPlate').textContent = 'STAGING CLEAR';
    document.getElementById('callingDoor').innerHTML = `<span>ALL QUEUED TRUCKS SERVED</span>`;
    document.getElementById('callingDriver').textContent = 'Plant logistics operating smoothly';
    document.getElementById('callingLoad').textContent = 'Gate registration open for incoming trucks';
}

// Render 8 Loading Doors on TV
function renderDoors(activeTruckList) {
    const grid = document.getElementById('tvDoorsGrid');
    const doorMap = {};

    activeTruckList.forEach(t => {
        if (t.loading_door) {
            doorMap[Number(t.loading_door)] = t;
        }
    });

    let html = '';
    let occupiedCount = 0;

    for (let door = 1; door <= 8; door++) {
        const truck = doorMap[door];
        const doorLabel = `DOOR 0${door}`;

        if (!truck) {
            html += `
                <div class="tv-door-box vacant">
                    <div class="tv-door-top">
                        <span class="tv-door-num">${doorLabel}</span>
                        <span class="tv-door-status st-vacant">AVAILABLE</span>
                    </div>
                    <div class="tv-door-vacant-body">
                        ${BAY_READY_SVG}
                        <span>BAY READY</span>
                    </div>
                </div>
            `;
        } else {
            occupiedCount++;
            const isCalled = truck.status === 'Called';
            const boxClass = isCalled ? 'tv-door-box called' : 'tv-door-box loading';
            const pillClass = isCalled ? 'st-called' : 'st-loading';
            const callSuffix = (isCalled && truck.call_count && Number(truck.call_count) > 1)
                ? ` (${truck.call_count}X)`
                : '';
            const statusText = isCalled ? `CALLED${callSuffix}` : 'LOADING';
            const loadMeta = [truck.load_type, truck.destination].filter(Boolean).join(' · ') || '—';

            html += `
                <div class="${boxClass}">
                    <div class="tv-door-top">
                        <span class="tv-door-num">${doorLabel}</span>
                        <span class="tv-door-status ${pillClass}">${statusText}</span>
                    </div>
                    <div class="tv-door-mid">
                        <div class="tv-door-plate">${escapeHtml(truck.truck_number)}</div>
                        <div class="tv-door-queue">${escapeHtml(truck.queue)} <span>· ${escapeHtml(truck.driver_name || '—')}</span></div>
                    </div>
                    <div class="tv-door-load">${escapeHtml(loadMeta)}</div>
                </div>
            `;
        }
    }

    grid.innerHTML = html;
    document.getElementById('dockSummary').innerHTML = `<b>${occupiedCount}</b> OF 8 DOORS ACTIVE`;
}

// Render Bottom Ticker (Continuous Smooth Loop for Truckers in Staging)
function renderTicker(trucks) {
    const ticker = document.getElementById('tvTickerList');
    if (!ticker) return;

    const waiting = trucks.filter(t => t.status === 'Waiting');

    if (waiting.length === 0) {
        ticker.innerHTML = '<span style="color: #64748b; font-size: 13px; font-weight: 600;">No waiting trucks in queue · Staging area clear</span>';
        ticker.style.animation = 'none';
        return;
    }

    const itemsHtml = waiting.map(t => `
        <div class="tv-ticker-item">
            <strong>${escapeHtml(t.queue)}</strong>
            <span class="tv-ticker-chip-plate">${escapeHtml(t.truck_number)}</span>
            <span class="tv-ticker-chip-driver">${escapeHtml(t.driver_name || 'Driver')}</span>
        </div>
    `).join('');

    if (waiting.length >= 2) {
        ticker.innerHTML = itemsHtml + itemsHtml;
        const duration = Math.max(22, waiting.length * 6);
        ticker.style.animation = `tvTickerScroll ${duration}s linear infinite`;
    } else {
        ticker.innerHTML = itemsHtml;
        ticker.style.animation = 'none';
    }
}

function escapeHtml(str) {
    if (!str) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

// Auto-enable audio on first click anywhere on the page
document.addEventListener('click', () => {
    if (!isSoundActive) {
        toggleSound();
    }
}, { once: true });

// Initial Load & Heartbeat (10-min fallback, paused when hidden; Socket.IO pushes live updates instantly)
fetchQueueData();
setInterval(() => {
    if (!document.hidden) fetchQueueData();
}, 600000);
