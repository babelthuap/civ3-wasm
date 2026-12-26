/*
 * c3x_config_ui.js - Landing-page configuration modal for all C3X R28 options.
 *
 * Loads /assets/c3x_config_schema.json (297 options across 12 sections),
 * stores ONLY non-default overrides in localStorage ("civ3.c3xOverrides"),
 * and serializes them to custom.c3x_config.ini for civ3_set_c3x_config().
 */

const STORAGE_KEY = 'civ3.c3xOverrides';
const SCHEMA_URL = '/assets/c3x_config_schema.json';

function loadOverrides() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_e) {
    return {};
  }
}

function saveOverrides(map) {
  try {
    if (!map || Object.keys(map).length === 0) {
      localStorage.removeItem(STORAGE_KEY);
    } else {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
    }
  } catch (_e) {}
}

function valuesEqual(opt, a, b) {
  if (opt.type === 'bool') return Boolean(a) === Boolean(b);
  if (opt.type === 'int') return parseInt(a, 10) === parseInt(b, 10);
  if (opt.type === 'float') return Number(a) === Number(b);
  return String(a ?? '').trim() === String(b ?? '').trim();
}

function formatIniValue(opt, val) {
  if (opt.type === 'bool') return val ? 'true' : 'false';
  if (opt.type === 'int') return String(parseInt(val, 10) || 0);
  if (opt.type === 'float') return String(Number(val) || 0);
  if (opt.type === 'list') {
    const s = String(val ?? '').trim();
    return s.startsWith('[') ? s : `[${s}]`;
  }
  if (opt.type === 'string') {
    const rawDef = String(opt.rawDefault ?? '');
    const s = String(val ?? '');
    if (rawDef.startsWith('"') && rawDef.endsWith('"')) {
      return `"${s}"`;
    }
    return s;
  }
  return String(val ?? '');
}

function parseIniText(text, byKey) {
  const result = {};
  const lines = String(text ?? '').split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const s = lines[i].trim();
    i++;
    if (!s || s.startsWith(';') || s.startsWith('[')) continue;
    const m = /^([a-zA-Z0-9_]+)\s*=\s*(.*)$/.exec(s);
    if (!m) continue;
    const key = m[1];
    let rawVal = m[2].trim();
    if (rawVal.startsWith('[') && !rawVal.includes(']')) {
      const buf = [rawVal];
      while (i < lines.length) {
        const nxt = lines[i].trim();
        i++;
        buf.push(nxt);
        if (nxt.includes(']')) break;
      }
      rawVal = buf.join('\n');
    }
    const opt = byKey.get(key);
    if (!opt) continue;
    let parsed = rawVal;
    if (opt.type === 'bool') {
      parsed = rawVal.toLowerCase() === 'true';
    } else if (opt.type === 'int') {
      const n = parseInt(rawVal, 10);
      if (Number.isNaN(n)) continue;
      parsed = n;
    } else if (opt.type === 'float') {
      const n = parseFloat(rawVal);
      if (Number.isNaN(n)) continue;
      parsed = n;
    } else if (opt.type === 'string') {
      if (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) {
        parsed = rawVal.slice(1, -1);
      }
    }
    if (!valuesEqual(opt, parsed, opt.default)) {
      result[key] = parsed;
    }
  }
  return result;
}

