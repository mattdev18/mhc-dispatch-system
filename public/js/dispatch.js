// Protect page: require staff login
verifyAuth(true);

const socket = io();

let todayTrucks = [];
let todayStats = {};
let activeDoors = {};
let selectedTruckForModal = null;
let currentScope = 'today_only';

function getFinishedActionBadge(status) {
    if (status === 'Departed') {
        return `<span class="badge" style="background:#f0fdf4;color:#166534;border:1.5px solid #86efac;font-weight:800;font-size:11px;padding:4px 8px;border-radius:6px;">🏁 Plant Departed</span>`;
    }
    if (status === 'Cancelled') {
        return `<span class="badge" style="background:#fef2f2;color:#991b1b;border:1.5px solid #fca5a5;font-weight:800;font-size:11px;padding:4px 8px;border-radius:6px;">❌ Cancelled</span>`;
    }
    return `<span style="color:#94a3b8;font-size:12px;">Finished</span>`;
}

// Robust truck finder that handles string IDs (from PostgreSQL/Supabase) and number IDs seamlessly
function getTruckFromCache(id) {
    if (id === null || id === undefined) return null;
    return todayTrucks.find(t => String(t.id) === String(id) || Number(t.id) === Number(id)) || null;
}

function setQueueScope(scope) {
    currentScope = scope;
    ['btnScope3Days', 'btnScope7Days', 'btnScopeToday', 'btnScopeActive'].forEach(id => {
        const btn = document.getElementById(id);
        if (btn) btn.className = 'btn btn-outline';
    });

    if (scope === '3days' || scope === '7days') {
        const b = document.getElementById('btnScope3Days') || document.getElementById('btnScope7Days');
        if (b) b.className = 'btn btn-primary';
    } else if (scope === 'today_only') {
        const b = document.getElementById('btnScopeToday');
        if (b) b.className = 'btn btn-primary';
    } else if (scope === 'active_only') {
        const b = document.getElementById('btnScopeActive');
        if (b) b.className = 'btn btn-primary';
    }

    loadTodayData();
}

// Clock
function updateClock() {
    const el = document.getElementById('clock');
    if (el) el.textContent = new Date().toLocaleTimeString('en-US', { timeZone: 'Asia/Manila', hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true });
}
setInterval(updateClock, 1000);
updateClock();

// Connection
socket.on('connect', () => {
    document.getElementById('connDot').className = 'conn-dot online';
    document.getElementById('connText').textContent = 'Online / Sync';
});

socket.on('disconnect', () => {
    document.getElementById('connDot').className = 'conn-dot';
    document.getElementById('connText').textContent = 'Offline';
});

// Debounce rapid burst Socket.IO events (e.g. truck_status_changed + queue_updated) and pause while tab is hidden
let dispatchSyncTimer = null;
let dispatchSyncPendingHidden = false;
function scheduleLoadTodayData() {
    if (document.hidden) {
        dispatchSyncPendingHidden = true;
        return;
    }
    if (dispatchSyncTimer) clearTimeout(dispatchSyncTimer);
    dispatchSyncTimer = setTimeout(() => {
        dispatchSyncTimer = null;
        loadTodayData();
    }, 250);
}
document.addEventListener('visibilitychange', () => {
    if (!document.hidden && dispatchSyncPendingHidden) {
        dispatchSyncPendingHidden = false;
        loadTodayData();
    }
});

// Real-time Socket Listeners
socket.on('queue_updated', () => {
    scheduleLoadTodayData();
});

socket.on('truck_registered', (truck) => {
    scheduleLoadTodayData();
});

socket.on('truck_called', (truck) => {
    scheduleLoadTodayData();
});

// Helper: Checks if current logged-in screen is Warehouse 1 or 2 (strictly excluding Admin and SAP Analyst)
function isWarehouseScreen() {
    const user = window.currentUser || getAuthUser();
    if (!user) {
        try {
            const raw = localStorage.getItem('mhc_auth_user') || sessionStorage.getItem('mhc_auth_user');
            if (raw) return checkUser(JSON.parse(raw));
        } catch(e) {}
        return false;
    }
    return checkUser(user);

    function checkUser(u) {
        if (!u) return false;
        const role = String(u.role || '').toLowerCase().trim();
        const uname = String(u.username || '').toLowerCase().trim();

        // 1. Strictly exclude Admin ("wag sa admin user")
        if (role === 'admin' || uname === 'admin') return false;
        // 2. Exclude SAP Analyst (they are the ones sending)
        if (role === 'sapanalyst' || uname.includes('sapanalyst')) return false;

        // 3. Match Warehouse 1, Warehouse 2, Warehouse roles or Dispatchers coordinating with warehouse
        return role === 'warehouse' || 
               role.includes('warehouse') || 
               role === 'dispatcher' || 
               role.includes('dispatcher') || 
               uname.includes('warehouse') || 
               uname.includes('dispatcher');
    }
}

// Dedicated Real-time Event: When SAP completes Transfer to Warehouse (ONLY Warehouse 1 & 2 receive toast, NOT admin)
socket.on('sap_docs_transferred_to_warehouse', (truck) => {
    scheduleLoadTodayData();
    // Only Warehouse 1 and 2 screens will show the pop-up notification
    if (isWarehouseScreen()) {
        if (truck && truck.id) {
            lastRunnerReminderTime[truck.id] = Date.now();
        }
        showWarehouseRunnerToast(truck, false);
    }
});

socket.on('runner_dispatched', (truck) => {
    scheduleLoadTodayData();
});

socket.on('runner_docs_received', (truck) => {
    scheduleLoadTodayData();
    const user = window.currentUser || getAuthUser();
    const userRole = user ? user.role : '';
    if (['dispatcher', 'admin'].includes(userRole)) {
        showDepartReadyToast(truck);
        playDepartReadyAlarm();
    }
});

socket.on('truck_status_changed', (truck) => {
    scheduleLoadTodayData();
    if (!truck || truck.status !== 'Completed' || truck.departed_time) return;

    const user = window.currentUser || getAuthUser();
    const userRole = user ? user.role : '';

    // 1. Warehouse Notification: When SAP completes Transfer to Warehouse (ONLY Warehouse 1 & 2, NOT Admin)
    if (truck.doc_transfer_to_warehouse && !truck.doc_runner_received) {
        if (isWarehouseScreen()) {
            const lastTime = lastRunnerReminderTime[truck.id] || 0;
            // Only fire if not fired in the last 45 seconds
            if (Date.now() - lastTime > 45 * 1000) {
                lastRunnerReminderTime[truck.id] = Date.now();
                showWarehouseRunnerToast(truck, false);
            }
        }
    }

    // 2. Dispatcher 1 & 2 Notification: When Warehouse confirms Documents Received
    if (truck.doc_runner_received) {
        if (['dispatcher', 'admin'].includes(userRole)) {
            showDepartReadyToast(truck);
            playDepartReadyAlarm();
        }
    }
});

// Load Data from Server
async function loadTodayData() {
    try {
        const [trucksRes, statsRes] = await Promise.all([
            fetch(`/api/trucks/today?scope=${encodeURIComponent(currentScope)}`),
            fetch('/api/stats/today')
        ]);

        const trucksData = await trucksRes.json();
        const statsData = await statsRes.json();

        if (trucksData.success) {
            todayTrucks = trucksData.trucks || [];

            // Auto-recovery / Self-healing cache:
            // If the server was rebooted/restarted with an empty DB, but our browser has recent truck data,
            // immediately restore it into the database via /api/backup/sync!
            const cachedBackup = localStorage.getItem('mhc_trucks_7d');
            if (todayTrucks.length === 0 && cachedBackup) {
                try {
                    const parsed = JSON.parse(cachedBackup);
                    if (Array.isArray(parsed) && parsed.length > 0) {
                        console.log('Restoring 7-day trucks from browser cache to server...');
                        await fetch('/api/backup/sync', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ trucks: parsed })
                        });
                        const refetch = await fetch(`/api/trucks/today?scope=${encodeURIComponent(currentScope)}`);
                        const refetchData = await refetch.json();
                        if (refetchData.success && refetchData.trucks) {
                            todayTrucks = refetchData.trucks;
                        }
                    }
                } catch (syncErr) {
                    console.warn('Backup auto-sync notice:', syncErr);
                }
            } else if (todayTrucks.length > 0) {
                // Keep local cache fresh with latest 7-day snapshot
                try {
                    localStorage.setItem('mhc_trucks_7d', JSON.stringify(todayTrucks));
                } catch (e) {}
            }
        }

        if (statsData.success) {
            todayStats = statsData.stats || {};
            renderStats();
            renderDoors(statsData.activeTrucks || []);
        }

        renderTable();
        updateAlarmToggleButton();
        checkPendingRunnerReminders();
        check1HourOverdueDepartures();
        check1HourOverdueSapDocEnd();
    } catch (err) {
        console.error('Error fetching dispatch data:', err);
    }
}

// Render Stats
function renderStats() {
    document.getElementById('statWaiting').textContent = todayStats.Waiting || 0;
    document.getElementById('statCalled').textContent = todayStats.Called || 0;
    document.getElementById('statLoading').textContent = todayStats.Loading || 0;
    document.getElementById('statCompleted').textContent = todayStats.Completed || 0;
    const departedEl = document.getElementById('statDeparted');
    if (departedEl) departedEl.textContent = todayStats.Departed || 0;
    document.getElementById('statTotal').textContent = todayStats.Total || 0;
}

// Render 8 Loading Doors
function renderDoors(activeTruckList) {
    const grid = document.getElementById('doorsGrid');
    activeDoors = {};

    activeTruckList.forEach(t => {
        if (t.loading_door) {
            activeDoors[Number(t.loading_door)] = t;
        }
    });

    let html = '';
    for (let i = 1; i <= 8; i++) {
        const truck = activeDoors[i];

        if (!truck) {
            html += `
                <div class="door-card vacant">
                    <div class="door-header">
                        <span>DOOR ${i}</span>
                        <span class="badge" style="background: #dcfce7; color: #166534;">VACANT</span>
                    </div>
                    <div style="padding: 12px 0; color: #64748b; font-size: 13px;">
                        Ready for truck assignment
                    </div>
                </div>
            `;
        } else {
            const isCalled = truck.status === 'Called';
            const cardClass = isCalled ? 'door-card called' : 'door-card loading';
            const statusBadgeClass = isCalled ? 'badge-called' : 'badge-loading';

            // Find full truck object
            const fullTruck = getTruckFromCache(truck.id) || truck;

            const recorderTag = fullTruck.warehouse_recorder
                ? `<div style="margin-top: 6px; background: #f1f5f9; border: 1px solid #cbd5e1; border-radius: 6px; padding: 4px 8px; font-size: 11px; font-weight: 700; color: #334155;">👷 Recorder: <span style="color: #1d4ed8;">${escapeHtml(fullTruck.warehouse_recorder)}</span></div>`
                : '';

            let actionBtn = '';
            if (isCalled) {
                actionBtn = `<button class="btn btn-warning" style="width: 100%; font-size: 11px; padding: 6px;" onclick="startLoading(${fullTruck.id})">▶ Start Loading</button>`;
            } else {
                actionBtn = `<button class="btn btn-success" style="width: 100%; font-size: 11px; padding: 6px;" onclick="completeLoading(${fullTruck.id})">✓ Mark Complete</button>`;
            }

            html += `
                <div class="${cardClass}">
                    <div class="door-header">
                        <span>DOOR ${i}</span>
                        <span class="badge ${statusBadgeClass}">${escapeHtml(truck.status)}</span>
                    </div>
                    <div class="door-truck">${escapeHtml(truck.truck_number)}</div>
                    <div class="door-driver">Queue: <strong>${escapeHtml(truck.queue)}</strong> | ${escapeHtml(truck.driver_name)}</div>
                    <div class="door-load">${escapeHtml(truck.load_type || '')}</div>
                    ${recorderTag}
                    <div style="margin-top: 10px;">
                        ${actionBtn}
                    </div>
                </div>
            `;
        }
    }

    grid.innerHTML = html;
}

