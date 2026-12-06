import { withCors, corsHeaders } from './cors.js';
import {
  signSession,
  verifySession,
  readCookie,
  sessionCookieHeader,
  clearSessionCookieHeader,
} from './session.js';
import {
  getCatalog,
  saveCatalog,
  sanitizeItemPatch,
  createItemFromBody,
  maybeBackupToGitHub,
} from './catalog.js';

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders },
  });
}

function text(msg, status = 200, extraHeaders = {}) {
  return new Response(msg, { status, headers: extraHeaders });
}

function allowedLogin(env) {
  return env.ALLOWED_GH_LOGIN || 'HappyAngel';
}

async function requireWriter(request, env) {
  const token = readCookie(request);
  const session = await verifySession(token, env.SESSION_SECRET);
  if (!session) return { error: json({ ok: false, error: 'unauthorized' }, 401) };
  if (session.login !== allowedLogin(env)) {
    return { error: json({ ok: false, error: 'forbidden: only HappyAngel may write' }, 403) };
  }
  return { session };
}

function publicCatalogView(catalog) {
  return {
    ok: true,
    data: {
      version: catalog.version || 1,
      builtAt: catalog.updatedAt || catalog.builtAt || null,
      updatedAt: catalog.updatedAt || null,
      meta: catalog.meta,
      tags: catalog.tags || [],
      items: catalog.items || [],
      source: 'cloud',
    },
  };
}

async function handleAuthLogin(request, env, url) {
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET || !env.SESSION_SECRET) {
    return json({ ok: false, error: 'oauth not configured on worker' }, 503);
  }
  const returnTo = url.searchParams.get('return_to') || env.PAGES_RETURN_DEFAULT || 'https://happyangel.github.io/learning-library/';
  // state = signed { returnTo, n }
  const statePayload = { returnTo, n: crypto.randomUUID(), exp: Date.now() + 10 * 60 * 1000 };
  const state = await signSession(statePayload, env.SESSION_SECRET);
  const callback = new URL('/auth/callback', url.origin).toString();
  const gh = new URL('https://github.com/login/oauth/authorize');
  gh.searchParams.set('client_id', env.GITHUB_CLIENT_ID);
  gh.searchParams.set('redirect_uri', callback);
  gh.searchParams.set('scope', 'read:user');
  gh.searchParams.set('state', state);
  return Response.redirect(gh.toString(), 302);
}

