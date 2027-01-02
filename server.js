// Force Philippine Standard Time (PHT, UTC+8) for all server operations
process.env.TZ = 'Asia/Manila';

const express = require('express');
const compression = require('compression');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const { run, get, all, initDB, hashPassword, saveSession, getSession, deleteSession } = require('./database');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    cors: { origin: '*' },
    perMessageDeflate: { threshold: 512 },
    pingInterval: 60000,
    pingTimeout: 30000
});

// Versioned live RAM cache & ETag invalidation to slash Supabase queries and Render HTTP bandwidth
const LIVE_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes (instant invalidation on any write)
const SAP_STATS_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes shared snapshot cache (ultra-low Supabase egress)
let liveDataVersion = 1;
let sapLeaderboardVersion = 1;
let sapStatsVersion = 1;
const liveApiCache = {
    trucks: new Map(), // etag -> { etag, payload, ts }
    stats: null,       // { etag, payload, ts }
    queueStatus: null, // { key, payload, ts }
    reports: new Map() // key -> { payload, ts }
};
const sapLeaderboardCache = { daily: null, weekly: null, dailyTs: 0, weeklyTs: 0 };
let sapStatsSnapshotCache = null; // { version, cycleDate, ts, payloads: { daily, weekly, monthly, all } }

function invalidateSapStatsCache() {
    sapStatsVersion++;
    sapStatsSnapshotCache = null;
}

function invalidateSapLeaderboardCache() {
    sapLeaderboardVersion++;
    sapLeaderboardCache.daily = null;
    sapLeaderboardCache.weekly = null;
}

function invalidateLiveDataCache() {
    liveDataVersion++;
    liveApiCache.trucks.clear();
    liveApiCache.stats = null;
    liveApiCache.queueStatus = null;
    liveApiCache.reports.clear();
}

const LIVE_MUTATION_EVENTS = new Set([
    'queue_updated',
    'truck_registered',
    'truck_called',
    'truck_status_changed',
    'sap_docs_transferred_to_warehouse',
    'runner_dispatched',
    'runner_docs_received',
    'queue_sequence_reset'
]);
const _origIoEmit = io.emit.bind(io);
io.emit = function (event, ...args) {
    if (LIVE_MUTATION_EVENTS.has(event)) {
        invalidateLiveDataCache();
        if (event === 'queue_sequence_reset') {
            invalidateSapLeaderboardCache();
            invalidateSapStatsCache();
        }
    }
    return _origIoEmit(event, ...args);
};

const PORT = process.env.PORT || 3000;
const LOADING_DOCK_CAPACITY = 8;
const LOADING_DOORS = [1, 2, 3, 4, 5, 6, 7, 8];

// In-memory active user sessions (token -> user)
const sessions = new Map();

app.use(cors());
app.use(express.json());

// Disable aggressive browser caching and enforce bank-grade security headers
app.use((req, res, next) => {
    // Security headers for all requests
    res.set({
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'SAMEORIGIN',
        'X-XSS-Protection': '1; mode=block',
        'Strict-Transport-Security': 'max-age=31536000; includeSubDomains'
    });

    // Only auth/mutation API endpoints bypass caching; read-only ETag endpoints permit 304 revalidation
    const ETAG_READ_PATHS = ['/api/trucks', '/api/trucks/today', '/api/stats/today', '/api/sap-leaderboard', '/api/sap-stats'];
    if (req.path.startsWith('/api')) {
        if (req.method === 'GET' && ETAG_READ_PATHS.includes(req.path)) {
            res.set('Cache-Control', 'private, no-cache, must-revalidate');
        } else {
            res.set({
                'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
                'Pragma': 'no-cache',
                'Expires': '0',
                'Surrogate-Control': 'no-store'
            });
        }
    }
    next();
});

// -------------------------------------------------------------
// BANK-GRADE RATE LIMITING & BRUTE-FORCE SHIELD
// -------------------------------------------------------------
const failedLoginAttempts = new Map(); // key -> { count, lockedUntil }
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes

function getClientIp(req) {
    return req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
}

function checkBruteForceLock(key) {
    const record = failedLoginAttempts.get(key);
    if (!record) return { isLocked: false };
    if (record.lockedUntil && Date.now() < record.lockedUntil) {
        const remainingMinutes = Math.ceil((record.lockedUntil - Date.now()) / 60000);
        return { isLocked: true, remainingMinutes };
    }
    if (record.lockedUntil && Date.now() >= record.lockedUntil) {
        failedLoginAttempts.delete(key);
        return { isLocked: false };
    }
    return { isLocked: false };
}

function recordFailedLogin(key) {
    const record = failedLoginAttempts.get(key) || { count: 0, lockedUntil: null };
    record.count += 1;
    if (record.count >= MAX_FAILED_ATTEMPTS) {
        record.lockedUntil = Date.now() + LOCKOUT_DURATION_MS;
    }
    failedLoginAttempts.set(key, record);
    return record;
}

function clearLoginAttempts(key) {
    failedLoginAttempts.delete(key);
}

app.use(compression({ level: 6, threshold: 512 }));

// Static Files with ETag revalidation (`no-cache, must-revalidate` -> instant updates + 304 Not Modified),
// and long-term immutable browser cache for static images/avatars/audio to save Render bandwidth
app.use(express.static(path.join(__dirname, 'public'), {
    maxAge: 0,
    etag: true,
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.js') || filePath.endsWith('.css')) {
            const origUrl = (res.req && res.req.originalUrl) || '';
            if (/[?&]v=[^&]+/.test(origUrl)) {
                res.setHeader('Cache-Control', 'public, max-age=2592000, immutable');
            } else {
                res.setHeader('Cache-Control', 'no-cache, must-revalidate');
            }
        } else if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        } else if (/\.(png|jpe?g|gif|webp|svg|ico|mp3|wav|ogg|m4a|woff2?)$/i.test(filePath)) {
            res.setHeader('Cache-Control', 'public, max-age=2592000, immutable');
        }
    }
}));

// Authentication Middleware for Protected Actions (Persistent Database & Memory Cache)
async function requireAuth(req, res, next) {
    const authHeader = req.headers['authorization'];
    const token = authHeader ? authHeader.replace('Bearer ', '').trim() : req.headers['x-auth-token'];

    if (!token) {
        return res.status(401).json({
            success: false,
            error: 'Access Denied: Please log in with an authorized staff account.'
        });
    }

    let user = sessions.get(token);
    if (!user) {
        user = await getSession(token);
        if (user) sessions.set(token, user);
    }

    if (!user) {
        return res.status(401).json({
            success: false,
            error: 'Access Denied: Session expired. Please log in again.'
        });
    }

    req.user = user;
    next();
}

// -------------------------------------------------------------
// ROLE-BASED ACCESS CONTROL (RBAC)
// Dito lang binabago kung sino ang puwede sa ano.
// Roles (galing sa database.js): admin, dispatcher, guard, warehouse
// -------------------------------------------------------------
const PERMISSIONS = {
    // Gate Registration
    'trucks:register':  ['admin', 'guard'],
    // Dispatcher actions
    'trucks:call':      ['admin', 'dispatcher'],
    'trucks:loading':   ['admin', 'dispatcher'],          // start loading + complete loading
    'trucks:depart':    ['admin', 'dispatcher'],
    'trucks:cancel':    ['admin', 'dispatcher'],
    // SAP OTC flow & Warehouse runner flow — dispatcher, sapanalyst, warehouse, and admin
    'trucks:sap_flow':  ['admin', 'sapanalyst', 'dispatcher', 'warehouse'],
    // Reports & Downloadable Logs (Admin, SAP Analyst, Warehouse only — strictly no Dispatcher)
    'reports:view':     ['admin', 'sapanalyst', 'warehouse'],
    // Admin only
    'users:manage':     ['admin'],
    'queue:reset':      ['admin'],
    'trucks:priority':  ['admin'],
    'trucks:plate':     ['admin'],
    'trucks:quick_depart': ['admin'],
    'trucks:force_depart': ['admin']
};

// Aling page/screen ang puwedeng buksan ng bawat role
const SCREEN_ACCESS = {
    register: ['admin', 'guard'],                                           // index.html — Gate Registration
    dispatch: ['admin', 'dispatcher', 'warehouse', 'sapanalyst'],           // dispatch.html
    display:  ['admin', 'dispatcher', 'warehouse', 'sapanalyst', 'guard'], // display.html — Live TV Queue (public)
    reports:  ['admin', 'sapanalyst', 'warehouse'],                         // reports.html — Reports & Logs (Admin, SAP, WH only)
    'sap-tv': ['admin', 'sapanalyst', 'dispatcher', 'warehouse', 'guard'],  // sap-tv.html — Live TV SAP Documentation
    'sap-leaderboard': ['sapanalyst'],                                      // sap-leaderboard.html — Strictly sapanalyst user ID only
    'sap-stats': ['admin', 'sapanalyst']                                    // sap-stats.html — Executive SAP Performance Analytics (Admin & SAP Analyst)
};

// Saan dadalhin ang user pagkatapos mag-login
const HOME_PAGE = {
    admin:      '/dispatch',
    dispatcher: '/dispatch',
    warehouse:  '/dispatch',
    guard:      '/',
    sapanalyst: '/dispatch'
};

function screensFor(role) {
    return Object.keys(SCREEN_ACCESS).filter(name => SCREEN_ACCESS[name].includes(role));
}

// Gamitin sa route: app.post('/api/...', requirePermission('trucks:call'), handler)
function requirePermission(permission) {
    return [
        requireAuth,
        (req, res, next) => {
            const allowedRoles = PERMISSIONS[permission] || [];
            if (!allowedRoles.includes(req.user.role)) {
                return res.status(403).json({
                    success: false,
                    error: `Access Denied: Your role "${req.user.role}" does not have permission to perform this action.`
                });
            }
            next();
        }
    ];
}

// -------------------------------------------------------------
// AUTHENTICATION APIS
// -------------------------------------------------------------