// Render Table
function renderTable() {
    const tbody = document.getElementById('queueTableBody');
    const search = (document.getElementById('searchInput').value || '').toLowerCase().trim();

    let list = todayTrucks;

    // When viewing "Active Only", strictly exclude Departed and Cancelled trucks
    if (currentScope === 'active_only') {
        list = list.filter(t => ['Waiting', 'Called', 'Loading', 'Completed'].includes(t.status));
    }

    if (search) {
        list = list.filter(t =>
            (t.queue || '').toLowerCase().includes(search) ||
            (t.truck_number || '').toLowerCase().includes(search) ||
            (t.driver_name || '').toLowerCase().includes(search) ||
            (t.company || '').toLowerCase().includes(search) ||
            (t.destination || '').toLowerCase().includes(search) ||
            (t.priority || '').toLowerCase().includes(search) ||
            (t.load_type || '').toLowerCase().includes(search)
        );
    }

    const sortOrder = { 'Called': 1, 'Loading': 2, 'Waiting': 3, 'Completed': 4, 'Departed': 5, 'Cancelled': 6 };
    list.sort((a, b) => {
        if (sortOrder[a.status] !== sortOrder[b.status]) {
            return (sortOrder[a.status] || 99) - (sortOrder[b.status] || 99);
        }
        return new Date(a.arrival_timestamp) - new Date(b.arrival_timestamp);
    });

    const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date());
    let hasCriticalOverdue = false;
    let hasDepartReady = false;

    if (list.length === 0) {
        tbody.innerHTML = `
            <tr>
                <td colspan="12" style="text-align: center; padding: 35px; color: #64748b;">
                    No trucks matching query or registered in this view.
                </td>
            </tr>
        `;
        return;
    }

    tbody.innerHTML = list.map(truck => {
        let actionButtons = '';
        const role = currentUser ? currentUser.role : null;

        // ── WAREHOUSE (Warehouse 1 & 2): Viewing Only for Runner tracking ────────
        if (role === 'warehouse') {
            if (truck.status === 'Completed') {
                if (!truck.doc_transfer_to_warehouse) {
                    actionButtons = `<span class="badge" style="background:#f8fafc;color:#64748b;border:1px solid #cbd5e1;font-weight:600;font-size:10.5px;padding:3px 7px;">⏳ Awaiting SAP</span>`;
                } else if (!truck.doc_runner_dispatched) {
                    actionButtons = `<span class="badge" style="background:#ecfdf5;color:#047857;border:1.5px solid #10b981;font-weight:800;font-size:10.5px;padding:4px 8px;border-radius:6px;box-shadow:0 0 8px rgba(16,185,129,0.25);">📄 Docs Ready (SAP)</span>`;
                } else if (!truck.doc_runner_received) {
                    actionButtons = `<span class="badge" style="background:#fffbeb;color:#92400e;border:1.5px solid #f59e0b;font-weight:800;font-size:10.5px;padding:4px 8px;border-radius:6px;box-shadow:0 0 8px rgba(245,158,11,0.2);">🏃 Runner Out (${escapeHtml(truck.doc_runner_dispatched)})</span>`;
                } else {
                    actionButtons = `<span class="badge" style="background:#f0fdf4;color:#15803d;border:1.5px solid #22c55e;font-weight:800;font-size:10.5px;padding:4px 8px;border-radius:6px;">✅ Docs Received (${escapeHtml(truck.doc_runner_received)})</span>`;
                }
            } else {
                actionButtons = `<span style="color:#94a3b8;font-size:12px;">View Only</span>`;
            }

        // ── DISPATCHER: Call+Cancel / Recall+Load+Cancel / Complete / DocTransferSAP + 2-Step Runner + Depart ──
        } else if (role === 'dispatcher') {
            const buildDispatcherSapExitButtons = (t) => {
                if (!t.doc_transfer_to_warehouse) return '';
                let runnerBtn = '';
                let departBtn = '';
                if (!t.doc_runner_dispatched) {
                    runnerBtn = `<button class="btn btn-runner-dispatch" onclick="dispatchRunner(${t.id})" title="Click when runner is sent to collect papers from SAP/Admin">🏃 Dispatch Runner</button>`;
                    departBtn = `<button class="btn btn-depart-locked" disabled title="Locked: Documents ready at SAP. Awaiting runner dispatch">🔒 Awaiting Runner</button>`;
                } else if (!t.doc_runner_received) {
                    runnerBtn = `<button class="btn btn-runner-receive" onclick="receiveRunnerDocs(${t.id})" title="Click when runner returns with physical documents">✅ Docs Received</button>`;
                    departBtn = `<button class="btn btn-depart-locked en-route" disabled title="Locked: Runner dispatched at ${escapeHtml(t.doc_runner_dispatched)}. Awaiting document receipt">⏳ Runner Out</button>`;
                } else {
                    runnerBtn = `<span class="sap-done-badge" style="background:#f0fdf4;color:#166534;border:1.5px solid #86efac;font-weight:800;" title="Documents physically received at ${escapeHtml(t.doc_runner_received)}">✅ Docs OK</span>`;
                    departBtn = `<button class="btn btn-depart-active" onclick="departTruck(${t.id})" title="Documents physically received (${escapeHtml(t.doc_runner_received)}) — Ready for Plant Departure">🚛 Depart Plant</button>`;
                }
                return `${runnerBtn}${departBtn}`;
            };

            if (truck.status === 'Waiting') {
                const sapExit = buildDispatcherSapExitButtons(truck);
                actionButtons = `
                    <div class="sap-actions-wrap">
                        <button class="btn btn-primary" style="font-size: 11px; padding: 6px 10px;" onclick="openDoorModal(${truck.id})">📢 Call &amp; Door</button>
                        <button class="btn btn-danger" style="font-size: 11px; padding: 6px 10px;" onclick="cancelTruck(${truck.id})">Cancel</button>
                        ${sapExit}
                    </div>
                `;
            } else if (truck.status === 'Called') {
                const callCount = Number(truck.call_count) || 1;
                const sapExit = buildDispatcherSapExitButtons(truck);
                actionButtons = `
                    <div class="sap-actions-wrap">
                        <button class="btn btn-primary" style="font-size: 11px; padding: 6px 10px;" onclick="recallTruck(${truck.id})" title="Play 3x Airport Announcement again">📢 Recall (${callCount}x)</button>
                        <button class="btn btn-warning" style="font-size: 11px; padding: 6px 10px;" onclick="startLoading(${truck.id})">▶ Start Loading</button>
                        <button class="btn btn-danger" style="font-size: 11px; padding: 6px 10px;" onclick="cancelTruck(${truck.id})">Cancel</button>
                        ${sapExit}
                    </div>
                `;
            } else if (truck.status === 'Loading') {
                const sapExit = buildDispatcherSapExitButtons(truck);
                actionButtons = `
                    <div class="sap-actions-wrap">
                        <button class="btn btn-success" style="font-size: 11px; padding: 6px 10px;" onclick="completeLoading(${truck.id})">✓ Complete</button>
                        ${sapExit}
                    </div>
                `;
            } else if (truck.status === 'Completed') {
                const sapDone = truck.doc_transfer_to_sap
                    ? `<span class="sap-done-badge" title="Transferred to SAP at ${escapeHtml(truck.doc_transfer_to_sap)}">📄 SAP ✓</span>`
                    : `<button class="btn btn-primary sap-btn" onclick="openSapTransferToSapModal(${truck.id})" title="Transfer documents to SAP OTC">📄 Transfer to SAP</button>`;

                let runnerBtn = '';
                let departBtn = '';

                if (!truck.doc_transfer_to_warehouse) {
                    departBtn = `<button class="btn btn-depart-locked" disabled title="Locked: Awaiting SAP document processing and release">🔒 In SAP Process</button>`;
                } else if (!truck.doc_runner_dispatched) {
                    runnerBtn = `<button class="btn btn-runner-dispatch" onclick="dispatchRunner(${truck.id})" title="Click when runner is sent to collect papers from SAP/Admin">🏃 Dispatch Runner</button>`;
                    departBtn = `<button class="btn btn-depart-locked" disabled title="Locked: Documents ready at SAP. Awaiting runner dispatch">🔒 Awaiting Runner</button>`;
                } else if (!truck.doc_runner_received) {
                    runnerBtn = `<button class="btn btn-runner-receive" onclick="receiveRunnerDocs(${truck.id})" title="Click when runner returns with physical documents">✅ Docs Received</button>`;
                    departBtn = `<button class="btn btn-depart-locked en-route" disabled title="Locked: Runner dispatched at ${escapeHtml(truck.doc_runner_dispatched)}. Awaiting document receipt">⏳ Runner Out</button>`;
                } else {
                    runnerBtn = `<span class="sap-done-badge" style="background:#f0fdf4;color:#166534;border:1.5px solid #86efac;font-weight:800;" title="Documents physically received at ${escapeHtml(truck.doc_runner_received)}">✅ Docs OK</span>`;
                    departBtn = `<button class="btn btn-depart-active" onclick="departTruck(${truck.id})" title="Documents physically received (${escapeHtml(truck.doc_runner_received)}) — Ready for Plant Departure">🚛 Depart Plant</button>`;
                }

                actionButtons = `
                    <div class="sap-actions-wrap">
                        ${sapDone}
                        ${runnerBtn}
                        ${departBtn}
                    </div>
                `;
            } else {
                actionButtons = getFinishedActionBadge(truck.status);
            }

        // ── SAP ANALYST: full SAP flow on Waiting/Called/Loading/Completed trucks (can Transfer to SAP immediately) ──
        } else if (role === 'sapanalyst') {
            if (['Waiting', 'Called', 'Loading', 'Completed'].includes(truck.status)) {
                actionButtons = buildSapActionButtons(truck);
            } else {
                actionButtons = getFinishedActionBadge(truck.status);
            }

        // ── ADMIN: ALL buttons — dispatcher + SAP OTC combined (Transfer to SAP, Runner & Depart visible once SAP done at any stage) ──
        } else if (role === 'admin') {
            const buildAdminSapAndExit = (t) => {
                if (!t.doc_transfer_to_sap) {
                    return `<button class="btn btn-primary sap-btn" onclick="openSapTransferToSapModal(${t.id})" title="Step 1: Transfer documents to SAP OTC immediately">📄 Transfer to SAP</button>`;
                }
                if (t.doc_transfer_to_warehouse) {
                    return buildAdminCompletedButtons(t);
                }
                return buildSapProgressiveWidget(t, true);
            };
            const adminSapSection = buildAdminSapAndExit(truck);

            if (truck.status === 'Waiting') {
                actionButtons = `
                    <div class="sap-actions-wrap">
                        <button class="btn btn-primary" style="font-size: 11px; padding: 6px 10px;" onclick="openDoorModal(${truck.id})">📢 Call &amp; Door</button>
                        <button class="btn btn-danger" style="font-size: 11px; padding: 6px 10px;" onclick="cancelTruck(${truck.id})">Cancel</button>
                        ${adminSapSection}
                    </div>
                `;
            } else if (truck.status === 'Called') {
                const callCount = Number(truck.call_count) || 1;
                actionButtons = `
                    <div class="sap-actions-wrap">
                        <button class="btn btn-primary" style="font-size: 11px; padding: 6px 10px;" onclick="recallTruck(${truck.id})" title="Play 3x Airport Announcement again">📢 Recall (${callCount}x)</button>
                        <button class="btn btn-warning" style="font-size: 11px; padding: 6px 10px;" onclick="startLoading(${truck.id})">▶ Start Loading</button>
                        <button class="btn btn-danger" style="font-size: 11px; padding: 6px 10px;" onclick="cancelTruck(${truck.id})">Cancel</button>
                        ${adminSapSection}
                    </div>
                `;
            } else if (truck.status === 'Loading') {
                actionButtons = `
                    <div class="sap-actions-wrap">
                        <button class="btn btn-success" style="font-size: 11px; padding: 6px 10px;" onclick="completeLoading(${truck.id})">✓ Complete</button>
                        ${adminSapSection}
                    </div>
                `;
            } else if (truck.status === 'Completed') {
                // Admin = Dispatcher buttons + All SAP buttons combined
                actionButtons = buildAdminCompletedButtons(truck);
            } else {
                actionButtons = getFinishedActionBadge(truck.status);
            }

        // ── FALLBACK (unknown role) ───────────────────────────────────────
        } else {
            if (truck.status === 'Waiting') {
                actionButtons = `
                    <button class="btn btn-primary" style="font-size: 11px; padding: 6px 10px;" onclick="openDoorModal(${truck.id})">📢 Call &amp; Door</button>
                    <button class="btn btn-danger" style="font-size: 11px; padding: 6px 10px;" onclick="cancelTruck(${truck.id})">Cancel</button>
                `;
            } else if (truck.status === 'Called') {
                const callCount = Number(truck.call_count) || 1;
                actionButtons = `
                    <button class="btn btn-primary" style="font-size: 11px; padding: 6px 10px;" onclick="recallTruck(${truck.id})">📢 Recall (${callCount}x)</button>
                    <button class="btn btn-warning" style="font-size: 11px; padding: 6px 10px;" onclick="startLoading(${truck.id})">▶ Start Loading</button>
                    <button class="btn btn-danger" style="font-size: 11px; padding: 6px 10px;" onclick="cancelTruck(${truck.id})">Cancel</button>
                `;
            } else if (truck.status === 'Loading') {
                actionButtons = `<button class="btn btn-success" style="font-size: 11px; padding: 6px 10px;" onclick="completeLoading(${truck.id})">✓ Complete</button>`;
            } else if (truck.status === 'Completed') {
                actionButtons = `<button class="btn btn-secondary" style="font-size: 11px; padding: 6px 10px;" onclick="departTruck(${truck.id})">🚛 Depart Plant</button>`;
            } else {
                actionButtons = getFinishedActionBadge(truck.status);
            }
        }

        const doorText = truck.loading_door 
            ? `<span class="badge-door">DOOR ${escapeHtml(truck.loading_door)}</span>`
            : `<span style="color: #94a3b8;">—</span>`;

        const isToday = (truck.date === todayStr);
        const dateBadge = isToday
            ? `<span style="display: inline-block; font-size: 11px; padding: 2px 7px; background: #dcfce7; color: #166534; font-weight: 700; border-radius: 4px;">Today</span>`
            : `<span style="display: inline-block; font-size: 11px; padding: 2px 7px; background: #f1f5f9; color: #475569; font-weight: 600; border-radius: 4px;">${escapeHtml(truck.date || '—')}</span>`;

        const isRecorderLocked = ['Completed', 'Departed', 'Cancelled'].includes(truck.status);
        const isRecorderReadOnly = isRecorderLocked || (role === 'sapanalyst');
        const editPillStyle = 'font-size: 9.5px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.4px; padding: 1px 5px; border-radius: 3px; background: #dbeafe; color: #1e40af; border: 1px solid #93c5fd; margin-left: 4px;';

        let recorderHtml;
        if (isRecorderReadOnly) {
            recorderHtml = truck.warehouse_recorder
                ? `<span style="display: inline-flex; align-items: center; gap: 4px; font-size: 11.5px; font-weight: 700; color: #0369a1; background: #f0f9ff; border: 1px solid #bae6fd; padding: 4px 8px; border-radius: 6px;">👷 ${escapeHtml(truck.warehouse_recorder)}</span>`
                : `<span style="color: #94a3b8; font-size: 12px;">—</span>`;
        } else {
            recorderHtml = truck.warehouse_recorder
                ? `<button class="btn btn-outline" style="font-size: 11px; padding: 4px 8px; border-color: #93c5fd; color: #1d4ed8; background: #eff6ff; font-weight: 700; display: inline-flex; align-items: center;" onclick="openRecorderModal(${truck.id})"><span>👷 ${escapeHtml(truck.warehouse_recorder)}</span><span style="${editPillStyle}">Edit</span></button>`
                : `<button class="btn btn-outline" style="font-size: 11px; padding: 4px 8px; border: 1px dashed #94a3b8; color: #64748b; background: #f8fafc;" onclick="openRecorderModal(${truck.id})">➕ Assign</button>`;
        }

        let plateHtml = '';
        if (role === 'admin') {
            plateHtml = `<div style="display: inline-flex; align-items: center; gap: 6px;">`
                + `<span style="font-weight: 700; color: #0f172a;">${escapeHtml(truck.truck_number)}</span>`
                + `<button type="button" onclick="openEditPlateModal(${truck.id})" title="Administrator: Edit Plate Number" style="font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.4px; padding: 2px 6px; border-radius: 4px; border: 1px solid #cbd5e1; background: #f8fafc; color: #334155; cursor: pointer; transition: all 0.15s;">Edit</button>`
                + `</div>`;
        } else {
            plateHtml = `<span style="font-weight: 700; color: #0f172a;">${escapeHtml(truck.truck_number)}</span>`;
        }

        let priorityHtml = '';
        if (role === 'admin') {
            priorityHtml = `<button type="button" class="btn btn-outline" style="font-size: 11px; padding: 3px 8px; border-color: #93c5fd; color: #1d4ed8; background: #eff6ff; font-weight: 700; cursor: pointer; display: inline-flex; align-items: center;" onclick="openEditPriorityModal(${truck.id})" title="Plant Admin: Click to reclassify Priority Category">`
                + `<span>${escapeHtml(truck.priority || 'Standard')}</span>`
                + `<span style="${editPillStyle}">Edit</span>`
                + `</button>`;
        } else {
            priorityHtml = `<span class="badge badge-waiting">${escapeHtml(truck.priority || 'Standard')}</span>`;
        }
        let rowClass = '';
        let elapsedBadge = '';
        let isStaleOver12Hours = false;

        if (truck.status === 'Waiting' && (truck.arrival_timestamp || truck.created_at)) {
            const ts = truck.arrival_timestamp || truck.created_at;
            const elapsedMins = (Date.now() - new Date(ts).getTime()) / (60 * 1000);
            if (elapsedMins >= 12 * 60) {
                isStaleOver12Hours = true;
            }
            if (elapsedMins >= 60) {
                rowClass = 'overdue-critical';
                elapsedBadge = '<div class="badge-overdue-critical">⚠️ Overdue: ' + (elapsedMins / 60).toFixed(1) + 'h in Staging</div>';
                hasCriticalOverdue = true;
            } else if (elapsedMins >= 30) {
                rowClass = 'overdue-warning';
                elapsedBadge = '<div class="badge-overdue-warning">⏳ Wait: ' + Math.round(elapsedMins) + 'm elapsed</div>';
            }
        } else if (['Called', 'Loading'].includes(truck.status) && (truck.arrival_timestamp || truck.created_at)) {
            const ts = truck.arrival_timestamp || truck.created_at;
            const elapsedMins = (Date.now() - new Date(ts).getTime()) / (60 * 1000);
            if (elapsedMins >= 12 * 60) {
                isStaleOver12Hours = true;
            }
        }

        if (role === 'admin' && isStaleOver12Hours) {
            actionButtons += '<button type="button" class="btn btn-admin-quick-depart" onclick="openQuickDepartModal(' + truck.id + ')" title="Plant Admin Only: Clear stale truck waiting over 12 hours that physically left earlier"><span>⚡ Quick Depart</span></button>';
        }

        // 🚛 Depart-Ready & Runner Status detection
        let departReadyBadge = '';
        if (truck.status === 'Completed' && truck.doc_transfer_to_warehouse && !truck.departed_time) {
            hasDepartReady = true;
            if (!truck.doc_runner_dispatched && !truck.doc_runner_received) {
                departReadyBadge = '<div class="badge-depart-ready" style="font-size:11px;font-weight:800;color:#059669;background:#f0fdf4;border:1.5px solid #bbf7d0;border-radius:4px;padding:2px 6px;margin-top:3px;animation:pulse 1.8s infinite;">📄 Docs Ready — Send Runner</div>';
            } else if (truck.doc_runner_dispatched && !truck.doc_runner_received) {
                departReadyBadge = '<div style="font-size:11px;font-weight:700;color:#d97706;background:#fffbeb;border:1.5px solid #fcd34d;border-radius:4px;padding:2px 6px;margin-top:3px;">🏃 Runner En Route (' + escapeHtml(truck.doc_runner_dispatched) + ')</div>';
            } else if (truck.doc_runner_received) {
                departReadyBadge = '<div style="font-size:11px;font-weight:700;color:#0284c7;background:#f0f9ff;border:1.5px solid #bae6fd;border-radius:4px;padding:2px 6px;margin-top:3px;">✅ Docs Received (' + escapeHtml(truck.doc_runner_received) + ')</div>';
            } else {
                departReadyBadge = '<div style="font-size:11px;font-weight:700;color:#059669;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:4px;padding:2px 6px;margin-top:3px;">🚛 Ready to Depart</div>';
            }
        }

        return `
            <tr class="${rowClass}">
                <td><strong>${escapeHtml(truck.queue)}</strong></td>
                <td>${doorText}</td>
                <td>${dateBadge}</td>
                <td>${plateHtml}</td>
                <td>${escapeHtml(truck.driver_name)}</td>
                <td>${escapeHtml(truck.company || '—')}</td>
                <td>${escapeHtml(truck.load_type)}</td>
                <td>${escapeHtml(truck.destination)}</td>
                <td>
                    <div>${escapeHtml(truck.arrival_time)}</div>
                    ${truck.departed_time ? `<div style="font-size: 10.5px; font-weight: 700; color: #166534; background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 4px; padding: 1px 5px; margin-top: 3px; display: inline-block;">🏁 Departed: ${escapeHtml(truck.departed_time)}</div>` : ''}
                    ${elapsedBadge}
                    ${departReadyBadge}
                </td>
                <td>${priorityHtml}</td>
                <td><span class="badge badge-${truck.status.toLowerCase()}">${escapeHtml(truck.status)}${truck.status === 'Called' && Number(truck.call_count) > 1 ? ` (${truck.call_count}x)` : ''}</span></td>
                <td>${recorderHtml}</td>
                <td><div style="display: flex; gap: 6px; flex-wrap: wrap;">${actionButtons}</div></td>
            </tr>
        `;
    }).join('');

    if (hasCriticalOverdue) {
        checkAndTriggerAlarmSound();
    }
    if (hasDepartReady) {
        checkAndTriggerDepartAlarm();
    }
    updateHeaderNotifBadge();
}

// Call Next Truck (Auto door assignment)
async function callNextTruck() {
    try {
        const res = await fetch('/api/trucks/call-next', { method: 'POST' });
        const data = await res.json();

        if (!data.success) {
            alert(data.error || 'Failed to call next truck.');
            return;
        }

        alert(`CALLING TRUCK:\nQueue: ${data.truck.queue}\nPlate: ${data.truck.truck_number}\nAssigned Door: DOOR ${data.truck.loading_door}\nDriver: ${data.truck.driver_name}`);
        loadTodayData();
    } catch (err) {
        alert('Network error: ' + err.message);
    }
}