async function handleAuthCallback(request, env, url) {
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const stateObj = await verifySession(state, env.SESSION_SECRET);
  if (!code || !stateObj) return text('Invalid OAuth state', 400);
  const returnTo = stateObj.returnTo || env.PAGES_RETURN_DEFAULT || 'https://happyangel.github.io/learning-library/';

  const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: new URL('/auth/callback', url.origin).toString(),
    }),
  });
  const tokenJson = await tokenRes.json();
  if (!tokenJson.access_token) {
    return text('OAuth token exchange failed', 400);
  }

  const userRes = await fetch('https://api.github.com/user', {
    headers: {
      Authorization: `Bearer ${tokenJson.access_token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'learning-library-worker',
    },
  });
  if (!userRes.ok) return text('Failed to load GitHub user', 400);
  const user = await userRes.json();
  const login = user.login;
  if (login !== allowedLogin(env)) {
    // Do not set cookie; bounce back with error flag
    const u = new URL(returnTo);
    u.searchParams.set('auth_error', 'forbidden');
    return Response.redirect(u.toString(), 302);
  }

  const session = await signSession(
    {
      login,
      id: user.id,
      name: user.name || login,
      avatar: user.avatar_url || '',
      exp: Date.now() + 14 * 24 * 60 * 60 * 1000,
    },
    env.SESSION_SECRET
  );

  const u = new URL(returnTo);
  u.searchParams.set('auth', 'ok');
  const headers = new Headers({ Location: u.toString(), 'Set-Cookie': sessionCookieHeader(session) });
  return new Response(null, { status: 302, headers });
}

async function handleAuthMe(request, env) {
  const token = readCookie(request);
  const session = await verifySession(token, env.SESSION_SECRET);
  if (!session) return json({ ok: true, data: { authenticated: false } });
  const canWrite = session.login === allowedLogin(env);
  return json({
    ok: true,
    data: {
      authenticated: true,
      login: session.login,
      name: session.name || session.login,
      avatar: session.avatar || '',
      canWrite,
    },
  });
}

async function handleAuthLogout(request, env) {
  return json(
    { ok: true },
    200,
    { 'Set-Cookie': clearSessionCookieHeader() }
  );
}

async function handlePatchItem(request, env, id) {
  const auth = await requireWriter(request, env);
  if (auth.error) return auth.error;
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') return json({ ok: false, error: 'invalid json' }, 400);
  const catalog = await getCatalog(env);
  const idx = catalog.items.findIndex((it) => String(it.id) === String(id));
  if (idx < 0) return json({ ok: false, error: 'not found' }, 404);
  try {
    catalog.items[idx] = sanitizeItemPatch(body, catalog.items[idx]);
    catalog.items[idx].id = catalog.items[idx].id ?? id;
  } catch (e) {
    return json({ ok: false, error: e.message || String(e) }, 400);
  }
  const saved = await saveCatalog(env, catalog);
  const backup = await maybeBackupToGitHub(env, saved);
  return json({ ok: true, data: saved.items[idx], backup });
}

async function handlePostItem(request, env) {
  const auth = await requireWriter(request, env);
  if (auth.error) return auth.error;
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') return json({ ok: false, error: 'invalid json' }, 400);
  const catalog = await getCatalog(env);
  let item;
  try {
    item = createItemFromBody(body);
  } catch (e) {
    return json({ ok: false, error: e.message || String(e) }, 400);
  }
  // avoid id collision
  while (catalog.items.some((it) => String(it.id) === String(item.id))) {
    item.id = Number(item.id) + 1;
  }
  catalog.items.unshift(item);
  const saved = await saveCatalog(env, catalog);
  const backup = await maybeBackupToGitHub(env, saved);
  const created = saved.items.find((it) => String(it.id) === String(item.id));
  return json({ ok: true, data: created, backup }, 201);
}

async function handleDeleteItem(request, env, id) {
  const auth = await requireWriter(request, env);
  if (auth.error) return auth.error;
  const catalog = await getCatalog(env);
  const before = catalog.items.length;
  catalog.items = catalog.items.filter((it) => String(it.id) !== String(id));
  if (catalog.items.length === before) return json({ ok: false, error: 'not found' }, 404);
  const saved = await saveCatalog(env, catalog);
  const backup = await maybeBackupToGitHub(env, saved);
  return json({ ok: true, data: { id }, backup });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    let response;
    try {
      const { pathname } = url;
      if (request.method === 'GET' && pathname === '/api/catalog') {
        const catalog = await getCatalog(env);
        response = json(publicCatalogView(catalog));
      } else if (request.method === 'GET' && pathname === '/auth/login') {
        response = await handleAuthLogin(request, env, url);
      } else if (request.method === 'GET' && pathname === '/auth/callback') {
        response = await handleAuthCallback(request, env, url);
      } else if (request.method === 'GET' && pathname === '/auth/me') {
        response = await handleAuthMe(request, env);
      } else if (request.method === 'POST' && pathname === '/auth/logout') {
        response = await handleAuthLogout(request, env);
      } else if (request.method === 'POST' && pathname === '/api/items') {
        response = await handlePostItem(request, env);
      } else if (request.method === 'PATCH' && pathname.startsWith('/api/items/')) {
        const id = pathname.slice('/api/items/'.length);
        response = await handlePatchItem(request, env, id);
      } else if (request.method === 'DELETE' && pathname.startsWith('/api/items/')) {
        const id = pathname.slice('/api/items/'.length);
        response = await handleDeleteItem(request, env, id);
      } else if (request.method === 'GET' && pathname === '/') {
        response = json({
          ok: true,
          service: 'learning-library-api',
          endpoints: [
            'GET /api/catalog',
            'GET /auth/login',
            'GET /auth/callback',
            'GET /auth/me',
            'POST /auth/logout',
            'POST /api/items',
            'PATCH /api/items/:id',
            'DELETE /api/items/:id',
          ],
        });
      } else {
        response = json({ ok: false, error: 'not found' }, 404);
      }
    } catch (e) {
      response = json({ ok: false, error: e.message || String(e) }, 500);
    }

    // Redirect responses: still attach CORS if needed, but Location stays
    if (response.status >= 300 && response.status < 400) {
      // For OAuth redirects, CORS is irrelevant; return as-is but keep Set-Cookie
      return response;
    }
    return withCors(request, env, response);
  },
};
