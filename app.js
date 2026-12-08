'use strict';

/**
 * 小熊学习书柜前端
 * - Express 本机模式：读写 /api/*（维护用）
 * - GitHub Pages：优先拉 Cloudflare Worker 云目录；匿名只读
 * - HappyAngel 登录后：评分/评论/标签/状态/增删写入云 API
 * - Worker 不可用时回退 static catalog.json（只读 + 可选本机草稿）
 */

const CONFIG = Object.assign(
  {
    mode: 'auto',
    basePath: '/',
    catalogUrl: 'catalog.json',
    sqliteUrl: 'data/library.sqlite',
    sqlJsUrl: 'vendor/sql.js/sql-wasm.js',
    sqlWasmUrl: 'vendor/sql.js/sql-wasm.wasm',
    allowRemoteWrites: false, // anonymous never writes the shared catalog
    apiBaseUrl: '', // e.g. https://learning-library-api.<subdomain>.workers.dev
  },
  window.LIBRARY_CONFIG || {}
);

const LOCAL_KEY = 'learning-library:overrides:v1';
const LOCAL_HIDE_DEMO_KEY = 'learning-library:hide-demo:v1';
const LOCAL_EXTRA_KEY = 'learning-library:local-items:v1';

const state = {
  mode: 'static', // 'api' (local express) | 'cloud' | 'static'
  canonical: [],
  items: [],
  tags: [],
  meta: null,
  activeTag: '',
  currentId: null,
  currentRating: null,
  hideDemo: localStorage.getItem(LOCAL_HIDE_DEMO_KEY) === '1',
  cloudUser: null, // { login, canWrite, ... }
  cloudNotice: '',
  saveDraftKey: 'learning-library:failed-save-draft:v1',
};

function apiBase() {
  return String(CONFIG.apiBaseUrl || '').replace(/\/$/, '');
}

function canCloudWrite() {
  return state.mode === 'cloud' && state.cloudUser && state.cloudUser.canWrite;
}

const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];

function normalizeBase(b) {
  if (!b || b === '/') return '/';
  let s = String(b);
  if (!s.startsWith('/')) s = '/' + s;
  if (!s.endsWith('/')) s += '/';
  return s;
}

const BASE = normalizeBase(CONFIG.basePath);