// Recall / Re-page Truck (Increments call count & announces 3x on TV board)
async function recallTruck(id) {
    try {
        const res = await fetch(`/api/trucks/${id}/recall`, { method: 'POST' });
        const data = await res.json();

        if (!data.success) {
            alert(data.error || 'Failed to recall truck.');
            return;
        }

        const callNum = data.truck.call_count || 1;
        alert(`RECALLING TRUCK (${callNum}x):\nQueue: ${data.truck.queue}\nPlate: ${data.truck.truck_number}\nDoor: DOOR ${data.truck.loading_door || 'BAY'}\nDriver: ${data.truck.driver_name}`);
        loadTodayData();
    } catch (err) {
        alert('Network error: ' + err.message);
    }
}

// Manual Door Selection Modal
function openDoorModal(truckId) {
    selectedTruckForModal = getTruckFromCache(truckId);
    if (!selectedTruckForModal) return;

    document.getElementById('modalTruckInfo').innerHTML = `
        <strong>Queue:</strong> ${escapeHtml(selectedTruckForModal.queue)}<br>
        <strong>Plate:</strong> ${escapeHtml(selectedTruckForModal.truck_number)}<br>
        <strong>Driver:</strong> ${escapeHtml(selectedTruckForModal.driver_name)}<br>
        <strong>Load:</strong> ${escapeHtml(selectedTruckForModal.load_type)}
    `;

    const optionsContainer = document.getElementById('doorOptions');
    let buttonsHtml = '';

    for (let door = 1; door <= 8; door++) {
        const isOccupied = !!activeDoors[door];
        if (isOccupied) {
            buttonsHtml += `
                <button type="button" class="btn btn-outline" disabled style="opacity: 0.5; background: #f1f5f9; cursor: not-allowed;">
                    Door ${door}<br><small>(In Use)</small>
                </button>
            `;
        } else {
            buttonsHtml += `
                <button type="button" class="btn btn-primary" onclick="confirmCallWithDoor(${door})">
                    Door ${door}<br><small>Vacant</small>
                </button>
            `;
        }
    }

    optionsContainer.innerHTML = buttonsHtml;
    document.getElementById('doorModal').classList.add('show');
}

function closeDoorModal() {
    document.getElementById('doorModal').classList.remove('show');
    selectedTruckForModal = null;
}

async function confirmCallWithDoor(door) {
    if (!selectedTruckForModal) return;
    try {
        const res = await fetch(`/api/trucks/${selectedTruckForModal.id}/call`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ door })
        });
        const data = await res.json();
        if (!data.success) {
            alert(data.error || 'Failed to assign door.');
            return;
        }
        closeDoorModal();
        loadTodayData();
    } catch (err) {
        alert('Network error: ' + err.message);
    }
}

// State for action modals
let pendingStartLoadingTruckId = null;
let pendingDepartTruckId = null;
let pendingCancelTruck = null;

// Start Loading Modal Confirmation
function startLoading(id) {
    const truck = getTruckFromCache(id);
    if (!truck) return;

    // Strict validation: Require Warehouse Recorder before starting loading
    if (!truck.warehouse_recorder || !truck.warehouse_recorder.trim()) {
        alert(`⚠️ Warehouse Recorder Required!\n\nPlease assign a Warehouse Recorder first for ${truck.truck_number} (${truck.queue}) before starting loading.`);
        openRecorderModal(id);
        return;
    }

    pendingStartLoadingTruckId = id;

    const details = document.getElementById('startLoadingTruckDetails');
    if (details) {
        details.innerHTML = `
            <div><strong>Queue:</strong> ${escapeHtml(truck.queue)}</div>
            <div><strong>Plate:</strong> ${escapeHtml(truck.truck_number)}</div>
            <div><strong>Driver:</strong> ${escapeHtml(truck.driver_name)}</div>
            <div><strong>Door:</strong> DOOR ${escapeHtml(truck.loading_door || 'N/A')}</div>
            <div><strong>Warehouse Recorder:</strong> <span style="color:#2563eb;font-weight:700;">👷 ${escapeHtml(truck.warehouse_recorder)}</span></div>
            <div><strong>Load:</strong> ${escapeHtml(truck.load_type || '—')}</div>
        `;
    }
    document.getElementById('startLoadingModal').classList.add('show');
}

function closeStartLoadingModal() {
    pendingStartLoadingTruckId = null;
    const modal = document.getElementById('startLoadingModal');
    if (modal) modal.classList.remove('show');
}

async function executeStartLoading() {
    if (!pendingStartLoadingTruckId) return;
    const id = pendingStartLoadingTruckId;
    closeStartLoadingModal();

    try {
        const res = await fetch(`/api/trucks/${id}/start-loading`, { method: 'POST' });
        const data = await res.json();
        if (!data.success) alert(data.error);
        loadTodayData();
    } catch (err) {
        alert('Network error: ' + err.message);
    }
}

// Complete Loading
async function completeLoading(id) {
    try {
        const res = await fetch(`/api/trucks/${id}/complete`, { method: 'POST' });
        const data = await res.json();
        if (!data.success) alert(data.error);
        loadTodayData();
    } catch (err) {
        alert('Network error: ' + err.message);
    }
}

// Depart Plant Caution Modal
function departTruck(id) {
    const truck = getTruckFromCache(id);
    if (!truck) return;

    const user = currentUser || getAuthUser();
    if (user && user.role === 'dispatcher' && !truck.doc_runner_received) {
        if (!truck.doc_transfer_to_warehouse) {
            alert('Locked: You cannot depart this truck until the SAP team completes "Transfer to Warehouse".');
            return;
        } else {
            alert('Locked: You cannot depart this truck until the Warehouse team confirms "Documents Received" from the runner.\n\nPlease coordinate with Warehouse 1 or Warehouse 2.');
            return;
        }
    }

    pendingDepartTruckId = id;
    const isAdminUser = !!(user && user.role === 'admin');
    const isAdminOverride = !!(isAdminUser && !truck.doc_runner_received);
    const overrideBox = document.getElementById('departOverrideReasonBox');
    const overrideHeader = document.getElementById('departOverrideReasonHeader');
    const chk1 = document.getElementById('departOverrideChk1');
    const chk2 = document.getElementById('departOverrideChk2');
    const noteEl = document.getElementById('departOverrideNote');
    const confirmBtn = document.getElementById('btnConfirmDepart');

    if (chk1) chk1.checked = false;
    if (chk2) chk2.checked = false;
    if (noteEl) noteEl.value = '';
    if (overrideBox) {
        overrideBox.style.display = isAdminUser ? 'block' : 'none';
        overrideBox.dataset.active = isAdminUser ? '1' : '0';
        overrideBox.dataset.required = '0';
    }
    if (overrideHeader) {
        overrideHeader.textContent = isAdminOverride
            ? '⚠️ Admin Override Reason / Remarks (Optional — Logged to Reports):'
            : '📝 Admin Depart Remarks / Options (Optional — Logged to Reports):';
    }
    if (confirmBtn) {
        confirmBtn.disabled = false;
    }

    const details = document.getElementById('departTruckDetails');
    if (details) {
        details.innerHTML = `
            <div><strong>Queue:</strong> ${escapeHtml(truck.queue)}</div>
            <div><strong>Plate:</strong> ${escapeHtml(truck.truck_number)}</div>
            <div><strong>Driver:</strong> ${escapeHtml(truck.driver_name)}</div>
            <div><strong>Company:</strong> ${escapeHtml(truck.company || '—')}</div>
            <div><strong>Destination:</strong> ${escapeHtml(truck.destination || '—')}</div>
        `;
    }
    document.getElementById('departModal').classList.add('show');
}

function updateDepartOverrideBtnState() {
    const confirmBtn = document.getElementById('btnConfirmDepart');
    if (confirmBtn) confirmBtn.disabled = false;
}

function closeDepartModal() {
    pendingDepartTruckId = null;
    const modal = document.getElementById('departModal');
    if (modal) modal.classList.remove('show');
}

async function executeDepartTruck() {
    if (!pendingDepartTruckId) return;
    const id = pendingDepartTruckId;
    const overrideBox = document.getElementById('departOverrideReasonBox');
    let overrideReason = '';
    if (overrideBox && overrideBox.dataset.active === '1') {
        const parts = [];
        const chk1 = document.getElementById('departOverrideChk1');
        const chk2 = document.getElementById('departOverrideChk2');
        const note = (document.getElementById('departOverrideNote')?.value || '').trim();
        if (chk1 && chk1.checked) parts.push('Warehouse runner did not log receipt in system');
        if (chk2 && chk2.checked) parts.push('Dispatcher / Warehouse did not use the system');
        if (note) parts.push(note);
        overrideReason = parts.join(' | ');
    }
    closeDepartModal();

    try {
        const fetchOpts = overrideReason
            ? {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ override_reason: overrideReason })
            }
            : { method: 'POST' };
        const data = await safeApiJsonFetch(`/api/trucks/${id}/depart`, fetchOpts);
        if (!data.success) alert(data.error || 'Unable to depart truck.');
        loadTodayData();
    } catch (err) {
        alert(err.message || 'Network error. Please try again.');
    }
}

// Two-Step Cancellation Modal Flow
function cancelTruck(id) {
    const truck = getTruckFromCache(id);
    if (!truck) return;
    pendingCancelTruck = truck;

    // Reset to Step 1
    document.getElementById('cancelStep1Container').style.display = 'block';
    document.getElementById('cancelStep2Container').style.display = 'none';

    // Show: “Q023 – CCP-4778 – Clarado Baer”
    const truckInfoString = `${escapeHtml(truck.queue)} – ${escapeHtml(truck.truck_number)} – ${escapeHtml(truck.driver_name)}`;
    document.getElementById('cancelTruckDetails').textContent = truckInfoString;

    const reasonInput = document.getElementById('cancelReasonInput');
    if (reasonInput) reasonInput.value = '';
    onCancelReasonChange();

    document.getElementById('cancelModal').classList.add('show');
}

function closeCancelModal() {
    pendingCancelTruck = null;
    const modal = document.getElementById('cancelModal');
    if (modal) modal.classList.remove('show');
}

function proceedToCancelStep2() {
    if (!pendingCancelTruck) return;
    document.getElementById('cancelStep1Container').style.display = 'none';
    document.getElementById('cancelStep2Container').style.display = 'block';

    const truck = pendingCancelTruck;
    document.getElementById('cancelStep2TruckSummary').innerHTML = `
        Cancelling truck: <strong>${escapeHtml(truck.queue)}</strong> (${escapeHtml(truck.truck_number)} – ${escapeHtml(truck.driver_name)})
    `;

    const input = document.getElementById('cancelReasonInput');
    if (input) {
        input.focus();
    }
    onCancelReasonChange();
}

function backToCancelStep1() {
    document.getElementById('cancelStep2Container').style.display = 'none';
    document.getElementById('cancelStep1Container').style.display = 'block';
}

function onCancelReasonChange() {
    const input = document.getElementById('cancelReasonInput');
    const btn = document.getElementById('btnConfirmCancel');
    const msg = document.getElementById('cancelReasonValidationMsg');
    if (!input || !btn) return;

    const val = input.value.trim();
    const isValid = val.length >= 3;

    if (isValid) {
        btn.disabled = false;
        btn.style.opacity = '1';
        btn.style.cursor = 'pointer';
        if (msg) {
            msg.textContent = '✓ Ready to confirm cancellation.';
            msg.style.color = '#16a34a';
        }
    } else {
        btn.disabled = true;
        btn.style.opacity = '0.5';
        btn.style.cursor = 'not-allowed';
        if (msg) {
            msg.textContent = `At least 3 characters required (currently ${val.length}/3).`;
            msg.style.color = '#64748b';
        }
    }
}

async function executeConfirmCancel() {
    if (!pendingCancelTruck) return;
    const input = document.getElementById('cancelReasonInput');
    const reason = (input ? input.value : '').trim();
    if (reason.length < 3) return;

    const id = pendingCancelTruck.id;
    closeCancelModal();

    try {
        const res = await fetch(`/api/trucks/${id}/cancel`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason })
        });
        const data = await res.json();
        if (!data.success) alert(data.error);
        loadTodayData();
    } catch (err) {
        alert('Network error: ' + err.message);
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

// Initial Load
loadTodayData();

// =============================================================
// SAP OTC DOCUMENTATION FLOW
// Visible only to sapanalyst role in Dispatcher Station
// =============================================================

const SAP_ANALYSTS = [
    'Louell Santos', 'Marlo Romasanta', 'Aron Detiquiz', 'Julius San Jose',
    'Grant Gener', 'Gerwin Cristobal', 'Erick Gulinao', 'Roi Santos'
];

// Admin Force Depart (override all checks)
function forceDepartTruck(id) {
    if (!confirm('ADMIN OVERRIDE: Force depart this truck regardless of document status?')) return;
    const reason = prompt('Enter audit reason for force departure (optional):');
    fetch('/api/trucks/' + encodeURIComponent(id) + '/force-depart', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + getAuthToken()
        },
        body: JSON.stringify({ reason: reason || '' })
    })
    .then(res => res.json())
    .then(data => {
        if (data.success) {
            loadTodayData();
        } else {
            alert('Force depart failed: ' + (data.error || 'Unknown error'));
        }
    })
    .catch(err => alert('Network error: ' + err.message));
}