// Login with Anti-Brute-Force & Rate-Limiting Protection
app.post('/api/auth/login', async (req, res) => {
    try {
        const ip = getClientIp(req);
        const { username, password } = req.body;
        if (!username || !password) {
            return res.status(400).json({ success: false, error: 'Please enter both username and password.' });
        }

        const cleanUser = username.trim().toLowerCase();
        const lockoutKey = `${ip}:${cleanUser}`;

        // 1. Check if IP or username is currently locked out
        const lockStatus = checkBruteForceLock(lockoutKey);
        if (lockStatus.isLocked) {
            return res.status(429).json({
                success: false,
                error: `Security Lockout: Too many failed login attempts. Please try again in ${lockStatus.remainingMinutes} minute(s).`
            });
        }

        const hashed = hashPassword(password);
        const user = await get(
            `SELECT id, username, name, role FROM users WHERE LOWER(username) = ? AND password = ?`,
            [cleanUser, hashed]
        );

        if (!user) {
            const updatedRecord = recordFailedLogin(lockoutKey);
            const attemptsLeft = Math.max(0, MAX_FAILED_ATTEMPTS - updatedRecord.count);
            if (updatedRecord.lockedUntil) {
                return res.status(429).json({
                    success: false,
                    error: `Security Alert: 5 failed attempts reached. Terminal locked for 15 minutes.`
                });
            }
            return res.status(401).json({
                success: false,
                error: `Incorrect username or password. (${attemptsLeft} attempt${attemptsLeft === 1 ? '' : 's'} remaining before security lockout)`
            });
        }

        // 2. Successful Login: Clear failed attempt record
        clearLoginAttempts(lockoutKey);

        const token = crypto.randomBytes(32).toString('hex');
        sessions.set(token, user);
        await saveSession(token, user);

        res.json({
            success: true,
            token,
            screens: screensFor(user.role),
            home: HOME_PAGE[user.role] || '/login',
            user: {
                id: user.id,
                username: user.username,
                name: user.name,
                role: user.role
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// Verify Current Session
app.get('/api/auth/me', async (req, res) => {
    const authHeader = req.headers['authorization'];
    const token = authHeader ? authHeader.replace('Bearer ', '').trim() : req.headers['x-auth-token'];

    if (!token) {
        return res.status(401).json({ success: false, error: 'Not logged in' });
    }

    let u = sessions.get(token);
    if (!u) {
        u = await getSession(token);
        if (u) sessions.set(token, u);
    }

    if (u) {
        return res.json({ success: true, user: u, screens: screensFor(u.role), home: HOME_PAGE[u.role] || '/login' });
    }
    res.status(401).json({ success: false, error: 'Not logged in' });
});

// Logout
app.post('/api/auth/logout', async (req, res) => {
    const authHeader = req.headers['authorization'];
    const token = authHeader ? authHeader.replace('Bearer ', '').trim() : req.headers['x-auth-token'];
    if (token) {
        sessions.delete(token);
        await deleteSession(token);
    }
    res.json({ success: true, message: 'Logged out successfully' });
});

// List Users (Admin only)
app.get('/api/users', requirePermission('users:manage'), async (req, res) => {
    try {
        const users = await all(`SELECT id, username, name, role, created_at FROM users ORDER BY id ASC`);
        res.json({ success: true, users });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// Change Password
app.post('/api/auth/change-password', requireAuth, async (req, res) => {
    try {
        const { target_username, new_password } = req.body;
        const currentUser = req.user;

        const usernameToUpdate = (currentUser.role === 'admin' && target_username)
            ? target_username.trim()
            : currentUser.username;

        if (!new_password || new_password.length < 4) {
            return res.status(400).json({ success: false, error: 'Password must be at least 4 characters long.' });
        }

        const hashed = hashPassword(new_password);
        await run(`UPDATE users SET password = ? WHERE LOWER(username) = LOWER(?)`, [hashed, usernameToUpdate]);

        res.json({ success: true, message: `Password for ${usernameToUpdate} updated successfully.` });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// -------------------------------------------------------------
// HELPERS
// -------------------------------------------------------------

// Operational date based on 3:00 PM daily cycle cut-off:
// Trucks registered between 3:00 PM today and 2:59 PM tomorrow share the same operational date.
function getTodayString(offsetHours = 15) {
    const d = new Date(Date.now() - offsetHours * 60 * 60 * 1000);
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Manila',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(d);
}

// Compute the ISO timestamp of the current 3:00 PM cut-off
function getCurrentCycleCutoffIso() {
    const cycleDateStr = getTodayString(15); // e.g. "2026-12-03"
    return new Date(`${cycleDateStr}T15:00:00+08:00`).toISOString();
}

// Compute current/next queue sequence safely without duplicating queue codes across cutoff transitions
async function getCycleQueueStats(effectiveCutoff) {
    const rows = await all(
        `SELECT queue FROM trucks WHERE (arrival_timestamp >= ? OR created_at >= ?)`,
        [effectiveCutoff, effectiveCutoff]
    );
    let maxNum = 0;
    for (const r of rows) {
        const m = String(r.queue || '').trim().match(/^Q?(\d+)$/i);
        if (m) {
            const n = parseInt(m[1], 10);
            if (n > maxNum) maxNum = n;
        }
    }
    const currentNum = Math.max(rows.length, maxNum);
    return { count: rows.length, currentNum, nextNum: currentNum + 1 };
}

function getTimeString() {
    return new Date().toLocaleTimeString('en-US', {
        timeZone: 'Asia/Manila',
        hour: 'numeric',
        minute: '2-digit',
        second: '2-digit',
        hour12: true
    });
}

// Real calendar date in Manila timezone (no offset) - for displaying actual truck arrival date
function getActualDateString() {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Manila',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(new Date());
}

function getDateDaysAgo(days = 7) {
    const d = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Manila',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(d);
}

async function getAvailableDoor() {
    const occupiedRows = await all(
        `SELECT loading_door FROM trucks WHERE status IN ('Called', 'Loading') AND loading_door IS NOT NULL`
    );
    const occupiedDoors = occupiedRows.map(r => Number(r.loading_door));
    return LOADING_DOORS.find(d => !occupiedDoors.includes(d)) || null;
}

// -------------------------------------------------------------
// TRUCK QUEUE APIS
// -------------------------------------------------------------

// API: Get trucks (Defaults to past 7 days + all currently active trucks)
async function handleGetTrucks(req, res) {
    try {
        const actualToday = getActualDateString();
        const cycleToday = getTodayString(15);
        const scope = req.query.scope || 'today_only';
        const days = parseInt(req.query.days) || 1;
        const rawDays = req.query.days || '';
        const startDate = getDateDaysAgo(days - 1);

        const etag = `"t-v${liveDataVersion}-${actualToday}-${cycleToday}-${scope}-${days}-${rawDays}"`;
        res.setHeader('Cache-Control', 'private, no-cache, must-revalidate');
        res.setHeader('ETag', etag);
        if (req.headers['if-none-match'] === etag) {
            return res.status(304).end();
        }

        const cached = liveApiCache.trucks.get(etag);
        if (cached && (Date.now() - cached.ts < LIVE_CACHE_TTL_MS)) {
            return res.json(cached.payload);
        }

        const cycleCutoff = getCurrentCycleCutoffIso();
        const resetCfg = await get(`SELECT value FROM settings WHERE key = 'last_queue_reset'`);
        let effectiveCutoff = cycleCutoff;
        if (resetCfg && resetCfg.value && resetCfg.value > cycleCutoff) {
            effectiveCutoff = resetCfg.value;
        }

        let query = '';
        let params = [];

        if (scope === 'active_only') {
            // Strictly active trucks only currently in plant — NEVER include Departed or Cancelled
            query = `SELECT * FROM trucks WHERE status IN ('Waiting', 'Called', 'Loading', 'Completed') ORDER BY id ASC`;
            params = [];
        } else if (scope === 'today_only' || req.query.days === '1' || (!req.query.scope && !req.query.days)) {
            // "Today" Operational Cycle:
            // ALL trucks starting from Queue 1 of the current cycle (from last reset or 3:00 PM cutoff),
            // INCLUDING Departed trucks, Completed trucks, and any active trucks!
            query = `
                SELECT * FROM trucks 
                WHERE (arrival_timestamp >= ? OR created_at >= ?)
                   OR date = ?
                   OR date = ?
                   OR status IN ('Waiting', 'Called', 'Loading', 'Completed')
                ORDER BY id ASC
            `;
            params = [effectiveCutoff, effectiveCutoff, actualToday, cycleToday];
        } else if (scope === '3days') {
            // Strictly Past 3 Days:
            const past3DaysStart = getDateDaysAgo(2); // today, yesterday, 2 days ago = 3 days
            query = `SELECT * FROM trucks WHERE date >= ? OR status IN ('Waiting', 'Called', 'Loading', 'Completed') ORDER BY id ASC`;
            params = [past3DaysStart];
        } else if (scope === 'sap_tv' || scope === 'current_cycle') {
            // Live SAP Board:
            // 1. ALL active trucks in plant (Waiting, Called, Loading, Completed)
            // 2. Departed trucks ONLY starting from Queue 1 of the current day/cycle (arrival_timestamp >= effectiveCutoff)
            query = `
                SELECT * FROM trucks 
                WHERE status IN ('Waiting', 'Called', 'Loading', 'Completed') 
                   OR (status = 'Departed' AND arrival_timestamp >= ?)
                   OR (status = 'Departed' AND (date = ? OR date = ?) AND (arrival_timestamp IS NULL OR arrival_timestamp >= ?))
                ORDER BY id ASC
            `;
            params = [effectiveCutoff, actualToday, cycleToday, effectiveCutoff];
        } else {
            // Past 3 days (or custom req.query.days)
            const numDays = parseInt(req.query.days) || 3;
            const pastStartDate = getDateDaysAgo(numDays - 1);
            query = `SELECT * FROM trucks WHERE date >= ? OR status IN ('Waiting', 'Called', 'Loading', 'Completed') ORDER BY id ASC`;
            params = [pastStartDate];
        }

        const trucks = await all(query, params);
        const payload = { success: true, date: actualToday, startDate, scope, days, effectiveCutoff, count: trucks.length, trucks };
        if (liveApiCache.trucks.size >= 20) liveApiCache.trucks.clear();
        liveApiCache.trucks.set(etag, { etag, payload, ts: Date.now() });
        res.json(payload);
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
}

app.get('/api/trucks/today', handleGetTrucks);
app.get('/api/trucks', handleGetTrucks);

// API: Get stats (Active counts across all active trucks + Today & 7-day stats)
app.get('/api/stats/today', async (req, res) => {
    try {
        const actualToday = getActualDateString();
        const cycleToday = getTodayString(15);
        const weekStartDate = getDateDaysAgo(6);

        const etag = `"s-v${liveDataVersion}-${actualToday}-${cycleToday}"`;
        res.setHeader('Cache-Control', 'private, no-cache, must-revalidate');
        res.setHeader('ETag', etag);
        if (req.headers['if-none-match'] === etag) {
            return res.status(304).end();
        }

        if (liveApiCache.stats && liveApiCache.stats.etag === etag && (Date.now() - liveApiCache.stats.ts < LIVE_CACHE_TTL_MS)) {
            return res.json(liveApiCache.stats.payload);
        }

        const cycleCutoff = getCurrentCycleCutoffIso();
        const resetCfg = await get(`SELECT value FROM settings WHERE key = 'last_queue_reset'`);
        let effectiveCutoff = cycleCutoff;
        if (resetCfg && resetCfg.value && resetCfg.value > cycleCutoff) {
            effectiveCutoff = resetCfg.value;
        }

        // 1. Active trucks currently in plant (regardless of arrival date)
        const activeRows = await all(
            `SELECT status, count(*) as count FROM trucks WHERE status IN ('Waiting', 'Called', 'Loading') GROUP BY status`
        );
        const stats = {
            Waiting: 0,
            Called: 0,
            Loading: 0,
            Completed: 0,
            Departed: 0,
            Cancelled: 0,
            Total: 0,
            CompletedWeek: 0,
            TotalWeek: 0
        };

        activeRows.forEach(r => {
            if (stats[r.status] !== undefined) stats[r.status] = r.count;
        });

        // 2. Today / Current Cycle totals (from Queue 1 of this cycle up to the reset)
        const todayRows = await all(
            `SELECT status, count(*) as count FROM trucks 
             WHERE (arrival_timestamp >= ? OR created_at >= ? OR date = ? OR date = ?) 
             GROUP BY status`,
            [effectiveCutoff, effectiveCutoff, actualToday, cycleToday]
        );
        todayRows.forEach(r => {
            if (r.status === 'Completed') stats.Completed = r.count;
            if (r.status === 'Departed') stats.Departed = r.count;
            if (r.status === 'Cancelled') stats.Cancelled = r.count;
            stats.Total += r.count;
        });

        // 3. Past 7 days (1 week) totals
        const weekRows = await all(
            `SELECT status, count(*) as count FROM trucks WHERE date >= ? GROUP BY status`,
            [weekStartDate]
        );
        weekRows.forEach(r => {
            if (r.status === 'Completed' || r.status === 'Departed') {
                stats.CompletedWeek += r.count;
            }
            stats.TotalWeek += r.count;
        });

        // 4. Doors currently occupied: any truck Called or Loading (never falsely vacant!)
        const activeTrucks = await all(
            `SELECT loading_door, status, queue, truck_number, driver_name, load_type, date, arrival_time FROM trucks 
             WHERE status IN ('Called', 'Loading') AND loading_door IS NOT NULL`
        );

        const payload = { success: true, stats, activeTrucks, dockCapacity: LOADING_DOCK_CAPACITY };
        liveApiCache.stats = { etag, payload, ts: Date.now() };
        res.json(payload);
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// API: Register Truck (Gate Guard / Staff)
app.post('/api/trucks/register', requirePermission('trucks:register'), async (req, res) => {
    try {
        const {
            truck_number,
            driver_name,
            company,
            contact,
            load_type,
            destination,
            reference,
            priority
        } = req.body;

        if (!truck_number || !driver_name || !load_type || !destination) {
            return res.status(400).json({ success: false, error: 'Truck number, driver name, product load, and destination are required.' });
        }

        const today = getActualDateString(); // Real Manila date (no offset) for display
        const cleanTruckNum = truck_number.trim().toUpperCase();

        // Check duplicate active truck currently inside the plant
        const existing = await get(
            `SELECT * FROM trucks WHERE UPPER(truck_number) = ? AND status NOT IN ('Departed', 'Cancelled')`,
            [cleanTruckNum]
        );

        if (existing) {
            return res.status(400).json({
                success: false,
                error: `Truck ${cleanTruckNum} is currently active in the queue (Queue: ${existing.queue}, Date: ${existing.date}, Status: ${existing.status}).`
            });
        }

        // Generate Queue Number (3:00 PM cycle cut-off & manual reset support)
        const cycleCutoff = getCurrentCycleCutoffIso();
        const resetCfg = await get(`SELECT value FROM settings WHERE key = 'last_queue_reset'`);
        let effectiveCutoff = cycleCutoff;
        if (resetCfg && resetCfg.value && resetCfg.value > cycleCutoff) {
            effectiveCutoff = resetCfg.value;
        }

        const { nextNum } = await getCycleQueueStats(effectiveCutoff);
        const queueCode = 'Q' + String(nextNum).padStart(3, '0');

        const isManualResetActive = !!(resetCfg && resetCfg.value && resetCfg.value > cycleCutoff);
        if (queueCode === 'Q001' && !isManualResetActive) {
            // Automatic 3:00 PM new cycle Q001: automatically award End-of-Shift SAP Leaderboard bonus
            // for the completed 3:00 PM -> 3:00 PM Dispatcher Queue cycle!
            await checkAndAutoAwardCompleted3pmShift();
        }

        const now = new Date();
        const arrivalTime = getTimeString();
        const arrivalTimestamp = now.toISOString();

        const insertResult = await run(
            `INSERT INTO trucks (
                queue, date, truck_number, driver_name, company, contact,
                load_type, destination, reference, priority,
                arrival_time, arrival_timestamp, status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Waiting')`,
            [
                queueCode,
                today,
                cleanTruckNum,
                driver_name.trim(),
                company ? company.trim() : '',
                contact ? contact.trim() : '',
                load_type.trim(),
                destination.trim(),
                reference ? reference.trim() : '',
                priority || 'Standard',
                arrivalTime,
                arrivalTimestamp
            ]
        );

        const newTruck = await get(`SELECT * FROM trucks WHERE id = ?`, [insertResult.lastID]);

        if (queueCode === 'Q001') {
            invalidateSapLeaderboardCache();
        }

        io.emit('truck_registered', newTruck);
        io.emit('queue_updated');

        res.json({ success: true, truck: newTruck });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// API: Call Next Truck (PROTECTED: Requires Staff Login)
app.post('/api/trucks/call-next', requirePermission('trucks:call'), async (req, res) => {
    try {
        const availableDoor = await getAvailableDoor();

        if (!availableDoor) {
            return res.status(400).json({
                success: false,
                error: 'All 8 loading doors are currently occupied. Please complete or depart an existing truck first.'
            });
        }

        // Call earliest waiting truck across all active trucks (FIFO)
        const nextTruck = await get(
            `SELECT * FROM trucks WHERE status = 'Waiting' ORDER BY arrival_timestamp ASC LIMIT 1`
        );

        if (!nextTruck) {
            return res.status(400).json({ success: false, error: 'No trucks are waiting in the queue.' });
        }

        const now = new Date();
        const calledTime = getTimeString();
        const calledTimestamp = now.toISOString();

        await run(
            `UPDATE trucks SET status = 'Called', loading_door = ?, called_time = ?, called_timestamp = ?, call_count = COALESCE(call_count, 0) + 1 WHERE id = ?`,
            [availableDoor, calledTime, calledTimestamp, nextTruck.id]
        );

        const updatedTruck = await get(`SELECT * FROM trucks WHERE id = ?`, [nextTruck.id]);

        io.emit('truck_called', updatedTruck);
        io.emit('queue_updated');

        res.json({ success: true, truck: updatedTruck });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// API: Call Specific Truck & Select Door (PROTECTED)
app.post('/api/trucks/:id/call', requirePermission('trucks:call'), async (req, res) => {
    try {
        const { id } = req.params;
        const { door } = req.body;

        const truck = await get(`SELECT * FROM trucks WHERE id = ?`, [id]);
        if (!truck) return res.status(404).json({ success: false, error: 'Truck not found.' });
        if (truck.status !== 'Waiting') {
            return res.status(400).json({ success: false, error: `Only waiting trucks can be called. Current status: ${truck.status}` });
        }

        let assignedDoor = Number(door);
        if (!assignedDoor || assignedDoor < 1 || assignedDoor > LOADING_DOCK_CAPACITY) {
            assignedDoor = await getAvailableDoor();
            if (!assignedDoor) {
                return res.status(400).json({ success: false, error: 'No loading doors are currently available.' });
            }
        } else {
            const occupied = await get(
                `SELECT * FROM trucks WHERE status IN ('Called', 'Loading') AND loading_door = ? AND id != ?`,
                [assignedDoor, id]
            );
            if (occupied) {
                return res.status(400).json({
                    success: false,
                    error: `Door ${assignedDoor} is currently occupied by Truck ${occupied.truck_number} (${occupied.queue}).`
                });
            }
        }

        const now = new Date();
        const calledTime = getTimeString();
        const calledTimestamp = now.toISOString();

        await run(
            `UPDATE trucks SET status = 'Called', loading_door = ?, called_time = ?, called_timestamp = ?, call_count = COALESCE(call_count, 0) + 1 WHERE id = ?`,
            [assignedDoor, calledTime, calledTimestamp, id]
        );

        const updatedTruck = await get(`SELECT * FROM trucks WHERE id = ?`, [id]);

        io.emit('truck_called', updatedTruck);
        io.emit('queue_updated');

        res.json({ success: true, truck: updatedTruck });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// API: Recall / Re-page Truck (PROTECTED - Increments Call Count & Announces Again)
app.post('/api/trucks/:id/recall', requirePermission('trucks:call'), async (req, res) => {
    try {
        const { id } = req.params;
        const truck = await get(`SELECT * FROM trucks WHERE id = ?`, [id]);
        if (!truck) return res.status(404).json({ success: false, error: 'Truck not found.' });

        if (truck.status !== 'Called' && truck.status !== 'Waiting') {
            return res.status(400).json({
                success: false,
                error: `Only called or waiting trucks can be repaged. Current status: ${truck.status}`
            });
        }

        const now = new Date();
        const calledTime = getTimeString();
        const calledTimestamp = now.toISOString();

        await run(
            `UPDATE trucks SET status = 'Called', called_time = ?, called_timestamp = ?, call_count = COALESCE(call_count, 1) + 1 WHERE id = ?`,
            [calledTime, calledTimestamp, id]
        );

        const updatedTruck = await get(`SELECT * FROM trucks WHERE id = ?`, [id]);

        io.emit('truck_called', updatedTruck);
        io.emit('queue_updated');

        res.json({ success: true, truck: updatedTruck });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// API: Start Loading (PROTECTED - Requires Assigned Warehouse Recorder)
app.post('/api/trucks/:id/start-loading', requirePermission('trucks:loading'), async (req, res) => {
    try {
        const { id } = req.params;
        const truck = await get(`SELECT * FROM trucks WHERE id = ?`, [id]);
        if (!truck) return res.status(404).json({ success: false, error: 'Truck not found.' });

        // Enforce assigned Warehouse Recorder
        if (!truck.warehouse_recorder || !truck.warehouse_recorder.trim()) {
            return res.status(400).json({
                success: false,
                error: 'Warehouse Recorder is required before starting loading. Please assign personnel first.'
            });
        }

        const now = new Date();
        const loadingTime = getTimeString();
        const loadingTimestamp = now.toISOString();

        await run(
            `UPDATE trucks SET status = 'Loading', loading_time = ?, loading_timestamp = ? WHERE id = ?`,
            [loadingTime, loadingTimestamp, id]
        );

        const updatedTruck = await get(`SELECT * FROM trucks WHERE id = ?`, [id]);
        io.emit('truck_status_changed', updatedTruck);
        io.emit('queue_updated');

        res.json({ success: true, truck: updatedTruck });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// API: Quick Depart Stale Truck (PROTECTED - Admin Only Override)
app.post('/api/trucks/:id/quick-depart', requirePermission('trucks:quick_depart'), async (req, res) => {
    try {
        const { id } = req.params;
        const { reason } = req.body;

        const truck = await get(`SELECT * FROM trucks WHERE id = ?`, [id]);
        if (!truck) return res.status(404).json({ success: false, error: 'Truck not found.' });

        // Enforce > 12 hours in queue requirement (with small 10-minute clock variance tolerance ~ 710 mins)
        const ts = truck.arrival_timestamp || truck.created_at;
        if (ts) {
            const elapsedMins = (Date.now() - new Date(ts).getTime()) / (60 * 1000);
            if (elapsedMins < 710) {
                return res.status(400).json({
                    success: false,
                    error: 'Quick Depart is restricted to stale trucks that have exceeded 12 hours in staging.'
                });
            }
        }

        const now = new Date();
        const departedTime = getTimeString();
        const departedTimestamp = now.toISOString();
        const auditRemark = reason && reason.trim()
            ? reason.trim()
            : 'Procedural Non-Compliance: Warehouse Recorder failed to follow step-by-step dispatch workflow';

        await run(
            `UPDATE trucks SET 
                status = 'Departed', 
                departed_time = ?, 
                departed_timestamp = ?,
                remarks = ?
             WHERE id = ?`,
            [departedTime, departedTimestamp, auditRemark, id]
        );

        const updatedTruck = await get(`SELECT * FROM trucks WHERE id = ?`, [id]);
        io.emit('truck_status_changed', updatedTruck);
        io.emit('queue_updated');

        res.json({
            success: true,
            message: `Truck ${truck.truck_number} (${truck.queue}) marked as Departed via Admin Quick Depart.`,
            truck: updatedTruck
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// API: Complete Loading (PROTECTED)
app.post('/api/trucks/:id/complete', requirePermission('trucks:loading'), async (req, res) => {
    try {
        const { id } = req.params;
        const truck = await get(`SELECT * FROM trucks WHERE id = ?`, [id]);
        if (!truck) return res.status(404).json({ success: false, error: 'Truck not found.' });

        const now = new Date();
        const completedTime = getTimeString();
        const completedTimestamp = now.toISOString();

        await run(
            `UPDATE trucks SET status = 'Completed', completed_time = ?, completed_timestamp = ? WHERE id = ?`,
            [completedTime, completedTimestamp, id]
        );

        const updatedTruck = await get(`SELECT * FROM trucks WHERE id = ?`, [id]);
        io.emit('truck_status_changed', updatedTruck);
        io.emit('queue_updated');

        res.json({ success: true, truck: updatedTruck });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// API: Depart Truck (PROTECTED)
app.post('/api/trucks/:id/depart', requirePermission('trucks:depart'), async (req, res) => {
    try {
        const { id } = req.params;
        const truck = await get(`SELECT * FROM trucks WHERE id = ?`, [id]);
        if (!truck) return res.status(404).json({ success: false, error: 'Truck not found.' });

        // Dispatcher role cannot depart until physical document receipt or SAP transfer is completed
        const isDocReturned = !!(truck.doc_runner_received || truck.doc_transfer_to_warehouse);
        if (req.user && req.user.role === 'dispatcher' && !isDocReturned) {
            return res.status(400).json({
                success: false,
                error: 'SOP Enforcement: Truck cannot depart until documents are physically received from the runner.'
            });
        }

        const now = new Date();
        const departedTime = getTimeString();
        const departedTimestamp = now.toISOString();
        const overrideReason = String((req.body && req.body.override_reason) || '').trim();

        if (overrideReason) {
            const existingRemarks = String(truck.remarks || '').trim();
            const combinedRemarks = existingRemarks
                ? `${existingRemarks} | Depart Override: ${overrideReason}`
                : `Depart Override: ${overrideReason}`;
            await run(
                `UPDATE trucks SET status = 'Departed', departed_time = ?, departed_timestamp = ?, remarks = ? WHERE id = ?`,
                [departedTime, departedTimestamp, combinedRemarks, id]
            );
        } else {
            await run(
                `UPDATE trucks SET status = 'Departed', departed_time = ?, departed_timestamp = ? WHERE id = ?`,
                [departedTime, departedTimestamp, id]
            );
        }

        const updatedTruck = await get(`SELECT * FROM trucks WHERE id = ?`, [id]);
        io.emit('truck_status_changed', updatedTruck);
        io.emit('queue_updated');

        res.json({ success: true, truck: updatedTruck });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// API: Cancel Truck (PROTECTED)
app.post('/api/trucks/:id/cancel', requirePermission('trucks:cancel'), async (req, res) => {
    try {
        const { id } = req.params;
        const { reason } = req.body || {};
        const truck = await get(`SELECT * FROM trucks WHERE id = ?`, [id]);
        if (!truck) return res.status(404).json({ success: false, error: 'Truck not found.' });

        const now = new Date();
        const cancelledTime = getTimeString();
        const cancelledTimestamp = now.toISOString();
        const cancelReason = (reason || '').trim();

        await run(
            `UPDATE trucks SET status = 'Cancelled', loading_door = NULL, cancelled_time = ?, cancelled_timestamp = ?, cancellation_reason = ? WHERE id = ?`,
            [cancelledTime, cancelledTimestamp, cancelReason, id]
        );

        const updatedTruck = await get(`SELECT * FROM trucks WHERE id = ?`, [id]);
        io.emit('truck_status_changed', updatedTruck);
        io.emit('queue_updated');

        res.json({ success: true, truck: updatedTruck });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// API: SAP OTC Documentation Flow (PROTECTED)
app.post('/api/trucks/:id/sap-flow', requirePermission('trucks:sap_flow'), async (req, res) => {
    try {
        const { id } = req.params;
        const {
            doc_transfer_to_sap,
            doc_received_from_warehouse,
            sap_analyst,
            sap_manual_dr_recorder,
            sap_do_count,
            sap_product_count,
            sap_doc_start,
            sap_doc_end,
            remarks,
            doc_transfer_to_warehouse,
            doc_runner_dispatched,
            doc_runner_received
        } = req.body || {};

        // Restrict runner movements to Warehouse 1 & 2, Dispatcher 1 & 2, and Admin
        if ((doc_runner_dispatched !== undefined || doc_runner_received !== undefined) && !['admin', 'dispatcher', 'warehouse'].includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                error: 'Access Denied: Only Warehouse 1 & 2, Dispatcher, and Admin are authorized to record runner movements.'
            });
        }

        const truck = await get(`SELECT * FROM trucks WHERE id = ?`, [id]);
        if (!truck) return res.status(404).json({ success: false, error: 'Truck not found.' });

        // Build SET clause dynamically — only update provided fields
        const fields = [];
        const values = [];

        if (doc_transfer_to_sap !== undefined)       { fields.push('doc_transfer_to_sap = ?');       values.push(doc_transfer_to_sap); }
        if (doc_received_from_warehouse !== undefined) {
            if (doc_received_from_warehouse && !(doc_transfer_to_sap || truck.doc_transfer_to_sap)) {
                return res.status(400).json({ success: false, error: 'Please complete Step 1 (Transfer to SAP) first before Document Received.' });
            }
            fields.push('doc_received_from_warehouse = ?');
            values.push(doc_received_from_warehouse);
        }
        if (sap_analyst !== undefined) {
            if (sap_analyst && !truck.sap_analyst && !(doc_received_from_warehouse || truck.doc_received_from_warehouse)) {
                return res.status(400).json({ success: false, error: 'Please complete Step 2 (Document Received) first before setting SAP Analyst.' });
            }
            fields.push('sap_analyst = ?');
            values.push(sap_analyst);
        }
        if (sap_manual_dr_recorder !== undefined) {
            if (sap_manual_dr_recorder && !truck.sap_manual_dr_recorder && !(sap_analyst || truck.sap_analyst)) {
                return res.status(400).json({ success: false, error: 'Please complete Step 3 (Set Analyst) first before setting Manual DR Recorder.' });
            }
            fields.push('sap_manual_dr_recorder = ?');
            values.push(String(sap_manual_dr_recorder || '').trim());
        }
        if (sap_do_count !== undefined) {
            const parsedDo = parseInt(sap_do_count, 10);
            if (!Number.isFinite(parsedDo) || parsedDo < 1 || parsedDo > 15) {
                return res.status(400).json({ success: false, error: 'D.O. count must be a number between 1 and 15.' });
            }
            if (!truck.sap_do_count && !(sap_manual_dr_recorder || truck.sap_manual_dr_recorder)) {
                return res.status(400).json({ success: false, error: 'Please complete Step 4 (Manual DR Recorder) first before setting D.O. Count.' });
            }
            fields.push('sap_do_count = ?');
            values.push(parsedDo);
        }
        if (sap_product_count !== undefined) {
            const parsedProd = parseInt(sap_product_count, 10);
            if (!Number.isFinite(parsedProd) || parsedProd < 1 || parsedProd > 15) {
                return res.status(400).json({ success: false, error: 'Product count must be a number between 1 and 15.' });
            }
            if (!truck.sap_product_count && !(sap_do_count || truck.sap_do_count)) {
                return res.status(400).json({ success: false, error: 'Please complete Step 5 (D.O. Count) first before setting Products.' });
            }
            fields.push('sap_product_count = ?');
            values.push(parsedProd);
        }
        if (sap_doc_start !== undefined) {
            if (sap_doc_start) {
                const effectiveAnalyst = sap_analyst !== undefined ? sap_analyst : truck.sap_analyst;
                const effectiveDr = sap_manual_dr_recorder !== undefined ? sap_manual_dr_recorder : truck.sap_manual_dr_recorder;
                const effectiveDo = sap_do_count !== undefined ? parseInt(sap_do_count, 10) : Number(truck.sap_do_count);
                const effectiveProd = sap_product_count !== undefined ? parseInt(sap_product_count, 10) : Number(truck.sap_product_count);
                if (!effectiveAnalyst || !effectiveDr || !effectiveDo || !effectiveProd) {
                    return res.status(400).json({
                        success: false,
                        error: 'Please complete SAP Analyst, Manual DR Recorder, Number of D.O.\'s, and Number of Products first before starting documentation.'
                    });
                }
            }
            fields.push('sap_doc_start = ?');
            values.push(sap_doc_start);
        }
        if (sap_doc_end !== undefined) {
            if (sap_doc_end && !(sap_doc_start || truck.sap_doc_start)) {
                return res.status(400).json({ success: false, error: 'Please complete Step 7 (Document Start) first before Document End.' });
            }
            fields.push('sap_doc_end = ?');
            values.push(sap_doc_end);
        }
        if (remarks !== undefined)                   { fields.push('remarks = ?');                   values.push(remarks); }
        if (doc_transfer_to_warehouse !== undefined) {
            if (doc_transfer_to_warehouse) {
                const effectiveDocEnd = sap_doc_end !== undefined ? sap_doc_end : truck.sap_doc_end;
                if (!effectiveDocEnd) {
                    return res.status(400).json({
                        success: false,
                        error: 'Please complete Document End first before transferring documents to Warehouse.'
                    });
                }
            }
            fields.push('doc_transfer_to_warehouse = ?');
            values.push(doc_transfer_to_warehouse);
        }
        if (doc_runner_dispatched !== undefined)     { fields.push('doc_runner_dispatched = ?');     values.push(doc_runner_dispatched); }
        if (doc_runner_received !== undefined)       { fields.push('doc_runner_received = ?');       values.push(doc_runner_received); }

        if (fields.length === 0) {
            return res.status(400).json({ success: false, error: 'No SAP fields provided.' });
        }

        values.push(id);
        await run(`UPDATE trucks SET ${fields.join(', ')} WHERE id = ?`, values);

        // Invalidate SAP leaderboard memory cache whenever SAP fields update;
        // only invalidate SAP executive stats snapshot when completed doc / D.O. / Products actually change
        invalidateSapLeaderboardCache();
        if (sap_doc_end !== undefined || sap_do_count !== undefined || sap_product_count !== undefined || (sap_analyst !== undefined && truck.sap_doc_end)) {
            invalidateSapStatsCache();
        }

        const updatedTruck = await get(`SELECT * FROM trucks WHERE id = ?`, [id]);
        io.emit('truck_status_changed', updatedTruck);
        io.emit('queue_updated');

        // Dedicated real-time broadcast events for instant warehouse & dispatcher notifications
        if (doc_transfer_to_warehouse !== undefined) {
            io.emit('sap_docs_transferred_to_warehouse', updatedTruck);
        }
        if (doc_runner_dispatched !== undefined) {
            io.emit('runner_dispatched', updatedTruck);
        }
        if (doc_runner_received !== undefined) {
            io.emit('runner_docs_received', updatedTruck);
        }

        res.json({ success: true, truck: updatedTruck });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// API: Assign / Update Warehouse Recorder (PROTECTED)
app.post('/api/trucks/:id/warehouse-recorder', requireAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const { warehouse_recorder } = req.body || {};
        const truck = await get(`SELECT * FROM trucks WHERE id = ?`, [id]);
        if (!truck) return res.status(404).json({ success: false, error: 'Truck not found.' });

        // Lock editing once truck is Completed (finished loading), Departed, or Cancelled
        if (['Completed', 'Departed', 'Cancelled'].includes(truck.status)) {
            return res.status(400).json({
                success: false,
                error: `Warehouse Recorder cannot be edited once truck is ${truck.status}.`
            });
        }

        const recorderName = (warehouse_recorder || '').trim();
        await run(`UPDATE trucks SET warehouse_recorder = ? WHERE id = ?`, [recorderName || null, id]);

        const updatedTruck = await get(`SELECT * FROM trucks WHERE id = ?`, [id]);
        io.emit('truck_status_changed', updatedTruck);
        io.emit('queue_updated');

        res.json({ success: true, truck: updatedTruck });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// API: Get Current Queue Sequence Status (PROTECTED)
app.get('/api/queue/status', requireAuth, async (req, res) => {
    try {
        const cycleToday = getTodayString(15);
        const cacheKey = `${liveDataVersion}-${cycleToday}`;
        if (liveApiCache.queueStatus && liveApiCache.queueStatus.key === cacheKey && (Date.now() - liveApiCache.queueStatus.ts < LIVE_CACHE_TTL_MS)) {
            return res.json(liveApiCache.queueStatus.payload);
        }

        const cycleCutoff = getCurrentCycleCutoffIso();
        const resetCfg = await get(`SELECT value FROM settings WHERE key = 'last_queue_reset'`);
        let effectiveCutoff = cycleCutoff;
        if (resetCfg && resetCfg.value && resetCfg.value > cycleCutoff) {
            effectiveCutoff = resetCfg.value;
        }

        const { currentNum, nextNum } = await getCycleQueueStats(effectiveCutoff);
        const currentQueue = currentNum > 0 ? ('Q' + String(currentNum).padStart(3, '0')) : 'Q000';
        const nextQueue = 'Q' + String(nextNum).padStart(3, '0');

        const payload = {
            success: true,
            current_queue: currentQueue,
            next_queue: nextQueue,
            effective_cutoff: effectiveCutoff,
            cycle_date: cycleToday
        };
        liveApiCache.queueStatus = { key: cacheKey, payload, ts: Date.now() };
        res.json(payload);
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// API: Request Manual Queue Sequence Reset (Any staff, e.g. Dispatcher 1 or 2)
app.post('/api/queue/request-reset', requireAuth, async (req, res) => {
    try {
        const requesterName = req.user.name || req.user.username;
        const requesterRole = req.user.role;
        const requesterUsername = req.user.username;
        const requestedAt = new Date().toISOString();
        const requestedAtDisplay = getTimeString();

        // Broadcast to all connected clients (especially Admin on dispatch command center)
        io.emit('queue_reset_requested', {
            requesterName,
            requesterRole,
            requesterUsername,
            requestedAt,
            requestedAtDisplay
        });

        res.json({
            success: true,
            message: 'Queue reset request successfully transmitted to Plant Administrator.',
            requestedAtDisplay
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// API: Manual Queue Sequence Reset to Q001 (PROTECTED - Admin Only)
app.post('/api/queue/reset', requirePermission('queue:reset'), async (req, res) => {
    try {
        // Automatically award End-of-Shift SAP Leaderboard points (Top 1=+10, Top 2=+8, Top 3=+7, Top 4=+6, Top 5-8=+5 for on-duty analysts) before resetting queue
        const shiftAward = await awardShiftEndLeaderboardPoints('End of Shift Queue Reset to Q001');

        const nowIso = new Date().toISOString();
        await run(
            `INSERT OR REPLACE INTO settings (key, value) VALUES ('last_queue_reset', ?)`,
            [nowIso]
        );

        io.emit('queue_updated');
        io.emit('queue_sequence_reset', { reset_at: nowIso, next_queue: 'Q001', shift_award: shiftAward ? shiftAward.record : null });

        res.json({
            success: true,
            message: 'Queue sequence reset to Q001 and End-of-Shift SAP Leaderboard Points awarded!',
            reset_at: nowIso,
            next_queue: 'Q001',
            shift_award: shiftAward ? shiftAward.record : null
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// API: Update Truck Priority Category (PROTECTED - Admin Only)
app.patch('/api/trucks/:id/priority', requirePermission('trucks:priority'), async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        const { priority } = req.body;

        if (!priority || !priority.trim()) {
            return res.status(400).json({ success: false, error: 'Priority category is required.' });
        }

        const cleanPriority = priority.trim();

        const truck = await get('SELECT * FROM trucks WHERE id = ?', [id]);
        if (!truck) {
            return res.status(404).json({ success: false, error: 'Truck not found.' });
        }

        const oldPriority = truck.priority || 'Standard';

        await run('UPDATE trucks SET priority = ? WHERE id = ?', [cleanPriority, id]);

        const updatedTruck = await get('SELECT * FROM trucks WHERE id = ?', [id]);

        io.emit('truck_status_changed', updatedTruck);
        io.emit('queue_updated');

        res.json({
            success: true,
            message: `Priority successfully changed from "${oldPriority}" to "${cleanPriority}".`,
            old_priority: oldPriority,
            new_priority: cleanPriority,
            truck: updatedTruck
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// API: Update Truck Plate Number (PROTECTED - Admin Only)
app.patch('/api/trucks/:id/plate', requirePermission('trucks:plate'), async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        const { truck_number } = req.body;

        if (!truck_number || !String(truck_number).trim()) {
            return res.status(400).json({ success: false, error: 'Plate number is required.' });
        }

        const cleanPlate = String(truck_number).trim().toUpperCase();

        const truck = await get('SELECT * FROM trucks WHERE id = ?', [id]);
        if (!truck) {
            return res.status(404).json({ success: false, error: 'Truck not found.' });
        }

        // Prevent duplicate active plate number on a different active truck
        const duplicateActive = await get(
            `SELECT id, queue, truck_number FROM trucks WHERE UPPER(truck_number) = ? AND id != ? AND status NOT IN ('Departed', 'Cancelled')`,
            [cleanPlate, id]
        );
        if (duplicateActive) {
            return res.status(400).json({
                success: false,
                error: `Plate number "${cleanPlate}" is currently active under Queue ${duplicateActive.queue}.`
            });
        }

        const oldPlate = truck.truck_number || '';

        await run('UPDATE trucks SET truck_number = ? WHERE id = ?', [cleanPlate, id]);

        const updatedTruck = await get('SELECT * FROM trucks WHERE id = ?', [id]);

        io.emit('truck_status_changed', updatedTruck);
        io.emit('queue_updated');

        res.json({
            success: true,
            message: `Plate number successfully updated from "${oldPlate}" to "${cleanPlate}".`,
            old_plate: oldPlate,
            new_plate: cleanPlate,
            truck: updatedTruck
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// -------------------------------------------------------------
// ULTRA-LOW BANDWIDTH SAP LEADERBOARD API & SHIFT POINTS SYSTEM (Admin & SAP Analyst Only)
// Queries ONLY 4 lightweight columns (sap_analyst, sap_doc_start, sap_doc_end, remarks)
// Pointing System to Unleash Ulti:
//   1. Each truck processed = +3 Power
//   2. End of Shift (Truck Queue Reset): Top 1 = +10 pts, Top 2 = +8 pts, Top 3 = +7 pts, Top 4 = +6 pts, Top 5-8 = +5 pts (for on-duty analysts)
// -------------------------------------------------------------
const SHIFT_LEGACY_REWARDS = [10, 7, 5, 4, 3]; // Active before 2026-12-04 Q001 (Top 1-5, completed docs only)
const SHIFT_RANK_REWARDS = [10, 8, 7, 6, 5, 5, 5, 5]; // Active starting 2026-12-04 Q001 (Top 1-8, including on-duty processing docs)
const NEW_REWARDS_START_DATE = '2026-12-04';
const AUTO_3PM_CYCLE_START_DATE = '2026-12-04';
const SAP_POINTS_EPOCH_Key = 'sap_shift_points_v2_20261130'; // Fresh points storage starting 11/30/2026 Queue 1

function parseTimeStrToMinsServer(str) {
    if (!str) return null;
    const m = String(str).trim().match(/(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/i);
    if (!m) return null;
    let hh = parseInt(m[1], 10);
    const mm = parseInt(m[2], 10);
    const ss = m[3] ? parseInt(m[3], 10) : 0;
    const ampm = m[4] ? m[4].toUpperCase() : null;
    if (ampm === 'PM' && hh < 12) hh += 12;
    if (ampm === 'AM' && hh === 12) hh = 0;
    return hh * 60 + mm + ss / 60;
}

async function getCurrentShiftCutoff() {
    const cycleCutoff = getCurrentCycleCutoffIso();
    const resetCfg = await get(`SELECT value FROM settings WHERE key = 'last_queue_reset'`);
    let effectiveCutoff = cycleCutoff;
    if (resetCfg && resetCfg.value && resetCfg.value > cycleCutoff) {
        effectiveCutoff = resetCfg.value;
    }
    return { effectiveCutoff, cycleToday: getTodayString(15), actualToday: getActualDateString() };
}

async function isNewPointsRewardsActive() {
    const actualToday = getActualDateString();
    if (actualToday > NEW_REWARDS_START_DATE) return true;
    if (actualToday < NEW_REWARDS_START_DATE) return false;
    const q1 = await get(
        `SELECT id FROM trucks WHERE date >= ? AND (UPPER(TRIM(queue)) = 'Q001' OR TRIM(queue) = '1') LIMIT 1`,
        [NEW_REWARDS_START_DATE]
    );
    return !!q1;
}

// Strict 3:00 PM -> 3:00 PM Dispatcher Queue cycle rows for live Daily Ranking
async function getActiveShiftSapTrucks(effectiveCutoff, cycleToday) {
    const rows = await all(
        `SELECT id, queue, date, status, sap_analyst, sap_doc_start, sap_doc_end, remarks, arrival_timestamp, created_at
         FROM trucks
         WHERE (
             arrival_timestamp >= ?
             OR (arrival_timestamp IS NULL AND created_at >= ?)
             OR (sap_analyst IS NOT NULL AND sap_doc_start IS NOT NULL AND sap_doc_end IS NULL AND status NOT IN ('Departed', 'Cancelled'))
         )
           AND sap_analyst IS NOT NULL
           AND (status IS NULL OR status != 'Cancelled')
         ORDER BY id ASC`,
        [effectiveCutoff, effectiveCutoff]
    );
    return rows.filter(t => t.sap_analyst && String(t.sap_analyst).trim().length > 0);
}

// Strict [startIso, endIso) 3:00 PM -> 3:00 PM Dispatcher Queue window query for automatic End-of-Shift bonus
async function getCycleWindowSapTrucks(startIso, endIso) {
    const rows = await all(
        `SELECT id, queue, date, status, sap_analyst, sap_doc_start, sap_doc_end, remarks, arrival_timestamp, created_at
         FROM trucks
         WHERE (
             (arrival_timestamp >= ? AND arrival_timestamp < ?)
             OR (arrival_timestamp IS NULL AND created_at >= ? AND created_at < ?)
         )
           AND sap_analyst IS NOT NULL
           AND (status IS NULL OR status != 'Cancelled')
         ORDER BY id ASC`,
        [startIso, endIso, startIso, endIso]
    );
    return rows.filter(t => t.sap_analyst && String(t.sap_analyst).trim().length > 0);
}

async function getSavedShiftPoints() {
    try {
        const row = await get(`SELECT value FROM settings WHERE key = ?`, [SAP_POINTS_EPOCH_Key]);
        if (row && row.value) {
            const parsed = JSON.parse(row.value);
            if (!parsed.scores) parsed.scores = {};
            if (!parsed.spent) parsed.spent = {};
            if (!Array.isArray(parsed.history)) parsed.history = [];
            return parsed;
        }
    } catch (e) {}
    return { scores: {}, spent: {}, history: [] };
}

function rankSapRows(rows, useNewRewards) {
    const byAnalyst = {};
    (rows || []).forEach(r => {
        if (!byAnalyst[r.sap_analyst]) {
            byAnalyst[r.sap_analyst] = { name: r.sap_analyst, effs: [], count: 0, inProgressCount: 0 };
        }
        if (r.sap_doc_start && r.sap_doc_end) {
            const s = parseTimeStrToMinsServer(r.sap_doc_start);
            const e = parseTimeStrToMinsServer(r.sap_doc_end);
            if (s === null || e === null) return;
            let diff = e - s;
            if (diff < 0) diff += 1440;
            if (diff < 0.1 || diff > 360) return;
            const hasNote = r.remarks && String(r.remarks).trim().length >= 3;
            const eff = (hasNote && diff > 15.0) ? 15.0 : diff;
            byAnalyst[r.sap_analyst].effs.push(eff);
            byAnalyst[r.sap_analyst].count++;
        } else {
            byAnalyst[r.sap_analyst].inProgressCount++;
        }
    });

    return Object.values(byAnalyst)
        .filter(a => useNewRewards ? (a.count > 0 || a.inProgressCount > 0) : a.count > 0)
        .map(a => {
            if (a.count > 0) {
                const avg = a.effs.reduce((x, y) => x + y, 0) / a.effs.length;
                const net = Math.max(1.0, avg - a.count * 0.3);
                return { name: a.name, hasCompleted: true, netScore: Number(net.toFixed(1)), trucksClosed: a.count, inProgressCount: a.inProgressCount };
            }
            return { name: a.name, hasCompleted: false, netScore: null, trucksClosed: 0, inProgressCount: a.inProgressCount };
        })
        .sort((a, b) => {
            if (a.hasCompleted && !b.hasCompleted) return -1;
            if (!a.hasCompleted && b.hasCompleted) return 1;
            if (a.hasCompleted && b.hasCompleted) {
                return a.netScore - b.netScore || b.trucksClosed - a.trucksClosed || b.inProgressCount - a.inProgressCount;
            }
            return b.inProgressCount - a.inProgressCount;
        });
}

async function awardShiftEndLeaderboardPoints(triggerReason = 'Queue Sequence End of Shift', options = {}) {
    try {
        const { effectiveCutoff, cycleToday } = await getCurrentShiftCutoff();
        const rows = Array.isArray(options.rowsOverride)
            ? options.rowsOverride
            : await getActiveShiftSapTrucks(effectiveCutoff, cycleToday);
        const useNewRewards = await isNewPointsRewardsActive();
        const rewardTable = useNewRewards ? SHIFT_RANK_REWARDS : SHIFT_LEGACY_REWARDS;

        const state = await getSavedShiftPoints();
        if (!Array.isArray(state.history)) state.history = [];

        const ranked = rankSapRows(rows, useNewRewards);

        // Never wipe saved shift points if the shift window has no completed/on-duty docs yet
        if (ranked.length === 0) {
            if (options.cycleDate && state.lastAwardedCycleDate !== options.cycleDate) {
                state.lastAwardedCycleDate = options.cycleDate;
                await run(
                    `INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`,
                    [SAP_POINTS_EPOCH_Key, JSON.stringify(state)]
                );
            }
            return {
                state,
                record: null,
                skipped: true,
                message: 'No completed or on-duty SAP docs found for the active shift window. Existing shift points were preserved.'
            };
        }

        const previousScores = { ...(state.scores || {}) };
        const previousSpent = { ...(state.spent || {}) };

        // At End of Shift (3:00 PM Automatic Cycle or Admin Queue Reset):
        // Old accumulated shift power & spent power from the finished shift expire (reset to 0),
        // and only the newly awarded Top 1-8 End-of-Shift Power carries into the new shift!
        const freshScores = {};
        const awarded = [];
        ranked.slice(0, rewardTable.length).forEach((item, idx) => {
            const pts = rewardTable[idx] || 0;
            if (pts > 0) {
                freshScores[item.name] = pts;
                awarded.push({
                    rank: idx + 1,
                    name: item.name,
                    pointsAdded: pts,
                    totalShiftPoints: pts,
                    status: item.hasCompleted
                        ? (item.inProgressCount > 0 ? 'Processed + On Duty' : 'Processed Docs')
                        : 'On Duty (Processing Docs)'
                });
            }
        });

        state.scores = freshScores;
        state.spent = {};
        if (options.cycleDate) state.lastAwardedCycleDate = options.cycleDate;

        const record = {
            at: new Date().toISOString(),
            reason: triggerReason,
            newRewardsActive: useNewRewards,
            cycleDate: options.cycleDate || cycleToday,
            previousScores,
            previousSpent,
            awarded
        };
        state.history.unshift(record);
        state.history = state.history.slice(0, 20);

        await run(
            `INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`,
            [SAP_POINTS_EPOCH_Key, JSON.stringify(state)]
        );

        invalidateSapLeaderboardCache();
        io.emit('sap_shift_points_awarded', { record, scores: state.scores });
        return { state, record, skipped: false };
    } catch (err) {
        console.error('awardShiftEndLeaderboardPoints error:', err);
        return null;
    }
}

let auto3pmAwardInFlight = false;
let lastCheckedAuto3pmCycleDate = null;

async function checkAndAutoAwardCompleted3pmShift() {
    const currentCycleDate = getTodayString(15);
    if (lastCheckedAuto3pmCycleDate === currentCycleDate) return { ran: false };
    if (auto3pmAwardInFlight) return { ran: false };
    auto3pmAwardInFlight = true;
    try {
        const currentCutoffIso = new Date(`${currentCycleDate}T15:00:00+08:00`).toISOString();
        const prevStartMs = new Date(currentCutoffIso).getTime() - 24 * 60 * 60 * 1000;
        const prevStartIso = new Date(prevStartMs).toISOString();
        const prevCycleDate = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Asia/Manila',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        }).format(new Date(prevStartMs));

        if (prevCycleDate < AUTO_3PM_CYCLE_START_DATE) {
            lastCheckedAuto3pmCycleDate = currentCycleDate;
            return { ran: false };
        }

        const state = await getSavedShiftPoints();
        if (state.lastAwardedCycleDate === prevCycleDate) {
            lastCheckedAuto3pmCycleDate = currentCycleDate;
            return { ran: false };
        }

        const windowRows = await getCycleWindowSapTrucks(prevStartIso, currentCutoffIso);
        const result = await awardShiftEndLeaderboardPoints(
            `Automatic 3:00 PM End of Shift (${prevCycleDate} 3:00 PM – ${currentCycleDate} 3:00 PM)`,
            { rowsOverride: windowRows, cycleDate: prevCycleDate }
        );
        lastCheckedAuto3pmCycleDate = currentCycleDate;
        return { ran: true, prevCycleDate, result };
    } catch (err) {
        console.error('checkAndAutoAwardCompleted3pmShift error:', err);
        return { ran: false, error: err.message };
    } finally {
        auto3pmAwardInFlight = false;
    }
}

app.get('/api/sap-leaderboard', requireAuth, async (req, res) => {
    try {
        const isSapUser = req.user.role === 'sapanalyst' || String(req.user.username || '').toLowerCase() === 'sapanalyst';
        if (!isSapUser) {
            return res.status(403).json({ success: false, error: 'Access Denied: SAP Analyst (sapanalyst) user ID only.' });
        }

        // Automatically process finished 3:00 PM -> 3:00 PM Dispatcher Queue cycle if 3:00 PM just passed
        await checkAndAutoAwardCompleted3pmShift();

        const period = req.query.period === 'weekly' ? 'weekly' : 'daily';
        const includeHistory = req.query.includeHistory === '1';
        const now = Date.now();
        const cacheKey = period;
        const tsKey = period + 'Ts';
        const cycleTodayForEtag = getTodayString(15);
        const etag = `"lb-v${sapLeaderboardVersion}-${period}-${cycleTodayForEtag}"`;

        if (!includeHistory) {
            res.setHeader('Cache-Control', 'private, no-cache, must-revalidate');
            res.setHeader('ETag', etag);
            if (req.headers['if-none-match'] === etag) {
                return res.status(304).end();
            }
        }

        // Ultra-low bandwidth RAM cache: 10-minute TTL (auto-invalidated on any SAP doc update or shift reset)
        // Guarantees 0 redundant Supabase database queries even with multiple active tabs
        if (sapLeaderboardCache[cacheKey] && sapLeaderboardCache[cacheKey].cycleDate === cycleTodayForEtag && (now - sapLeaderboardCache[tsKey] < LIVE_CACHE_TTL_MS)) {
            if (includeHistory) {
                const st = await getSavedShiftPoints();
                return res.json({ ...sapLeaderboardCache[cacheKey], shiftHistory: (st.history || []).slice(0, 10) });
            }
            return res.json(sapLeaderboardCache[cacheKey]);
        }

        const { effectiveCutoff, cycleToday } = await getCurrentShiftCutoff();
        const newRewardsActive = await isNewPointsRewardsActive();
        let rows = [];

        if (period === 'daily') {
            rows = await getActiveShiftSapTrucks(effectiveCutoff, cycleToday);
            if (!newRewardsActive) {
                rows = rows.filter(t => t.sap_analyst && t.sap_doc_start && t.sap_doc_end);
            }
        } else {
            const startDate = getDateDaysAgo(6);
            rows = await all(
                newRewardsActive
                    ? `SELECT id, queue, date, status, sap_analyst, sap_doc_start, sap_doc_end, remarks
                       FROM trucks
                       WHERE date >= ? AND date >= '2026-11-30'
                         AND sap_analyst IS NOT NULL AND (status IS NULL OR status != 'Cancelled')
                       ORDER BY id ASC`
                    : `SELECT id, queue, date, status, sap_analyst, sap_doc_start, sap_doc_end, remarks
                       FROM trucks
                       WHERE date >= ? AND date >= '2026-11-30'
                         AND sap_analyst IS NOT NULL AND sap_doc_start IS NOT NULL AND sap_doc_end IS NOT NULL
                       ORDER BY id ASC`,
                [startDate]
            );
        }

        const shiftPointsState = await getSavedShiftPoints();

        const payload = {
            success: true,
            period,
            cycleDate: cycleToday,
            effectiveCutoff,
            newRewardsActive,
            autoAwardOn3pmReset: true,
            manualEndShiftDisabled: true,
            lastAwardedCycleDate: shiftPointsState.lastAwardedCycleDate || null,
            newRewardsStartDate: NEW_REWARDS_START_DATE,
            activeShiftRewards: newRewardsActive ? SHIFT_RANK_REWARDS : SHIFT_LEGACY_REWARDS,
            trucks: rows,
            shiftPoints: shiftPointsState.scores || {},
            spentPoints: shiftPointsState.spent || {},
            lastShiftAward: (shiftPointsState.history && shiftPointsState.history[0]) || null
        };
        sapLeaderboardCache[cacheKey] = payload;
        sapLeaderboardCache[tsKey] = now;
        if (includeHistory) {
            return res.json({ ...payload, shiftHistory: (shiftPointsState.history || []).slice(0, 10) });
        }
        res.json(payload);
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// -------------------------------------------------------------
// EXECUTIVE SAP ANALYST PERFORMANCE STATISTICS API (Admin & SAP Analyst)
// 100% live & historical database aggregation, zero game references,
// 10-min write-invalidated RAM cache + ETag 304 for ultra-low Supabase egress
// -------------------------------------------------------------
function getShiftCycleDateFromRow(row) {
    const rawTs = row.arrival_timestamp || row.created_at;
    if (rawTs) {
        const ms = Date.parse(rawTs);
        if (!Number.isNaN(ms)) {
            const shifted = new Date(ms - 15 * 60 * 60 * 1000);
            return new Intl.DateTimeFormat('en-CA', {
                timeZone: 'Asia/Manila',
                year: 'numeric',
                month: '2-digit',
                day: '2-digit'
            }).format(shifted);
        }
    }
    const d = String(row.date || '').slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : getTodayString(15);
}

function computePercentile(sortedArr, p) {
    if (!sortedArr.length) return null;
    const idx = (sortedArr.length - 1) * p;
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    if (lo === hi) return sortedArr[lo];
    return sortedArr[lo] + (sortedArr[hi] - sortedArr[lo]) * (idx - lo);
}

function clampScore(val, min = 40, max = 99) {
    return Math.round(Math.max(min, Math.min(max, val)));
}

// Determine Freight Order complexity strictly from logged D.O. & Product counts (1-15)
// using combined Load Index = (D.O. * 2) + Products:
//   Light (1-4) -> <= 7m | Standard (5-10) -> <= 15m | Medium (11-16) -> <= 20m
//   Heavy (17-22) -> <= 25m | Extra Heavy (23-28) -> <= 30m | Super Heavy (29-34+) -> <= 35m
// Older records without D.O./Product counts use the neutral 15m baseline.
function classifyFreightOrderComplexity(row) {
    const doCnt = Number(row.sap_do_count) || 0;
    const prodCnt = Number(row.sap_product_count) || 0;

    if (doCnt > 0 || prodCnt > 0) {
        const effDo = doCnt || 1;
        const effProd = prodCnt || 1;
        const loadIndex = (effDo * 2) + effProd;
        if (loadIndex >= 29) {
            return { tier: 'superHeavy', onTimeTarget: 35.0, fastTarget: 23.0, weight: 1.7 };
        }
        if (loadIndex >= 23) {
            return { tier: 'extraHeavy', onTimeTarget: 30.0, fastTarget: 20.0, weight: 1.55 };
        }
        if (loadIndex >= 17) {
            return { tier: 'heavy', onTimeTarget: 25.0, fastTarget: 16.0, weight: 1.4 };
        }
        if (loadIndex >= 11) {
            return { tier: 'medium', onTimeTarget: 20.0, fastTarget: 13.0, weight: 1.25 };
        }
        if (loadIndex >= 5) {
            return { tier: 'standard', onTimeTarget: 15.0, fastTarget: 10.0, weight: 1.1 };
        }
        return { tier: 'light', onTimeTarget: 7.0, fastTarget: 5.0, weight: 1.0 };
    }

    return { tier: null, onTimeTarget: 15.0, fastTarget: 10.0, weight: 1.0 };
}

function getWeekBucketKey(dateStr) {
    const m = String(dateStr || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return String(dateStr || '');
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    const dayNum = d.getUTCDay() || 7; // Monday=1 .. Sunday=7
    d.setUTCDate(d.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
    return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function rankGroupRowsObjective(groupRows, periodType = 'day') {
    const byName = {};
    (groupRows || []).forEach(r => {
        const n = String(r.sap_analyst || '').trim();
        const s = parseTimeStrToMinsServer(r.sap_doc_start);
        const e = parseTimeStrToMinsServer(r.sap_doc_end);
        if (!n || s === null || e === null) return;
        let diff = e - s;
        if (diff < 0) diff += 1440;
        if (diff < 0.1 || diff > 360) return;
        const cx = classifyFreightOrderComplexity(r);
        if (!byName[n]) byName[n] = { name: n, durs: [], slaHits: 0, fastHits: 0, weighted: 0 };
        byName[n].durs.push(diff);
        byName[n].weighted += cx.weight;
        if (diff <= cx.onTimeTarget) byName[n].slaHits++;
        if (diff <= cx.fastTarget) byName[n].fastHits++;
    });
    const list = Object.values(byName);
    if (list.length === 0) return [];
    const maxWeighted = Math.max(1, ...list.map(x => x.weighted));
    const maxDocs = Math.max(1, ...list.map(x => x.durs.length));

    // Strict NBA-style minimum volume qualification (no partial/low-volume week/day handouts)
    let minDocsRequired = 3;
    if (periodType === 'day') {
        minDocsRequired = Math.max(3, Math.ceil(maxDocs * 0.30));
    } else if (periodType === 'week') {
        minDocsRequired = Math.max(10, Math.ceil(maxDocs * 0.35));
    } else if (periodType === 'month') {
        minDocsRequired = Math.max(25, Math.ceil(maxDocs * 0.40));
    }

    const qualified = list.filter(x => x.durs.length >= minDocsRequired);
    if (qualified.length === 0) return [];
    const pool = qualified;

    return pool.map(x => {
        const cnt = x.durs.length;
        const mean = x.durs.reduce((a, b) => a + b, 0) / cnt;
        const sla = (x.slaHits / cnt) * 100;
        const fast = (x.fastHits / cnt) * 100;
        const variance = x.durs.reduce((acc, v) => acc + Math.pow(v - mean, 2), 0) / cnt;
        const sd = Math.sqrt(variance);
        const volRatio = x.weighted / maxWeighted;
        const score =
            clampScore(99 - Math.max(0, mean - 8) * 1.1, 68, 99) * 0.25 +
            clampScore(45 + volRatio * 54, 45, 99) * 0.30 +
            clampScore(62 + sla * 0.37, 62, 99) * 0.25 +
            clampScore(98 - Math.max(0, sd - 3) * 0.85, 68, 98) * 0.10 +
            clampScore(65 + fast * 0.42, 65, 99) * 0.10;
        return { name: x.name, score, cnt, mean };
    }).sort((a, b) => (b.score - a.score) || (b.cnt - a.cnt) || (a.mean - b.mean));
}

function computeAllTimeHonorsTally(allValidRows) {
    const byDay = {};
    const byWeek = {};
    const byMonth = {};
    (allValidRows || []).forEach(r => {
        if (!r.sap_doc_start || !r.sap_doc_end) return;
        const sd = getShiftCycleDateFromRow(r);
        const wk = getWeekBucketKey(sd);
        const mo = sd.slice(0, 7);
        if (!byDay[sd]) byDay[sd] = [];
        if (!byWeek[wk]) byWeek[wk] = [];
        if (!byMonth[mo]) byMonth[mo] = [];
        byDay[sd].push(r);
        byWeek[wk].push(r);
        byMonth[mo].push(r);
    });

    const dayWins = {};
    const weekWins = {};
    const monthWins = {};
    const podiums = {};

    Object.values(byDay).forEach(rows => {
        const ranked = rankGroupRowsObjective(rows, 'day');
        ranked.forEach((item, idx) => {
            if (idx === 0) dayWins[item.name] = (dayWins[item.name] || 0) + 1;
            if (idx < 3) podiums[item.name] = (podiums[item.name] || 0) + 1;
        });
    });
    Object.values(byWeek).forEach(rows => {
        const ranked = rankGroupRowsObjective(rows, 'week');
        if (ranked[0]) weekWins[ranked[0].name] = (weekWins[ranked[0].name] || 0) + 1;
    });
    Object.values(byMonth).forEach(rows => {
        const ranked = rankGroupRowsObjective(rows, 'month');
        if (ranked[0]) monthWins[ranked[0].name] = (monthWins[ranked[0].name] || 0) + 1;
    });

    return { dayWins, weekWins, monthWins, podiums };
}

function buildSapExecutiveStats(rows, honorsTally = null) {
    const byAnalyst = {};
    const byShift = {};

    (rows || []).forEach(r => {
        const name = String(r.sap_analyst || '').trim();
        if (!name) return;
        const shiftDate = getShiftCycleDateFromRow(r);

        if (!byAnalyst[name]) {
            byAnalyst[name] = {
                name,
                rawDurs: [],
                effDurs: [],
                inProgress: 0,
                slaHits: 0,
                fastHits: 0,
                weightedSum: 0,
                totalDos: 0,
                totalProducts: 0,
                doTruckCount: 0,
                prodTruckCount: 0,
                doLoggedMins: 0,
                doLoggedCount: 0,
                tiers: { superHeavy: [], extraHeavy: [], heavy: [], medium: [], standard: [], light: [] },
                overSlaTotal: 0,
                overSlaDocumented: 0,
                shifts: {} // shiftDate -> { docs, effSum, slaHits }
            };
        }

        const rec = byAnalyst[name];
        const isCompleted = !!(r.sap_doc_start && r.sap_doc_end);
        if (isCompleted) {
            const s = parseTimeStrToMinsServer(r.sap_doc_start);
            const e = parseTimeStrToMinsServer(r.sap_doc_end);
            if (s === null || e === null) return;
            let diff = e - s;
            if (diff < 0) diff += 1440;
            if (diff < 0.1 || diff > 360) return;

            const cx = classifyFreightOrderComplexity(r);
            const hasNote = !!(r.remarks && String(r.remarks).trim().length >= 3);
            const isSla = diff <= cx.onTimeTarget;
            const isFast = diff <= cx.fastTarget;

            rec.rawDurs.push(diff);
            rec.effDurs.push(diff);
            rec.weightedSum += cx.weight;
            if (cx.tier && rec.tiers[cx.tier]) rec.tiers[cx.tier].push(diff);

            const doCnt = Number(r.sap_do_count) || 0;
            const prodCnt = Number(r.sap_product_count) || 0;
            if (doCnt > 0) {
                rec.totalDos += doCnt;
                rec.doTruckCount++;
                rec.doLoggedMins += diff;
                rec.doLoggedCount += doCnt;
            }
            if (prodCnt > 0) {
                rec.totalProducts += prodCnt;
                rec.prodTruckCount++;
            }

            if (isSla) rec.slaHits++;
            if (isFast) rec.fastHits++;
            if (!isSla) {
                rec.overSlaTotal++;
                if (hasNote) rec.overSlaDocumented++;
            }

            if (!rec.shifts[shiftDate]) {
                rec.shifts[shiftDate] = { docs: 0, effSum: 0, slaHits: 0 };
            }
            rec.shifts[shiftDate].docs++;
            rec.shifts[shiftDate].effSum += diff;
            if (isSla) rec.shifts[shiftDate].slaHits++;

            if (!byShift[shiftDate]) byShift[shiftDate] = [];
            byShift[shiftDate].push(r);
        } else if (r.status !== 'Departed' && r.status !== 'Cancelled') {
            rec.inProgress++;
        }
    });

    // Historical shift #1 wins (Day / Week / Month) & Top-3 podiums
    const tally = honorsTally || computeAllTimeHonorsTally(rows);
    const dayWins = tally.dayWins || {};
    const weekWins = tally.weekWins || {};
    const monthWins = tally.monthWins || {};
    const podiums = tally.podiums || {};

    const list = Object.values(byAnalyst).filter(a => a.effDurs.length > 0 || a.inProgress > 0);
    const maxWeightedDpg = Math.max(
        1,
        ...list.map(a => {
            const gp = Object.keys(a.shifts).length || 1;
            return a.weightedSum / gp;
        })
    );

    const analysts = list.map(a => {
        const totalDocs = a.effDurs.length;
        const shiftDates = Object.keys(a.shifts).sort();
        const gp = shiftDates.length;
        const dpg = gp > 0 ? totalDocs / gp : 0;

        if (totalDocs === 0) {
            return {
                name: a.name,
                hasCompleted: false,
                totalDocs: 0,
                inProgress: a.inProgress,
                gp: 0,
                dpg: 0,
                avgMin: null,
                rawAvgMin: null,
                medianMin: null,
                p90Min: null,
                bestMin: null,
                stdDev: null,
                netScore: null,
                slaPct: 0,
                fastPct: 0,
                urgentDocs: 0,
                clutchPct: null,
                overSlaTotal: 0,
                remarksPct: null,
                dayWins: 0,
                weekWins: 0,
                monthWins: 0,
                podiums: 0,
                ovr: 0,
                tier: 'In Progress',
                attrs: { Speed: 0, Volume: 0, SLA: 0, Consistency: 0, Express: 0 },
                gameLog: []
            };
        }

        const sortedEff = [...a.effDurs].sort((x, y) => x - y);
        const sortedRaw = [...a.rawDurs].sort((x, y) => x - y);
        const effMean = a.effDurs.reduce((x, y) => x + y, 0) / totalDocs;
        const rawMean = a.rawDurs.reduce((x, y) => x + y, 0) / totalDocs;
        const medianMin = computePercentile(sortedRaw, 0.5);
        const p90Min = computePercentile(sortedRaw, 0.9);
        const bestMin = sortedRaw[0];

        const variance = a.effDurs.reduce((acc, v) => acc + Math.pow(v - effMean, 2), 0) / totalDocs;
        const stdDev = Math.sqrt(variance);
        const netScore = Math.max(1.0, effMean - totalDocs * 0.3);

        const slaPct = (a.slaHits / totalDocs) * 100;
        const fastPct = (a.fastHits / totalDocs) * 100;
        const remarksPct = a.overSlaTotal > 0 ? Number(((a.overSlaDocumented / a.overSlaTotal) * 100).toFixed(1)) : 100.0;
        const weightedDpg = gp > 0 ? (a.weightedSum / gp) : 0;

        // Transparent 0-99 Executive Performance Sub-Scores (strictly based on Average Speed
        // to enforce timely Document End discipline, calibrated to real MHC plant benchmarks)
        const maxTotalDocs = Math.max(1, ...list.map(x => x.effDurs.length));
        const totalVolShare = totalDocs / maxTotalDocs;
        const dpgShare = weightedDpg / maxWeightedDpg;
        const blendedVolShare = (dpgShare * 0.6) + (totalVolShare * 0.4);
        const speedScore = clampScore(99 - Math.max(0, effMean - 8) * 1.1, 68, 99);
        const volumeScore = clampScore(45 + blendedVolShare * 54, 45, 99);
        const slaScore = clampScore(62 + slaPct * 0.37, 62, 99);
        const consistencyScore = clampScore(98 - Math.max(0, stdDev - 3) * 0.85, 68, 98);
        const expressScore = clampScore(65 + fastPct * 0.42, 65, 99);

        const rawOvr =
            speedScore * 0.25 +
            volumeScore * 0.30 +
            slaScore * 0.25 +
            consistencyScore * 0.10 +
            expressScore * 0.10;

        // Sample-size reliability adjustment: prevents low-volume accounts (e.g. 2-5 total docs)
        // from outranking full-time analysts with 100-200+ completed docs
        const minFullSample = maxTotalDocs >= 20 ? 15 : Math.min(maxTotalDocs, 5);
        const reliability = minFullSample > 0 ? Math.min(1, totalDocs / minFullSample) : 1;
        const ovr = clampScore(58 + (rawOvr - 58) * (0.35 + 0.65 * reliability), 55, 99);

        let tier = 'Developing';
        if (ovr >= 90) tier = 'Elite Performer';
        else if (ovr >= 84) tier = 'High Performer';
        else if (ovr >= 78) tier = 'Solid Contributor';

        const gameLog = shiftDates.slice(-7).map(sd => {
            const st = a.shifts[sd];
            return {
                shiftDate: sd,
                docs: st.docs,
                avgMin: Number((st.effSum / st.docs).toFixed(1)),
                slaPct: Number(((st.slaHits / st.docs) * 100).toFixed(1))
            };
        });

        const avgTier = arr => arr.length > 0 ? Number((arr.reduce((x, y) => x + y, 0) / arr.length).toFixed(1)) : null;

        return {
            name: a.name,
            hasCompleted: true,
            totalDocs,
            inProgress: a.inProgress,
            gp,
            dpg: Number(dpg.toFixed(1)),
            totalDos: a.totalDos,
            totalProducts: a.totalProducts,
            avgDoPerTruck: a.doTruckCount > 0 ? Number((a.totalDos / a.doTruckCount).toFixed(1)) : null,
            avgProdPerTruck: a.prodTruckCount > 0 ? Number((a.totalProducts / a.prodTruckCount).toFixed(1)) : null,
            avgMinPerDo: a.doLoggedCount > 0 ? Number((a.doLoggedMins / a.doLoggedCount).toFixed(1)) : null,
            tiers: {
                superHeavy: { count: a.tiers.superHeavy.length, avgMin: avgTier(a.tiers.superHeavy) },
                extraHeavy: { count: a.tiers.extraHeavy.length, avgMin: avgTier(a.tiers.extraHeavy) },
                heavy: { count: a.tiers.heavy.length, avgMin: avgTier(a.tiers.heavy) },
                medium: { count: a.tiers.medium.length, avgMin: avgTier(a.tiers.medium) },
                standard: { count: a.tiers.standard.length, avgMin: avgTier(a.tiers.standard) },
                light: { count: a.tiers.light.length, avgMin: avgTier(a.tiers.light) }
            },
            avgMin: Number(effMean.toFixed(1)),
            rawAvgMin: Number(rawMean.toFixed(1)),
            medianMin: Number(medianMin.toFixed(1)),
            p90Min: Number(p90Min.toFixed(1)),
            bestMin: Number(bestMin.toFixed(1)),
            stdDev: Number(stdDev.toFixed(1)),
            netScore: Number(netScore.toFixed(1)),
            slaPct: Number(slaPct.toFixed(1)),
            fastPct: Number(fastPct.toFixed(1)),
            overSlaTotal: a.overSlaTotal,
            remarksPct,
            dayWins: dayWins[a.name] || 0,
            weekWins: weekWins[a.name] || 0,
            monthWins: monthWins[a.name] || 0,
            podiums: podiums[a.name] || 0,
            ovr,
            tier,
            attrs: {
                Speed: speedScore,
                Workload: volumeScore,
                'On-Time': slaScore,
                Consistency: consistencyScore,
                'Fast-Track': expressScore
            },
            gameLog
        };
    }).sort((a, b) => {
        if (a.hasCompleted && !b.hasCompleted) return -1;
        if (!a.hasCompleted && b.hasCompleted) return 1;
        return (b.ovr - a.ovr) || (b.totalDocs - a.totalDocs) || ((a.avgMin ?? 999) - (b.avgMin ?? 999));
    });

    const completedAnalysts = analysts.filter(a => a.hasCompleted);
    const allEff = list.flatMap(a => a.effDurs);
    const allRaw = list.flatMap(a => a.rawDurs);
    const totalDocsAll = allEff.length;
    const teamAvgMin = totalDocsAll > 0 ? Number((allEff.reduce((x, y) => x + y, 0) / totalDocsAll).toFixed(1)) : null;
    const teamRawAvgMin = totalDocsAll > 0 ? Number((allRaw.reduce((x, y) => x + y, 0) / totalDocsAll).toFixed(1)) : null;
    const teamSlaHits = list.reduce((acc, a) => acc + a.slaHits, 0);
    const teamFastHits = list.reduce((acc, a) => acc + a.fastHits, 0);

    return {
        analysts,
        teamSummary: {
            activeAnalysts: completedAnalysts.length,
            totalDocs: totalDocsAll,
            totalShifts: Object.keys(byShift).length,
            avgMin: teamAvgMin,
            rawAvgMin: teamRawAvgMin,
            slaPct: totalDocsAll > 0 ? Number(((teamSlaHits / totalDocsAll) * 100).toFixed(1)) : 0,
            fastPct: totalDocsAll > 0 ? Number(((teamFastHits / totalDocsAll) * 100).toFixed(1)) : 0
        }
    };
}

app.get('/api/sap-stats', requireAuth, async (req, res) => {
    try {
        const userRole = String(req.user.role || '').toLowerCase();
        const userName = String(req.user.username || '').toLowerCase();
        const isAuthorized = userRole === 'admin' || userRole === 'sapanalyst' || userName === 'sapanalyst';
        if (!isAuthorized) {
            return res.status(403).json({ success: false, error: 'Access Denied: Authorized for Admin and SAP Analyst only.' });
        }

        const allowedRanges = new Set(['daily', 'weekly', 'monthly', 'all']);
        const range = allowedRanges.has(String(req.query.range || '').toLowerCase())
            ? String(req.query.range).toLowerCase()
            : 'monthly';

        const cycleToday = getTodayString(15);
        const actualToday = getActualDateString();
        const etag = `"sapstats-w4-v${sapStatsVersion}-${range}-${cycleToday}"`;

        res.setHeader('Cache-Control', 'private, no-cache, must-revalidate');
        res.setHeader('ETag', etag);
        if (req.headers['if-none-match'] === etag) {
            return res.status(304).end();
        }

        const now = Date.now();
        if (
            sapStatsSnapshotCache &&
            sapStatsSnapshotCache.version === sapStatsVersion &&
            sapStatsSnapshotCache.cycleDate === cycleToday &&
            (now - sapStatsSnapshotCache.ts < SAP_STATS_CACHE_TTL_MS) &&
            sapStatsSnapshotCache.payloads[range]
        ) {
            return res.json(sapStatsSnapshotCache.payloads[range]);
        }

        // ONE ultra-lean query for completed SAP docs only (8 minimal columns),
        // shared across ALL 4 timeframes in RAM for 30 mins (near-zero Supabase egress)
        const allRows = await all(
            `SELECT date, sap_analyst, sap_do_count, sap_product_count, sap_doc_start, sap_doc_end, remarks, arrival_timestamp
             FROM trucks
             WHERE sap_analyst IS NOT NULL
               AND sap_doc_start IS NOT NULL
               AND sap_doc_end IS NOT NULL
               AND (status IS NULL OR status != 'Cancelled')`
        );
        const validRows = allRows.filter(r => r.sap_analyst && String(r.sap_analyst).trim().length > 0);

        const weekStart = getDateDaysAgo(6);
        const monthPrefix = actualToday.slice(0, 7); // YYYY-MM
        const thirtyDaysAgo = getDateDaysAgo(29);

        // Partition rows by shift cycle date
        const dailyRowsCurrent = validRows.filter(r => getShiftCycleDateFromRow(r) === cycleToday);
        const weeklyRows = validRows.filter(r => getShiftCycleDateFromRow(r) >= weekStart);
        let monthlyRows = validRows.filter(r => getShiftCycleDateFromRow(r).startsWith(monthPrefix));
        let monthLabel = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'Asia/Manila' }).format(new Date());
        if (monthlyRows.filter(r => r.sap_doc_start && r.sap_doc_end).length === 0) {
            monthlyRows = validRows.filter(r => getShiftCycleDateFromRow(r) >= thirtyDaysAgo);
            monthLabel = 'Past 30 Days';
        }

        // Determine Best SAP of the Day (current shift, or fallback to latest shift with completed docs)
        let bestDayShiftDate = cycleToday;
        let bestDayIsFallback = false;
        let bestDayRows = dailyRowsCurrent;
        if (bestDayRows.filter(r => r.sap_doc_start && r.sap_doc_end).length === 0) {
            const completedShiftDates = [...new Set(
                validRows
                    .filter(r => r.sap_doc_start && r.sap_doc_end)
                    .map(r => getShiftCycleDateFromRow(r))
            )].sort();
            if (completedShiftDates.length > 0) {
                bestDayShiftDate = completedShiftDates[completedShiftDates.length - 1];
                bestDayRows = validRows.filter(r => getShiftCycleDateFromRow(r) === bestDayShiftDate);
                bestDayIsFallback = true;
            }
        }

        // Compute cumulative honors tally across all recorded history (Day / Week / Month #1 wins)
        const globalHonorsTally = computeAllTimeHonorsTally(validRows);

        // Compute Honors purely from objective SAP work stats with strict minimum volume qualification
        const pickQualifiedWinner = (analystsList, periodType) => {
            const completed = (analystsList || []).filter(a => a.hasCompleted);
            if (!completed.length) return null;
            const maxDocs = Math.max(1, ...completed.map(a => a.totalDocs));
            let minDocs = 3;
            if (periodType === 'day') minDocs = Math.max(3, Math.ceil(maxDocs * 0.30));
            else if (periodType === 'week') minDocs = Math.max(10, Math.ceil(maxDocs * 0.35));
            else if (periodType === 'month') minDocs = Math.max(25, Math.ceil(maxDocs * 0.40));
            const qualified = completed.filter(a => a.totalDocs >= minDocs);
            if (qualified.length > 0) return qualified[0];
            // Only allow fallback on current active day if shift just started
            return periodType === 'day' ? completed[0] : null;
        };

        const dayStats = buildSapExecutiveStats(bestDayRows, globalHonorsTally);
        const dayWinner = pickQualifiedWinner(dayStats.analysts, 'day');
        const bestOfDay = dayWinner
            ? {
                name: dayWinner.name,
                shiftDate: bestDayShiftDate,
                isFallback: bestDayIsFallback,
                docs: dayWinner.totalDocs,
                avgMin: dayWinner.avgMin,
                slaPct: dayWinner.slaPct,
                ovr: dayWinner.ovr
            }
            : null;

        const weekStats = buildSapExecutiveStats(weeklyRows, globalHonorsTally);
        const weekWinner = pickQualifiedWinner(weekStats.analysts, 'week');
        const analystOfWeek = weekWinner
            ? {
                name: weekWinner.name,
                periodLabel: `${weekStart} to ${actualToday}`,
                docs: weekWinner.totalDocs,
                dpg: weekWinner.dpg,
                avgMin: weekWinner.avgMin,
                slaPct: weekWinner.slaPct,
                ovr: weekWinner.ovr
            }
            : null;

        const monthStats = buildSapExecutiveStats(monthlyRows, globalHonorsTally);
        const monthWinner = pickQualifiedWinner(monthStats.analysts, 'month');
        const mvpOfMonth = monthWinner
            ? {
                name: monthWinner.name,
                periodLabel: monthLabel,
                docs: monthWinner.totalDocs,
                dpg: monthWinner.dpg,
                avgMin: monthWinner.avgMin,
                slaPct: monthWinner.slaPct,
                dayWins: monthWinner.dayWins,
                ovr: monthWinner.ovr
            }
            : null;

        // Pre-build all 4 timeframe payloads from the single query so switching tabs costs 0 DB queries
        const allDates = validRows.map(r => getShiftCycleDateFromRow(r)).sort();
        const allLabel = allDates.length > 0 ? `All-Time (${allDates[0]} – ${allDates[allDates.length - 1]})` : 'All-Time';
        const allStats = buildSapExecutiveStats(validRows, globalHonorsTally);
        const generatedAt = new Date().toISOString();
        const honors = { bestOfDay, analystOfWeek, mvpOfMonth };

        const payloads = {
            daily: {
                success: true,
                range: 'daily',
                rangeLabel: bestDayIsFallback ? `Latest Shift (${bestDayShiftDate})` : `Current Shift (${cycleToday})`,
                cycleDate: cycleToday,
                generatedAt,
                honors,
                teamSummary: dayStats.teamSummary,
                analysts: dayStats.analysts
            },
            weekly: {
                success: true,
                range: 'weekly',
                rangeLabel: `Past 7 Days (${weekStart} – ${actualToday})`,
                cycleDate: cycleToday,
                generatedAt,
                honors,
                teamSummary: weekStats.teamSummary,
                analysts: weekStats.analysts
            },
            monthly: {
                success: true,
                range: 'monthly',
                rangeLabel: monthLabel,
                cycleDate: cycleToday,
                generatedAt,
                honors,
                teamSummary: monthStats.teamSummary,
                analysts: monthStats.analysts
            },
            all: {
                success: true,
                range: 'all',
                rangeLabel: allLabel,
                cycleDate: cycleToday,
                generatedAt,
                honors,
                teamSummary: allStats.teamSummary,
                analysts: allStats.analysts
            }
        };

        sapStatsSnapshotCache = { version: sapStatsVersion, cycleDate: cycleToday, ts: now, payloads };
        res.json(payloads[range]);
    } catch (err) {
        console.error('/api/sap-stats error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// API: Spend / Deduct Ultimate Points When Analyst Unleashes Ultimate (SAP Analyst Only)
app.post('/api/sap-leaderboard/spend-points', requireAuth, async (req, res) => {
    try {
        const isSapUser = req.user.role === 'sapanalyst' || String(req.user.username || '').toLowerCase() === 'sapanalyst';
        if (!isSapUser) {
            return res.status(403).json({ success: false, error: 'Access Denied: SAP Analyst (sapanalyst) user ID only.' });
        }
        const { analyst, cost } = req.body || {};
        if (!analyst) return res.status(400).json({ success: false, error: 'Analyst name is required.' });
        const deduct = Math.max(1, parseInt(cost, 10) || 1);

        const state = await getSavedShiftPoints();
        if (!state.spent) state.spent = {};
        state.spent[analyst] = (Number(state.spent[analyst]) || 0) + deduct;

        await run(
            `INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`,
            [SAP_POINTS_EPOCH_Key, JSON.stringify(state)]
        );
        invalidateSapLeaderboardCache();
        io.emit('sap_ulti_points_spent', { analyst, deduct, spentPoints: state.spent });
        res.json({ success: true, analyst, deduct, spentPoints: state.spent });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// API: Reset Saved Shift Points to Zero (Admin Only)
app.post('/api/sap-leaderboard/reset-points', requireAuth, async (req, res) => {
    try {
        if (req.user.role !== 'admin') {
            return res.status(403).json({ success: false, error: 'Access Denied: Only Administrator can reset saved points.' });
        }
        const emptyState = { scores: {}, spent: {}, history: [] };
        await run(
            `INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`,
            [SAP_POINTS_EPOCH_Key, JSON.stringify(emptyState)]
        );
        await run(
            `INSERT OR REPLACE INTO settings (key, value) VALUES ('sap_shift_points', ?)`,
            [JSON.stringify(emptyState)]
        );
        invalidateSapLeaderboardCache();
        io.emit('sap_shift_points_awarded', { record: null, scores: {} });
        res.json({ success: true, message: 'Saved shift points have been reset to 0. Rankings now reflect live truck queue data from 11/30/2026 Q001.' });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// API: Manual End-of-Shift button disabled — Top 1-8 bonus awards automatically at 3:00 PM based on Dispatcher Queue cycle
app.post('/api/sap-leaderboard/end-shift', requireAuth, async (req, res) => {
    return res.status(403).json({
        success: false,
        error: 'Manual End-of-Shift bonus is disabled. Top 1–8 End-of-Shift bonus is now awarded automatically at 3:00 PM based on the 3:00 PM – 3:00 PM Dispatcher Queue cycle.'
    });
});

// API: Restore Previous Shift Points & Ranking from History (Admin or SAP Analyst Only)
app.post('/api/sap-leaderboard/restore-previous-points', requireAuth, async (req, res) => {
    try {
        const isAuthorized = req.user.role === 'admin'
            || req.user.role === 'sapanalyst'
            || String(req.user.username || '').toLowerCase() === 'sapanalyst';
        if (!isAuthorized) {
            return res.status(403).json({ success: false, error: 'Access Denied: Admin or SAP Analyst only.' });
        }

        const { expectedAt, resetSpent, stampCycleDate } = req.body || {};
        const state = await getSavedShiftPoints();
        if (!Array.isArray(state.history) || state.history.length === 0) {
            return res.status(400).json({ success: false, error: 'No shift award history to restore from.' });
        }

        if (expectedAt && state.history[0].at !== expectedAt) {
            return res.status(409).json({
                success: false,
                error: 'Latest shift award timestamp does not match expectedAt.',
                latestAt: state.history[0].at
            });
        }

        const removed = state.history.shift();
        state.lastAwardedQ1Id = (state.history[0] && state.history[0].anchorQ1Id) ? state.history[0].anchorQ1Id : null;
        if (removed && removed.previousScores) {
            state.scores = { ...removed.previousScores };
            state.spent = resetSpent === true ? {} : { ...(removed.previousSpent || {}) };
        } else if (state.history.length > 0 && Array.isArray(state.history[0].awarded)) {
            const restoredScores = {};
            state.history[0].awarded.forEach(a => {
                if (a && a.name) restoredScores[a.name] = Number(a.totalShiftPoints ?? a.pointsAdded ?? 0);
            });
            state.scores = restoredScores;
            state.spent = {};
        } else {
            state.scores = {};
            state.spent = {};
        }
        if (stampCycleDate) {
            state.lastAwardedCycleDate = String(stampCycleDate);
            lastCheckedAuto3pmCycleDate = null;
        }

        await run(
            `INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`,
            [SAP_POINTS_EPOCH_Key, JSON.stringify(state)]
        );
        invalidateSapLeaderboardCache();
        io.emit('sap_shift_points_awarded', { record: state.history[0] || null, scores: state.scores });

        res.json({
            success: true,
            removed,
            restoredScores: state.scores,
            restoredSpent: state.spent,
            activeRecord: state.history[0] || null
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// API: Reports query (PROTECTED)
app.get('/api/reports', requirePermission('reports:view'), async (req, res) => {
    try {
        const { date, start_date, end_date, days } = req.query;
        const reportCacheKey = `${liveDataVersion}-${getActualDateString()}-${date || ''}-${start_date || ''}-${end_date || ''}-${days || ''}`;
        const cachedReport = liveApiCache.reports.get(reportCacheKey);
        if (cachedReport && (Date.now() - cachedReport.ts < LIVE_CACHE_TTL_MS)) {
            return res.json(cachedReport.payload);
        }

        let query = `SELECT * FROM trucks`;
        let params = [];

        if (date) {
            query += ` WHERE date = ?`;
            params.push(date);
        } else if (start_date && end_date) {
            query += ` WHERE date BETWEEN ? AND ?`;
            params.push(start_date, end_date);
        } else if (days) {
            const startDate = getDateDaysAgo(parseInt(days) - 1);
            query += ` WHERE date >= ?`;
            params.push(startDate);
        } else {
            // Default: past 7 days (1 week)
            const startDate = getDateDaysAgo(6);
            query += ` WHERE date >= ?`;
            params.push(startDate);
        }

        query += ` ORDER BY id ASC`;
        const trucks = await all(query, params);
        const payload = { success: true, trucks };
        if (liveApiCache.reports.size >= 15) liveApiCache.reports.clear();
        liveApiCache.reports.set(reportCacheKey, { payload, ts: Date.now() });

        res.json(payload);
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// -------------------------------------------------------------
// BACKUP & AUTO-RESTORE APIS
// -------------------------------------------------------------

// API: Auto-sync cached trucks from client browser to restore if server restarted
app.post('/api/backup/sync', requireAuth, async (req, res) => {
    try {
        const { trucks } = req.body;
        if (!Array.isArray(trucks) || trucks.length === 0) {
            return res.json({ success: true, restored: 0 });
        }

        let restoredCount = 0;
        for (const t of trucks) {
            if (!t.queue || !t.truck_number || !t.date) continue;

            const existing = await get(
                `SELECT id FROM trucks WHERE queue = ? AND date = ? AND truck_number = ?`,
                [t.queue, t.date, t.truck_number]
            );

            if (!existing) {
                await run(
                    `INSERT INTO trucks (
                        queue, date, truck_number, driver_name, company, contact,
                        load_type, destination, reference, priority, loading_door,
                        arrival_time, arrival_timestamp, called_time, called_timestamp,
                        loading_time, loading_timestamp, completed_time, completed_timestamp,
                        departed_time, departed_timestamp, cancelled_time, cancelled_timestamp,
                        status
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        t.queue, t.date, t.truck_number, t.driver_name || '', t.company || '', t.contact || '',
                        t.load_type || '', t.destination || '', t.reference || '', t.priority || 'Standard',
                        t.loading_door || null, t.arrival_time || '', t.arrival_timestamp || '',
                        t.called_time || null, t.called_timestamp || null,
                        t.loading_time || null, t.loading_timestamp || null,
                        t.completed_time || null, t.completed_timestamp || null,
                        t.departed_time || null, t.departed_timestamp || null,
                        t.cancelled_time || null, t.cancelled_timestamp || null,
                        t.status || 'Waiting'
                    ]
                );
                restoredCount++;
            }
        }

        if (restoredCount > 0) {
            io.emit('queue_updated');
        }

        res.json({ success: true, restored: restoredCount });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// API: Export all database records as JSON
app.get('/api/backup/export', requireAuth, async (req, res) => {
    try {
        const trucks = await all(`SELECT * FROM trucks ORDER BY id ASC`);
        res.setHeader('Content-Disposition', `attachment; filename=MHC_Backup_${getTodayString()}.json`);
        res.setHeader('Content-Type', 'application/json');
        res.json({
            system: 'May Harvest Corporation - Dispatch Queuing System',
            exported_at: new Date().toISOString(),
            record_count: trucks.length,
            trucks
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// -------------------------------------------------------------
// ROUTES
// -------------------------------------------------------------
const PUBLIC_DIR = path.join(__dirname, 'public');

app.get('/', (req, res) => res.sendFile('index.html', { root: PUBLIC_DIR }));
app.get('/login', (req, res) => res.sendFile('login.html', { root: PUBLIC_DIR }));
app.get('/register', (req, res) => res.sendFile('index.html', { root: PUBLIC_DIR }));
app.get('/dispatch', (req, res) => res.sendFile('dispatch.html', { root: PUBLIC_DIR }));
app.get('/display', (req, res) => res.sendFile('display.html', { root: PUBLIC_DIR })); // PUBLIC (Trucker view)
app.get('/driver', (req, res) => res.sendFile('display.html', { root: PUBLIC_DIR }));  // PUBLIC (Trucker shortcut)
app.get('/reports', (req, res) => res.sendFile('reports.html', { root: PUBLIC_DIR }));
app.get('/sap-tv', (req, res) => res.sendFile('sap-tv.html', { root: PUBLIC_DIR }));
app.get('/sap-leaderboard', (req, res) => res.sendFile('sap-leaderboard.html', { root: PUBLIC_DIR }));
app.get('/sap-stats', (req, res) => res.sendFile('sap-stats.html', { root: PUBLIC_DIR }));

// WebSockets connection
const ACTIVE_SYSTEM_UPDATE_VERSION = '2026_12_31_v2';
io.on('connection', (socket) => {
    console.log('Client connected:', socket.id);
    socket.emit('system_update_notice', { version: ACTIVE_SYSTEM_UPDATE_VERSION });
    socket.on('disconnect', () => {
        console.log('Client disconnected:', socket.id);
    });
});

process.on('unhandledRejection', (reason) => {
    console.error('[Server] Unhandled Promise Rejection (kept alive):', reason && reason.message ? reason.message : reason);
});

process.on('uncaughtException', (err) => {
    console.error('[Server] Uncaught Exception (kept alive):', err && err.stack ? err.stack : err);
});

// Start Server with safe DB init retry (prevents startup crash on transient Supabase network blips)
async function startServer(attempt = 1) {
    try {
        await initDB();
        setTimeout(() => { checkAndAutoAwardCompleted3pmShift().catch(() => {}); }, 5000);
        setInterval(() => { checkAndAutoAwardCompleted3pmShift().catch(() => {}); }, 60000);
        server.listen(PORT, '0.0.0.0', () => {
            console.log(`====================================================`);
            console.log(`MAY HARVEST CORPORATION - DISPATCH QUEUING SYSTEM`);
            console.log(`====================================================`);
            console.log(`Local Access:        http://localhost:${PORT}`);
            console.log(`Network (LAN) Access: http://192.168.100.81:${PORT}`);
            console.log(`----------------------------------------------------`);
            console.log(`1. Gate Registration: http://192.168.100.81:${PORT}/`);
            console.log(`2. Dispatcher Screen: http://192.168.100.81:${PORT}/dispatch (Protected)`);
            console.log(`3. TV Display Screen: http://192.168.100.81:${PORT}/display  (Public for Truckers)`);
            console.log(`4. Reports Screen:    http://192.168.100.81:${PORT}/reports  (Protected)`);
            console.log(`5. Staff Login:       http://192.168.100.81:${PORT}/login`);
            console.log(`====================================================`);
        });
    } catch (err) {
        console.error(`[Server] initDB failed (attempt ${attempt}):`, err && err.message ? err.message : err);
        if (attempt < 10) {
            setTimeout(() => startServer(attempt + 1), 5000);
        } else {
            console.error('[Server] initDB failed after 10 attempts. Exiting.');
            process.exit(1);
        }
    }
}

startServer();