export function initC3XConfigUI({ openBtn, badgeEl, rowEl }) {
  const modal = document.getElementById('c3x-modal');
  const btnClose = document.getElementById('c3x-close');
  const btnImport = document.getElementById('c3x-import');
  const btnExport = document.getElementById('c3x-export');
  const btnResetAll = document.getElementById('c3x-reset-all');
  const fileInput = document.getElementById('c3x-file-input');
  const searchInput = document.getElementById('c3x-search');
  const sidebar = document.getElementById('c3x-sidebar');
  const listEl = document.getElementById('c3x-list');
  const subtitleEl = document.getElementById('c3x-subtitle');

  let schema = null;
  let available = true;
  let byKey = new Map();
  let overrides = loadOverrides();
  let activeSection = '__ALL__';
  let searchQuery = '';
  let loadPromise = null;

  function markUnavailable() {
    available = false;
    schema = null;
    if (rowEl) rowEl.style.display = 'none';
    if (modal) modal.classList.remove('open');
  }

  function pruneOverrides() {
    if (!schema) return;
    let changed = false;
    for (const k of Object.keys(overrides)) {
      const opt = byKey.get(k);
      if (!opt || valuesEqual(opt, overrides[k], opt.default)) {
        delete overrides[k];
        changed = true;
      }
    }
    if (changed) saveOverrides(overrides);
  }

  function getModifiedCount() {
    return Object.keys(overrides).length;
  }

  function updateBadge() {
    const n = getModifiedCount();
    if (badgeEl) {
      badgeEl.textContent = n > 0 ? `${n} modified` : 'Default';
      badgeEl.classList.toggle('is-modified', n > 0);
    }
    if (subtitleEl && schema) {
      subtitleEl.textContent = `C3X ${schema.version} · ${schema.count} options across ${schema.sections.length} sections · ${n} modified`;
    }
  }

  function getEffectiveValue(opt) {
    return Object.prototype.hasOwnProperty.call(overrides, opt.key)
      ? overrides[opt.key]
      : opt.default;
  }

  function setOverride(opt, val) {
    if (valuesEqual(opt, val, opt.default)) {
      delete overrides[opt.key];
    } else {
      overrides[opt.key] = val;
    }
    saveOverrides(overrides);
    updateBadge();
    renderSidebar();
  }

  function getCustomIniText() {
    if (!available) return '';
    if (!schema) return '';
    const keys = Object.keys(overrides).filter((k) => byKey.has(k));
    if (keys.length === 0) return '';
    const lines = ['; Generated by Civ III Wasm C3X Config'];
    for (const opt of schema.options) {
      if (!Object.prototype.hasOwnProperty.call(overrides, opt.key)) continue;
      lines.push(`${opt.key} = ${formatIniValue(opt, overrides[opt.key])}`);
    }
    lines.push('');
    return lines.join('\r\n');
  }

  function countModifiedInSection(secName) {
    if (!schema) return 0;
    let c = 0;
    for (const opt of schema.options) {
      if (opt.section === secName && Object.prototype.hasOwnProperty.call(overrides, opt.key)) c++;
    }
    return c;
  }

  function countInSection(secName) {
    if (!schema) return 0;
    let c = 0;
    for (const opt of schema.options) {
      if (opt.section === secName) c++;
    }
    return c;
  }

  function renderSidebar() {
    if (!sidebar || !schema) return;
    sidebar.textContent = '';

    const addItem = (id, label, count, modCount) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'c3x-sec-btn' + (activeSection === id ? ' active' : '');
      const nameSpan = document.createElement('span');
      nameSpan.className = 'c3x-sec-name';
      nameSpan.textContent = label;
      const pill = document.createElement('span');
      pill.className = 'c3x-sec-count' + (modCount > 0 ? ' has-mod' : '');
      pill.textContent = modCount > 0 ? `${modCount}/${count}` : String(count);
      btn.appendChild(nameSpan);
      btn.appendChild(pill);
      btn.addEventListener('click', () => {
        activeSection = id;
        renderSidebar();
        renderList();
      });
      sidebar.appendChild(btn);
    };

    const totalMod = getModifiedCount();
    addItem('__ALL__', 'All Options', schema.count, totalMod);
    addItem('__MOD__', 'Modified Only', totalMod, totalMod);

    const sep = document.createElement('div');
    sep.className = 'c3x-sec-sep';
    sidebar.appendChild(sep);

    for (const sec of schema.sections) {
      addItem(sec, sec, countInSection(sec), countModifiedInSection(sec));
    }
  }

  function createControl(opt, rowEl, modBadge, resetBtn) {
    const cur = getEffectiveValue(opt);
    const syncRowState = () => {
      const isMod = Object.prototype.hasOwnProperty.call(overrides, opt.key);
      rowEl.classList.toggle('is-mod', isMod);
      modBadge.hidden = !isMod;
      resetBtn.hidden = !isMod;
    };

    if (opt.type === 'bool') {
      const wrap = document.createElement('label');
      wrap.className = 'c3x-toggle';
      const inp = document.createElement('input');
      inp.type = 'checkbox';
      inp.checked = Boolean(cur);
      const txt = document.createElement('span');
      txt.textContent = inp.checked ? 'true' : 'false';
      inp.addEventListener('change', () => {
        txt.textContent = inp.checked ? 'true' : 'false';
        setOverride(opt, inp.checked);
        syncRowState();
      });
      wrap.appendChild(inp);
      wrap.appendChild(txt);
      return wrap;
    }

    if (opt.type === 'enum') {
      const sel = document.createElement('select');
      sel.className = 'c3x-input c3x-select';
      const choices = Array.isArray(opt.choices) ? opt.choices : [opt.default];
      for (const ch of choices) {
        const o = document.createElement('option');
        o.value = String(ch);
        o.textContent = String(ch);
        if (String(ch) === String(cur)) o.selected = true;
        sel.appendChild(o);
      }
      if (!choices.some((c) => String(c) === String(cur))) {
        const o = document.createElement('option');
        o.value = String(cur);
        o.textContent = String(cur);
        o.selected = true;
        sel.appendChild(o);
      }
      sel.addEventListener('change', () => {
        setOverride(opt, sel.value);
        syncRowState();
      });
      return sel;
    }

    if (opt.type === 'int' || opt.type === 'float') {
      const inp = document.createElement('input');
      inp.type = 'number';
      inp.className = 'c3x-input c3x-num';
      inp.step = opt.type === 'int' ? '1' : 'any';
      inp.value = String(cur);
      inp.addEventListener('change', () => {
        const v = opt.type === 'int' ? parseInt(inp.value, 10) : parseFloat(inp.value);
        if (Number.isNaN(v)) {
          inp.value = String(getEffectiveValue(opt));
          return;
        }
        setOverride(opt, v);
        syncRowState();
      });
      return inp;
    }

    if (opt.type === 'list') {
      const ta = document.createElement('textarea');
      ta.className = 'c3x-input c3x-textarea';
      ta.rows = Math.min(6, Math.max(2, String(cur).split('\n').length));
      ta.spellcheck = false;
      ta.value = String(cur);
      ta.addEventListener('change', () => {
        setOverride(opt, ta.value.trim());
        syncRowState();
      });
      return ta;
    }

    const inp = document.createElement('input');
    inp.type = 'text';
    inp.className = 'c3x-input c3x-text';
    inp.value = String(cur ?? '');
    inp.addEventListener('change', () => {
      setOverride(opt, inp.value);
      syncRowState();
    });
    return inp;
  }

  function renderList() {
    if (!listEl || !schema) return;
    listEl.textContent = '';

    const q = searchQuery.trim().toLowerCase();
    const filtered = schema.options.filter((opt) => {
      if (activeSection === '__MOD__' && !Object.prototype.hasOwnProperty.call(overrides, opt.key)) {
        return false;
      }
      if (activeSection !== '__ALL__' && activeSection !== '__MOD__' && opt.section !== activeSection) {
        return false;
      }
      if (!q) return true;
      return (
        opt.key.toLowerCase().includes(q) ||
        opt.section.toLowerCase().includes(q) ||
        (opt.description && opt.description.toLowerCase().includes(q))
      );
    });

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'c3x-empty';
      empty.textContent = activeSection === '__MOD__'
        ? 'No options modified yet.'
        : 'No matching C3X options found.';
      listEl.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const opt of filtered) {
      const isMod = Object.prototype.hasOwnProperty.call(overrides, opt.key);
      const row = document.createElement('div');
      row.className = 'c3x-opt' + (isMod ? ' is-mod' : '') + (opt.type === 'list' ? ' is-wide' : '');
      row.dataset.key = opt.key;

      const hdr = document.createElement('div');
      hdr.className = 'c3x-opt-hdr';

      const keyWrap = document.createElement('div');
      keyWrap.className = 'c3x-opt-key-wrap';

      const keyEl = document.createElement('code');
      keyEl.className = 'c3x-opt-key';
      keyEl.textContent = opt.key;
      keyWrap.appendChild(keyEl);

      const secTag = document.createElement('span');
      secTag.className = 'c3x-opt-sec';
      secTag.textContent = opt.section;
      keyWrap.appendChild(secTag);

      const modBadge = document.createElement('span');
      modBadge.className = 'c3x-mod-badge';
      modBadge.textContent = 'Modified';
      modBadge.hidden = !isMod;
      keyWrap.appendChild(modBadge);

      const resetBtn = document.createElement('button');
      resetBtn.type = 'button';
      resetBtn.className = 'tb-btn c3x-reset-btn';
      resetBtn.textContent = 'Reset';
      resetBtn.hidden = !isMod;

      const ctrlWrap = document.createElement('div');
      ctrlWrap.className = 'c3x-opt-ctrl';
      const ctrl = createControl(opt, row, modBadge, resetBtn);
      ctrlWrap.appendChild(resetBtn);
      ctrlWrap.appendChild(ctrl);

      resetBtn.addEventListener('click', () => {
        delete overrides[opt.key];
        saveOverrides(overrides);
        updateBadge();
        renderSidebar();
        renderList();
      });

      hdr.appendChild(keyWrap);
      if (opt.type !== 'list') {
        hdr.appendChild(ctrlWrap);
      }
      row.appendChild(hdr);

      if (opt.type === 'list') {
        row.appendChild(ctrlWrap);
      }

      if (opt.description) {
        const desc = document.createElement('div');
        desc.className = 'c3x-opt-desc';
        desc.textContent = opt.description;
        row.appendChild(desc);
      }

      frag.appendChild(row);
    }

    listEl.appendChild(frag);
  }

  async function ensureLoaded() {
    if (!available) return null;
    if (schema) return schema;
    if (!loadPromise) {
      loadPromise = fetch(SCHEMA_URL, { cache: 'no-store' })
        .then((r) => {
          if (r.status === 404) {
            markUnavailable();
            return null;
          }
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.json();
        })
        .then((data) => {
          if (!data || data.enabled === false) {
            markUnavailable();
            return null;
          }
          schema = data;
          byKey = new Map(schema.options.map((o) => [o.key, o]));
          pruneOverrides();
          updateBadge();
          return schema;
        })
        .catch((err) => {
          loadPromise = null;
          if (subtitleEl) subtitleEl.textContent = `Failed to load C3X schema: ${err.message}`;
          throw err;
        });
    }
    return loadPromise;
  }

  async function openModal() {
    if (!modal || !available) return;
    modal.classList.add('open');
    try {
      const loaded = await ensureLoaded();
      if (!loaded) return;
      renderSidebar();
      renderList();
      if (searchInput) searchInput.focus();
    } catch (_e) {}
  }

  function closeModal() {
    if (modal) modal.classList.remove('open');
  }

  if (openBtn) openBtn.addEventListener('click', openModal);
  if (btnClose) btnClose.addEventListener('click', closeModal);
  if (modal) {
    modal.addEventListener('mousedown', (e) => {
      if (e.target === modal) closeModal();
    });
  }
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modal && modal.classList.contains('open')) {
      e.preventDefault();
      e.stopPropagation();
      closeModal();
    }
  }, true);

  if (searchInput) {
    searchInput.addEventListener('input', () => {
      searchQuery = searchInput.value || '';
      renderList();
    });
  }

  if (btnResetAll) {
    btnResetAll.addEventListener('click', () => {
      overrides = {};
      saveOverrides(overrides);
      updateBadge();
      renderSidebar();
      renderList();
    });
  }

  if (btnExport) {
    btnExport.addEventListener('click', () => {
      const txt = getCustomIniText() || '; custom C3X config (default)\r\n';
      const blob = new Blob([txt], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'custom.c3x_config.ini';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    });
  }

  if (btnImport && fileInput) {
    btnImport.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
      const f = fileInput.files && fileInput.files[0];
      fileInput.value = '';
      if (!f) return;
      try {
        await ensureLoaded();
        const txt = await f.text();
        overrides = parseIniText(txt, byKey);
        saveOverrides(overrides);
        updateBadge();
        renderSidebar();
        renderList();
      } catch (_e) {}
    });
  }

  // Preload schema quietly so badge is up-to-date before clicking Play
  updateBadge();
  ensureLoaded().catch(() => {});

  return {
    open: openModal,
    close: closeModal,
    getCustomIniText,
    getModifiedCount,
    ensureLoaded,
    getSchema: () => schema,
    getOverrides: () => ({ ...overrides }),
    setOverrideByKey: (key, val) => {
      const opt = byKey.get(key);
      if (!opt) return false;
      setOverride(opt, val);
      if (modal && modal.classList.contains('open')) renderList();
      return true;
    },
    resetAll: () => {
      overrides = {};
      saveOverrides(overrides);
      updateBadge();
      renderSidebar();
      if (modal && modal.classList.contains('open')) renderList();
    },
  };
}