// Build Sample A progressive single-button SAP workflow widget (strict 9-step sequence, compact original column width)
function buildSapProgressiveWidget(truck, isAdmin) {
    const doneChips = [];
    let completedCount = 0;
    let nextBtn = '';

    // Handle trucks that already started/finished SAP before the new Manual DR / D.O. / Products fields were added
    const alreadyTransferred = !!truck.doc_transfer_to_warehouse;
    const alreadyEnded = !!truck.sap_doc_end || alreadyTransferred;
    const alreadyStarted = !!truck.sap_doc_start || alreadyEnded;

    if (truck.doc_transfer_to_sap || alreadyStarted) {
        completedCount++;
        doneChips.push(`<span title="Transferred to SAP at ${escapeHtml(truck.doc_transfer_to_sap || 'Done')}" style="font-size:10px;padding:1px 5px;border-radius:4px;background:#f1f5f9;border:1px solid #cbd5e1;color:#475569;font-weight:700;">✓ SAP</span>`);
    } else if (!nextBtn) {
        nextBtn = `<button class="btn btn-primary sap-btn" style="width:100%;font-weight:800;" onclick="openSapTransferToSapModal(${truck.id})" title="Step 1 of 9: Transfer documents to SAP OTC">📄 Transfer to SAP &rarr;</button>`;
    }

    if (truck.doc_received_from_warehouse || alreadyStarted) {
        completedCount++;
        doneChips.push(`<span title="Received from Warehouse at ${escapeHtml(truck.doc_received_from_warehouse || 'Done')}" style="font-size:10px;padding:1px 5px;border-radius:4px;background:#f1f5f9;border:1px solid #cbd5e1;color:#475569;font-weight:700;">✓ Recv</span>`);
    } else if (!nextBtn) {
        nextBtn = `<button class="btn btn-primary sap-btn" style="width:100%;background:#0284c7;border-color:#0369a1;font-weight:800;" onclick="openSapReceivedModal(${truck.id})" title="Step 2 of 9: Verify physical receipt of documents from warehouse">📦 Document Received &rarr;</button>`;
    }

    if (truck.sap_analyst) {
        completedCount++;
        const firstName = escapeHtml(String(truck.sap_analyst).split(' ')[0]);
        doneChips.push(isAdmin
            ? `<button type="button" onclick="openSapAnalystModal(${truck.id})" title="Admin Edit SAP Analyst: ${escapeHtml(truck.sap_analyst)}" style="font-size:10px;padding:1px 5px;border-radius:4px;background:#e0f2fe;border:1px solid #7dd3fc;color:#0369a1;font-weight:800;cursor:pointer;">✓ ${firstName} ✎</button>`
            : `<span title="Assigned Analyst: ${escapeHtml(truck.sap_analyst)}" style="font-size:10px;padding:1px 5px;border-radius:4px;background:#e0f2fe;border:1px solid #bae6fd;color:#0369a1;font-weight:700;">✓ ${firstName}</span>`);
    } else if (!alreadyStarted && !nextBtn) {
        nextBtn = `<button class="btn btn-primary sap-btn" style="width:100%;background:#0369a1;border-color:#075985;font-weight:800;" onclick="openSapAnalystModal(${truck.id})" title="Step 3 of 9: Assign SAP OTC Analyst">👤 Set Analyst &rarr;</button>`;
    } else if (alreadyStarted) {
        completedCount++;
    }

    if (truck.sap_manual_dr_recorder) {
        completedCount++;
        const drShort = escapeHtml(String(truck.sap_manual_dr_recorder).split(' ')[0]);
        doneChips.push(isAdmin
            ? `<button type="button" onclick="openSapManualDrRecorderModal(${truck.id})" title="Admin Edit Recorder (Manual DR): ${escapeHtml(truck.sap_manual_dr_recorder)}" style="font-size:10px;padding:1px 5px;border-radius:4px;background:#f5f3ff;border:1px solid #c4b5fd;color:#6d28d9;font-weight:800;cursor:pointer;">✓ DR:${drShort} ✎</button>`
            : `<span title="Recorder (Manual DR): ${escapeHtml(truck.sap_manual_dr_recorder)}" style="font-size:10px;padding:1px 5px;border-radius:4px;background:#f5f3ff;border:1px solid #ddd6fe;color:#6d28d9;font-weight:700;">✓ DR:${drShort}</span>`);
    } else if (!alreadyStarted && !nextBtn) {
        nextBtn = `<button class="btn sap-btn" style="width:100%;background:#6d28d9;border:1.5px solid #5b21b6;color:#fff;font-weight:800;" onclick="openSapManualDrRecorderModal(${truck.id})" title="Step 4 of 9: Confirm Recorder name from physical / manual DR">📝 Manual DR Recorder &rarr;</button>`;
    } else if (alreadyStarted) {
        completedCount++;
    }

    if (truck.sap_do_count) {
        completedCount++;
        doneChips.push(isAdmin
            ? `<button type="button" onclick="openSapDoCountModal(${truck.id})" title="Admin Edit D.O. Count" style="font-size:10px;padding:1px 5px;border-radius:4px;background:#ecfeff;border:1px solid #67e8f9;color:#0e7490;font-weight:800;cursor:pointer;">✓ ${truck.sap_do_count} D.O. ✎</button>`
            : `<span title="Delivery Orders: ${truck.sap_do_count}" style="font-size:10px;padding:1px 5px;border-radius:4px;background:#ecfeff;border:1px solid #a5f3fc;color:#0e7490;font-weight:700;">✓ ${truck.sap_do_count} D.O.</span>`);
    } else if (!alreadyStarted && !nextBtn) {
        nextBtn = `<button class="btn sap-btn" style="width:100%;background:#0e7490;border:1.5px solid #155e75;color:#fff;font-weight:800;" onclick="openSapDoCountModal(${truck.id})" title="Step 5 of 9: Select Number of D.O. (1-15)">📄 D.O. Count &rarr;</button>`;
    } else if (alreadyStarted) {
        completedCount++;
    }

    if (truck.sap_product_count) {
        completedCount++;
        doneChips.push(isAdmin
            ? `<button type="button" onclick="openSapProductCountModal(${truck.id})" title="Admin Edit Products Count" style="font-size:10px;padding:1px 5px;border-radius:4px;background:#fff7ed;border:1px solid #fdba74;color:#c2410c;font-weight:800;cursor:pointer;">✓ ${truck.sap_product_count} Products ✎</button>`
            : `<span title="Products Loaded: ${truck.sap_product_count}" style="font-size:10px;padding:1px 5px;border-radius:4px;background:#fff7ed;border:1px solid #fed7aa;color:#c2410c;font-weight:700;">✓ ${truck.sap_product_count} Products</span>`);
    } else if (!alreadyStarted && !nextBtn) {
        nextBtn = `<button class="btn sap-btn" style="width:100%;background:#ea580c;border:1.5px solid #c2410c;color:#fff;font-weight:800;" onclick="openSapProductCountModal(${truck.id})" title="Step 6 of 9: Select Number of Products (1-15)">📦 Products &rarr;</button>`;
    } else if (alreadyStarted) {
        completedCount++;
    }

    if (alreadyStarted) {
        completedCount++;
        doneChips.push(`<span title="Started at ${escapeHtml(truck.sap_doc_start || 'Done')}" style="font-size:10px;padding:1px 5px;border-radius:4px;background:#fef3c7;border:1px solid #fcd34d;color:#92400e;font-weight:700;">✓ Started</span>`);
    } else if (!nextBtn) {
        nextBtn = `<button class="btn btn-warning sap-btn" style="width:100%;background:#d97706;border-color:#b45309;color:#fff;font-weight:800;" onclick="openSapDocStartModal(${truck.id})" title="Step 7 of 9: Record documentation start time">▶ Document Start &rarr;</button>`;
    }

    if (alreadyEnded) {
        completedCount++;
        doneChips.push(`<span title="Ended at ${escapeHtml(truck.sap_doc_end || 'Done')}" style="font-size:10px;padding:1px 5px;border-radius:4px;background:#dcfce7;border:1px solid #86efac;color:#166534;font-weight:700;">✓ Ended</span>`);
    } else if (!nextBtn) {
        nextBtn = `<button class="btn btn-success sap-btn" style="width:100%;font-weight:800;" onclick="openSapDocEndModal(${truck.id})" title="Step 8 of 9: Record documentation completion time">✅ Document End &rarr;</button>`;
    }

    if (alreadyTransferred) {
        completedCount++;
    } else if (!nextBtn) {
        nextBtn = `<button class="btn btn-primary sap-btn" style="width:100%;background:#1e40af;border-color:#1e3a8a;font-weight:800;" onclick="openSapTransferWarehouseModal(${truck.id})" title="Step 9 of 9: Transfer processed documents back to Warehouse">🏭 Transfer to WH &rarr;</button>`;
    }

    const pct = Math.round((completedCount / 9) * 100);
    const barColor = completedCount === 9 ? '#16a34a' : '#1d4ed8';
    const actionHtml = nextBtn || `<span class="sap-done-badge" style="width:100%;text-align:center;box-sizing:border-box;" title="SAP docs ready at ${escapeHtml(truck.doc_transfer_to_warehouse)} — Awaiting runner pickup">📋 Docs Ready ✓</span>`;
    const recentChips = doneChips.slice(-3).join('');

    return `
        <div style="display:flex;flex-direction:column;gap:5px;min-width:165px;max-width:215px;width:100%;">
            <div style="display:flex;align-items:center;gap:6px;">
                <div style="flex:1;height:5px;background:#e2e8f0;border-radius:999px;overflow:hidden;">
                    <div style="width:${pct}%;height:100%;background:${barColor};border-radius:999px;transition:width 0.2s ease;"></div>
                </div>
                <span style="font-size:10px;font-weight:800;color:#475569;font-variant-numeric:tabular-nums;white-space:nowrap;">${completedCount}/9</span>
            </div>
            <div>${actionHtml}</div>
            ${recentChips ? `<div style="display:flex;flex-wrap:wrap;gap:3px;">${recentChips}</div>` : ''}
        </div>
    `;
}

// Build SAP action buttons for active trucks (sapanalyst role) — Sample A progressive single-button flow
function buildSapActionButtons(truck) {
    return buildSapProgressiveWidget(truck, isCurrentUserAdmin());
}

// Admin combined view: Sample A progressive SAP widget + Warehouse Runner + Depart Plant
function buildAdminCompletedButtons(truck) {
    const sapWidget = buildSapProgressiveWidget(truck, true);
    const extraSteps = [];

    // Warehouse Runner Status & Tracking (Admin & Dispatcher exclusive)
    if (truck.doc_transfer_to_warehouse) {
        if (!truck.doc_runner_dispatched) {
            extraSteps.push(`<button class="btn btn-runner-dispatch" onclick="dispatchRunner(${truck.id})" title="Dispatch runner from warehouse to collect papers">🏃 Dispatch Runner</button>`);
        } else if (!truck.doc_runner_received) {
            extraSteps.push(`<button class="btn btn-runner-receive" onclick="receiveRunnerDocs(${truck.id})" title="Confirm physical receipt of papers at warehouse">✅ Docs Received</button>`);
        } else {
            extraSteps.push(`<span class="sap-done-badge" style="background:#f0fdf4;color:#166534;border:1.5px solid #86efac;font-weight:800;">✅ Docs OK</span>`);
        }
    }

    // Dispatcher / Admin: Depart Plant
    if (truck.doc_runner_received) {
        extraSteps.push(`<button class="btn btn-depart-active" onclick="departTruck(${truck.id})" title="Documents physically received — Ready for Plant Departure">🚛 Depart Plant</button>`);
    } else if (truck.doc_transfer_to_warehouse) {
        extraSteps.push(`<button class="btn btn-depart-locked" onclick="departTruck(${truck.id})" style="border:1.5px dashed #f59e0b;color:#b45309;background:#fffbeb;cursor:pointer;" title="Admin Override: Documents pending physical receipt. Click to force depart if needed">⚠️ Depart Plant (Override)</button>`);
    } else {
        extraSteps.push(`<button class="btn btn-depart-locked" disabled title="Locked: Awaiting SAP document return">🔒 In SAP Process</button>`);
    }

    return `<div style="display:flex;flex-direction:column;gap:6px;min-width:165px;max-width:215px;">${sapWidget}<div class="sap-actions-wrap" style="min-width:0;">${extraSteps.join('')}</div></div>`;
}

// --- Shared helper: get truck from cache ---
// Uses top-level getTruckFromCache(id)

function truckLabel(truck) {
    return truck ? `${escapeHtml(truck.queue)} – ${escapeHtml(truck.truck_number)} – ${escapeHtml(truck.driver_name)}` : '';
}

// ---- SAP: Doc Received from Warehouse ----
let pendingSapReceivedId = null;
function openSapReceivedModal(id) {
    pendingSapReceivedId = id;
    const truck = getTruckFromCache(id);
    if (!truck) return;
    const infoEl = document.getElementById('sapReceivedTruckInfo');
    if (infoEl) {
        infoEl.innerHTML = `
            <div style="font-size: 15px; font-weight: 800; color: #1e40af;">${escapeHtml(truck.queue)} &bull; ${escapeHtml(truck.truck_number)}</div>
            <div style="font-size: 12.5px; font-weight: 600; color: #475569; margin-top: 4px;">Driver: ${escapeHtml(truck.driver_name)} &bull; Hauler: ${escapeHtml(truck.company || '—')}</div>
            <div style="font-size: 12px; color: #64748b; margin-top: 2px;">Load: ${escapeHtml(truck.load_type)} &rarr; ${escapeHtml(truck.destination)}</div>
        `;
    }
    const modal = document.getElementById('sapReceivedModal');
    if (modal) modal.classList.add('show');
}
function closeSapReceivedModal() {
    pendingSapReceivedId = null;
    document.getElementById('sapReceivedModal').classList.remove('show');
}
async function executeSapReceived() {
    if (!pendingSapReceivedId) return;
    const id = pendingSapReceivedId;
    closeSapReceivedModal();
    await callSapFlow(id, { doc_received_from_warehouse: getCurrentTimeString() });
}

// ---- SAP: Analyst Selector ----
let pendingSapAnalystId = null;
function openSapAnalystModal(id) {
    pendingSapAnalystId = id;
    const truck = getTruckFromCache(id);
    if (!truck) return;

    const infoEl = document.getElementById('sapAnalystTruckInfo');
    const titleEl = document.getElementById('sapAnalystModalTitle');
    const isAdmin = isCurrentUserAdmin();

    if (titleEl) {
        titleEl.textContent = (isAdmin && truck.sap_analyst)
            ? 'Admin: Edit / Reassign SAP Analyst'
            : 'Select SAP Analyst / OTC';
    }

    if (infoEl) {
        const currentAnalystBadge = truck.sap_analyst
            ? `<div style="margin-top:6px;font-size:12.5px;color:#0284c7;font-weight:700;">Currently Assigned: <strong>${escapeHtml(truck.sap_analyst)}</strong></div>`
            : '';
        infoEl.innerHTML = `
            <div>${escapeHtml(truck.queue)} &bull; ${escapeHtml(truck.truck_number)} <span style="font-size:12px;color:#475569;font-weight:600;">(${escapeHtml(truck.driver_name || 'Driver')})</span></div>
            ${currentAnalystBadge}
        `;
    }

    const btnContainer = document.getElementById('sapAnalystButtons');
    btnContainer.innerHTML = SAP_ANALYSTS.map(name => {
        const isSelected = truck.sap_analyst === name;
        const btnStyle = isSelected
            ? 'font-size:13px;padding:10px 8px;background:#1e40af;color:#fff;border:2px solid #1e3a8a;font-weight:800;border-radius:6px;cursor:pointer;'
            : 'font-size:13px;padding:10px 8px;border:1.5px solid #1e40af;color:#1e40af;background:#fff;border-radius:6px;cursor:pointer;';
        const checkIcon = isSelected ? ' ✓ (Current)' : '';
        return `<button class="btn sap-analyst-name-btn" style="${btnStyle}" onclick="executeSapAnalyst('${name.replace(/'/g, "\\'")}')">👤 ${name}${checkIcon}</button>`;
    }).join('');

    document.getElementById('sapAnalystModal').classList.add('show');
}

function closeSapAnalystModal() {
    pendingSapAnalystId = null;
    document.getElementById('sapAnalystModal').classList.remove('show');
}

async function executeSapAnalyst(analystName) {
    if (!pendingSapAnalystId) return;
    const id = pendingSapAnalystId;
    const truck = getTruckFromCache(id);
    const label = truck ? `${truck.queue} (${truck.truck_number})` : `Truck #${id}`;

    // Confirmation prompt before committing SAP analyst selection
    const isEdit = truck && truck.sap_analyst && truck.sap_analyst !== analystName;
    const confirmMessage = isEdit
        ? `Confirm SAP Analyst Reassignment:\n\nAre you sure you want to change the analyst from "${truck.sap_analyst}" to "${analystName}" for ${label}?\n\n(Click OK to confirm, Cancel to select another)`
        : `👤 Confirm SAP Analyst Assignment:\n\nAre you sure you want to assign "${analystName}" to process documents for ${label}?\n\n(Click OK to confirm, Cancel to select another)`;

    const confirmed = confirm(confirmMessage);
    if (!confirmed) {
        return; // Keeps the modal open so they can re-select without frustration
    }

    closeSapAnalystModal();
    await callSapFlow(id, { sap_analyst: analystName });
}

// ---- SAP: Recorder (Manual DR) with Confirmation ----
let pendingSapManualDrRecorderId = null;
function openSapManualDrRecorderModal(id) {
    pendingSapManualDrRecorderId = id;
    const truck = getTruckFromCache(id);
    if (!truck) return;

    const infoEl = document.getElementById('sapManualDrRecorderTruckInfo');
    if (infoEl) {
        const cur = truck.sap_manual_dr_recorder
            ? ` &bull; Current: <strong>${escapeHtml(truck.sap_manual_dr_recorder)}</strong>`
            : '';
        infoEl.innerHTML = `${escapeHtml(truck.queue)} &bull; ${escapeHtml(truck.truck_number)} (${escapeHtml(truck.sap_analyst || 'SAP')})${cur}`;
    }

    const input = document.getElementById('sapManualDrRecorderInput');
    if (input) {
        input.value = truck.sap_manual_dr_recorder || truck.warehouse_recorder || '';
    }

    const modal = document.getElementById('sapManualDrRecorderModal');
    if (modal) modal.classList.add('show');
    setTimeout(() => { if (input) input.focus(); }, 120);
}

function closeSapManualDrRecorderModal() {
    pendingSapManualDrRecorderId = null;
    const modal = document.getElementById('sapManualDrRecorderModal');
    if (modal) modal.classList.remove('show');
}

async function executeSapManualDrRecorder() {
    if (!pendingSapManualDrRecorderId) return;
    const id = pendingSapManualDrRecorderId;
    const input = document.getElementById('sapManualDrRecorderInput');
    const val = input ? input.value.trim() : '';
    if (!val) {
        alert('Please enter the Recorder name from the Manual DR.');
        if (input) input.focus();
        return;
    }

    const truck = getTruckFromCache(id);
    const needsDoNext = !(truck && truck.sap_do_count);

    closeSapManualDrRecorderModal();
    const ok = await callSapFlow(id, { sap_manual_dr_recorder: val });
    if (ok && needsDoNext) {
        openSapDoCountModal(id);
    }
}

// ---- SAP: D.O. Count Selector (1-15 — instant save, auto-opens Products) ----
let pendingSapDoCountId = null;
function openSapDoCountModal(id) {
    pendingSapDoCountId = id;
    const truck = getTruckFromCache(id);
    if (!truck) return;

    const infoEl = document.getElementById('sapDoCountTruckInfo');
    if (infoEl) {
        const cur = truck.sap_do_count ? ` &bull; Current: <strong>${truck.sap_do_count} D.O.</strong>` : '';
        infoEl.innerHTML = `${escapeHtml(truck.queue)} &bull; ${escapeHtml(truck.truck_number)} (${escapeHtml(truck.sap_analyst || 'SAP')})${cur}`;
    }

    const btnContainer = document.getElementById('sapDoCountButtons');
    const nums = Array.from({ length: 15 }, (_, i) => i + 1);
    btnContainer.innerHTML = nums.map(n => {
        const isSelected = Number(truck.sap_do_count) === n;
        const style = isSelected
            ? 'font-size:15px;font-weight:800;padding:11px 4px;background:#0369a1;color:#fff;border:2px solid #075985;border-radius:8px;cursor:pointer;'
            : 'font-size:15px;font-weight:800;padding:11px 4px;background:#f0f9ff;color:#0369a1;border:2px solid #0369a1;border-radius:8px;cursor:pointer;';
        return `<button type="button" class="btn" style="${style}" onclick="executeSapDoCount(${n})">${n}</button>`;
    }).join('');

    document.getElementById('sapDoCountModal').classList.add('show');
}

function closeSapDoCountModal() {
    pendingSapDoCountId = null;
    document.getElementById('sapDoCountModal').classList.remove('show');
}

