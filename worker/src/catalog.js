import seed from '../seed/catalog.json';

const KEY = 'catalog:v1';

const STATUSES = ['想看', '已下载', '在读', '已读'];
const TYPES = ['书籍', '论文', '网课'];
const CATEGORIES = ['通识', '计算机科学', 'AI'];

export function normalizeTags(tags) {
  if (!tags) return [];
  const list = Array.isArray(tags) ? tags : String(tags).split(/[,，]/);
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const name = String(raw).trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

function nowLocal() {
  // ISO is fine for cloud; UI already shows strings
  return new Date().toISOString();
}

function recompute(catalog) {
  const items = catalog.items || [];
  const tagMap = new Map();
  const byStatus = {};
  const byType = {};
  let demo = 0;
  for (const it of items) {
    byStatus[it.status] = (byStatus[it.status] || 0) + 1;
    byType[it.type] = (byType[it.type] || 0) + 1;
    if (it.is_demo) demo++;
    for (const t of it.tags || []) tagMap.set(t, (tagMap.get(t) || 0) + 1);
  }
  catalog.tags = [...tagMap.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh'));
  catalog.meta = {
    statuses: STATUSES,
    types: TYPES,
    categories: CATEGORIES,
    stats: {
      total: items.length,
      demo,
      personal: items.length - demo,
      byStatus: Object.entries(byStatus).map(([status, count]) => ({ status, count })),
      byType: Object.entries(byType).map(([type, count]) => ({ type, count })),
    },
  };
  catalog.updatedAt = nowLocal();
  catalog.version = catalog.version || 1;
  return catalog;
}

function ensureCoverUrl(item) {
  if (item.cover_url) return item;
  if (item.cover_path) item.cover_url = `covers/${String(item.cover_path).replace(/^.*\//, '')}`;
  return item;
}

export async function getCatalog(env) {
  const raw = await env.CATALOG_KV.get(KEY);
  if (raw) {
    const catalog = JSON.parse(raw);
    catalog.items = (catalog.items || []).map(ensureCoverUrl);
    return recompute(catalog);
  }
  // First run: seed from bundled official catalog
  const catalog = recompute({
    version: 1,
    items: (seed.items || []).map((it) => ensureCoverUrl({ ...it, is_demo: !!it.is_demo })),
  });
  await env.CATALOG_KV.put(KEY, JSON.stringify(catalog));
  return catalog;
}

export async function saveCatalog(env, catalog) {
  const next = recompute(catalog);
  await env.CATALOG_KV.put(KEY, JSON.stringify(next));
  return next;
}

function assertOneOf(v, list, name) {
  if (!list.includes(v)) throw new Error(`${name} must be one of: ${list.join(', ')}`);
  return v;
}

export function sanitizeItemPatch(patch, existing = {}) {
  const next = { ...existing };
  const fields = [
    'title', 'authors', 'type', 'category', 'subcategory', 'status',
    'rating', 'review', 'cover_path', 'cover_url', 'link_drive', 'link_publisher',
    'link_course', 'link_doi', 'notes', 'date_started', 'date_finished',
  ];
  for (const key of fields) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) next[key] = patch[key];
  }
  if (next.type) next.type = assertOneOf(next.type, TYPES, 'type');
  if (next.category) next.category = assertOneOf(next.category, CATEGORIES, 'category');
  if (next.status) next.status = assertOneOf(next.status, STATUSES, 'status');
  if (next.rating === '' || next.rating === undefined) {
    /* keep */
  } else if (next.rating == null) {
    next.rating = null;
  } else {
    next.rating = Number(next.rating);
    if (!Number.isFinite(next.rating) || next.rating < 1 || next.rating > 5) {
      throw new Error('rating must be 1-5 or null');
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'tags')) {
    next.tags = normalizeTags(patch.tags);
  } else if (!Array.isArray(next.tags)) {
    next.tags = normalizeTags(next.tags);
  }
  if (patch.status === '在读' && !next.date_started) next.date_started = nowLocal();
  if (patch.status === '已读' && !next.date_finished) next.date_finished = nowLocal();
  next.updated_at = nowLocal();
  next.is_demo = !!next.is_demo;
  ensureCoverUrl(next);
  return next;
}

export function createItemFromBody(body) {
  if (!body || !String(body.title || '').trim()) throw new Error('title is required');
  const id = body.id != null ? body.id : Date.now();
  const item = sanitizeItemPatch(
    {
      title: String(body.title).trim(),
      authors: body.authors || '',
      type: body.type || '书籍',
      category: body.category || '通识',
      subcategory: body.subcategory || '',
      status: body.status || '想看',
      rating: body.rating == null || body.rating === '' ? null : body.rating,
      review: body.review || '',
      tags: body.tags || [],
      cover_path: body.cover_path || '',
      cover_url: body.cover_url || '',
      link_drive: body.link_drive || '',
      link_publisher: body.link_publisher || '',
      link_course: body.link_course || '',
      link_doi: body.link_doi || '',
      notes: body.notes || '',
    },
    {
      id,
      is_demo: false,
      date_added: nowLocal(),
    }
  );
  item.id = id;
  item.is_demo = false;
  item.date_added = item.date_added || nowLocal();
  if (item.status === '在读' || item.status === '已读') item.date_started = item.date_started || nowLocal();
  if (item.status === '已读') item.date_finished = item.date_finished || nowLocal();
  return item;
}

export async function maybeBackupToGitHub(env, catalog) {
  const token = env.GITHUB_BACKUP_TOKEN;
  if (!token) return { skipped: true, reason: 'GITHUB_BACKUP_TOKEN not set' };
  const owner = env.GITHUB_BACKUP_OWNER || 'HappyAngel';
  const repo = env.GITHUB_BACKUP_REPO || 'learning-library';
  const path = env.GITHUB_BACKUP_PATH || 'data/cloud-catalog.json';
  const api = `https://api.github.com/repos/${owner}/${repo}/contents/${path}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'learning-library-worker',
    'Content-Type': 'application/json',
  };
  let sha;
  const getRes = await fetch(api, { headers });
  if (getRes.ok) {
    const cur = await getRes.json();
    sha = cur.sha;
  } else if (getRes.status !== 404) {
    return { ok: false, status: getRes.status, body: await getRes.text() };
  }
  const content = btoa(unescape(encodeURIComponent(JSON.stringify(catalog, null, 2))));
  const putRes = await fetch(api, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      message: `chore: backup cloud catalog ${catalog.updatedAt || ''}`.trim(),
      content,
      sha,
    }),
  });
  if (!putRes.ok) return { ok: false, status: putRes.status, body: await putRes.text() };
  return { ok: true };
}

export { KEY, STATUSES, TYPES, CATEGORIES };