function asset(rel) {
  const clean = String(rel || '').replace(/^\.\//, '').replace(/^\//, '');
  if (BASE === '/') return '/' + clean;
  return BASE + clean;
}

function loadOverrides() {
  try {
    return JSON.parse(localStorage.getItem(LOCAL_KEY) || '{}') || {};
  } catch {
    return {};
  }
}

function saveOverrides(map) {
  localStorage.setItem(LOCAL_KEY, JSON.stringify(map));
}

function loadLocalExtras() {
  try {
    return JSON.parse(localStorage.getItem(LOCAL_EXTRA_KEY) || '[]') || [];
  } catch {
    return [];
  }
}

function saveLocalExtras(list) {
  localStorage.setItem(LOCAL_EXTRA_KEY, JSON.stringify(list));
}

function mergeItem(canonical, override) {
  if (!override) return { ...canonical, _local: false };
  const merged = {
    ...canonical,
    ...override,
    id: canonical.id,
    is_demo: canonical.is_demo,
    cover_path: canonical.cover_path,
    cover_url: canonical.cover_url,
    title: override.title != null ? override.title : canonical.title,
    authors: override.authors != null ? override.authors : canonical.authors,
    _local: true,
  };
  if (override.tags) merged.tags = Array.isArray(override.tags)
    ? override.tags
    : String(override.tags).split(/[,，]/).map((t) => t.trim()).filter(Boolean);
  return merged;
}

function applyLocalLayer(canonicalItems) {
  const overrides = loadOverrides();
  const extras = loadLocalExtras();
  let items = canonicalItems.map((it) => mergeItem(it, overrides[String(it.id)]));
  items = items.concat(extras.map((it) => ({ ...it, _localOnly: true, _local: true })));
  if (state.hideDemo) items = items.filter((it) => !it.is_demo);
  return items;
}

function computeTags(items) {
  const map = new Map();
  for (const it of items) {
    for (const t of it.tags || []) {
      map.set(t, (map.get(t) || 0) + 1);
    }
  }
  return [...map.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh'));
}

function computeStats(items) {
  const byStatus = {};
  const byType = {};
  let demo = 0;
  for (const it of items) {
    byStatus[it.status] = (byStatus[it.status] || 0) + 1;
    byType[it.type] = (byType[it.type] || 0) + 1;
    if (it.is_demo) demo++;
  }
  return {
    total: items.length,
    demo,
    personal: items.length - demo,
    byStatus: Object.entries(byStatus).map(([status, count]) => ({ status, count })),
    byType: Object.entries(byType).map(([type, count]) => ({ type, count })),
  };
}

function filterItems(items) {
  const q = ($('#search')?.value || '').trim().toLowerCase();
  const status = $('#filter-status')?.value || '';
  const type = $('#filter-type')?.value || '';
  const category = $('#filter-category')?.value || '';
  const tag = state.activeTag;

  return items.filter((it) => {
    if (status && it.status !== status) return false;
    if (type && it.type !== type) return false;
    if (category && it.category !== category) return false;
    if (tag && !(it.tags || []).includes(tag)) return false;
    if (q) {
      const blob = [it.title, it.authors, it.review, it.notes, ...(it.tags || [])]
        .join('\n')
        .toLowerCase();
      if (!blob.includes(q)) return false;
    }
    return true;
  });
}

async function api(path, options = {}) {
  const res = await fetch(path, options);
  const json = await res.json().catch(() => ({ ok: false, error: 'bad response' }));
  if (!res.ok || !json.ok) throw new Error(json.error || res.statusText);
  return json.data;
}

const CLOUD_READ_TIMEOUT_MS = 3500; // 云目录/登录状态读取：短超时，避免移动端长时间空白

async function cloudFetch(path, options = {}) {
  const base = apiBase();
  if (!base) throw new Error('apiBaseUrl not configured');
  const { timeoutMs = 0, signal: outerSignal, ...rest } = options;
  const opts = {
    credentials: 'include',
    ...rest,
    headers: {
      ...(rest.headers || {}),
    },
  };

  let timer = null;
  let controller = null;
  if (timeoutMs > 0 && typeof AbortController !== 'undefined') {
    controller = new AbortController();
    opts.signal = controller.signal;
    timer = setTimeout(() => controller.abort(), timeoutMs);
    if (outerSignal) {
      if (outerSignal.aborted) controller.abort();
      else outerSignal.addEventListener('abort', () => controller.abort(), { once: true });
    }
  } else if (outerSignal) {
    opts.signal = outerSignal;
  }

  try {
    const res = await fetch(base + path, opts);
    const json = await res.json().catch(() => ({ ok: false, error: 'bad response' }));
    if (!res.ok || json.ok === false) throw new Error((json && json.error) || res.statusText);
    return json.data !== undefined ? json.data : json;
  } catch (err) {
    if (controller && controller.signal.aborted) {
      const e = new Error('cloud request timeout');
      e.name = 'TimeoutError';
      throw e;
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function detectMode() {
  if (CONFIG.mode === 'static') return 'static';
  if (CONFIG.mode === 'api') return 'api';
  if (CONFIG.mode === 'cloud') return 'cloud';
  try {
    const res = await fetch('/api/meta', { method: 'GET' });
    if (res.ok) return 'api';
  } catch (_) {}
  if (apiBase()) return 'cloud';
  return 'static';
}

function setCloudNotice(msg) {
  state.cloudNotice = msg || '';
  const el = $('#cloud-notice');
  if (!el) return;
  if (!msg) {
    el.classList.add('hidden');
    el.textContent = '';
    return;
  }
  el.textContent = msg;
  el.classList.remove('hidden');
}

function renderAuth() {
  const loginBtn = $('#btn-login');
  const logoutBtn = $('#btn-logout');
  const userEl = $('#auth-user');
  const addBtn = $('#btn-add');
  if (!loginBtn) return;

  const cloudConfigured = !!apiBase();
  if (!cloudConfigured) {
    loginBtn.classList.add('hidden');
    logoutBtn?.classList.add('hidden');
    userEl?.classList.add('hidden');
    if (addBtn) addBtn.textContent = state.mode === 'api' ? '＋ 添加' : '＋ 本机添加';
    return;
  }

  if (state.cloudUser && state.cloudUser.authenticated) {
    loginBtn.classList.add('hidden');
    logoutBtn.classList.remove('hidden');
    userEl.classList.remove('hidden');
    userEl.textContent = state.cloudUser.canWrite
      ? `${state.cloudUser.login} · 可云端保存`
      : `${state.cloudUser.login} · 只读`;
    if (addBtn) addBtn.textContent = state.cloudUser.canWrite ? '＋ 添加' : '＋ 本机添加';
  } else {
    loginBtn.classList.remove('hidden');
    logoutBtn.classList.add('hidden');
    userEl.classList.add('hidden');
    if (addBtn) addBtn.textContent = '＋ 本机添加';
  }
}

async function refreshAuth() {
  if (!apiBase()) {
    state.cloudUser = null;
    renderAuth();
    return;
  }
  try {
    const me = await cloudFetch('/auth/me', { timeoutMs: CLOUD_READ_TIMEOUT_MS });
    state.cloudUser = me && me.authenticated ? me : null;
  } catch (_) {
    state.cloudUser = null;
  }
  renderAuth();
}

async function fetchCatalogCloud() {
  // 公开只读：不带 cookie（credentials omit），少一次无谓的凭证 CORS
  return cloudFetch('/api/catalog', {
    credentials: 'omit',
    timeoutMs: CLOUD_READ_TIMEOUT_MS,
  });
}

function applyCatalogCloud(data) {
  state.canonical = (data.items || []).map((it) => ({
    ...it,
    cover_url: it.cover_url || (it.cover_path ? 'covers/' + it.cover_path : null),
  }));
  state.meta = {
    statuses: data.meta?.statuses || ['想看', '已下载', '在读', '已读'],
    types: data.meta?.types || ['书籍', '论文', '网课'],
    categories: data.meta?.categories || ['通识', '计算机科学', 'AI'],
    stats: data.meta?.stats || computeStats(state.canonical),
    builtAt: data.updatedAt || data.builtAt || null,
  };
  state.tags = data.tags || computeTags(state.canonical);
}

function coverUrl(item) {
  if (!item) return null;
  if (item.cover_url) {
    if (/^https?:/i.test(item.cover_url)) return item.cover_url;
    return asset(item.cover_url.replace(/^\//, ''));
  }
  if (item.cover_path) return asset('covers/' + String(item.cover_path).replace(/^.*\//, ''));
  return null;
}

async function loadCatalogStatic() {
  // Prefer JSON snapshot; fall back to sql.js + sqlite
  try {
    const res = await fetch(asset(CONFIG.catalogUrl));
    if (!res.ok) throw new Error('catalog.json ' + res.status);
    const catalog = await res.json();
    state.canonical = (catalog.items || []).map((it) => ({
      ...it,
      cover_url: it.cover_url || (it.cover_path ? 'covers/' + it.cover_path : null),
    }));
    state.meta = {
      statuses: catalog.meta?.statuses || ['想看', '已下载', '在读', '已读'],
      types: catalog.meta?.types || ['书籍', '论文', '网课'],
      categories: catalog.meta?.categories || ['通识', '计算机科学', 'AI'],
      stats: catalog.meta?.stats || computeStats(state.canonical),
      builtAt: catalog.builtAt,
    };
    return;
  } catch (err) {
    console.warn('catalog.json failed, trying sql.js', err);
  }

  await loadCatalogFromSqlite();
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error('failed to load ' + src));
    document.head.appendChild(s);
  });
}

async function loadCatalogFromSqlite() {
  await loadScript(asset(CONFIG.sqlJsUrl));
  const wasmUrl = asset(CONFIG.sqlWasmUrl);
  const SQL = await window.initSqlJs({ locateFile: () => wasmUrl });
  const buf = await fetch(asset(CONFIG.sqliteUrl)).then((r) => {
    if (!r.ok) throw new Error('sqlite fetch failed');
    return r.arrayBuffer();
  });
  const db = new SQL.Database(new Uint8Array(buf));
  const rows = db.exec(`
    SELECT i.*, GROUP_CONCAT(t.name, ',') AS tag_csv
    FROM items i
    LEFT JOIN item_tags it ON it.item_id = i.id
    LEFT JOIN tags t ON t.id = it.tag_id
    GROUP BY i.id
    ORDER BY i.id
  `);
  const cols = rows[0]?.columns || [];
  const values = rows[0]?.values || [];
  state.canonical = values.map((vals) => {
    const obj = {};
    cols.forEach((c, idx) => (obj[c] = vals[idx]));
    const tags = obj.tag_csv ? String(obj.tag_csv).split(',').filter(Boolean) : [];
    delete obj.tag_csv;
    return {
      ...obj,
      is_demo: !!obj.is_demo,
      tags,
      cover_path: obj.cover_path || '',
      cover_url: obj.cover_path ? 'covers/' + String(obj.cover_path).replace(/^.*\//, '') : null,
    };
  });
  state.meta = {
    statuses: ['想看', '已下载', '在读', '已读'],
    types: ['书籍', '论文', '网课'],
    categories: ['通识', '计算机科学', 'AI'],
    stats: computeStats(state.canonical),
  };
  db.close();
}

async function loadCatalogApi() {
  const [items, tags, meta] = await Promise.all([
    api('/api/items'),
    api('/api/tags'),
    api('/api/meta'),
  ]);
  state.canonical = items;
  state.meta = meta;
  // In API mode we still allow optional local overlays, but prefer server as truth after refresh
  state.tags = tags;
}

function refreshDerived() {
  // Cloud / local express: official list is canonical (no localStorage overlays).
  // Static fallback: keep local overlays as drafts only.
  const source =
    state.mode === 'static' && !canCloudWrite()
      ? applyLocalLayer(state.canonical)
      : state.canonical.map((it) => ({ ...it }));
  const visible = state.hideDemo ? source.filter((it) => !it.is_demo) : source;
  state.items = filterItems(visible);
  state.tags = computeTags(visible);
  state.meta = {
    ...(state.meta || {}),
    stats: computeStats(visible),
  };
}

function starsText(n) {
  if (!n) return '';
  return '★'.repeat(n) + '☆'.repeat(5 - n);
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function typeClass(type) {
  if (type === '论文') return 'paper';
  if (type === '网课') return 'course';
  return '';
}

function typeBadge(type) {
  if (type === '论文') return '<span class="badge type-paper">论文</span>';
  if (type === '网课') return '<span class="badge type-course">网课</span>';
  return '';
}

function coverHtml(item) {
  const url = coverUrl(item);
  if (url) {
    return `<img class="cover" src="${escapeHtml(url)}" alt="${escapeHtml(item.title)}" loading="lazy" onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';" /><div class="cover-fallback ${typeClass(item.type)}" style="display:none"><div class="fb-type">${escapeHtml(item.type)}</div><div class="fb-title">${escapeHtml(item.title)}</div><div class="fb-type">${escapeHtml(item.authors || '')}</div></div>`;
  }
  return `<div class="cover-fallback ${typeClass(item.type)}"><div class="fb-type">${escapeHtml(item.type)}</div><div class="fb-title">${escapeHtml(item.title)}</div><div class="fb-type">${escapeHtml(item.authors || '')}</div></div>`;
}

/* 学习进度：书籍/论文按「页」，网课按「讲」。 */
function progressUnit(type) {
  return type === '网课' ? '讲' : '页';
}

function parseCount(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

function progressInfo(item) {
  const total = parseCount(item.progress_total);
  if (!total) return null;
  let done = parseCount(item.progress_done) || 0;
  if (done > total) done = total;
  const pct = Math.round((done / total) * 100);
  const unit = progressUnit(item.type);
  return { total, done, pct, unit, text: `${done}/${total} ${unit} · ${pct}%` };
}

function progressHtml(item) {
  const p = progressInfo(item);
  if (!p) return '';
  return `<div class="progress${p.pct >= 100 ? ' complete' : ''}" title="${escapeHtml(p.text)}">
    <div class="progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${p.pct}" aria-label="学习进度"><span class="progress-fill" style="width:${p.pct}%"></span></div>
    <div class="progress-text">${escapeHtml(p.text)}</div>
  </div>`;
}

function bookCard(item) {
  return `
    <button type="button" class="book ${item.status === '在读' ? 'reading' : ''}" data-id="${item.id}" aria-label="${escapeHtml(item.title)}">
      ${coverHtml(item)}
      <div class="book-meta">
        <div class="book-title">${escapeHtml(item.title)}</div>
        <div class="book-authors">${escapeHtml(item.authors || '佚名')}</div>
        ${progressHtml(item)}
        <div class="book-foot">
          ${item.rating ? `<span class="stars-inline">${starsText(item.rating)}</span>` : ''}
          ${typeBadge(item.type)}
          ${item.is_demo ? '<span class="badge demo">演示</span>' : ''}
          ${item._local && !item._localOnly ? '<span class="badge">本机改</span>' : ''}
          ${item._localOnly ? '<span class="badge">仅本机</span>' : ''}
        </div>
      </div>
    </button>
  `;
}

function shelfBlock(title, items, emptyHint) {
  if (!items.length) {
    return `
      <section class="shelf-section">
        <div class="shelf-heading"><h2>${title}</h2><span class="count">0</span></div>
        <div class="bookshelf"><div class="empty-shelf"><div class="big">这层暂时空着</div><p>${escapeHtml(emptyHint)}</p></div></div>
      </section>`;
  }
  return `
    <section class="shelf-section">
      <div class="shelf-heading"><h2>${title}</h2><span class="count">${items.length} 册</span></div>
      <div class="bookshelf"><div class="book-row">${items.map(bookCard).join('')}</div></div>
    </section>`;
}

function renderShelves() {
  const root = $('#shelves');
  const items = state.items;

  if (!items.length && !applyLocalLayer(state.canonical).length) {
    root.innerHTML = `
      <div class="library-empty">
        <h2>欢迎来到你的书柜</h2>
        <p>官方目录还是空的。在本机用 CLI 写入后执行 <code>npm run build-pages</code> 再发布。<br/>
        也可以先 <code>npm run seed-demo</code> 预览效果。</p>
      </div>`;
    return;
  }

  if (!items.length) {
    root.innerHTML = `
      <div class="library-empty">
        <h2>没有匹配的书</h2>
        <p>试试清空搜索或筛选条件。</p>
      </div>`;
    return;
  }

  const reading = items.filter((i) => i.status === '在读');
  const want = items.filter((i) => i.status === '想看' || i.status === '已下载');
  const done = items.filter((i) => i.status === '已读');
  const statusFilter = $('#filter-status').value;

  let html = '';
  if (!statusFilter || statusFilter === '在读') {
    html += shelfBlock('正在读', reading, '把状态改成「在读」，它会出现在最显眼的一层。');
  }
  if (!statusFilter || statusFilter === '想看' || statusFilter === '已下载') {
    const label = statusFilter === '已下载' ? '已下载' : statusFilter === '想看' ? '想看' : '想看 / 已下载';
    const list = statusFilter ? items.filter((i) => i.status === statusFilter) : want;
    html += shelfBlock(label, list, '未来的书，先在这里占一个位置。');
  }
  if (!statusFilter || statusFilter === '已读') {
    html += shelfBlock('已读', statusFilter === '已读' ? items : done, '读完的书会在这里留下评分与一句话评论。');
  }
  if (!html.trim()) html = shelfBlock('搜索结果', items, '');

  root.innerHTML = html;
  $$('.book', root).forEach((btn) => {
    btn.addEventListener('click', () => openDetail(btn.dataset.id));
  });
}

function renderTags() {
  const cloud = $('#tag-cloud');
  if (!state.tags.length) {
    cloud.innerHTML = '';
    return;
  }
  cloud.innerHTML = state.tags
    .map(
      (t) =>
        `<button type="button" class="tag-chip ${state.activeTag === t.name ? 'active' : ''}" data-tag="${escapeHtml(t.name)}">#${escapeHtml(t.name)} <small>${t.count}</small></button>`
    )
    .join('');
  $$('.tag-chip', cloud).forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeTag = state.activeTag === btn.dataset.tag ? '' : btn.dataset.tag;
      loadAll();
    });
  });
}

function renderStats() {
  const s = state.meta?.stats;
  if (!s) return;
  const parts = [`共 ${s.total} 册`];
  if (s.demo) parts.push(`其中演示 ${s.demo}`);
  if (s.personal) parts.push(`个人 ${s.personal}`);
  for (const row of s.byStatus || []) parts.push(`${row.status} ${row.count}`);
  if (state.mode === 'cloud') {
    parts.push(canCloudWrite() ? '云目录 · 已登录可写' : '云目录 · 匿名只读');
  } else if (state.mode === 'static') {
    parts.push('静态快照 · 批注仅本机');
  }
  if (state.meta?.builtAt) parts.push(`更新 ${state.meta.builtAt}`);
  $('#stats-line').textContent = parts.join(' · ');
  const hasDemo = applyLocalLayer(state.canonical).some((i) => i.is_demo) || state.canonical.some((i) => i.is_demo);
  $('#demo-banner').classList.toggle('hidden', !hasDemo || state.hideDemo);
}

async function loadAll() {
  refreshDerived();
  renderTags();
  renderStats();
  renderShelves();
  updateChromeForMode();
}

function updateChromeForMode() {
  const clearDemo = $('#btn-clear-demo');
  if (clearDemo) {
    clearDemo.textContent = state.hideDemo ? '显示演示' : '隐藏演示';
  }
  renderAuth();
}

function renderStarPicker(rating) {
  const wrap = $('#detail-stars');
  wrap.innerHTML = '';
  for (let i = 1; i <= 5; i++) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'star-btn' + (rating && i <= rating ? ' on' : '');
    b.textContent = '★';
    b.setAttribute('aria-label', `${i} 星`);
    b.addEventListener('click', () => {
      state.currentRating = state.currentRating === i ? null : i;
      renderStarPicker(state.currentRating);
    });
    wrap.appendChild(b);
  }
  const clear = document.createElement('button');
  clear.type = 'button';
  clear.className = 'btn ghost';
  clear.style.marginLeft = '8px';
  clear.style.padding = '0.2rem 0.6rem';
  clear.style.color = '#6b4226';
  clear.style.borderColor = 'rgba(107,66,38,0.25)';
  clear.textContent = '清除';
  clear.addEventListener('click', () => {
    state.currentRating = null;
    renderStarPicker(null);
  });
  wrap.appendChild(clear);
}

function findItemById(id) {
  const sid = String(id);
  const merged = applyLocalLayer(state.canonical);
  return merged.find((it) => String(it.id) === sid) || null;
}

/**
 * 存储地址：网课 → link_course（课程链接）；书籍/论文 → link_drive（Google Drive）。
 */
function storageFieldForType(type) {
  return type === '网课' ? 'link_course' : 'link_drive';
}

function storageAddressOf(item) {
  if (!item) return '';
  return String(item[storageFieldForType(item.type)] || '').trim();
}

function storageLinkLabel(type) {
  return type === '网课' ? '存储地址（课程）' : '存储地址（网盘/Drive）';
}

function safeHttpUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol === 'http:' || u.protocol === 'https:') return s;
  } catch (_) {}
  return '';
}

function renderDetailLinks(item, storageOverride) {
  const storage = storageOverride != null ? String(storageOverride).trim() : storageAddressOf(item);
  const storageKey = storageFieldForType(item.type);
  const links = [];
  const storageHref = safeHttpUrl(storage);
  if (storageHref) {
    links.push(`<a href="${escapeHtml(storageHref)}" target="_blank" rel="noopener">${storageLinkLabel(item.type)}</a>`);
  }
  // 另一个存储字段若也有值且不同，仍展示出来
  const otherKey = storageKey === 'link_course' ? 'link_drive' : 'link_course';
  const other = String(item[otherKey] || '').trim();
  if (other && other !== storage && safeHttpUrl(other)) {
    links.push(`<a href="${escapeHtml(other)}" target="_blank" rel="noopener">${otherKey === 'link_course' ? '课程页' : '网盘'}</a>`);
  }
  if (item.link_publisher) links.push(`<a href="${escapeHtml(item.link_publisher)}" target="_blank" rel="noopener">出版社/来源</a>`);
  if (item.link_doi) links.push(`<a href="${escapeHtml(item.link_doi)}" target="_blank" rel="noopener">DOI / arXiv</a>`);
  $('#detail-links').innerHTML = links.join('') || '<span style="color:#7a5a42;font-size:0.85rem">暂无外链</span>';

  const open = $('#detail-storage-open');
  if (open) {
    if (storageHref) {
      open.href = storageHref;
      open.classList.remove('hidden');
    } else {
      open.removeAttribute('href');
      open.classList.add('hidden');
    }
  }
}

async function openDetail(id) {
  let item = findItemById(id);
  if (!item && state.mode === 'api') {
    item = await api(`/api/items/${id}`);
  }
  if (!item) return alert('找不到该条目');

  state.currentId = String(item.id);
  state.currentRating = item.rating;

  $('#detail-title').textContent = item.title;
  $('#detail-authors').textContent = item.authors || '佚名';
  $('#detail-type').textContent = item.type;
  $('#detail-category').textContent = item.category + (item.subcategory ? ` · ${item.subcategory}` : '');
  $('#detail-demo').classList.toggle('hidden', !item.is_demo);
  $('#detail-status').value = item.status;
  $('#detail-review').value = item.review || '';
  $('#detail-tags').value = (item.tags || []).join(', ');
  $('#detail-notes').value = item.notes || '';
  renderStarPicker(item.rating);

  const img = $('#detail-cover');
  const fb = $('#detail-cover-fallback');
  const url = coverUrl(item);
  if (url) {
    img.src = url;
    img.classList.add('show');
    fb.style.display = 'none';
    img.onerror = () => {
      img.classList.remove('show');
      fb.style.display = 'flex';
      fb.className = `cover-fallback large ${typeClass(item.type)}`;
      fb.innerHTML = `<div class="fb-type">${escapeHtml(item.type)}</div><div class="fb-title">${escapeHtml(item.title)}</div>`;
    };
  } else {
    img.classList.remove('show');
    fb.style.display = 'flex';
    fb.className = `cover-fallback large ${typeClass(item.type)}`;
    fb.innerHTML = `<div class="fb-type">${escapeHtml(item.type)}</div><div class="fb-title">${escapeHtml(item.title)}</div>`;
  }

  $('#detail-meta').innerHTML = `
    <div>加入：${escapeHtml(item.date_added || '—')}</div>
    <div>开始：${escapeHtml(item.date_started || '—')}</div>
    <div>读完：${escapeHtml(item.date_finished || '—')}</div>
    <div>更新：${escapeHtml(item.updated_at || '—')}</div>
  `;

  const storageInput = $('#detail-storage');
  storageInput.value = storageAddressOf(item);
  storageInput.placeholder = item.type === '网课'
    ? '网课链接，例如 https://www.igetget.com/course/…'
    : 'Google Drive 链接，例如 https://drive.google.com/file/d/…';
  $('#detail-storage-label').textContent = item.type === '网课' ? '存储地址（网课链接）' : '存储地址（Google Drive）';
  renderDetailLinks(item);

  const unit = progressUnit(item.type);
  $('#detail-progress-label').textContent = `学习进度（${unit}）`;
  $('#detail-progress-unit-a').textContent = unit;
  $('#detail-progress-unit-b').textContent = unit;
  $('#detail-progress-done').value = parseCount(item.progress_done) ?? '';
  $('#detail-progress-total').value = parseCount(item.progress_total) ?? '';
  updateProgressPreview();

  const del = $('#detail-delete');
  if (canCloudWrite()) {
    del.textContent = '删除';
    del.title = '从云目录删除';
  } else if (state.mode === 'static' && !item._localOnly) {
    del.textContent = '恢复官方';
    del.title = '清除本机对该条目的批注';
  } else {
    del.textContent = '删除';
    del.title = '';
  }

  $('#detail-dialog').showModal();
}

function readProgressInputs(totalEl, doneEl, unit, { clamp = true } = {}) {
  const rawT = totalEl.value.trim();
  const rawD = doneEl.value.trim();
  const re = /^\d+$/;
  if (rawT && (!re.test(rawT) || Number(rawT) < 1)) throw new Error(`总${unit === '讲' ? '讲数' : '页数'}要填大于 0 的整数`);
  if (rawD && !re.test(rawD)) throw new Error(`已${unit === '讲' ? '学讲数' : '读页数'}不能是负数或小数，请填 0 或正整数`);
  const total = rawT ? Number(rawT) : null;
  let done = rawD ? Number(rawD) : null;
  if (done != null && total == null) throw new Error(`请先填写总${unit === '讲' ? '讲数' : '页数'}，再填已${unit === '讲' ? '学' : '读'}数`);
  let clamped = false;
  if (done != null && total != null && done > total) {
    if (!clamp) throw new Error('已读数不能超过总数');
    done = total;
    clamped = true;
  }
  return { total, done, clamped };
}

function updateProgressPreview() {
  const item = findItemById(state.currentId);
  const type = item ? item.type : '书籍';
  const unit = progressUnit(type);
  const note = $('#detail-progress-note');
  const bar = $('#detail-progress-bar');
  const hint = $('#detail-progress-done-hint');
  note.textContent = '';
  note.className = 'progress-note';
  hint.classList.add('hidden');
  let info;
  try {
    info = readProgressInputs($('#detail-progress-total'), $('#detail-progress-done'), unit);
  } catch (e) {
    bar.innerHTML = '';
    note.textContent = e.message;
    note.classList.add('error');
    return;
  }
  if (info.clamped) {
    $('#detail-progress-done').value = String(info.done);
    note.textContent = `已读数不能超过总数，已调整为 ${info.done}`;
    note.classList.add('warn');
  }
  if (!info.total) {
    bar.innerHTML = '';
    return;
  }
  const p = progressInfo({ type, progress_total: info.total, progress_done: info.done });
  bar.innerHTML = progressHtml({ type, progress_total: info.total, progress_done: info.done }).replace('class="progress', 'class="progress detail');
  if (p.pct >= 100 && $('#detail-status').value !== '已读') hint.classList.remove('hidden');
}

async function saveDetail() {
  const id = state.currentId;
  const payload = {
    status: $('#detail-status').value,
    review: $('#detail-review').value.trim(),
    tags: $('#detail-tags').value.split(/[,，]/).map((t) => t.trim()).filter(Boolean),
    notes: $('#detail-notes').value,
    rating: state.currentRating,
  };
  const current = findItemById(id);
  const storageKey = storageFieldForType(current ? current.type : '');
  payload[storageKey] = ($('#detail-storage').value || '').trim();
  const prog = readProgressInputs($('#detail-progress-total'), $('#detail-progress-done'), progressUnit(current ? current.type : '书籍'));
  payload.progress_total = prog.total;
  payload.progress_done = prog.done;

  if (state.mode === 'api') {
    await api(`/api/items/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, tags: payload.tags.join(', ') }),
    });
    await bootstrap();
  } else if (canCloudWrite()) {
    try {
      await cloudFetch(`/api/items/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      localStorage.removeItem(state.saveDraftKey);
      await bootstrap();
    } catch (err) {
      localStorage.setItem(state.saveDraftKey, JSON.stringify({ id, payload, at: new Date().toISOString() }));
      throw new Error(`云端保存失败，已暂存本机草稿：${err.message}`);
    }
  } else {
    // static / anonymous: local overlay only
    const extras = loadLocalExtras();
    const extraIdx = extras.findIndex((x) => String(x.id) === String(id));
    if (extraIdx >= 0) {
      extras[extraIdx] = { ...extras[extraIdx], ...payload, updated_at: new Date().toISOString() };
      saveLocalExtras(extras);
    } else {
      const map = loadOverrides();
      map[String(id)] = {
        ...(map[String(id)] || {}),
        ...payload,
        updated_at: new Date().toISOString(),
      };
      saveOverrides(map);
    }
    await loadAll();
  }
  $('#detail-dialog').close();
}

async function deleteDetail() {
  const id = state.currentId;
  if (!id) return;

  if (state.mode === 'api') {
    if (!confirm('确定从书柜移除这个条目？')) return;
    await api(`/api/items/${id}`, { method: 'DELETE' });
    $('#detail-dialog').close();
    await bootstrap();
    return;
  }

  if (canCloudWrite()) {
    if (!confirm('确定从云目录删除这个条目？所有设备刷新后都会看不到它。')) return;
    await cloudFetch(`/api/items/${encodeURIComponent(id)}`, { method: 'DELETE' });
    $('#detail-dialog').close();
    await bootstrap();
    return;
  }

  const extras = loadLocalExtras();
  const extraIdx = extras.findIndex((x) => String(x.id) === String(id));
  if (extraIdx >= 0) {
    if (!confirm('删除这条仅本机的条目？')) return;
    extras.splice(extraIdx, 1);
    saveLocalExtras(extras);
  } else {
    if (!confirm('清除本机批注，恢复官方目录内容？')) return;
    const map = loadOverrides();
    delete map[String(id)];
    saveOverrides(map);
  }
  $('#detail-dialog').close();
  await loadAll();
}

function addFormLinks(form) {
  const out = {};
  const storage = form.storage ? form.storage.value.trim() : '';
  const source = form.source_link ? form.source_link.value.trim() : '';
  const type = form.type.value;
  const prog = readProgressInputs(form.progress_total, form.progress_done, progressUnit(type));
  out.progress_total = prog.total;
  out.progress_done = prog.done;
  if (storage) out[storageFieldForType(type)] = storage;
  if (source) out[type === '论文' ? 'link_doi' : 'link_publisher'] = source;
  return out;
}

async function addItem() {
  const form = $('#add-form');
  const title = form.title.value.trim();
  if (!title) return alert('请填写标题');

  if (state.mode === 'api') {
    const fd = new FormData();
    fd.append('title', title);
    fd.append('authors', form.authors.value.trim());
    fd.append('type', form.type.value);
    fd.append('category', form.category.value);
    fd.append('subcategory', form.subcategory.value.trim());
    fd.append('status', form.status.value);
    fd.append('tags', form.tags.value.trim());
    fd.append('review', form.review.value.trim());
    if (form.rating.value) fd.append('rating', form.rating.value);
    const links = addFormLinks(form);
    Object.entries(links).forEach(([k, v]) => { if (v != null) fd.append(k, v); });
    if (form.cover.files[0]) fd.append('cover', form.cover.files[0]);
    await api('/api/items', { method: 'POST', body: fd });
    form.reset();
    $('#add-dialog').close();
    await bootstrap();
    return;
  }

  if (canCloudWrite()) {
    const body = {
      title,
      authors: form.authors.value.trim(),
      type: form.type.value,
      category: form.category.value,
      subcategory: form.subcategory.value.trim(),
      status: form.status.value,
      tags: form.tags.value.split(/[,，]/).map((t) => t.trim()).filter(Boolean),
      review: form.review.value.trim(),
      rating: form.rating.value ? Number(form.rating.value) : null,
      notes: '',
      cover_url: '',
      cover_path: '',
    };
    Object.assign(body, addFormLinks(form));
    // Cover upload to cloud storage is not required; optional data URL kept out of shared catalog for size.
    if (form.cover.files[0]) {
      alert('云端暂不上传封面文件。条目元数据会保存；封面请之后用 CLI 写入 covers/ 并重建，或填写 cover URL。');
    }
    await cloudFetch('/api/items', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    form.reset();
    $('#add-dialog').close();
    await bootstrap();
    return;
  }

  // Anonymous / static: local-only item.
  let cover_url = null;
  const file = form.cover.files[0];
  if (file) {
    cover_url = await fileToDataUrl(file);
  }
  const extras = loadLocalExtras();
  const localId = 'local-' + Date.now();
  extras.push({
    id: localId,
    title,
    authors: form.authors.value.trim(),
    type: form.type.value,
    category: form.category.value,
    subcategory: form.subcategory.value.trim(),
    status: form.status.value,
    tags: form.tags.value.split(/[,，]/).map((t) => t.trim()).filter(Boolean),
    review: form.review.value.trim(),
    rating: form.rating.value ? Number(form.rating.value) : null,
    notes: '【仅本机】不会写入官方 SQLite；正式收录请用 CLI 后重新 build-pages。',
    cover_url,
    cover_path: '',
    ...addFormLinks(form),
    is_demo: false,
    date_added: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    _localOnly: true,
  });
  saveLocalExtras(extras);
  form.reset();
  $('#add-dialog').close();
  await loadAll();
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function downloadBlob(filename, blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function exportCanonical() {
  if (state.mode === 'api') {
    window.location.href = '/api/export/db';
    return;
  }
  // Prefer sqlite file; also offer merged JSON via local annotations button
  const a = document.createElement('a');
  a.href = asset(CONFIG.sqliteUrl);
  a.download = 'library.sqlite';
  a.click();
}

function exportLocalAnnotations() {
  const payload = {
    exportedAt: new Date().toISOString(),
    overrides: loadOverrides(),
    localItems: loadLocalExtras(),
    hideDemo: state.hideDemo,
  };
  downloadBlob(
    'learning-library-local-annotations.json',
    new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
  );
}

function clearLocalAnnotations() {
  if (!confirm('清除所有本机批注与仅本机条目？官方目录不受影响。')) return;
  localStorage.removeItem(LOCAL_KEY);
  localStorage.removeItem(LOCAL_EXTRA_KEY);
  loadAll();
}

function toggleHideDemo() {
  if (state.mode === 'api') {
    if (!confirm('从服务器清除所有演示数据？个人数据不受影响。')) return;
    api('/api/demo/clear', { method: 'POST' })
      .then(() => bootstrap())
      .catch((e) => alert(e.message));
    return;
  }
  state.hideDemo = !state.hideDemo;
  localStorage.setItem(LOCAL_HIDE_DEMO_KEY, state.hideDemo ? '1' : '0');
  loadAll();
}

function debounce(fn, ms) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

function bind() {
  const more = document.querySelector('.more-actions');
  if (more) {
    more.querySelectorAll('.more-panel .btn').forEach((btn) => {
      btn.addEventListener('click', () => { more.open = false; });
    });
    document.addEventListener('click', (e) => {
      if (more.open && !more.contains(e.target)) more.open = false;
    });
  }

  $('#search').addEventListener('input', debounce(loadAll, 220));
  ['filter-status', 'filter-type', 'filter-category'].forEach((id) => {
    $(`#${id}`).addEventListener('change', loadAll);
  });
  $('#btn-add').addEventListener('click', () => $('#add-dialog').showModal());
  $('#add-save').addEventListener('click', () => addItem().catch((e) => alert(e.message)));
  $('#detail-storage')?.addEventListener('input', () => {
    const item = findItemById(state.currentId);
    if (item) renderDetailLinks(item, $('#detail-storage').value);
  });
  ['#detail-progress-total', '#detail-progress-done'].forEach((sel) => {
    $(sel)?.addEventListener('input', updateProgressPreview);
  });
  $('#detail-status')?.addEventListener('change', updateProgressPreview);
  $('#detail-progress-mark-done')?.addEventListener('click', () => {
    $('#detail-status').value = '已读';
    updateProgressPreview();
  });
  const addType = document.querySelector('#add-form select[name="type"]');
  addType?.addEventListener('change', () => {
    const u = progressUnit(addType.value);
    document.querySelectorAll('#add-form .progress-unit').forEach((el) => { el.textContent = u; });
  });
  $('#detail-save').addEventListener('click', () => saveDetail().catch((e) => alert(e.message)));
  $('#detail-delete').addEventListener('click', () => deleteDetail().catch((e) => alert(e.message)));
  $('#btn-export').addEventListener('click', exportCanonical);
  $('#btn-export-local')?.addEventListener('click', exportLocalAnnotations);
  $('#btn-clear-local')?.addEventListener('click', clearLocalAnnotations);
  $('#btn-clear-demo').addEventListener('click', toggleHideDemo);
  $('#btn-login')?.addEventListener('click', () => {
    const base = apiBase();
    if (!base) return alert('尚未配置云 API 地址');
    const returnTo = window.location.href.split('#')[0].split('?')[0];
    window.location.href = `${base}/auth/login?return_to=${encodeURIComponent(returnTo)}`;
  });
  $('#btn-logout')?.addEventListener('click', async () => {
    try {
      await cloudFetch('/auth/logout', { method: 'POST' });
    } catch (_) {}
    state.cloudUser = null;
    renderAuth();
    await bootstrap();
  });
}

function consumeAuthQuery() {
  const u = new URL(window.location.href);
  let changed = false;
  if (u.searchParams.get('auth') === 'ok') {
    u.searchParams.delete('auth');
    changed = true;
  }
  if (u.searchParams.get('auth_error') === 'forbidden') {
    setCloudNotice('已拒绝登录：仅 GitHub 账号 HappyAngel 可写入云目录。');
    u.searchParams.delete('auth_error');
    changed = true;
  }
  if (changed) {
    window.history.replaceState({}, '', u.pathname + u.search + u.hash);
  }
}

let bootstrapSeq = 0;

async function bootstrap() {
  const seq = ++bootstrapSeq;
  consumeAuthQuery();
  const detected = await detectMode();
  if (seq !== bootstrapSeq) return;
  state.mode = detected;
  setCloudNotice('');

  if (state.mode === 'api') {
    await loadCatalogApi();
    state.cloudUser = null;
    renderAuth();
    await loadAll();
    updateChromeForMode();
    renderAuth();
    return;
  }

  // 静态优先：先用 Pages 上的 catalog.json（失败再试 sql.js）立刻画出书架，
  // 云目录放到后台短超时尝试，成功再替换。云端慢/不可达时书架也不会空白。
  // 若页面上已经有书（例如保存后重新 bootstrap），不先用静态快照覆盖，避免闪回旧数据。
  let staticErr = null;
  const alreadyShown = state.canonical.length > 0;
  if (!alreadyShown) {
    try {
      await loadCatalogStatic();
    } catch (err) {
      staticErr = err;
      console.warn('static catalog failed', err);
    }
    if (seq !== bootstrapSeq) return;
  }
  const haveLocal = alreadyShown || (!staticErr && state.canonical.length > 0);

  if (state.mode !== 'cloud') {
    if (!haveLocal) throw staticErr || new Error('static catalog unavailable');
    await loadAll();
    updateChromeForMode();
    await refreshAuth();
    if (apiBase()) {
      setCloudNotice('未启用云模式或配置不完整，当前为静态快照。');
    }
    return;
  }

  if (haveLocal) {
    await loadAll();
    updateChromeForMode();
    setCloudNotice('正在连接云目录…');
  }

  try {
    const cloudData = await fetchCatalogCloud();
    if (seq !== bootstrapSeq) return;
    applyCatalogCloud(cloudData);
    await refreshAuth();
    if (seq !== bootstrapSeq) return;
    state.mode = 'cloud';
    setCloudNotice(
      canCloudWrite()
        ? '已连接云目录。你的修改会同步到所有设备（刷新后可见）。'
        : '已连接云目录（只读）。登录 GitHub（HappyAngel）后可保存修改。'
    );
  } catch (err) {
    if (seq !== bootstrapSeq) return;
    console.warn('cloud catalog unavailable, keeping static snapshot', err);
    state.mode = 'static';
    state.cloudUser = null;
    if (!haveLocal) {
      // 静态先加载失败过：再试一次（含 sql.js 回退）
      try {
        await loadCatalogStatic();
      } catch (err2) {
        throw err2;
      }
    }
    setCloudNotice('云目录暂不可用，当前为静态快照（只读）');
  }
  await loadAll();
  updateChromeForMode();
  renderAuth();
}

bind();
bootstrap().catch((err) => {
  $('#shelves').innerHTML = `<div class="library-empty"><h2>无法打开书柜</h2><p>${escapeHtml(err.message)}</p></div>`;
});