async function executeSapDoCount(count) {
    if (!pendingSapDoCountId) return;
    const id = pendingSapDoCountId;
    const truck = getTruckFromCache(id);
    const needsProductNext = !(truck && truck.sap_product_count);

    closeSapDoCountModal();
    const ok = await callSapFlow(id, { sap_do_count: count });
    if (ok && needsProductNext) {
        openSapProductCountModal(id);
    }
}

// ---- SAP: Product Count Selector (1-15 — instant save, auto-opens Initiate SAP OTC Documentation) ----
let pendingSapProductCountId = null;
function openSapProductCountModal(id) {
    pendingSapProductCountId = id;
    const truck = getTruckFromCache(id);
    if (!truck) return;

    const infoEl = document.getElementById('sapProductCountTruckInfo');
    if (infoEl) {
        const cur = truck.sap_product_count ? ` &bull; Current: <strong>${truck.sap_product_count} Product(s)</strong>` : '';
        infoEl.innerHTML = `${escapeHtml(truck.queue)} &bull; ${escapeHtml(truck.truck_number)} (${escapeHtml(truck.sap_analyst || 'SAP')})${cur}`;
    }

    const savedDoBanner = document.getElementById('sapProductSavedDoBanner');
    if (savedDoBanner) {
        if (truck.sap_do_count) {
            savedDoBanner.style.display = 'flex';
            savedDoBanner.innerHTML = `<span>✓ D.O. Count Saved: ${escapeHtml(truck.sap_do_count)} D.O.</span><span style="font-size:11px;color:#c2410c;">Now select Products ↓</span>`;
        } else {
            savedDoBanner.style.display = 'none';
        }
    }

    const btnContainer = document.getElementById('sapProductCountButtons');
    const nums = Array.from({ length: 15 }, (_, i) => i + 1);
    btnContainer.innerHTML = nums.map(n => {
        const isSelected = Number(truck.sap_product_count) === n;
        const style = isSelected
            ? 'font-size:15px;font-weight:800;padding:11px 4px;background:#ea580c;color:#fff;border:2px solid #c2410c;border-radius:8px;cursor:pointer;'
            : 'font-size:15px;font-weight:800;padding:11px 4px;background:#fff7ed;color:#c2410c;border:2px solid #ea580c;border-radius:8px;cursor:pointer;';
        return `<button type="button" class="btn" style="${style}" onclick="executeSapProductCount(${n})">${n}</button>`;
    }).join('');

    document.getElementById('sapProductCountModal').classList.add('show');
}

function closeSapProductCountModal() {
    pendingSapProductCountId = null;
    document.getElementById('sapProductCountModal').classList.remove('show');
}

async function executeSapProductCount(count) {
    if (!pendingSapProductCountId) return;
    const id = pendingSapProductCountId;
    const truck = getTruckFromCache(id);
    const needsDocStartNext = !(truck && truck.sap_doc_start);

    closeSapProductCountModal();
    const ok = await callSapFlow(id, { sap_product_count: count });
    if (ok && needsDocStartNext) {
        openSapDocStartModal(id);
    }
}

// ---- SAP: Doc Start ----
let pendingSapDocStartId = null;
function openSapDocStartModal(id) {
    const truck = getTruckFromCache(id);
    if (!truck) return;
    if (!truck.sap_analyst || !truck.sap_manual_dr_recorder || !truck.sap_do_count || !truck.sap_product_count) {
        alert('Please complete Transfer to SAP, Document Received, SAP Analyst, Manual DR Recorder, D.O. Count, and Products first before clicking Document Start.');
        return;
    }
    pendingSapDocStartId = id;
    const infoEl = document.getElementById('sapDocStartTruckInfo');
    if (infoEl) {
        infoEl.innerHTML = `
            <div style="font-size: 15px; font-weight: 800; color: #92400e;">${escapeHtml(truck.queue)} &bull; ${escapeHtml(truck.truck_number)}</div>
            <div style="font-size: 12.5px; font-weight: 600; color: #78350f; margin-top: 4px;">Driver: ${escapeHtml(truck.driver_name)} &bull; Hauler: ${escapeHtml(truck.company || '—')}</div>
            <div style="font-size: 12px; color: #a16207; margin-top: 2px;">Load: ${escapeHtml(truck.load_type)} &rarr; ${escapeHtml(truck.destination)}</div>
            <div style="font-size: 11.5px; font-weight: 700; color: #78350f; margin-top: 5px; padding-top: 5px; border-top: 1px dashed #fcd34d;">DR Recorder: ${escapeHtml(truck.sap_manual_dr_recorder)} &bull; ${escapeHtml(truck.sap_do_count)} D.O. &bull; ${escapeHtml(truck.sap_product_count)} Products</div>
        `;
    }
    const modal = document.getElementById('sapDocStartModal');
    if (modal) modal.classList.add('show');
}
function closeSapDocStartModal() {
    pendingSapDocStartId = null;
    document.getElementById('sapDocStartModal').classList.remove('show');
}
async function executeSapDocStart() {
    if (!pendingSapDocStartId) return;
    const id = pendingSapDocStartId;
    closeSapDocStartModal();
    const ok = await callSapFlow(id, { sap_doc_start: getCurrentTimeString() });
    if (ok) {
        localSapDocStartMs[id] = Date.now();
        delete lastSapDocEndAlarmState[id];
    }
}

// ---- SAP: Doc End ----
let pendingSapDocEndId = null;
function openSapDocEndModal(id) {
    pendingSapDocEndId = id;
    const truck = getTruckFromCache(id);
    if (!truck) return;
    const infoEl = document.getElementById('sapDocEndTruckInfo');
    if (infoEl) {
        infoEl.innerHTML = `
            <div style="font-size: 15px; font-weight: 800; color: #166534;">${escapeHtml(truck.queue)} &bull; ${escapeHtml(truck.truck_number)}</div>
            <div style="font-size: 12.5px; font-weight: 600; color: #14532d; margin-top: 4px;">Driver: ${escapeHtml(truck.driver_name)} &bull; Hauler: ${escapeHtml(truck.company || '—')}</div>
            <div style="font-size: 12px; color: #15803d; margin-top: 2px;">Load: ${escapeHtml(truck.load_type)} &rarr; ${escapeHtml(truck.destination)}</div>
        `;
    }
    const step2El = document.getElementById('sapDocEndStep2Info');
    if (step2El) {
        step2El.textContent = truckLabel(truck);
    }
    const noDispChk = document.getElementById('sapRemarkNoDispatcherChk');
    if (noDispChk) noDispChk.checked = false;
    document.getElementById('sapRemarksInput').value = '';
    document.getElementById('sapRemarksConfirmBtn').disabled = true;
    document.getElementById('sapDocEndStep1').style.display = '';
    document.getElementById('sapDocEndStep2').style.display = 'none';
    const modal = document.getElementById('sapDocEndModal');
    if (modal) modal.classList.add('show');
}
function closeSapDocEndModal() {
    pendingSapDocEndId = null;
    document.getElementById('sapDocEndModal').classList.remove('show');
}
function sapDocEndAddRemarks() {
    document.getElementById('sapDocEndStep1').style.display = 'none';
    document.getElementById('sapDocEndStep2').style.display = '';
}
function sapDocEndBackToStep1() {
    document.getElementById('sapDocEndStep1').style.display = '';
    document.getElementById('sapDocEndStep2').style.display = 'none';
}
function checkSapRemarksInput() {
    const chk = document.getElementById('sapRemarkNoDispatcherChk');
    const isChecked = !!(chk && chk.checked);
    const val = document.getElementById('sapRemarksInput').value.trim();
    document.getElementById('sapRemarksConfirmBtn').disabled = !(isChecked || val.length >= 3);
}
async function sapDocEndSkipRemarks() {
    if (!pendingSapDocEndId) return;
    const id = pendingSapDocEndId;
    closeSapDocEndModal();
    await callSapFlow(id, { sap_doc_end: getCurrentTimeString() });
}
async function executeSapDocEnd(withRemarks) {
    if (!pendingSapDocEndId) return;
    const id = pendingSapDocEndId;
    let remarks = '';
    if (withRemarks) {
        const chk = document.getElementById('sapRemarkNoDispatcherChk');
        const parts = [];
        if (chk && chk.checked) parts.push('Warehouse recorder did not use the system');
        const typed = document.getElementById('sapRemarksInput').value.trim();
        if (typed) parts.push(typed);
        remarks = parts.join(' | ');
    }
    closeSapDocEndModal();
    const payload = { sap_doc_end: getCurrentTimeString() };
    if (remarks) payload.remarks = remarks;
    await callSapFlow(id, payload);
}

// ---- SAP: Doc Transfer TO SAP (Dispatcher / Admin action) ----
let pendingSapTransferToSapId = null;
function openSapTransferToSapModal(id) {
    pendingSapTransferToSapId = id;
    const truck = getTruckFromCache(id);
    if (!truck) return;
    const infoEl = document.getElementById('sapTransferToSapTruckInfo');
    if (infoEl) {
        infoEl.innerHTML = `
            <div style="font-size: 15px; font-weight: 800; color: #1e40af;">${escapeHtml(truck.queue)} &bull; ${escapeHtml(truck.truck_number)}</div>
            <div style="font-size: 12.5px; font-weight: 600; color: #475569; margin-top: 4px;">Driver: ${escapeHtml(truck.driver_name)} &bull; Hauler: ${escapeHtml(truck.company || '—')}</div>
            <div style="font-size: 12px; color: #64748b; margin-top: 2px;">Load: ${escapeHtml(truck.load_type)} &rarr; ${escapeHtml(truck.destination)}</div>
        `;
    }
    const modal = document.getElementById('sapTransferToSapModal');
    if (modal) modal.classList.add('show');
}
function closeSapTransferToSapModal() {
    pendingSapTransferToSapId = null;
    document.getElementById('sapTransferToSapModal').classList.remove('show');
}
async function executeSapTransferToSap() {
    if (!pendingSapTransferToSapId) return;
    const id = pendingSapTransferToSapId;
    closeSapTransferToSapModal();
    await callSapFlow(id, { doc_transfer_to_sap: getCurrentTimeString() });
}

// ---- SAP: Transfer to Warehouse ----
let pendingSapTransferWarehouseId = null;
function openSapTransferWarehouseModal(id) {
    const truck = getTruckFromCache(id);
    if (!truck) return;
    if (!truck.sap_doc_end) {
        alert('Please complete Document End first before transferring documents to Warehouse.');
        return;
    }
    pendingSapTransferWarehouseId = id;
    const infoEl = document.getElementById('sapTransferWarehouseTruckInfo');
    if (infoEl) {
        infoEl.innerHTML = `
            <div style="font-size: 15px; font-weight: 800; color: #1e40af;">${escapeHtml(truck.queue)} &bull; ${escapeHtml(truck.truck_number)}</div>
            <div style="font-size: 12.5px; font-weight: 600; color: #475569; margin-top: 4px;">Driver: ${escapeHtml(truck.driver_name)} &bull; Hauler: ${escapeHtml(truck.company || '—')}</div>
            <div style="font-size: 12px; color: #64748b; margin-top: 2px;">Load: ${escapeHtml(truck.load_type)} &rarr; ${escapeHtml(truck.destination)}</div>
        `;
    }
    const modal = document.getElementById('sapTransferWarehouseModal');
    if (modal) modal.classList.add('show');
}
function closeSapTransferWarehouseModal() {
    pendingSapTransferWarehouseId = null;
    document.getElementById('sapTransferWarehouseModal').classList.remove('show');
}
async function executeSapTransferWarehouse() {
    if (!pendingSapTransferWarehouseId) return;
    const id = pendingSapTransferWarehouseId;
    closeSapTransferWarehouseModal();
    await callSapFlow(id, { doc_transfer_to_warehouse: getCurrentTimeString() });
}

// ---- Core API caller for SAP flow ----
async function safeApiJsonFetch(url, options, retries = 1) {
    for (let attempt = 0; attempt <= retries; attempt++) {
        const res = await fetch(url, options);
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (ct.includes('application/json')) {
            return await res.json();
        }
        if (attempt < retries && (res.status === 502 || res.status === 503 || res.status === 504 || res.status === 0)) {
            await new Promise(r => setTimeout(r, 2500));
            continue;
        }
        throw new Error('Server is briefly restarting (system update in progress). Please wait 5 seconds and tap again.');
    }
}

async function callSapFlow(id, fields) {
    try {
        const token = (typeof getAuthToken === 'function') ? getAuthToken() : (localStorage.getItem('mhc_auth_token') || sessionStorage.getItem('mhc_auth_token'));
        const data = await safeApiJsonFetch(`/api/trucks/${id}/sap-flow`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
            body: JSON.stringify(fields)
        });
        if (!data.success) {
            alert('SAP update error: ' + (data.error || 'Unknown error'));
            return false;
        }
        const cached = getTruckFromCache(id);
        if (cached) Object.assign(cached, fields);
        loadTodayData();
        return true;
    } catch (err) {
        alert(err.message || 'Network error. Please try again.');
        return false;
    }
}

// ---- Helper: current PHT time string ----
function getCurrentTimeString() {
    return new Intl.DateTimeFormat('en-PH', {
        timeZone: 'Asia/Manila',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
        hour12: true
    }).format(new Date());
}

// =============================================================
// WAREHOUSE RECORDER MODAL & ASSIGNMENT
// =============================================================
let pendingRecorderTruckId = null;

function openRecorderModal(id) {
    const truck = getTruckFromCache(id);
    if (!truck) return;

    // SAP Analyst cannot assign or edit Warehouse Recorder
    if (currentUser && currentUser.role === 'sapanalyst') {
        alert('Access Restricted: SAP Analysts are not authorized to assign or edit the Warehouse Recorder.\n\nPlease contact the Dispatcher or Admin.');
        return;
    }

    if (['Completed', 'Departed', 'Cancelled'].includes(truck.status)) {
        alert(`Cannot edit Warehouse Recorder: Truck ${truck.truck_number} (${truck.queue}) is already ${truck.status}.`);
        return;
    }

    pendingRecorderTruckId = id;

    const summaryEl = document.getElementById('modalRecorderTruckInfo');
    if (summaryEl) {
        summaryEl.innerHTML = `
            <div><strong>Queue:</strong> ${escapeHtml(truck.queue)} &bull; <strong>Plate:</strong> ${escapeHtml(truck.truck_number)}</div>
            <div><strong>Driver:</strong> ${escapeHtml(truck.driver_name)}</div>
        `;
    }

    const input = document.getElementById('recorderNameInput');
    if (input) {
        input.value = truck.warehouse_recorder || '';
    }

    const modal = document.getElementById('recorderModal');
    if (modal) {
        modal.classList.add('show');
    }
    setTimeout(() => { if (input) input.focus(); }, 150);
}

function closeRecorderModal() {
    pendingRecorderTruckId = null;
    const modal = document.getElementById('recorderModal');
    if (modal) {
        modal.classList.remove('show');
    }
}

async function executeSaveRecorder() {
    if (!pendingRecorderTruckId) return;
    const input = document.getElementById('recorderNameInput');
    const val = input ? input.value.trim() : '';

    if (!val) {
        alert('Please enter the name of the Warehouse Recorder.');
        return;
    }

    const id = pendingRecorderTruckId;
    closeRecorderModal();

    try {
        const token = (typeof getAuthToken === 'function') ? getAuthToken() : (localStorage.getItem('mhc_auth_token') || sessionStorage.getItem('mhc_auth_token'));
        const res = await fetch(`/api/trucks/${id}/warehouse-recorder`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({ warehouse_recorder: val })
        });
        const data = await res.json();
        if (!data.success) {
            alert('Error updating Warehouse Recorder: ' + data.error);
        }
        loadTodayData();
    } catch (err) {
        alert('Network error: ' + err.message);
    }
}

// Enter key shortcut in recorder input
document.addEventListener('DOMContentLoaded', () => {
    const recInput = document.getElementById('recorderNameInput');
    if (recInput) {
        recInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                executeSaveRecorder();
            }
        });
    }
});


// =============================================================
// QUEUE SEQUENCE RESET (SAPPHIRE ENTERPRISE BUTTON & MODAL)
// =============================================================

function getCurrentStaffUser() {
    return window.currentUser || getAuthUser();
}

// Main handler for "Reset Queue Sequence" button
async function openResetQueueModal() {
    const user = getCurrentStaffUser();
    const role = user ? user.role : null;

    if (role === 'admin') {
        // Admin is authorized to execute reset
        await openAdminResetQueueModal();
    } else {
        // Non-admin (Dispatcher 1, Dispatcher 2, Warehouse, etc.) sees restriction dialog
        openRestrictedResetQueueModal(user);
    }
}

async function openAdminResetQueueModal() {
    try {
        const token = getAuthToken();
        const res = await fetch('/api/queue/status', {
            headers: { 'Authorization': 'Bearer ' + token }
        });
        const data = await res.json();
        const curEl = document.getElementById('modalCurrentSeq');
        if (curEl) {
            curEl.textContent = data.current_queue || 'Q000';
        }
    } catch (e) {
        console.warn('Queue status query failed:', e);
    }

    const modal = document.getElementById('resetQueueModal');
    if (modal) modal.classList.add('show');
}

function closeResetQueueModal() {
    const modal = document.getElementById('resetQueueModal');
    if (modal) modal.classList.remove('show');
}

