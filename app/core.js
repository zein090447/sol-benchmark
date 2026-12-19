/* sol — shared client core: state, i18n, appearance, modals, picker, toasts */
(function () {
  'use strict';

  const Sol = window.Sol = window.Sol || {};

  const state = Sol.state = {
    data: null,
    job: null,
    route: 'home',
    editor: { text: '', savedText: '', errors: [], inited: false },
    kitDraft: null,
    kitError: '',
    localDraft: '',
    importDraft: '',
    updateCheck: null,
    updateChecked: false,
    updateBusy: false,
    ready: false,
    loadError: false,
    loading: true,
    logOpen: false,
    logCtx: null,
    jobKey: '',
    pollBusy: false
  };

  const ic = Sol.ic = function (name) {
    return typeof icon === 'function' ? icon(name) : '';
  };

  const esc = Sol.esc = function (v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };

  /* ---------------- i18n ---------------- */

  const LANGS = [
    { code: 'en', label: 'English' },
    { code: 'es', label: 'Español' },
    { code: 'de', label: 'Deutsch' },
    { code: 'fr', label: 'Français' }
  ];
  Sol.LANGS = LANGS;

  const LOCALES = { en: 'en-US', es: 'es-ES', de: 'de-DE', fr: 'fr-FR' };

  Sol.lang = function () {
    return (state.data && state.data.config.language) || (state._lang || 'en');
  };

  Sol.setTransientLang = function (lang) { state._lang = lang; };

  Sol.t = function (key, vars) {
    const lang = Sol.lang();
    const dict = (window.I18N && window.I18N[lang]) || {};
    const en = (window.I18N && window.I18N.en) || {};
    let s = dict[key] != null ? dict[key] : (en[key] != null ? en[key] : key);
    if (vars) {
      Object.keys(vars).forEach(function (k) {
        s = s.replace(new RegExp('\\{' + k + '\\}', 'g'), function () { return String(vars[k]); });
      });
    }
    return s;
  };

  Sol.locale = function () {
    return LOCALES[Sol.lang()] || 'en-US';
  };

  Sol.fmtDateTime = function (iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    try {
      const date = new Intl.DateTimeFormat(Sol.locale(), { month: 'short', day: 'numeric', year: 'numeric' }).format(d);
      const time = new Intl.DateTimeFormat(Sol.locale(), { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
      return date + ' · ' + time;
    } catch (e) {
      return d.toLocaleString();
    }
  };

  Sol.fmtNum = function (n, digits) {
    if (typeof n !== 'number' || !isFinite(n)) return '—';
    const d = typeof digits === 'number' ? digits : 1;
    try {
      return new Intl.NumberFormat(Sol.locale(), { minimumFractionDigits: d, maximumFractionDigits: d }).format(n);
    } catch (e) {
      return n.toFixed(d);
    }
  };

  Sol.translateStatic = function () {
    document.documentElement.lang = Sol.lang();
    document.querySelectorAll('[data-i18n]').forEach(function (el) {
      el.textContent = Sol.t(el.getAttribute('data-i18n'));
    });
  };

  /* ---------------- appearance ---------------- */

  Sol.ACCENTS = ['#C6F47C', '#81BDF8', '#BDA6F7', '#F29EA8', '#F7C365'];

  function hexToRgb(hex) {
    const h = String(hex || '').replace('#', '');
    if (!/^[0-9a-fA-F]{6}$/.test(h)) return { r: 198, g: 244, b: 124 };
    return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) };
  }

  function rgbToHex(r, g, b) {
    const to = function (v) { return Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0'); };
    return '#' + to(r) + to(g) + to(b);
  }

  function luminance(hex) {
    const c = hexToRgb(hex);
    const f = function (v) {
      v = v / 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  }

  function mix(hex, target, amount) {
    const a = hexToRgb(hex);
    const b = hexToRgb(target);
    return rgbToHex(a.r + (b.r - a.r) * amount, a.g + (b.g - a.g) * amount, a.b + (b.b - a.b) * amount);
  }

  Sol.accentInk = function (hex) {
    return luminance(hex) > 0.36 ? '#15251C' : '#FFFFFF';
  };

  Sol.applyAppearance = function (cfg) {
    cfg = cfg || {};
    const theme = cfg.theme || 'light';
    const sysDark = !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    const resolved = theme === 'system' ? (sysDark ? 'dark' : 'light') : theme;
    const root = document.documentElement;
    root.setAttribute('data-theme', resolved === 'dark' ? 'dark' : 'light');
    root.setAttribute('data-theme-pref', theme);
    const accent = /^#[0-9a-fA-F]{6}$/.test(cfg.accent || '') ? cfg.accent : '#C6F47C';
    const c = hexToRgb(accent);
    const onDark = luminance(accent) < 0.3 ? mix(accent, '#FFFFFF', 0.55) : accent;
    root.style.setProperty('--accent', accent);
    root.style.setProperty('--accent-ink', Sol.accentInk(accent));
    root.style.setProperty('--accent-soft', 'rgba(' + c.r + ', ' + c.g + ', ' + c.b + ', 0.24)');
    root.style.setProperty('--accent-on-dark', onDark);
    root.style.setProperty('--side-bg', mix('#121518', accent, 0.14));
    root.style.setProperty('--side-card', mix('#1A1F24', accent, 0.18));
    root.style.setProperty('--side-card-line', mix('#262D34', accent, 0.26));
    root.style.setProperty('--side-divider', mix('#22282E', accent, 0.22));
    root.style.setProperty('--side-active', 'rgba(' + c.r + ', ' + c.g + ', ' + c.b + ', 0.20)');
    root.style.setProperty('--side-text-active', onDark);
    if (resolved === 'dark') {
      root.style.setProperty('--bg', mix('#0F1114', accent, 0.08));
      root.style.setProperty('--panel', mix('#16191E', accent, 0.10));
      root.style.setProperty('--panel-soft', mix('#1B1F25', accent, 0.11));
      root.style.setProperty('--panel-head', mix('#1E2229', accent, 0.12));
      root.style.setProperty('--line', mix('#2A2F38', accent, 0.16));
      root.style.setProperty('--line-soft', mix('#22262E', accent, 0.13));
      root.style.setProperty('--input', mix('#121519', accent, 0.08));
      root.style.setProperty('--input-line', mix('#2F353F', accent, 0.18));
      root.style.setProperty('--hover', mix('#1D2128', accent, 0.12));
      root.style.setProperty('--btn-bg', mix('#191D23', accent, 0.12));
      root.style.setProperty('--btn-line', mix('#2F353F', accent, 0.22));
      root.style.setProperty('--btn-hover', mix('#232830', accent, 0.18));
      root.style.setProperty('--editor', mix('#0D1014', accent, 0.08));
      root.style.setProperty('--editor-bar', mix('#1A1E24', accent, 0.15));
      root.style.setProperty('--hero', mix('#181B21', accent, 0.18));
      root.style.setProperty('--toast-bg', mix('#181B21', accent, 0.18));
    } else {
      ['--bg','--panel','--panel-soft','--panel-head','--line','--line-soft','--input','--input-line','--hover','--btn-bg','--btn-line','--btn-hover','--editor','--editor-bar','--hero','--toast-bg']
        .forEach(function (v) { root.style.removeProperty(v); });
    }
  };

  /* ---------------- API ---------------- */

  Sol.api = async function (method, url, body) {
    const init = { method: method, cache: 'no-store', headers: {} };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const invoke = (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) ||
                   (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke);
    if (typeof invoke === 'function') {
      try {
        const res = await invoke('api_call', {
          method: method || 'GET',
          path: url,
          body: body !== undefined ? body : null
        });
        const status = (res && res.status) || 200;
        const data = (res && res.body) || {};
        return { ok: status >= 200 && status < 300, status: status, data: data };
      } catch (e) {
        return { ok: false, status: 500, data: { error: 'ipc_error', message: String(e) } };
      }
    }
    try {
      const res = await fetch(url, init);
      let data = null;
      try { data = await res.json(); } catch (e) { data = { error: 'server_error' }; }
      return { ok: res.ok, status: res.status, data: data || {} };
    } catch (e) {
      return { ok: false, status: 0, data: { error: 'network' } };
    }
  };

  Sol.post = function (url, body) { return Sol.api('POST', url, body || {}); };

  Sol.errText = function (data, fallbackKey) {
    const err = data && data.error;
    const map = {
      network: 'err_load', server_error: 'err_load',
      kit_invalid: 'err_kit_invalid', queue_empty: 'err_queue_empty', game_missing: 'err_game_missing',
      already_running: 'err_already_running', job_running: 'err_job_running',
      bad_code: 'err_bad_code', example_code: 'err_code_example'
    };
    if (err && map[err]) return Sol.t(map[err]);
    if (fallbackKey) return Sol.t(fallbackKey);
    if (data && data.message) return String(data.message);
    return Sol.t('err_generic');
  };

  /* ---------------- toasts ---------------- */

  Sol.toast = function (message, opts) {
    const root = document.getElementById('toast-root');
    if (!root) return;
    const o = opts || {};
    const el = document.createElement('div');
    el.className = 'toast' + (o.tone === 'bad' ? ' bad' : '');
    el.setAttribute('role', 'status');
    el.innerHTML = (o.tone === 'bad' ? ic('alert') : ic('check')) + '<span class="toast-msg">' + esc(message) + '</span>';
    let gone = false;
    const dismiss = function () {
      if (gone) return;
      gone = true;
      el.classList.add('hide');
      setTimeout(function () { try { el.remove(); } catch (e) { /* ignore */ } }, 280);
    };
    if (o.action && o.action.label) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'toast-action';
      b.textContent = o.action.label;
      b.addEventListener('click', function (ev) {
        ev.stopPropagation();
        dismiss();
        if (o.action.onClick) o.action.onClick();
      });
      el.appendChild(b);
    }
    root.appendChild(el);
    setTimeout(dismiss, o.duration || (o.action ? 8500 : 4600));
  };

  /* ---------------- modal framework ---------------- */

  let modalCtx = null;

  Sol.isModalOpen = function () { return !!modalCtx; };

  Sol.closeModal = function (result) {
    if (modalCtx) modalCtx.close(result);
  };

  Sol.closeModalByEl = function (el) {
    if (modalCtx && modalCtx.el === el) modalCtx.close();
  };

  Sol.showModal = function (opts) {
    Sol.closeModal();
    const o = opts || {};
    const root = document.getElementById('modal-root');
    if (!root) return null;
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    const closable = o.closable !== false;
    overlay.innerHTML =
      '<div class="modal ' + (o.className || '') + '" role="dialog" aria-modal="true" aria-labelledby="solModalTitle">' +
        '<div class="modal-head"><div><h2 class="modal-title" id="solModalTitle">' + (o.title || '') + '</h2>' +
        (o.desc ? '<p class="modal-desc">' + o.desc + '</p>' : '') + '</div>' +
        (closable ? '<button type="button" class="icon-btn" data-close aria-label="' + esc(Sol.t('cancel')) + '">' + ic('x') + '</button>' : '') +
        '</div>' +
        '<div class="modal-body">' + (o.body || '') + '</div>' +
        '<div class="modal-foot">' + (o.footer || '') + '</div>' +
      '</div>';
    root.appendChild(overlay);

    const el = overlay.querySelector('.modal');
    const onKey = function (ev) {
      if (ev.key === 'Escape' && closable) {
        ev.preventDefault();
        ev.stopPropagation();
        close();
      }
    };
    const close = function (result) {
      if (!modalCtx || modalCtx.overlay !== overlay) return;
      const ctx = modalCtx;
      modalCtx = null;
      document.removeEventListener('keydown', onKey, true);
      document.body.style.overflow = ctx.prevOverflow;
      overlay.remove();
      if (ctx.o.onClose) ctx.o.onClose(result);
    };

    const ctx = {
      el: el,
      overlay: overlay,
      o: o,
      close: close,
      prevOverflow: document.body.style.overflow
    };
    modalCtx = ctx;
    document.body.style.overflow = 'hidden';
    document.addEventListener('keydown', onKey, true);
    overlay.addEventListener('mousedown', function (ev) {
      if (ev.target === overlay && closable) close();
    });
    overlay.querySelectorAll('[data-close]').forEach(function (b) {
      b.addEventListener('click', function () { close(); });
    });
    if (o.onMount) {
      try { o.onMount(ctx); } catch (e) { console.error(e); }
    }
    const focusEl = overlay.querySelector('[data-autofocus]') || overlay.querySelector('.modal-foot .btn') || overlay.querySelector('button');
    if (focusEl) { try { focusEl.focus(); } catch (e) { /* ignore */ } }
    return ctx;
  };

  Sol.confirm = function (opts) {
    const o = opts || {};
    return new Promise(function (resolve) {
      let settled = false;
      const finish = function (v) { if (settled) return; settled = true; resolve(v); };
      Sol.showModal({
        title: esc(o.title || ''),
        body: '<p class="confirm-text">' + esc(o.text || '') + '</p>',
        footer:
          '<button type="button" class="btn btn-outline" data-close data-autofocus>' + esc(o.cancelLabel || Sol.t('cancel')) + '</button>' +
          '<button type="button" class="btn ' + (o.danger ? 'btn-danger' : 'btn-accent') + '" data-confirm>' + esc(o.confirmLabel || Sol.t('cancel')) + '</button>',
        onMount: function (ctx) {
          ctx.el.querySelector('[data-confirm]').addEventListener('click', function () {
            finish(true);
            ctx.close();
          });
        },
        onClose: function () { finish(false); }
      });
    });
  };

  Sol.openReport = function (runId, title) {
    if (!runId) return;
    const url = '/report/' + encodeURIComponent(runId);
    Sol.showModal({
      title: esc(title || Sol.t('report_title')),
      className: 'report',
      body: '<iframe class="report-frame" src="' + url + '" title="' + esc(Sol.t('report_title')) + '"></iframe>',
      footer:
        '<a class="btn btn-outline" href="' + url + '" target="_blank" rel="noopener">' + ic('link') + esc(Sol.t('report_new_tab')) + '</a>' +
        '<button type="button" class="btn btn-accent" data-close>' + esc(Sol.t('log_close')) + '</button>'
    });
  };

  /* ---------------- folder picker ---------------- */

  Sol.openFolderPicker = function (opts) {
    const o = opts || {};
    const body =
      '<div class="picker-bar">' +
        '<button type="button" class="btn btn-outline btn-sm" id="pickerUp" title="' + esc(Sol.t('pick_up')) + '" aria-label="' + esc(Sol.t('pick_up')) + '">' + ic('arrow-up') + '</button>' +
        '<div class="input-wrap">' + ic('folder') + '<input id="pickerPath" type="text" spellcheck="false" autocomplete="off" placeholder="' + esc(Sol.t('folder_path')) + '" data-autofocus></div>' +
        '<button type="button" class="icon-btn" id="pickerHome" title="' + esc(Sol.t('picker_home')) + '" aria-label="' + esc(Sol.t('picker_home')) + '">' + ic('home') + '</button>' +
      '</div>' +
      '<div class="inline-error" id="pickerError" hidden></div>' +
      '<div class="picker-list" id="pickerList"></div>';
    const footer =
      '<span class="picker-picked" id="pickerPicked"></span>' +
      '<span class="spacer"></span>' +
      '<button type="button" class="btn btn-outline" data-close>' + esc(Sol.t('cancel')) + '</button>' +
      '<button type="button" class="btn btn-accent" id="pickerSelect" disabled>' + esc(Sol.t('pick_select')) + '</button>';

    Sol.showModal({
      title: esc(o.title || Sol.t('modal_pick_title')),
      className: 'wide picker-modal',
      body: body,
      footer: footer,
      onMount: function (ctx) {
        const el = ctx.el;
        const listEl = el.querySelector('#pickerList');
        const input = el.querySelector('#pickerPath');
        const errEl = el.querySelector('#pickerError');
        const upBtn = el.querySelector('#pickerUp');
        const selBtn = el.querySelector('#pickerSelect');
        const picked = el.querySelector('#pickerPicked');
        let cur = null;
        let homeDir = '';
        let seq = 0;

        function setError(msg) {
          errEl.hidden = !msg;
          errEl.innerHTML = msg ? ic('alert') + '<span>' + esc(msg) + '</span>' : '';
        }

        function render() {
          const isRoots = cur && cur.special === 'roots';
          upBtn.disabled = !cur || !cur.parent;
          if (document.activeElement !== input || !input.value) {
            input.value = cur && !isRoots ? cur.path : '';
          }
          input.placeholder = isRoots ? Sol.t('pick_roots') : Sol.t('folder_path');
          selBtn.disabled = !cur || isRoots;
          picked.textContent = cur && !isRoots ? cur.path : '';
          picked.title = picked.textContent;
          if (!cur) { listEl.innerHTML = ''; return; }
          if (isRoots) {
            listEl.innerHTML = (cur.roots || []).map(function (r) {
              return '<button type="button" class="picker-item" data-path="' + esc(r.path) + '"><span class="drive">' + ic('drive') + '</span><span>' + esc(r.name) + '</span></button>';
            }).join('') || '<div class="picker-empty">' + esc(Sol.t('pick_empty')) + '</div>';
            return;
          }
          const dirs = cur.dirs || [];
          listEl.innerHTML = dirs.length
            ? dirs.map(function (d) {
                return '<button type="button" class="picker-item" data-path="' + esc(d.path) + '">' + ic('folder') + '<span>' + esc(d.name) + '</span></button>';
              }).join('')
            : '<div class="picker-empty">' + esc(Sol.t('pick_empty')) + '</div>';
        }

        async function load(target, fallbackToRoots) {
          setError('');
          const my = ++seq;
          const res = await Sol.api('GET', '/api/fs?path=' + encodeURIComponent(target || ''));
          if (my !== seq) return;
          if (!res.ok || res.data.error) {
            if (fallbackToRoots && target) { load('', false); return; }
            setError(Sol.t('pick_error'));
            return;
          }
          cur = res.data;
          if (cur.home) homeDir = cur.home;
          render();
        }

        listEl.addEventListener('click', function (ev) {
          const b = ev.target.closest('[data-path]');
          if (!b) return;
          load(b.getAttribute('data-path'), false);
        });
        upBtn.addEventListener('click', function () {
          if (cur && cur.parent) load(cur.parent, false);
        });
        el.querySelector('#pickerHome').addEventListener('click', function () {
          if (homeDir) load(homeDir, false);
          else load('', false);
        });
        input.addEventListener('keydown', function (ev) {
          if (ev.key === 'Enter') {
            ev.preventDefault();
            const val = input.value.trim();
            if (val) load(val, false);
          }
        });
        input.addEventListener('focus', function () { try { input.select(); } catch (e) { /* ignore */ } });
        selBtn.addEventListener('click', function () {
          if (!cur || cur.special === 'roots') return;
          const chosen = cur.path;
          ctx.close();
          if (o.onSelect) o.onSelect(chosen);
        });

        // Get roots + home first, then open the requested starting folder.
        (async function () {
          const roots = await Sol.api('GET', '/api/fs?path=');
          if (roots.ok && roots.data && roots.data.home) homeDir = roots.data.home;
          if (o.start) load(o.start, true);
          else load('', false);
        })();
      }
    });
  };

  /* ---------------- queue text helpers ---------------- */

  Sol.normText = function (s) {
    return String(s == null ? '' : s).replace(/\r\n?/g, '\n');
  };

  Sol.parseQueue = function (text) {
    const entries = [];
    const errors = [];
    Sol.normText(text).split('\n').forEach(function (raw, idx) {
      const line = raw.trim();
      if (!line || line.charAt(0) === '#') return;
      const f = line.split('|').map(function (x) { return x.trim(); });
      const err = function (message) { errors.push({ line: idx + 1, message: message }); };
      if (f.length < 6) {
        err('expected name|play script|process|preparation script|mandatory|timeout|data env|ray tracing kind');
        return;
      }
      if (!f[0] || !f[1] || !f[2]) { err('name, play script and process are required'); return; }
      if (f[4] !== '0' && f[4] !== '1') { err('mandatory must be 0 or 1'); return; }
      if (!/^\d+$/.test(f[5]) || Number(f[5]) <= 0) { err('timeout must be a positive number of seconds'); return; }
      entries.push({
        id: f[0], play: f[1], process: f[2], prep: f[3] || '', mandatory: f[4] === '1',
        timeout: Number(f[5]), dataEnv: f[6] || 'BENCH_DATA_DIR', rt: f[7] || 'none'
      });
    });
    return { entries: entries, errors: errors };
  };

  Sol.firstQueueError = function (errors) {
    if (!errors || !errors.length) return '';
    return Sol.t('queue_line_error', { n: errors[0].line, message: errors[0].message });
  };
})();
