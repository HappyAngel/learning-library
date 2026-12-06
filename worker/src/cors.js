export function parseAllowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || 'https://happyangel.github.io')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = parseAllowedOrigins(env);
  const headers = {
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (origin && allowed.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Credentials'] = 'true';
  }
  return headers;
}

export function withCors(request, env, response) {
  const h = corsHeaders(request, env);
  const out = new Response(response.body, response);
  for (const [k, v] of Object.entries(h)) out.headers.set(k, v);
  return out;
}