function openRestrictedResetQueueModal(user) {
    const roleLabel = document.getElementById('lblCurrentStaffRole');
    if (roleLabel) {
        if (user) {
            roleLabel.textContent = (user.name || user.username) + ' (' + (user.role || '').toUpperCase() + ')';
        } else {
            roleLabel.textContent = 'Dispatcher';
        }
    }

    const notice = document.getElementById('requestSuccessNotice');
    if (notice) notice.style.display = 'none';

    const btn = document.getElementById('btnRequestAdminReset');
    if (btn) {
        btn.disabled = false;
        btn.textContent = '🔔 Notify Admin to Reset';
    }

    const modal = document.getElementById('resetQueueRestrictedModal');
    if (modal) modal.classList.add('show');
}

function closeResetQueueRestrictedModal() {
    const modal = document.getElementById('resetQueueRestrictedModal');
    if (modal) modal.classList.remove('show');
}

// Non-admin action: Send request to Admin
async function executeRequestResetQueue() {
    const btn = document.getElementById('btnRequestAdminReset');
    if (btn) {
        btn.disabled = true;
        btn.textContent = 'Transmitting...';
    }

    try {
        const token = getAuthToken();
        const res = await fetch('/api/queue/request-reset', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + token
            }
        });
        const data = await res.json();
        if (data.success) {
            const notice = document.getElementById('requestSuccessNotice');
            if (notice) notice.style.display = 'block';
            if (btn) btn.textContent = '✓ Admin Alerted!';
        } else {
            alert('Failed to send request: ' + (data.error || 'Unknown error'));
            if (btn) {
                btn.disabled = false;
                btn.textContent = '🔔 Notify Admin to Reset';
            }
        }
    } catch (err) {
        alert('Network error: ' + err.message);
        if (btn) {
            btn.disabled = false;
            btn.textContent = '🔔 Notify Admin to Reset';
        }
    }
}

// Admin execution: Perform Reset
async function executeResetQueue() {
    closeResetQueueModal();
    try {
        const token = getAuthToken();
        const res = await fetch('/api/queue/reset', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + token
            }
        });
        const data = await res.json();
        if (data.success) {
            alert('✓ Queue Sequence Reset to Q001 Successfully!\n\nThe next registered truck will be assigned Q001.\nAll historical logs and reports remain safe.');
            loadTodayData();
        } else {
            alert('Failed to reset queue: ' + (data.error || 'Unknown error'));
        }
    } catch (err) {
        alert('Network error: ' + err.message);
    }
}

// Floating Toast helpers for Admin
function showAdminResetToast(data) {
    const banner = document.getElementById('adminToastBanner');
    const msg = document.getElementById('adminToastMessage');
    if (!banner || !msg) return;

    const requester = escapeHtml(data.requesterName || data.requesterUsername || 'Dispatcher');
    const time = escapeHtml(data.requestedAtDisplay || 'just now');

    msg.innerHTML = 'Dispatcher <strong>' + requester + '</strong> requested a manual queue sequence reset to <strong>Q001</strong> at ' + time + '.';
    banner.style.display = 'block';

    playNotificationBeep();
}

function dismissAdminToast() {
    const banner = document.getElementById('adminToastBanner');
    if (banner) banner.style.display = 'none';
}

function openAdminModalFromToast() {
    dismissAdminToast();
    openAdminResetQueueModal();
}

// Floating Toast helpers for Dispatcher (Ready to Depart)
let departToastDismissTimer = null;

function showDepartReadyToast(truck) {
    const banner = document.getElementById('dispatcherDepartToastBanner');
    const msg = document.getElementById('dispatcherDepartToastMessage');
    const actionBtn = document.getElementById('dispatcherDepartToastActionBtn');
    if (!banner || !msg) return;

    msg.innerHTML = `
        <strong>${escapeHtml(truck.queue)} — ${escapeHtml(truck.truck_number)}</strong> (${escapeHtml(truck.driver_name || 'Driver')})<br>
        SAP OTC completed Document Transfer to Warehouse at <strong>${escapeHtml(truck.doc_transfer_to_warehouse || '')}</strong>.<br>
        <span style="color:#86efac;font-size:12px;font-weight:700;">The "Depart Plant" button is now unlocked!</span>
    `;

    if (actionBtn) {
        actionBtn.onclick = () => {
            dismissDepartToast();
            departTruck(truck.id);
        };
    }

    banner.style.display = 'block';

    if (departToastDismissTimer) clearTimeout(departToastDismissTimer);
    departToastDismissTimer = setTimeout(() => {
        dismissDepartToast();
    }, 20000);
}

function dismissDepartToast() {
    const banner = document.getElementById('dispatcherDepartToastBanner');
    if (banner) banner.style.display = 'none';
}

// ── Floating Toast helpers for Dispatcher (1-Hour Overdue Departure Reminder) ──
let overdueDepartToastTimer = null;
const lastOverdueDepartReminder = {};

function isDispatcherScreen() {
    const user = window.currentUser || getAuthUser();
    if (!user) {
        try {
            const raw = localStorage.getItem('mhc_auth_user') || sessionStorage.getItem('mhc_auth_user');
            if (raw) return checkUser(JSON.parse(raw));
        } catch(e) {}
        return false;
    }
    return checkUser(user);

    function checkUser(u) {
        if (!u) return false;
        const role = String(u.role || '').toLowerCase().trim();
        const uname = String(u.username || '').toLowerCase().trim();
        return role === 'dispatcher' || 
               role.includes('dispatcher') || 
               uname.includes('dispatcher') ||
               role === 'admin' ||
               uname === 'admin' ||
               role === 'warehouse' ||
               role.includes('warehouse') ||
               uname.includes('warehouse');
    }
}

function show1HourOverdueDepartToast(truck) {
    if (!truck) return;

    const banner = document.getElementById('dispatcherOverdueDepartBanner');
    const msg = document.getElementById('dispatcherOverdueDepartMessage');
    const actionBtn = document.getElementById('dispatcherOverdueDepartActionBtn');
    if (!banner || !msg) return;

    // Calculate how long it has been overdue
    const completedAt = truck.completed_timestamp 
        ? new Date(truck.completed_timestamp).getTime() 
        : (truck.arrival_timestamp ? new Date(truck.arrival_timestamp).getTime() : Date.now());
    const diffMinutes = Math.max(0, Math.floor((Date.now() - completedAt) / 60000));
    const hours = Math.floor(diffMinutes / 60);
    const mins = diffMinutes % 60;
    const timeElapsedText = hours > 0 
        ? `${hours} hr and ${mins} min`
        : `${diffMinutes} min`;

    const doorText = truck.loading_door ? `Door ${truck.loading_door}` : 'Loading Dock';

    msg.innerHTML = `
        <div style="font-size: 15px; font-weight: 800; color: #fbbf24; margin-bottom: 4px;">
            ${escapeHtml(truck.queue)} — ${escapeHtml(truck.truck_number)} <span style="font-size: 12px; font-weight: 600; color: #cbd5e1;">(${doorText} • ${escapeHtml(truck.driver_name || 'Driver')})</span>
        </div>
        <div style="color: #fef08a; font-weight: 700; margin-bottom: 5px;">
            ⚠️ Over 1 hour has passed since loading was completed (${timeElapsedText} elapsed)!
        </div>
        <div style="color: #e2e8f0; font-size: 13px; line-height: 1.45;">
            This truck has not yet departed from the Dispatcher Station. If documents are complete and the truck has left the plant, 
            <strong>please click "Depart Plant Now" immediately</strong> to update the records and free the queue.
        </div>
    `;

    if (actionBtn) {
        actionBtn.onclick = () => {
            dismissOverdueDepartToast();
            departTruck(truck.id);
        };
    }

    banner.style.display = 'block';
    playDepartReadyAlarm();

    if (overdueDepartToastTimer) clearTimeout(overdueDepartToastTimer);
    overdueDepartToastTimer = setTimeout(() => {
        dismissOverdueDepartToast();
    }, 45000);
}

function dismissOverdueDepartToast() {
    const banner = document.getElementById('dispatcherOverdueDepartBanner');
    if (banner) banner.style.display = 'none';
}

function check1HourOverdueDepartures() {
    if (!isDispatcherScreen()) return;

    const now = Date.now();
    const ONE_HOUR_MS = 60 * 60 * 1000; // 60 minutes

    const overdueTrucks = (todayTrucks || []).filter(t => {
        if (t.status === 'Departed' || t.status === 'Cancelled' || !!t.departed_time) return false;
        if (t.status !== 'Completed') return false;

        let completedMs = 0;
        if (t.completed_timestamp) {
            completedMs = new Date(t.completed_timestamp).getTime();
        } else if (t.completed_time) {
            completedMs = t.arrival_timestamp ? new Date(t.arrival_timestamp).getTime() : 0;
        }

        if (!completedMs || isNaN(completedMs)) return false;

        return (now - completedMs) >= ONE_HOUR_MS;
    });

    if (overdueTrucks.length === 0) return;

    overdueTrucks.sort((a, b) => {
        const tA = new Date(a.completed_timestamp || a.arrival_timestamp).getTime();
        const tB = new Date(b.completed_timestamp || b.arrival_timestamp).getTime();
        return tA - tB;
    });

    for (const truck of overdueTrucks) {
        const lastReminded = lastOverdueDepartReminder[truck.id] || 0;
        const REMINDER_COOLDOWN = 15 * 60 * 1000; // 15 minutes repeat cooldown
        if (now - lastReminded >= REMINDER_COOLDOWN) {
            lastOverdueDepartReminder[truck.id] = now;
            show1HourOverdueDepartToast(truck);
            break;
        }
    }
}

// ── Warehouse Runner 2-Step Workflow & Notifications ────────
async function dispatchRunner(id) {
    const user = window.currentUser || getAuthUser();
    if (!user || !['dispatcher', 'admin', 'warehouse'].includes(user.role)) {
        alert('Access Restricted: Only Warehouse 1 & 2, Lead Dispatcher, and Plant Admin are authorized to dispatch runners.');
        return;
    }
    const truck = getTruckFromCache(id);
    const label = truck ? `${truck.queue} (${truck.truck_number})` : `Truck #${id}`;
    if (!confirm(`🏃 Dispatch Runner Confirmation:\n\nAre you sure you want to log that a Runner has been dispatched to collect physical documents for ${label}?`)) {
        return;
    }
    const nowTime = getCurrentTimeString();
    await callSapFlow(id, { doc_runner_dispatched: nowTime });
}

async function receiveRunnerDocs(id) {
    const user = window.currentUser || getAuthUser();
    if (!user || !['dispatcher', 'admin', 'warehouse'].includes(user.role)) {
        alert('Access Restricted: Only Warehouse 1 & 2, Lead Dispatcher, and Plant Admin are authorized to confirm document receipt.');
        return;
    }
    const truck = getTruckFromCache(id);
    const label = truck ? `${truck.queue} (${truck.truck_number})` : `Truck #${id}`;
    if (!confirm(`✅ Documents Received Confirmation:\n\nDo you confirm that the physical documents for ${label} have been received at the Warehouse?\n\nThis will UNLOCK the "Depart Plant" action for the Dispatcher!`)) {
        return;
    }
    const nowTime = getCurrentTimeString();
    await callSapFlow(id, { doc_runner_received: nowTime });
}

// Floating Toast helpers for Warehouse Runner
let runnerToastDismissTimer = null;
const lastRunnerReminderTime = {};

function showWarehouseRunnerToast(truck, isReminder = false) {
    if (!truck) return;
    const banner = document.getElementById('warehouseRunnerToastBanner');
    const msg = document.getElementById('warehouseRunnerToastMessage');
    const title = document.getElementById('warehouseRunnerToastTitle');
    const icon = document.getElementById('warehouseRunnerToastIcon');
    const actionBtn = document.getElementById('warehouseRunnerToastActionBtn');
    if (!banner || !msg) return;

    const user = window.currentUser || getAuthUser();
    const canAction = user && ['dispatcher', 'admin', 'warehouse'].includes(user.role);

    if (isReminder) {
        if (icon) icon.textContent = '🔔';
        if (title) {
            title.textContent = '10-Min Reminder: SAP Documents Ready for Pickup!';
            title.style.color = '#fbbf24';
        }
        banner.style.border = '1.5px solid #f59e0b';
        banner.style.borderLeft = '6px solid #fbbf24';
        banner.style.boxShadow = '0 12px 36px rgba(0, 0, 0, 0.75), 0 0 25px rgba(245, 158, 11, 0.45)';

        msg.innerHTML = `
            <div style="font-size: 14.5px; font-weight: 800; color: #60a5fa; margin-bottom: 4px;">
                ${escapeHtml(truck.queue)} — ${escapeHtml(truck.truck_number)} <span style="font-size: 12px; font-weight: 600; color: #cbd5e1;">(${escapeHtml(truck.driver_name || 'Driver')})</span>
            </div>
            <div style="color: #fef08a; font-weight: 700; margin-bottom: 4px;">
                ⚠️ Documents have been waiting at the Admin office for over 10 minutes (${escapeHtml(truck.doc_transfer_to_warehouse || '')})!
            </div>
            <div style="color: #e2e8f0; font-size: 12.5px; line-height: 1.4;">
                No response or document receipt from warehouse yet. Please send the runner to Admin/SAP immediately to avoid delaying the truck departure.
            </div>
        `;
    } else {
        if (icon) icon.textContent = '📄';
        if (title) {
            title.textContent = 'SAP Documents Ready for Pickup!';
            title.style.color = '#4ade80';
        }
        banner.style.border = '1.5px solid #16a34a';
        banner.style.borderLeft = '6px solid #22c55e';
        banner.style.boxShadow = '0 12px 36px rgba(0, 0, 0, 0.65), 0 0 20px rgba(34, 197, 94, 0.35)';

        msg.innerHTML = `
            <div style="font-size: 14.5px; font-weight: 800; color: #60a5fa; margin-bottom: 4px;">
                ${escapeHtml(truck.queue)} — ${escapeHtml(truck.truck_number)} <span style="font-size: 12px; font-weight: 600; color: #cbd5e1;">(${escapeHtml(truck.driver_name || 'Driver')})</span>
            </div>
            <div style="color: #e2e8f0; font-size: 13px; line-height: 1.4;">
                SAP documents are ready at Admin (${escapeHtml(truck.doc_transfer_to_warehouse || '')}). Please send the runner to pick up the documents.
            </div>
        `;
    }

    if (actionBtn) {
        if (canAction) {
            actionBtn.style.display = 'inline-block';
            actionBtn.className = 'btn btn-runner-dispatch';
            actionBtn.innerHTML = '🏃 Dispatch Runner Now';
            actionBtn.onclick = () => {
                dismissRunnerToast();
                dispatchRunner(truck.id);
            };
        } else {
            actionBtn.style.display = 'none';
        }
    }

    banner.style.display = 'block';
    playSoftDocumentChime();

    if (runnerToastDismissTimer) clearTimeout(runnerToastDismissTimer);
    runnerToastDismissTimer = setTimeout(() => {
        dismissRunnerToast();
    }, 40000);
}

function dismissRunnerToast() {
    const banner = document.getElementById('warehouseRunnerToastBanner');
    if (banner) banner.style.display = 'none';
}

// 🔔 Soft Document Chime: 3-tone ascending chime (C5-E5-G5: 523Hz, 659Hz, 784Hz)
function playSoftDocumentChime() {
    if (typeof isAudioMuted === 'function' && isAudioMuted()) return;
    try {
        const AudioContext = window.AudioContext || window.webkitAudioContext;
        if (!AudioContext) return;
        const ctx = new AudioContext();
        const now = ctx.currentTime;
        const notes = [
            { freq: 523.25, t: 0.00 },
            { freq: 659.25, t: 0.16 },
            { freq: 783.99, t: 0.32 },
        ];
        notes.forEach(({ freq, t }) => {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.type = 'sine';
            osc.frequency.setValueAtTime(freq, now + t);
            gain.gain.setValueAtTime(0.24, now + t);
            gain.gain.exponentialRampToValueAtTime(0.001, now + t + 0.28);
            osc.start(now + t);
            osc.stop(now + t + 0.28);
        });
    } catch (e) {
        console.warn('Doc chime audio error:', e);
    }
}

