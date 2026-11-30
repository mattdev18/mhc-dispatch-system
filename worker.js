export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Forward API and WebSocket / Socket.IO requests to the Render backend
    if (url.pathname.startsWith('/api') || url.pathname.startsWith('/socket.io')) {
      const renderOrigin = env.RENDER_ORIGIN || 'https://mhc-dispatch-system.fly.dev';
      const targetUrl = new URL(request.url);
      const targetBase = new URL(renderOrigin);
      targetUrl.protocol = targetBase.protocol;
      targetUrl.host = targetBase.host;

      try {
        const resp = await fetch(targetUrl.toString(), {
          method: request.method,
          headers: request.headers,
          body: request.body,
          redirect: 'manual'
        });
        return resp;
      } catch (err) {
        return new Response(JSON.stringify({
          error: 'Backend proxy failed',
          message: err.message
        }), {
          status: 502,
          headers: { 'Content-Type': 'application/json' }
        });
      }
    }

    // Default: Serve frontend static files (HTML, CSS, JS, sound files, images) directly from Cloudflare Edge
    if (env.ASSETS) {
      const cleanRoutes = {
        '/login': '/login.html',
        '/register': '/index.html',
        '/dispatch': '/dispatch.html',
        '/display': '/display.html',
        '/driver': '/display.html',
        '/reports': '/reports.html',
        '/sap-tv': '/sap-tv.html',
        '/sap-leaderboard': '/sap-leaderboard.html'
      };
      if (cleanRoutes[url.pathname]) {
        const assetUrl = new URL(request.url);
        assetUrl.pathname = cleanRoutes[url.pathname];
        return env.ASSETS.fetch(new Request(assetUrl.toString(), request));
      }
      return env.ASSETS.fetch(request);
    }

    return new Response('Not Found', { status: 404 });
  }
};
