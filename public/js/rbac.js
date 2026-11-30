/*
 * rbac.js - Role-based page guard (frontend)
 * Ilagay sa: public/js/rbac.js
 * Idagdag sa <head> ng index.html, dispatch.html at reports.html:
 *     <script src="/js/rbac.js"></script>
 *
 * Paalala: pang-UX lang ito (redirect at pagtatago). Ang tunay na proteksyon
 * ay nasa server.js (requirePermission), kaya hindi ito malulusutan ng DevTools.
 */
(function () {
    // Aling screen ang page na ito? (dapat tugma sa SCREEN_ACCESS sa server.js)
    const path = location.pathname.replace(/\.html$/, '').replace(/\/+$/, '') || '/';
    const PAGE_SCREEN = {
        '/': 'register',
        '/index': 'register',
        '/register': 'register',
        '/dispatch': 'dispatch',
        '/reports': 'reports',
        '/sap-tv': 'sap-tv',
        '/sap-leaderboard': 'sap-leaderboard'
    };
    const screen = PAGE_SCREEN[path];
    if (!screen) return; // login at display (TV) ay hindi binabantayan

    // Itago ang page hanggang makumpirma ang role (iwas "flash" ng content)
    document.documentElement.style.visibility = 'hidden';

    // Hanapin ang login token na itinago ng login.html (64-character hex)
    function findToken() {
        for (const store of [localStorage, sessionStorage]) {
            for (let i = 0; i < store.length; i++) {
                const value = store.getItem(store.key(i));
                if (value && /^[a-f0-9]{64}$/.test(value)) return value;
            }
        }
        return null;
    }

    function clearAllAuthTokens() {
        try {
            localStorage.removeItem('mhc_auth_token');
            localStorage.removeItem('mhc_auth_user');
            sessionStorage.removeItem('mhc_auth_token');
            sessionStorage.removeItem('mhc_auth_user');
            for (const store of [localStorage, sessionStorage]) {
                const toRemove = [];
                for (let i = 0; i < store.length; i++) {
                    const k = store.key(i);
                    const v = store.getItem(k);
                    if (v && /^[a-f0-9]{64}$/.test(v)) toRemove.push(k);
                }
                toRemove.forEach(function (k) { store.removeItem(k); });
            }
        } catch (e) {}
    }

    function whenDomReady(fn) {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', fn);
        } else {
            fn();
        }
    }

    const token = findToken();
    if (!token) {
        location.replace('/login');
        return;
    }

    fetch('/api/auth/me', { headers: { Authorization: 'Bearer ' + token } })
        .then(function (res) {
            if (res.status === 401) {
                clearAllAuthTokens();
                location.replace('/login');
                return null;
            }
            if (!res.ok) {
                // Temporary server glitch or cold start; do not logout
                document.documentElement.style.visibility = '';
                return null;
            }
            return res.json();
        })
        .then(function (data) {
            if (!data || !data.screens) return;

            // Role not allowed on this page -> redirect to home
            if (!data.screens.includes(screen)) {
                alert('Your role does not have access to this page.');
                location.replace(data.home || '/login');
                return;
            }

            window.currentUser = data.user;
            const userRole = String((data.user && data.user.role) || '').toLowerCase().trim();
            const userName = String((data.user && data.user.username) || '').toLowerCase().trim();
            const isAdminOrSap = userRole === 'admin' || userRole === 'sapanalyst' || userRole === 'sap_analyst' || userName === 'admin' || userName.includes('sap');

            whenDomReady(function () {
                // Alisin ang mga elementong may data-roles na hindi kasama ang role ng user.
                document.querySelectorAll('[data-roles]').forEach(function (el) {
                    const roles = el.dataset.roles.split(',').map(function (r) { return r.trim().toLowerCase(); });
                    const allowed = roles.includes(userRole) || (isAdminOrSap && (roles.includes('admin') || roles.includes('sapanalyst')));
                    if (!allowed) el.remove();
                });

                // Dynamic nav: itago ang mga nav link na wala sa screens ng user
                // Nav links ay may data-screen attribute
                document.querySelectorAll('[data-screen]').forEach(function (el) {
                    const sc = el.dataset.screen;
                    const allowedScreen = data.screens.includes(sc) || (sc === 'sap-leaderboard' && isAdminOrSap);
                    if (!allowedScreen) el.style.display = 'none';
                });

                document.documentElement.style.visibility = '';
            });
        })
        .catch(function (err) {
            console.warn('RBAC Auth verification network error:', err);
            document.documentElement.style.visibility = '';
        });
})();