// 🔔 Header Notification Bell Tray Handler
function updateHeaderNotifBadge() {
    const pendingPickups = (todayTrucks || []).filter(t =>
        t.status === 'Completed' && t.doc_transfer_to_warehouse && !t.doc_runner_received && !t.departed_time
    );

    const badge = document.getElementById('notifBadgeCounter');
    const list = document.getElementById('headerNotifList');
    if (!badge || !list) return;

    const user = window.currentUser || getAuthUser();
    const canAction = user && ['dispatcher', 'admin'].includes(user.role);

    if (pendingPickups.length > 0) {
        badge.textContent = pendingPickups.length;
        badge.style.display = 'inline-block';
        list.innerHTML = pendingPickups.map(t => {
            const runnerStatus = t.doc_runner_dispatched 
                ? `<span style="color:#f59e0b;font-weight:700;">🏃 Runner out at ${escapeHtml(t.doc_runner_dispatched)}</span>`
                : `<span style="color:#22c55e;font-weight:700;">📄 Docs Ready — Send Runner</span>`;

            let actionHtml = '';
            if (canAction) {
                actionHtml = !t.doc_runner_dispatched ? `
                    <button type="button" class="btn btn-runner-dispatch" style="font-size: 10px; padding: 4px 8px;" onclick="dispatchRunner(${t.id})">🏃 Dispatch</button>
                ` : `
                    <button type="button" class="btn btn-runner-receive" style="font-size: 10px; padding: 4px 8px;" onclick="receiveRunnerDocs(${t.id})">✅ Received</button>
                `;
            } else {
                actionHtml = `<span style="font-size: 10px; color: #94a3b8; font-weight: 600; padding: 3px 6px; background: rgba(255,255,255,0.06); border-radius: 4px;">👁️ View Only</span>`;
            }

            return `
                <div style="padding: 10px 14px; border-bottom: 1px solid #1e293b; background: #0f1c2e; margin-bottom: 4px; border-radius: 6px;">
                    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;">
                        <strong style="color: #60a5fa; font-size: 13px;">${escapeHtml(t.queue)} • ${escapeHtml(t.truck_number)}</strong>
                        <span style="font-size: 11px; color: #94a3b8;">${escapeHtml(t.loading_door ? 'Door ' + t.loading_door : 'Staging')}</span>
                    </div>
                    <div style="font-size: 11.5px; color: #cbd5e1; margin-bottom: 6px;">
                        Driver: <strong>${escapeHtml(t.driver_name)}</strong> &bull; SAP Release: <strong>${escapeHtml(t.doc_transfer_to_warehouse)}</strong>
                    </div>
                    <div style="display: flex; justify-content: space-between; align-items: center;">
                        <span style="font-size: 11px;">${runnerStatus}</span>
                        ${actionHtml}
                    </div>
                </div>
            `;
        }).join('');
    } else {
        badge.style.display = 'none';
        list.innerHTML = '<div style="padding: 16px; text-align: center; color: #64748b; font-size: 12px;">No pending document pickups</div>';
    }
}

function toggleHeaderNotifDropdown() {
    const dropdown = document.getElementById('headerNotifDropdown');
    if (!dropdown) return;
    const isHidden = dropdown.style.display === 'none' || dropdown.style.display === '';
    dropdown.style.display = isHidden ? 'block' : 'none';
}

function dismissAllNotifs() {
    const dropdown = document.getElementById('headerNotifDropdown');
    if (dropdown) dropdown.style.display = 'none';
    const badge = document.getElementById('notifBadgeCounter');
    if (badge) badge.style.display = 'none';
}

// Close dropdown when clicking outside
document.addEventListener('click', (e) => {
    const wrap = document.getElementById('headerNotifBellWrap');
    const dropdown = document.getElementById('headerNotifDropdown');
    if (wrap && dropdown && !wrap.contains(e.target)) {
        dropdown.style.display = 'none';
    }
});

// 🔔 Periodic 10-Minute Recurring Reminder: Checks pending unresponded runner pickups
function checkPendingRunnerReminders() {
    // Only Warehouse 1 & 2 screens receive the recurring 10-minute reminder pop-up (NOT admin, NOT sapanalyst)
    if (!isWarehouseScreen()) return;

    const now = Date.now();
    const pendingPickups = (todayTrucks || []).filter(t =>
        t.status === 'Completed' &&
        t.doc_transfer_to_warehouse &&
        !t.doc_runner_received &&
        !t.departed_time
    );

    // Update browser tab title with badge count
    if (pendingPickups.length > 0) {
        document.title = `(${pendingPickups.length}) 📄 DOCS READY - MHC Dispatch`;
    } else {
        document.title = 'May Harvest Corporation - Dispatch Queuing System';
    }

    if (pendingPickups.length === 0) return;

    // Check if 10 minutes have elapsed since the last notification for any pending truck
    const TEN_MINUTES_MS = 10 * 60 * 1000;
    for (const truck of pendingPickups) {
        const lastTime = lastRunnerReminderTime[truck.id];
        if (!lastTime) {
            // First time seeing this truck in this session: record time and alert
            lastRunnerReminderTime[truck.id] = now;
            showWarehouseRunnerToast(truck, false);
            break;
        } else if (now - lastTime >= TEN_MINUTES_MS) {
            // 10 minutes elapsed without response: Re-trigger high-priority reminder popup!
            lastRunnerReminderTime[truck.id] = now;
            showWarehouseRunnerToast(truck, true);
            break;
        }
    }
}

// Check every 15 seconds so reminders trigger with zero delay
setInterval(checkPendingRunnerReminders, 15 * 1000);
// =============================================================
// SAP OTC 1-HOUR & 2-HOUR (2ND ALARM) PENDING DOCUMENT END REMINDER
// 100% Client-Side in RAM — Zero Extra Bandwidth / Zero DB Queries
// =============================================================
const lastSapDocEndAlarmState = {}; // truckId -> { level: 1|2, shownAt: ms }
const localSapDocStartMs = {}; // truckId -> exact Date.now() when Document Start was clicked in this session

function parseSapTimeToTodayMs(timeStr, truck) {
    if (!timeStr) return null;
    const now = Date.now();
    if (truck && truck.id && localSapDocStartMs[truck.id]) {
        return localSapDocStartMs[truck.id];
    }

    const m = String(timeStr).trim().match(/(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/i);
    if (!m) return null;
    let hh = parseInt(m[1], 10);
    const mm = parseInt(m[2], 10);
    const ss = m[3] ? parseInt(m[3], 10) : 0;
    const ampm = m[4] ? m[4].toUpperCase() : null;
    if (ampm === 'PM' && hh < 12) hh += 12;
    if (ampm === 'AM' && hh === 12) hh = 0;

    // Anchor on CURRENT PHT calendar date (not truck.date, because evening-shift trucks registered
    // before midnight often start SAP documentation after 12:00 AM the next day!)
    const phtToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date(now));
    const hhStr = String(hh).padStart(2, '0');
    const mmStr = String(mm).padStart(2, '0');
    const ssStr = String(ss).padStart(2, '0');
    let ms = Date.parse(`${phtToday}T${hhStr}:${mmStr}:${ssStr}+08:00`);
    if (Number.isNaN(ms)) return null;

    // Handle midnight wrap (e.g. started 11:45 PM, checked at 12:50 AM next day)
    if (ms > now + 5 * 60 * 1000) {
        ms -= 24 * 60 * 60 * 1000;
    }

    // Document Start can never occur before the truck's arrival_timestamp
    const arrivalStr = truck && (truck.arrival_timestamp || truck.created_at);
    if (arrivalStr) {
        const arrivalMs = Date.parse(arrivalStr);
        if (!Number.isNaN(arrivalMs) && ms < arrivalMs - 5 * 60 * 1000) {
            const plusDay = ms + 24 * 60 * 60 * 1000;
            ms = (plusDay <= now + 5 * 60 * 1000) ? plusDay : arrivalMs;
        }
    }

    return ms;
}

function showOverdueSapDocEndToast(truck, diffMinutes, alarmLevel) {
    const banner = document.getElementById('sapOverdueDocEndBanner');
    const iconEl = document.getElementById('sapOverdueDocEndIcon');
    const titleEl = document.getElementById('sapOverdueDocEndTitle');
    const msg = document.getElementById('sapOverdueDocEndMessage');
    const actionBtn = document.getElementById('sapOverdueDocEndActionBtn');
    if (!banner || !msg) return;

    const isSecondAlarm = alarmLevel >= 2;
    const hours = Math.floor(diffMinutes / 60);
    const mins = diffMinutes % 60;
    const elapsedText = hours > 0 ? `${hours} hr and ${mins} min elapsed` : `${mins} min elapsed`;
    const analystLabel = truck.sap_analyst ? `SAP Analyst: ${escapeHtml(truck.sap_analyst)}` : 'SAP OTC';

    // Escalate styling for 2nd Alarm (>= 2 hours)
    if (isSecondAlarm) {
        banner.style.background = '#1f0b0e';
        banner.style.borderColor = '#ef4444';
        banner.style.borderLeftColor = '#f87171';
        banner.style.boxShadow = '0 16px 48px rgba(0, 0, 0, 0.9), 0 0 32px rgba(239, 68, 68, 0.55)';
        if (iconEl) iconEl.textContent = '🚨';
        if (titleEl) {
            titleEl.textContent = '2ND ALARM — 2+ HOURS PENDING DOCUMENT END';
            titleEl.style.color = '#f87171';
        }
    } else {
        banner.style.background = '#181208';
        banner.style.borderColor = '#f59e0b';
        banner.style.borderLeftColor = '#fbbf24';
        banner.style.boxShadow = '0 16px 48px rgba(0, 0, 0, 0.85), 0 0 28px rgba(245, 158, 11, 0.45)';
        if (iconEl) iconEl.textContent = '⏱️';
        if (titleEl) {
            titleEl.textContent = '1-HOUR DOCUMENT END REMINDER';
            titleEl.style.color = '#fbbf24';
        }
    }

    const accentColor = isSecondAlarm ? '#fca5a5' : '#fde68a';
    const headerColor = isSecondAlarm ? '#f87171' : '#fbbf24';
    const thresholdHeadline = isSecondAlarm
        ? `🚨 URGENT 2ND ALARM: Over 2 hours have passed since Document Start (${elapsedText})!`
        : `⚠️ Over 1 hour has passed since Document Start (${elapsedText})!`;

    msg.innerHTML = `
        <div style="margin-bottom: 6px;">
            <strong style="color: ${headerColor};">${escapeHtml(truck.queue)} &mdash; ${escapeHtml(truck.truck_number)}</strong>
            <span style="color: #cbd5e1; font-size: 12.5px;"> (${analystLabel})</span>
        </div>
        <div style="color: ${accentColor}; font-weight: 800; margin-bottom: 6px;">
            ${thresholdHeadline}
        </div>
        <div style="color: #cbd5e1; font-size: 12.5px;">
            This truck's SAP documentation is still open (Started: <strong>${escapeHtml(truck.sap_doc_start)}</strong>). If processing and printing are complete, <strong style="color: #ffffff;">please click "Document End Now" immediately</strong> so your Average Speed and SAP Stats stay accurate.
        </div>
    `;

    if (actionBtn) {
        actionBtn.onclick = () => {
            dismissOverdueSapDocEndToast();
            openSapDocEndModal(truck.id);
        };
    }

    banner.style.display = 'block';
    playNotificationBeep();
    if (isSecondAlarm) {
        setTimeout(() => { playNotificationBeep(); }, 450);
    }
}

function dismissOverdueSapDocEndToast() {
    const banner = document.getElementById('sapOverdueDocEndBanner');
    if (banner) banner.style.display = 'none';
}

function check1HourOverdueSapDocEnd() {
    const user = window.currentUser || (typeof getAuthUser === 'function' ? getAuthUser() : null);
    const role = String((user && user.role) || '').toLowerCase();
    const uname = String((user && user.username) || '').toLowerCase();
    if (role !== 'sapanalyst' && uname !== 'sapanalyst') return;
    if (document.hidden) return;

    const now = Date.now();
    const ONE_HOUR_MINS = 60;
    const TWO_HOURS_MINS = 120;
    const REMIND_COOLDOWN_MS = 5 * 60 * 1000; // Re-remind every 5 mins if still unended

    const overdue = [];
    (todayTrucks || []).forEach(t => {
        if (t.status === 'Departed' || t.status === 'Cancelled' || !!t.departed_time) return;
        if (!t.sap_doc_start || t.sap_doc_end) return;
        const startMs = parseSapTimeToTodayMs(t.sap_doc_start, t);
        if (!startMs) return;
        const diffMins = Math.floor((now - startMs) / 60000);
        if (diffMins >= ONE_HOUR_MINS) {
            const level = diffMins >= TWO_HOURS_MINS ? 2 : 1;
            overdue.push({ truck: t, diffMins, level });
        }
    });

    if (overdue.length === 0) {
        dismissOverdueSapDocEndToast();
        return;
    }

    overdue.sort((a, b) => (b.level - a.level) || (b.diffMins - a.diffMins));
    const top = overdue[0];
    const prev = lastSapDocEndAlarmState[top.truck.id] || { level: 0, shownAt: 0 };
    const banner = document.getElementById('sapOverdueDocEndBanner');
    const isVisible = banner && banner.style.display === 'block';
    const escalatedTo2nd = top.level > prev.level;

    if (escalatedTo2nd || (!isVisible && (now - prev.shownAt >= REMIND_COOLDOWN_MS))) {
        lastSapDocEndAlarmState[top.truck.id] = { level: top.level, shownAt: now };
        showOverdueSapDocEndToast(top.truck, top.diffMins, top.level);
    }
}

setInterval(check1HourOverdueDepartures, 15 * 1000);
setInterval(check1HourOverdueSapDocEnd, 15 * 1000);

// =============================================================
// ONE-TIME SYSTEM UPDATE NOTICE (Role-Aware, Auto-Pop via Socket + Load, 0 Bandwidth)
// =============================================================
const SYSTEM_UPDATE_NOTICE_KEY = 'mhc_system_update_notice_2026_12_31_v2';

function showSystemUpdateNoticeIfUnseen(versionOverride) {
    try {
        const user = window.currentUser || (typeof getAuthUser === 'function' ? getAuthUser() : null);
        const role = String((user && user.role) || '').toLowerCase().trim();
        const uname = String((user && user.username) || '').toLowerCase().trim();
        if (!role && !uname) return;

        const keyPrefix = versionOverride ? `mhc_system_update_notice_${versionOverride}` : SYSTEM_UPDATE_NOTICE_KEY;
        const storageKey = `${keyPrefix}_${uname || role}`;
        if (localStorage.getItem(storageKey) === '1') return;

        const modal = document.getElementById('systemUpdateNoticeModal');
        if (!modal) return;
        modal.dataset.activeNoticeKey = storageKey;

        // Hide "Direct Transfer to SAP & Manual DR Recorder" item for dispatcher1 / dispatcher2
        const directSapItem = document.getElementById('updateItemDirectSapTransfer');
        const isDispatcher = role === 'dispatcher' || uname === 'dispatcher1' || uname === 'dispatcher2';
        if (directSapItem) {
            directSapItem.style.display = isDispatcher ? 'none' : 'flex';
        }

        // Show "View SAP Stats" shortcut only for Admin & SAP Analyst
        const statsBtn = document.getElementById('btnUpdateNoticeSapStats');
        if (statsBtn) {
            const canViewStats = role === 'admin' || role === 'sapanalyst' || uname === 'sapanalyst';
            statsBtn.style.display = canViewStats ? 'inline-flex' : 'none';
        }

        modal.classList.add('show');
    } catch (e) {}
}

function dismissSystemUpdateNotice() {
    const modal = document.getElementById('systemUpdateNoticeModal');
    try {
        const user = window.currentUser || (typeof getAuthUser === 'function' ? getAuthUser() : null);
        const role = String((user && user.role) || '').toLowerCase().trim();
        const uname = String((user && user.username) || '').toLowerCase().trim();
        const storageKey = (modal && modal.dataset.activeNoticeKey) || `${SYSTEM_UPDATE_NOTICE_KEY}_${uname || role || 'staff'}`;
        localStorage.setItem(storageKey, '1');
    } catch (e) {}
    if (modal) modal.classList.remove('show');
}

if (typeof socket !== 'undefined' && socket) {
    socket.on('system_update_notice', (data) => {
        showSystemUpdateNoticeIfUnseen(data && data.version);
    });
}

setTimeout(() => showSystemUpdateNoticeIfUnseen(), 900);

function playNotificationBeep() {
    if (typeof isAudioMuted === 'function' && isAudioMuted()) return;
    try {
        const AudioContext = window.AudioContext || window.webkitAudioContext;
        if (!AudioContext) return;
        const ctx = new AudioContext();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.type = 'sine';
        osc.frequency.setValueAtTime(587.33, ctx.currentTime);
        osc.frequency.setValueAtTime(880, ctx.currentTime + 0.1);
        gain.gain.setValueAtTime(0.12, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
        osc.start(ctx.currentTime);
        osc.stop(ctx.currentTime + 0.35);
    } catch (e) {}
}

// Socket listener for real-time queue sequence reset & admin alerts
if (typeof socket !== 'undefined') {
    socket.on('queue_sequence_reset', () => {
        loadTodayData();
    });

    socket.on('queue_reset_requested', (data) => {
        const user = getCurrentStaffUser();
        if (user && user.role === 'admin') {
            showAdminResetToast(data);
        }
    });
}


// =============================================================
// ADMIN PRIORITY CATEGORY RECLASSIFICATION
// =============================================================

let selectedTruckForPriority = null;

function openEditPriorityModal(truckId) {
    selectedTruckForPriority = getTruckFromCache(truckId);
    if (!selectedTruckForPriority) return;

    const truckIdInput = document.getElementById('editPriorityTruckId');
    if (truckIdInput) truckIdInput.value = selectedTruckForPriority.id;

    const summaryEl = document.getElementById('priorityTruckSummary');
    if (summaryEl) {
        summaryEl.innerHTML = `
            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 8px;">
                <div><strong>Queue:</strong> ${escapeHtml(selectedTruckForPriority.queue || '—')}</div>
                <div><strong>Plate Number:</strong> ${escapeHtml(selectedTruckForPriority.truck_number || '—')}</div>
                <div><strong>Driver:</strong> ${escapeHtml(selectedTruckForPriority.driver_name || '—')}</div>
                <div><strong>Product Load:</strong> ${escapeHtml(selectedTruckForPriority.load_type || '—')}</div>
            </div>
            <div style="margin-top: 8px; padding-top: 8px; border-top: 1px dashed #cbd5e1;">
                <strong>Current Priority Category:</strong>
                <span class="badge badge-waiting" style="margin-left: 6px;">${escapeHtml(selectedTruckForPriority.priority || 'Standard')}</span>
            </div>
        `;
    }

    const selectEl = document.getElementById('editPrioritySelect');
    if (selectEl) {
        const curVal = selectedTruckForPriority.priority || 'Standard';
        selectEl.value = curVal;
        const exists = Array.from(selectEl.options).some(opt => opt.value === curVal);
        if (!exists && curVal) {
            const newOpt = document.createElement('option');
            newOpt.value = curVal;
            newOpt.textContent = curVal;
            selectEl.appendChild(newOpt);
            selectEl.value = curVal;
        }
    }

    const modal = document.getElementById('editPriorityModal');
    if (modal) modal.classList.add('show');
}

function closeEditPriorityModal() {
    const modal = document.getElementById('editPriorityModal');
    if (modal) modal.classList.remove('show');
    selectedTruckForPriority = null;
}

async function executeSavePriority() {
    const truckIdInput = document.getElementById('editPriorityTruckId');
    const truckId = truckIdInput ? truckIdInput.value : null;
    const selectEl = document.getElementById('editPrioritySelect');
    const newPriority = selectEl ? selectEl.value : '';

    if (!truckId || !newPriority) {
        alert('Please select a valid Priority Category.');
        return;
    }

    const btn = document.getElementById('btnSavePriority');
    if (btn) {
        btn.disabled = true;
        btn.textContent = 'Saving...';
    }

    try {
        const token = getAuthToken();
        const res = await fetch('/api/trucks/' + encodeURIComponent(truckId) + '/priority', {
            method: 'PATCH',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + token
            },
            body: JSON.stringify({ priority: newPriority })
        });

        const data = await res.json();
        if (data.success) {
            closeEditPriorityModal();
            loadTodayData();
        } else {
            alert('Failed to update priority: ' + (data.error || 'Unknown error'));
        }
    } catch (err) {
        alert('Network error: ' + err.message);
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.textContent = '✓ Confirm & Update Priority';
        }
    }
}

// =============================================================
// ADMIN: EDIT VEHICLE PLATE NUMBER
// =============================================================
let selectedTruckForPlate = null;

function openEditPlateModal(truckId) {
    selectedTruckForPlate = getTruckFromCache(truckId);
    if (!selectedTruckForPlate) return;

    const truckIdInput = document.getElementById('editPlateTruckId');
    if (truckIdInput) truckIdInput.value = selectedTruckForPlate.id;

    const summaryEl = document.getElementById('plateTruckSummary');
    if (summaryEl) {
        summaryEl.innerHTML = `
            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 8px;">
                <div><strong>Queue:</strong> ${escapeHtml(selectedTruckForPlate.queue || '—')}</div>
                <div><strong>Current Plate:</strong> <strong>${escapeHtml(selectedTruckForPlate.truck_number || '—')}</strong></div>
                <div><strong>Driver:</strong> ${escapeHtml(selectedTruckForPlate.driver_name || '—')}</div>
                <div><strong>Hauler:</strong> ${escapeHtml(selectedTruckForPlate.company || '—')}</div>
            </div>
        `;
    }

    const plateInput = document.getElementById('editPlateInput');
    if (plateInput) {
        plateInput.value = selectedTruckForPlate.truck_number || '';
        setTimeout(() => {
            plateInput.focus();
            plateInput.select();
        }, 50);
    }

    const modal = document.getElementById('editPlateModal');
    if (modal) modal.classList.add('show');
}

function closeEditPlateModal() {
    const modal = document.getElementById('editPlateModal');
    if (modal) modal.classList.remove('show');
    selectedTruckForPlate = null;
}

async function executeSavePlate() {
    const truckIdInput = document.getElementById('editPlateTruckId');
    const truckId = truckIdInput ? truckIdInput.value : null;
    const plateInput = document.getElementById('editPlateInput');
    const newPlate = plateInput ? plateInput.value.trim().toUpperCase() : '';

    if (!truckId || !newPlate) {
        alert('Please enter a valid Plate Number.');
        return;
    }

    const btn = document.getElementById('btnSavePlate');
    if (btn) {
        btn.disabled = true;
        btn.textContent = 'Saving...';
    }

    try {
        const token = getAuthToken();
        const res = await fetch('/api/trucks/' + encodeURIComponent(truckId) + '/plate', {
            method: 'PATCH',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + token
            },
            body: JSON.stringify({ truck_number: newPlate })
        });

        const data = await res.json();
        if (data.success) {
            closeEditPlateModal();
            loadTodayData();
        } else {
            alert('Failed to update plate number: ' + (data.error || 'Unknown error'));
        }
    } catch (err) {
        alert('Network error: ' + err.message);
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.textContent = 'Confirm & Update Plate';
        }
    }
}

// =============================================================
// HIGH-PITCH STACCATO SOUND ALARM (950Hz 8-PULSE) & QUICK DEPART
// =============================================================

function isCurrentUserAdmin() {
    const user = window.currentUser || getAuthUser();
    if (!user) return false;
    const role = String(user.role || '').toLowerCase().trim();
    const uname = String(user.username || '').toLowerCase().trim();
    return role === 'admin' || uname === 'admin';
}

function canToggleAlarm() {
    const user = window.currentUser || getAuthUser();
    if (!user) return false;
    const role = String(user.role || '').toLowerCase().trim();
    const uname = String(user.username || '').toLowerCase().trim();
    return role === 'admin' || uname === 'admin' || role === 'sapanalyst' || uname === 'sapanalyst';
}

function isAudioMuted() {
    const user = window.currentUser || getAuthUser();
    if (user) {
        const role = String(user.role || '').toLowerCase().trim();
        const uname = String(user.username || '').toLowerCase().trim();
        // Mandatory for dedicated dispatchers (unless admin)
        if ((role === 'dispatcher' || uname.includes('dispatcher')) && role !== 'admin' && uname !== 'admin') {
            return false;
        }
    }
    const val = localStorage.getItem('mhc_sound_alarm_muted');
    return val === 'true' || isAlarmMuted === true;
}

let isAlarmMuted = localStorage.getItem('mhc_sound_alarm_muted') === 'true';
let lastAlarmPlayTime = 0;

function updateAlarmToggleButton() {
    const icon = document.getElementById('soundAlarmIcon');
    const text = document.getElementById('soundAlarmText');
    const btn = document.getElementById('btnSoundAlarmToggle');
    if (!icon || !text || !btn) return;

    const canMute = canToggleAlarm();

    if (!canMute) {
        // Dispatcher 1 & Dispatcher 2: ALARM CANNOT BE TURNED OFF (MANDATORY)
        icon.textContent = '🔔';
        text.textContent = 'Alarm: Active (Mandatory)';
        btn.style.color = '#15803d';
        btn.style.borderColor = '#86efac';
        btn.style.background = '#f0fdf4';
        btn.style.cursor = 'default';
        btn.style.pointerEvents = 'none';
        btn.title = 'Overdue Alert Alarm is mandatory for dispatchers';
        return;
    }

    // Always re-sync isAlarmMuted from localStorage
    isAlarmMuted = localStorage.getItem('mhc_sound_alarm_muted') === 'true';

    // Admin & SAP Analyst: Can toggle mute
    btn.style.cursor = 'pointer';
    btn.style.pointerEvents = 'auto';
    btn.title = isCurrentUserAdmin()
        ? 'Admin: Click to Mute / Unmute Overdue Sound Alarm'
        : 'SAP Analyst: Click to Mute / Unmute Overdue Sound Alarm';

    if (isAlarmMuted) {
        icon.textContent = '🔇';
        text.textContent = 'Alarm: Muted';
        btn.style.color = '#ef4444';
        btn.style.borderColor = '#f87171';
        btn.style.background = '#fef2f2';
    } else {
        icon.textContent = '🔔';
        text.textContent = 'Alarm: ON';
        btn.style.color = '#15803d';
        btn.style.borderColor = '#86efac';
        btn.style.background = '#f0fdf4';
    }
}

function toggleSoundAlarm() {
    // Only Admin and SAP Analyst are authorized to mute/unmute the sound alarm
    if (!canToggleAlarm()) {
        return;
    }

    isAlarmMuted = !(localStorage.getItem('mhc_sound_alarm_muted') === 'true');
    localStorage.setItem('mhc_sound_alarm_muted', isAlarmMuted ? 'true' : 'false');
    updateAlarmToggleButton();
    if (!isAlarmMuted) {
        playStaccatoAlarm();
    }
}

// ⚡ Sound 2: High-Pitch Staccato Pulses (8 rapid beeps at 950Hz)
function playStaccatoAlarm() {
    if (isAudioMuted()) return;

    try {
        const AudioContext = window.AudioContext || window.webkitAudioContext;
        if (!AudioContext) return;
        const ctx = new AudioContext();
        const now = ctx.currentTime;
        const beepTimes = [0, 0.12, 0.24, 0.36, 0.6, 0.72, 0.84, 0.96];

        beepTimes.forEach(t => {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.connect(gain);
            gain.connect(ctx.destination);

            osc.type = 'square';
            osc.frequency.setValueAtTime(950, now + t);

            gain.gain.setValueAtTime(0.2, now + t);
            gain.gain.exponentialRampToValueAtTime(0.001, now + t + 0.08);

            osc.start(now + t);
            osc.stop(now + t + 0.08);
        });
    } catch (e) {
        console.warn('Alarm audio error:', e);
    }
}

function checkAndTriggerAlarmSound() {
    if (isAudioMuted()) return;
    const now = Date.now();
    // Sound alarm once every 3 minutes if critical overdue trucks are present
    if (!isAlarmMuted && (now - lastAlarmPlayTime > 3 * 60 * 1000)) {
        lastAlarmPlayTime = now;
        playStaccatoAlarm();
    }
}

// 🚛 Sound 3: Depart-Ready Alert — 3 descending double-beeps (600→450Hz, sine wave)
// Distinct from Sound 2 (950Hz square staccato). Signals: documents back, truck must depart.
let lastDepartAlarmPlayTime = 0;

function playDepartReadyAlarm() {
    if (isAudioMuted()) return;
    try {
        const AudioContext = window.AudioContext || window.webkitAudioContext;
        if (!AudioContext) return;
        const ctx = new AudioContext();
        const now = ctx.currentTime;
        // 3 pairs of descending tones: high (600Hz) + low (450Hz)
        const pattern = [
            { freq: 600, t: 0.00 }, { freq: 450, t: 0.14 },
            { freq: 600, t: 0.35 }, { freq: 450, t: 0.49 },
            { freq: 600, t: 0.70 }, { freq: 450, t: 0.84 },
        ];
        pattern.forEach(({ freq, t }) => {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.type = 'sine';
            osc.frequency.setValueAtTime(freq, now + t);
            gain.gain.setValueAtTime(0.28, now + t);
            gain.gain.exponentialRampToValueAtTime(0.001, now + t + 0.12);
            osc.start(now + t);
            osc.stop(now + t + 0.12);
        });
    } catch (e) {
        console.warn('Depart-ready alarm audio error:', e);
    }
}

function checkAndTriggerDepartAlarm() {
    if (isAudioMuted()) return;
    const now = Date.now();
    // Fire once every 3 minutes if depart-ready trucks exist
    if (now - lastDepartAlarmPlayTime > 3 * 60 * 1000) {
        lastDepartAlarmPlayTime = now;
        playDepartReadyAlarm();
    }
}

// Initial button state sync on page load
document.addEventListener('DOMContentLoaded', () => {
    updateAlarmToggleButton();
});

// Periodic alarm check every 60 seconds
setInterval(() => {
    const hasCritical = (todayTrucks || []).some(t => {
        if (t.status === 'Waiting' && (t.arrival_timestamp || t.created_at)) {
            const elapsed = (Date.now() - new Date(t.arrival_timestamp || t.created_at).getTime()) / (60 * 1000);
            return elapsed >= 60;
        }
        return false;
    });

    if (hasCritical) {
        checkAndTriggerAlarmSound();
    }

    // Check for depart-ready trucks (Completed + docs returned, not yet departed)
    const hasDepartReadyPeriodic = (todayTrucks || []).some(t =>
        t.status === 'Completed' && t.doc_transfer_to_warehouse && !t.departed_time
    );
    if (hasDepartReadyPeriodic) {
        checkAndTriggerDepartAlarm();
    }
}, 60000);

// Quick Depart Modal Handlers
let selectedTruckForQuickDepart = null;

function openQuickDepartModal(truckId) {
    selectedTruckForQuickDepart = getTruckFromCache(truckId);
    if (!selectedTruckForQuickDepart) return;

    const ts = selectedTruckForQuickDepart.arrival_timestamp || selectedTruckForQuickDepart.created_at;
    const elapsedMins = ts ? (Date.now() - new Date(ts).getTime()) / (60 * 1000) : 0;
    if (elapsedMins < 12 * 60) {
        alert('Quick Depart is strictly restricted to trucks that have been in the queue for more than 12 hours.');
        return;
    }

    const truckIdInput = document.getElementById('quickDepartTruckId');
    if (truckIdInput) truckIdInput.value = selectedTruckForQuickDepart.id;

    const reasonSelect = document.getElementById('quickDepartReason');
    if (reasonSelect) reasonSelect.selectedIndex = 0;

    const customReasonInput = document.getElementById('quickDepartCustomReason');
    if (customReasonInput) customReasonInput.value = '';

    const summaryEl = document.getElementById('quickDepartTruckSummary');
    if (summaryEl) {
        const ts = selectedTruckForQuickDepart.arrival_timestamp || selectedTruckForQuickDepart.created_at;
        const elapsedMins = ts ? Math.round((Date.now() - new Date(ts).getTime()) / (60 * 1000)) : 0;
        const elapsedStr = elapsedMins >= 60 ? (elapsedMins / 60).toFixed(1) + ' hours' : elapsedMins + ' mins';

        summaryEl.innerHTML = `
            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 8px;">
                <div><strong>Queue:</strong> <span style="color:#b91c1c; font-weight:800;">${escapeHtml(selectedTruckForQuickDepart.queue)}</span></div>
                <div><strong>Plate Number:</strong> <strong>${escapeHtml(selectedTruckForQuickDepart.truck_number)}</strong></div>
                <div><strong>Driver Name:</strong> ${escapeHtml(selectedTruckForQuickDepart.driver_name)}</div>
                <div><strong>Hauler / Co:</strong> ${escapeHtml(selectedTruckForQuickDepart.company || '—')}</div>
                <div><strong>Product Load:</strong> ${escapeHtml(selectedTruckForQuickDepart.load_type)}</div>
                <div><strong>Gate Arrival:</strong> ${escapeHtml(selectedTruckForQuickDepart.arrival_time)}</div>
            </div>
            <div style="margin-top: 8px; padding-top: 8px; border-top: 1px dashed #cbd5e1; font-weight:700; color:#b91c1c;">
                Elapsed Wait Duration: ~${elapsedStr} (Stale Physical Exit)
            </div>
        `;
    }

    const modal = document.getElementById('quickDepartModal');
    if (modal) modal.classList.add('show');
}

function closeQuickDepartModal() {
    const modal = document.getElementById('quickDepartModal');
    if (modal) modal.classList.remove('show');
    selectedTruckForQuickDepart = null;
}

function onQuickDepartReasonChange() {
    const sel = document.getElementById('quickDepartReason');
    const customInput = document.getElementById('quickDepartCustomReason');
    if (sel && customInput && sel.value.startsWith('Other')) {
        customInput.focus();
    }
}

async function executeQuickDepart() {
    const truckIdInput = document.getElementById('quickDepartTruckId');
    const truckId = truckIdInput ? truckIdInput.value : null;
    const reasonSelect = document.getElementById('quickDepartReason');
    const customReasonInput = document.getElementById('quickDepartCustomReason');
    const selectedReason = reasonSelect ? reasonSelect.value.trim() : '';
    const customReason = customReasonInput ? customReasonInput.value.trim() : '';

    if (!truckId) return;

    let finalReason = selectedReason;
    if (selectedReason.startsWith('Other') || !selectedReason) {
        if (!customReason) {
            alert('Please enter your specific audit reason.');
            if (customReasonInput) customReasonInput.focus();
            return;
        }
        finalReason = customReason;
    } else if (customReason) {
        finalReason = `${selectedReason} — Notes: ${customReason}`;
    }

    const btn = document.getElementById('btnConfirmQuickDepart');
    if (btn) {
        btn.disabled = true;
        btn.textContent = 'Clearing...';
    }

    try {
        const token = getAuthToken();
        const res = await fetch('/api/trucks/' + encodeURIComponent(truckId) + '/quick-depart', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + token
            },
            body: JSON.stringify({ reason: finalReason })
        });

        const data = await res.json();
        if (data.success) {
            closeQuickDepartModal();
            loadTodayData();
        } else {
            alert('Failed to Quick Depart: ' + (data.error || 'Unknown error'));
        }
    } catch (err) {
        alert('Network error: ' + err.message);
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.textContent = '⚡ Confirm Quick Depart & Archive Record';
        }
    }
}
