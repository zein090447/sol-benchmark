/* sol — client controller: routing, screen bindings, kit actions, run flow, job polling */
(function () {
  'use strict';

  const Sol = window.Sol;
  const state = Sol.state;
  const t = Sol.t;
  const esc = Sol.esc;
  const ic = Sol.ic;

  let pollTimer = null;
  let setupPending = false;
  let enterTimer = null;

  const view = function () { return document.getElementById('view'); };

  /* ---------------- routing / rendering ---------------- */

  function parseHash() {
    const m = /^#\/([a-z]+)/.exec(location.hash || '');
    const r = m && ['home', 'kit', 'builds', 'settings'].indexOf(m[1]) >= 0 ? m[1] : 'home';
    return r;
  }

  function updateChrome() {
    if (!state.data) return;
    const kit = state.data.kit || {};
    const nameEl = document.getElementById('sideKitName');
    if (nameEl) nameEl.textContent = kit.valid ? (kit.activeKitLabel && kit.activeKitLabel !== 'Not set' ? kit.activeKitLabel : t('not_set')) : t('not_set');
    const verEl = document.getElementById('sideVersion');
    if (verEl) verEl.textContent = 'v' + (state.data.version || '1.5.4');
  }

  function renderNotReady() {
    const el = view();
    if (!el) return;
    if (state.loadError) {
      el.innerHTML =
        '<div class="load-error">' +
          '<div class="empty-icon">' + ic('alert') + '</div>' +
          '<div>' + esc(t('err_load')) + '</div>' +
          '<button type="button" class="btn btn-accent" id="retryLoadBtn">' + esc(t('retry')) + '</button>' +
        '</div>';
      const b = document.getElementById('retryLoadBtn');
      if (b) b.addEventListener('click', initialLoad);
    } else {
      el.innerHTML = '<div class="loading-panel"><span class="spinner"></span><span>' + esc(t('loading')) + '</span></div>';
    }
  }

  function setCrumb() {
    const crumb = document.getElementById('crumbCurrent');
    if (crumb) crumb.textContent = t('nav_' + state.route);
  }

  function render() {
    Sol.translateStatic();
    updateChrome();
    if (!state.ready) { renderNotReady(); return; }
    if (!Sol.views[state.route]) state.route = 'home';
    setCrumb();
    document.title = state.route === 'home' ? 'sol — Benchmark utility' : t('nav_' + state.route) + ' · sol';
    document.querySelectorAll('.nav-item').forEach(function (a) {
      const active = a.getAttribute('data-route') === state.route;
      a.classList.toggle('active', active);
      if (active) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    view().innerHTML = Sol.views[state.route]();
    bindRoute();
    const routeChanged = state._renderedRoute !== state.route;
    state._renderedRoute = state.route;
    if (routeChanged) playEnter();
    if (state.route === 'home') enhanceHome(routeChanged);
    state._jobSig = jobSig(state.job || {});
  }

  function bindRoute() {
    if (state.route === 'home') bindHome();
    else if (state.route === 'kit') bindKit();
    else if (state.route === 'builds') bindBuilds();
    else if (state.route === 'settings') bindSettings();
  }

  /* ---------------- motion (entrance, stat count-up, chart draw) ---------------- */

  function playEnter() {
    const el = view();
    if (!el) return;
    el.classList.remove('view-enter');
    void el.offsetWidth;
    el.classList.add('view-enter');
    clearTimeout(enterTimer);
    enterTimer = setTimeout(function () {
      el.classList.remove('view-enter');
      enterTimer = null;
    }, 1200);
  }

  function enhanceHome(force) {
    const el = view();
    if (!el) return;
    animateStats(el, force);
    animateChart(el, force);
  }

  function animateStats(root, force) {
    const nums = root.querySelectorAll('.stat-num');
    if (!nums.length) return;
    const shown = state._shownStats || (state._shownStats = []);
    nums.forEach(function (el, i) {
      const target = Number(el.getAttribute('data-value'));
      const digits = Number(el.getAttribute('data-digits')) || 0;
      if (!isFinite(target)) return;
      const from = force || typeof shown[i] !== 'number' ? 0 : shown[i];
      shown[i] = target;
      if (Math.abs(target - from) < 0.005) {
        el.textContent = Sol.fmtNum(target, digits);
        return;
      }
      const t0 = performance.now();
      const dur = force ? 820 : 640;
      el.textContent = Sol.fmtNum(from, digits);
      const step = function (now) {
        if (!el.isConnected) return;
        const p = Math.min(1, (now - t0) / dur);
        const e = 1 - Math.pow(1 - p, 3);
        el.textContent = Sol.fmtNum(from + (target - from) * e, digits);
        if (p < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
  }

  function animateChart(root, force) {
    const card = root.querySelector('.chart-card');
    if (!card) return;
    const line = card.querySelector('.line');
    if (!line) return;
    const key = line.getAttribute('d') ||
      [line.getAttribute('x1'), line.getAttribute('y1'), line.getAttribute('x2'), line.getAttribute('y2')].join(',');
    const same = !force && state._chartD === key;
    state._chartD = key;
    card.classList.remove('chart-drawn');
    if (same) {
      card.classList.add('chart-instant');
    } else {
      card.classList.remove('chart-instant');
      void line.getBoundingClientRect(); // flush the undrawn state so the clip transition runs
      requestAnimationFrame(function () {
        card.classList.add('chart-drawn');
      });
    }
  }

  /* ---------------- state helpers ---------------- */

  function resetEditor() {
    state.editor = { text: '', savedText: '', errors: [], inited: false };
    state._editorKit = null;
  }

  function syncEditor() {
    const kit = state.data && state.data.kit;
    if (!kit) return;
    const ed = state.editor;
    const path = state.data.config.kitPath || kit.path || '';
    if (!kit.valid) {
      resetEditor();
      state._editorKit = path;
      return;
    }
    if (!ed.inited || state._editorKit !== path) {
      const fresh = Sol.normText(kit.queueText);
      state.editor = { text: fresh, savedText: fresh, errors: Sol.parseQueue(fresh).errors, inited: true };
      state._editorKit = path;
      return;
    }
    if (Sol.normText(ed.text) === ed.savedText) {
      const fresh = Sol.normText(kit.queueText);
      ed.text = fresh;
      ed.savedText = fresh;
      ed.errors = Sol.parseQueue(fresh).errors;
    }
  }

  function acceptState(data) {
    if (!data) return;
    state.data = data;
    if (data.job) state.job = data.job;
    syncEditor();
    Sol.applyAppearance(data.config);
    Sol.translateStatic();
    updateChrome();
  }

  async function loadState() {
    const res = await Sol.api('GET', '/api/state');
    if (!res.ok) return false;
    acceptState(res.data);
    state.ready = true;
    state.loading = false;
    state.loadError = false;
    return true;
  }

  async function initialLoad() {
    state.loading = true;
    state.loadError = false;
    if (!state.ready) render();
    const ok = await loadState();
    if (ok) {
      state.job = state.data.job || state.job;
      state.jobKey = jobKey(state.job);
      if (!pollTimer) pollTimer = setInterval(pollJob, 1500);
      render();
      setTimeout(pollJob, 400);
    } else {
      state.loading = false;
      state.loadError = true;
      render();
    }
  }

  /* ---------------- job polling / completion ---------------- */

  function jobSig(job) {
    if (!job) return 'none';
    return [job.active ? 1 : 0, job.status || '', job.stopRequested ? 1 : 0, job.elevated ? 1 : 0,
      job.progress || 0, (job.done || []).length, (job.expected || []).length, job.finishedAt || ''].join('|');
  }

  function jobKey(job) {
    if (!job) return 'none';
    return [job.active ? 1 : 0, job.status || '', job.id || '', job.finishedAt || ''].join('|');
  }

  function reportTitleFor(runId) {
    const runs = (state.data && state.data.results && state.data.results.runs) || [];
    const run = runs.find(function (r) { return r.id === runId; });
    if (run) return run.build || run.title || t('report_title');
    const m = /^(.*)-(ss|sx)(?:-.*)?$/.exec(runId || '');
    const base = m ? m[1] : runId;
    const b = ((state.data && state.data.builds) || []).find(function (x) { return x.id === base; });
    return (b && b.name) || (state.data && state.data.kit && state.data.kit.gameName) || t('report_title');
  }

  function notifyFinished(job) {
    if (!state.data || !state.data.config.notifications) return;
    if (typeof window.Notification === 'undefined' || window.Notification.permission !== 'granted') return;
    try {
      const runId = job.reportRunId;
      const n = new window.Notification(t('notif_title'), {
        body: t('notif_body', { name: reportTitleFor(runId) }),
        tag: 'sol-benchmark-' + (job.id || '')
      });
      n.onclick = function () {
        try { window.focus(); } catch (e) { /* ignore */ }
        if (runId) Sol.openReport(runId, reportTitleFor(runId));
        try { n.close(); } catch (e) { /* ignore */ }
      };
    } catch (e) { /* notifications unavailable */ }
  }

  async function onJobFinished(prev, job) {
    await loadState();
    render();
    const status = job.status;
    const runId = job.reportRunId;
    if (status === 'completed') {
      Sol.toast(t('toast_completed'), {
        action: runId ? { label: t('log_open_report'), onClick: function () { Sol.openReport(runId, reportTitleFor(runId)); } } : null
      });
      notifyFinished(job);
      if (state.data && state.data.config.openReport && runId) Sol.openReport(runId, reportTitleFor(runId));
    } else if (status === 'failed') {
      Sol.toast(job.message || t('toast_failed'), { tone: 'bad', duration: 7500 });
    } else {
      Sol.toast(t('toast_stopped'));
    }
  }

  async function pollJob() {
    if (!state.ready || state.pollBusy) return;
    state.pollBusy = true;
    try {
      const res = await Sol.api('GET', '/api/job');
      if (!res.ok) return;
      const job = res.data || {};
      const prev = state.job || {};
      const wasActive = !!prev.active;
      const key = jobKey(job);
      const changed = key !== state.jobKey;
      state.job = job;
      state.jobKey = key;
      if (state.logOpen) refreshLogModal(job);
      if (state.ready && state.route === 'home') {
        const sig = jobSig(job);
        if (sig !== state._jobSig) renderViewOnly();
      }
      if (changed && wasActive && !job.active) await onJobFinished(prev, job);
      if (state.data && state.data.activity && state.data.activity.loading) await pollActivityOnce();
    } finally {
      state.pollBusy = false;
    }
  }

  async function pollActivityOnce() {
    if (state._activityPolling) return;
    state._activityPolling = true;
    try {
      const res = await Sol.api('GET', '/api/state');
      if (!res.ok || !res.data) return;
      const prevAct = state.data && state.data.activity;
      const before = {
        loading: !!(prevAct && prevAct.loading),
        n: ((state.data && state.data.builds) || []).length
      };
      state.data = res.data;
      const after = {
        loading: !!(res.data.activity && res.data.activity.loading),
        n: (res.data.builds || []).length
      };
      if (state.route === 'builds' && (before.loading !== after.loading || before.n !== after.n)) render();
    } finally {
      state._activityPolling = false;
    }
  }

  function renderViewOnly() {
    if (!state.ready) return;
    if (state.route === 'home') {
      view().innerHTML = Sol.views.home();
      bindHome();
      enhanceHome(false);
      state._jobSig = jobSig(state.job || {});
    } else {
      render();
    }
  }

  /* ---------------- home bindings ---------------- */

  function bindHome() {
    const root = view();
    root.querySelectorAll('[data-action="open-run"]').forEach(function (b) { b.addEventListener('click', openRunModal); });
    root.querySelectorAll('[data-action="open-log"]').forEach(function (b) { b.addEventListener('click', openLogModal); });
    root.querySelectorAll('[data-action="stop-run"]').forEach(function (b) { b.addEventListener('click', stopRun); });
    root.querySelectorAll('[data-action="open-setup"]').forEach(function (b) { b.addEventListener('click', openSetup); });
    root.querySelectorAll('[data-action="install-build"]').forEach(function (b) {
      b.addEventListener('click', async function () {
        const id = b.getAttribute('data-id');
        const url = b.getAttribute('data-url');
        const name = b.getAttribute('data-name') || id;
        const res = await Sol.post('/api/builds/install', { id: id, url: url, name: name });
        if (!res.ok) {
          Sol.toast((res.data && res.data.error) || 'Could not start install', true);
          return;
        }
        Sol.toast('Downloading and compiling ' + name + '...');
        if (window.scrollTo) window.scrollTo(0, 0);
        if (window.__solInstallTimer) clearInterval(window.__solInstallTimer);
        const pollInstall = async function () {
          const st = await Sol.api('GET', '/api/state');
          if (st && st.ok && st.data) {
            state.data = st.data;
            render();
            if (!(st.data.job && st.data.job.running)) {
              clearInterval(window.__solInstallTimer);
              window.__solInstallTimer = null;
            }
          }
        };
        pollInstall();
        window.__solInstallTimer = setInterval(pollInstall, 1500);
      });
    });
    root.querySelectorAll('[data-action="open-zips-folder"]').forEach(function (b) { b.addEventListener('click', openZipsFolder); });
    root.querySelectorAll('[data-action="show-zip"]').forEach(function (b) {
      b.addEventListener('click', async function () {
        const res = await Sol.post('/api/zips/open', { name: b.getAttribute('data-name') || '' });
        if (!res.ok) Sol.toast(t('toast_zips_open_failed'), { tone: 'bad' });
      });
    });
    root.querySelectorAll('tr[data-action="open-report"]').forEach(function (tr) {
      const go = function () {
        const cell = tr.querySelector('.cell-build');
        Sol.openReport(tr.getAttribute('data-run'), (cell && cell.textContent) || t('report_title'));
      };
      tr.addEventListener('click', go);
      tr.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); go(); }
      });
    });
  }

  /* ---------------- kit settings bindings ---------------- */

  function applyKitPath(path) {
    path = String(path || '').trim();
    if (!path) return;
    state.kitDraft = path;
    state.kitError = '';
    return (async function () {
      const res = await Sol.post('/api/config', { kitPath: path });
      if (!res.ok) {
        const err = res.data && res.data.error;
        state.kitError = err === 'kit_invalid' ? t('kit_invalid_msg') : (err === 'job_running' ? t('err_job_running') : Sol.errText(res.data, 'err_generic'));
        render();
        return;
      }
      state.kitDraft = null;
      state.kitError = '';
      resetEditor();
      acceptState(res.data.state);
      Sol.toast(t('toast_kit_set'));
      render();
    })();
  }

  function openKitPicker() {
    Sol.openFolderPicker({
      start: (state.data.config.kitPath || state.data.kit.path || ''),
      title: t('kit_folder'),
      onSelect: function (path) { applyKitPath(path); }
    });
  }

  function bindKit() {
    const root = view();
    root.querySelectorAll('[data-action="open-setup"]').forEach(function (b) { b.addEventListener('click', openSetup); });
    root.querySelectorAll('[data-action="open-zips-folder"]').forEach(function (b) { b.addEventListener('click', openZipsFolder); });
    root.querySelectorAll('[data-action="install-build"]').forEach(function (b) {
      b.addEventListener('click', async function () {
        const id = b.getAttribute('data-id');
        const url = b.getAttribute('data-url');
        const name = b.getAttribute('data-name') || id;
        const res = await Sol.post('/api/builds/install', { id: id, url: url, name: name });
        if (!res.ok) {
          Sol.toast((res.data && res.data.error) || 'Could not start install', true);
          return;
        }
        Sol.toast('Downloading and compiling ' + name + '...');
        if (window.scrollTo) window.scrollTo(0, 0);
        if (window.__solInstallTimer) clearInterval(window.__solInstallTimer);
        const pollInstall = async function () {
          const st = await Sol.api('GET', '/api/state');
          if (st && st.ok && st.data) {
            state.data = st.data;
            render();
            if (!(st.data.job && st.data.job.running)) {
              clearInterval(window.__solInstallTimer);
              window.__solInstallTimer = null;
            }
          }
        };
        pollInstall();
        window.__solInstallTimer = setInterval(pollInstall, 1500);
      });
    });
    const input = document.getElementById('kitPathInput');
    const browseBtn = root.querySelector('[data-action="browse-kit"]');
    let skipBlur = false;
    if (input) {
      input.addEventListener('input', function () { state.kitDraft = input.value; });
      input.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          const v = input.value.trim();
          if (v) applyKitPath(v);
        }
      });
      input.addEventListener('blur', function () {
        if (skipBlur) { skipBlur = false; return; }
        const v = input.value.trim();
        if (!v) {
          state.kitDraft = state.data.config.kitPath;
          input.value = state.kitDraft;
          return;
        }
        if (v !== state.data.config.kitPath) applyKitPath(v);
      });
    }
    if (browseBtn) {
      browseBtn.addEventListener('mousedown', function () { skipBlur = true; });
      browseBtn.addEventListener('click', function () { skipBlur = false; openKitPicker(); });
    }
    const gameInput = document.getElementById('gamePathInput');
    const browseGameBtn = root.querySelector('[data-action="browse-game"]');
    let skipGameBlur = false;
    function applyGamePath(val) {
      api('POST', '/api/kit/game', { path: val }).then(function (r) {
        if (r.error) {
          Sol.toast(r.message || ('Could not set game path: ' + r.error), true);
          return;
        }
        state.gameDraft = null;
        if (r.state) state.data = r.state;
        Sol.toast('Game set to ' + (r.gameExe || val));
        render();
      }).catch(function () {
        Sol.toast('Could not set game path', true);
      });
    }
    if (gameInput) {
      gameInput.addEventListener('input', function () { state.gameDraft = gameInput.value; });
      gameInput.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          const v = gameInput.value.trim();
          if (v) applyGamePath(v);
        }
      });
      gameInput.addEventListener('blur', function () {
        if (skipGameBlur) { skipGameBlur = false; return; }
        const v = gameInput.value.trim();
        if (v && v !== (state.data.kit.gameExe || '')) applyGamePath(v);
      });
    }
    if (browseGameBtn) {
      browseGameBtn.addEventListener('mousedown', function () { skipGameBlur = true; });
      browseGameBtn.addEventListener('click', function () {
        skipGameBlur = false;
        Sol.pickFolder({
          title: 'Select game folder',
          initial: state.data.kit.gameExe ? state.data.kit.gameExe.replace(/[\\/][^\\/]+$/, '') : '',
          onSelect: function (p) { applyGamePath(p); }
        });
      });
    }
    const buildsDirInput = document.getElementById('buildsDirInput');
    const browseBuildsDirBtn = root.querySelector('[data-action="browse-builds-dir"]');
    let skipBuildsDirBlur = false;
    function applyBuildsDir(val) {
      api('POST', '/api/kit/builds-dir', { path: val }).then(function (r) {
        if (r.error) {
          Sol.toast(r.message || ('Could not set builds folder: ' + r.error), true);
          return;
        }
        state.buildsDirDraft = null;
        if (r.state) state.data = r.state;
        Sol.toast('Builds folder set to ' + (r.buildsDir || val));
        render();
      }).catch(function () {
        Sol.toast('Could not set builds folder', true);
      });
    }
    if (buildsDirInput) {
      buildsDirInput.addEventListener('input', function () { state.buildsDirDraft = buildsDirInput.value; });
      buildsDirInput.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          const v = buildsDirInput.value.trim();
          if (v) applyBuildsDir(v);
        }
      });
      buildsDirInput.addEventListener('blur', function () {
        if (skipBuildsDirBlur) { skipBuildsDirBlur = false; return; }
        const v = buildsDirInput.value.trim();
        if (v && v !== (state.data.kit.buildsDir || '')) applyBuildsDir(v);
      });
    }
    if (browseBuildsDirBtn) {
      browseBuildsDirBtn.addEventListener('mousedown', function () { skipBuildsDirBlur = true; });
      browseBuildsDirBtn.addEventListener('click', function () {
        skipBuildsDirBlur = false;
        Sol.pickFolder({
          title: 'Select builds / work folder',
          initial: state.data.kit.buildsDir || '',
          onSelect: function (p) { applyBuildsDir(p); }
        });
      });
    }
    const resetBtn = root.querySelector('[data-action="reset-kit-path"]');
    if (resetBtn) {
      resetBtn.addEventListener('click', function () {
        state.kitDraft = null;
        state.kitError = '';
        render();
      });
    }
    const reloadBtn = root.querySelector('[data-action="reload-queue"]');
    if (reloadBtn) reloadBtn.addEventListener('click', reloadQueue);
    const saveBtn = root.querySelector('[data-action="save-queue"]');
    if (saveBtn) saveBtn.addEventListener('click', saveQueue);

    const ta = document.getElementById('queueEditor');
    if (ta) {
      syncGutter(ta);
      ta.addEventListener('input', function () {
        const ed = state.editor;
        ed.text = Sol.normText(ta.value);
        ed.errors = Sol.parseQueue(ed.text).errors;
        syncGutter(ta);
        updateQueueMetaUi();
      });
      ta.addEventListener('scroll', function () { syncGutter(ta); });
      ta.addEventListener('keydown', function (ev) {
        if (ev.key === 'Tab' && !ev.shiftKey && !ev.ctrlKey && !ev.altKey) {
          ev.preventDefault();
          const start = ta.selectionStart;
          const end = ta.selectionEnd;
          ta.value = ta.value.slice(0, start) + '  ' + ta.value.slice(end);
          ta.selectionStart = ta.selectionEnd = start + 2;
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        }
      });
    }
  }

  function syncGutter(ta) {
    const g = document.getElementById('editorGutter');
    if (g) g.style.transform = 'translateY(' + (-ta.scrollTop) + 'px)';
  }

  function queueFootHtml() {
    const ed = state.editor;
    const dirty = Sol.normText(ed.text) !== ed.savedText;
    if (ed.errors.length) {
      return '<div class="save-state error">' + ic('alert') + '<span>' + esc(Sol.firstQueueError(ed.errors)) + '</span></div>';
    }
    if (dirty) {
      return '<div class="save-state"><span class="warn-ic">' + ic('alert') + '</span><span>' + esc(t('unsaved_changes')) + '</span></div>';
    }
    return '<div class="save-state"><span class="ok-ic">' + ic('check') + '</span><span>' + esc(t('no_unsaved')) + '</span></div>';
  }

  function updateQueueMetaUi() {
    const ed = state.editor;
    const dirty = Sol.normText(ed.text) !== ed.savedText;
    const gutter = document.getElementById('editorGutter');
    if (gutter) gutter.textContent = ed.text.split('\n').map(function (_, i) { return i + 1; }).join('\n');
    const barState = document.getElementById('editorState');
    if (barState) barState.textContent = dirty ? t('unsaved_changes') : t('loaded_kit');
    const foot = document.getElementById('editorFootState');
    if (foot) foot.innerHTML = queueFootHtml();
    const btn = document.getElementById('saveQueueBtn');
    if (btn) btn.disabled = !(dirty && !ed.errors.length);
  }

  async function reloadQueue() {
    const ed = state.editor;
    const dirty = ed.inited && Sol.normText(ed.text) !== ed.savedText;
    if (dirty) {
      const ok = await Sol.confirm({
        title: t('discard_title'),
        text: t('discard_text'),
        confirmLabel: t('discard'),
        cancelLabel: t('cancel'),
        danger: true
      });
      if (!ok) return;
    }
    const res = await Sol.api('GET', '/api/state');
    if (!res.ok) { Sol.toast(Sol.t('err_load'), { tone: 'bad' }); return; }
    acceptState(res.data);
    const fresh = Sol.normText(state.data.kit.queueText);
    state.editor = { text: fresh, savedText: fresh, errors: Sol.parseQueue(fresh).errors, inited: true };
    state._editorKit = state.data.config.kitPath || state.data.kit.path || '';
    render();
  }

  async function saveQueue() {
    const ed = state.editor;
    const dirty = Sol.normText(ed.text) !== ed.savedText;
    ed.errors = Sol.parseQueue(ed.text).errors;
    if (!dirty || ed.errors.length) { updateQueueMetaUi(); return; }
    const btn = document.getElementById('saveQueueBtn');
    if (btn) btn.disabled = true;
    const res = await Sol.post('/api/queue', { text: ed.text });
    if (!res.ok) {
      if (res.data && res.data.error === 'invalid_queue' && Array.isArray(res.data.errors)) {
        ed.errors = res.data.errors;
        render();
        Sol.toast(t('err_generic'), { tone: 'bad' });
      } else {
        Sol.toast(Sol.errText(res.data, 'err_generic'), { tone: 'bad' });
        render();
      }
      return;
    }
    acceptState(res.data.state);
    const saved = Sol.normText(res.data.queueText);
    state.editor = { text: saved, savedText: saved, errors: [], inited: true };
    state._editorKit = state.data.config.kitPath || state.data.kit.path || '';
    Sol.toast(t('queue_saved'));
    render();
  }

  /* ---------------- builds bindings / actions ---------------- */

  function showFormError(id, msg) {
    const el = document.getElementById(id);
    if (!el) return;
    el.hidden = !msg;
    el.innerHTML = msg ? ic('alert') + '<span>' + esc(msg) + '</span>' : '';
  }

  function bindBuilds() {
    const root = view();
    root.querySelectorAll('[data-action="open-setup"]').forEach(function (b) { b.addEventListener('click', openSetup); });
    root.querySelectorAll('[data-action="install-build"]').forEach(function (b) {
      b.addEventListener('click', async function () {
        const id = b.getAttribute('data-id');
        const url = b.getAttribute('data-url');
        const name = b.getAttribute('data-name') || id;
        const res = await Sol.post('/api/builds/install', { id: id, url: url, name: name });
        if (!res.ok) {
          Sol.toast((res.data && res.data.error) || 'Could not start install', true);
          return;
        }
        Sol.toast('Downloading and compiling ' + name + '...');
        if (window.scrollTo) window.scrollTo(0, 0);
        if (window.__solInstallTimer) clearInterval(window.__solInstallTimer);
        const pollInstall = async function () {
          const st = await Sol.api('GET', '/api/state');
          if (st && st.ok && st.data) {
            state.data = st.data;
            render();
            if (!(st.data.job && st.data.job.running)) {
              clearInterval(window.__solInstallTimer);
              window.__solInstallTimer = null;
            }
          }
        };
        pollInstall();
        window.__solInstallTimer = setInterval(pollInstall, 1500);
      });
    });

    const importForm = document.getElementById('importForm');
    if (importForm) importForm.addEventListener('submit', submitImport);
    const importInput = document.getElementById('importUrl');
    if (importInput) importInput.addEventListener('input', function () { state.importDraft = importInput.value; showFormError('importError', ''); });

    const localForm = document.getElementById('localForm');
    if (localForm) localForm.addEventListener('submit', submitLocal);
    const localInput = document.getElementById('localPath');
    if (localInput) localInput.addEventListener('input', function () {
      state.localDraft = localInput.value;
      showFormError('localError', '');
    });
    root.querySelectorAll('[data-action="browse-local"]').forEach(function (b) {
      b.addEventListener('click', function () {
        Sol.openFolderPicker({
          start: (state.localDraft || '').trim(),
          title: t('local_title'),
          onSelect: function (path) {
            state.localDraft = path;
            const inp = document.getElementById('localPath');
            if (inp) inp.value = path;
            showFormError('localError', '');
          }
        });
      });
    });

    root.querySelectorAll('[data-action="delete-local"]').forEach(function (b) {
      b.addEventListener('click', function () { deleteLocalBuild(b.getAttribute('data-id')); });
    });
    root.querySelectorAll('[data-action="queue-add"]').forEach(function (b) {
      b.addEventListener('click', function () { queueToggle(b.getAttribute('data-id'), 'add', b); });
    });
    root.querySelectorAll('[data-action="queue-remove"]').forEach(function (b) {
      b.addEventListener('click', function () { queueToggle(b.getAttribute('data-id'), 'remove', b); });
    });
    const refreshBtn = root.querySelector('[data-action="refresh-activity"]');
    if (refreshBtn) refreshBtn.addEventListener('click', refreshActivityList);
  }

  async function refreshActivityList() {
    if (state._activityRefreshing) return;
    state._activityRefreshing = true;
    try {
      const res = await Sol.post('/api/builds/refresh', {});
      if (res.ok && res.data && res.data.state) acceptState(res.data.state);
      if (state.route === 'builds') render();
      const deadline = Date.now() + 15000;
      while (state.data && state.data.activity && state.data.activity.loading && Date.now() < deadline) {
        await new Promise(function (resolve) { setTimeout(resolve, 450); });
        const st = await Sol.api('GET', '/api/state');
        if (st.ok && st.data) state.data = st.data;
      }
      if (state.route === 'builds') render();
    } finally {
      state._activityRefreshing = false;
    }
    const a = (state.data && state.data.activity) || {};
    if (!a.loading && a.status === 'ok') {
      Sol.toast(t('sync_refreshed'));
    } else if (a.status === 'stale') {
      Sol.toast(t('sync_stale'));
    } else if (a.loading) {
      Sol.toast(t('sync_failed', { error: t('sync_loading') }), { tone: 'bad' });
    } else {
      Sol.toast(t('sync_failed', { error: a.error || t('sync_offline') }), { tone: 'bad' });
    }
  }

  async function submitImport(ev) {
    ev.preventDefault();
    const input = document.getElementById('importUrl');
    const btn = document.getElementById('importBtn');
    const url = (input ? input.value : '').trim();
    state.importDraft = url;
    if (!url) { showFormError('importError', t('import_empty')); return; }
    if (btn) btn.disabled = true;
    showFormError('importError', '');
    const res = await Sol.post('/api/builds/import', { url: url });
    if (!res.ok) {
      if (btn) btn.disabled = false;
      const err = res.data && res.data.error;
      let msg;
      if (err === 'exists') msg = t('import_exists');
      else if (err === 'invalid_url') msg = t('import_invalid');
      else if (err === 'kit_invalid') msg = t('import_kit_invalid');
      else msg = Sol.errText(res.data, 'err_generic');
      showFormError('importError', msg);
      return;
    }
    state.importDraft = '';
    acceptState(res.data.state);
    Sol.toast(t('import_done', { name: res.data.build.name }));
    render();
  }

  async function submitLocal(ev) {
    ev.preventDefault();
    const input = document.getElementById('localPath');
    const btn = document.getElementById('localBtn');
    const path = (input ? input.value : '').trim();
    if (!path) { showFormError('localError', t('local_invalid')); return; }
    if (btn) btn.disabled = true;
    showFormError('localError', '');
    const res = await Sol.post('/api/builds/local', { path: path });
    if (!res.ok) {
      if (btn) btn.disabled = false;
      const err = res.data && res.data.error;
      let msg;
      if (err === 'invalid_path' || err === 'not_dir') msg = t('local_invalid');
      else if (err === 'exists') msg = t('local_exists');
      else msg = Sol.errText(res.data, 'err_generic');
      showFormError('localError', msg);
      return;
    }
    state.localDraft = '';
    acceptState(res.data.state);
    Sol.toast(t('local_done', { name: res.data.build.name }));
    render();
  }

  async function queueToggle(id, action, btn) {
    const build = ((state.data && state.data.builds) || []).find(function (b) { return b.id === id; });
    const name = (build && build.name) || id;
    if (btn) btn.disabled = true;
    const res = await Sol.post('/api/builds/queue', { id: id, action: action });
    if (!res.ok) {
      if (btn) btn.disabled = false;
      Sol.toast(Sol.errText(res.data, 'err_generic'), { tone: 'bad' });
      if (res.data && res.data.error === 'kit_invalid') { await loadState(); render(); }
      return;
    }
    acceptState(res.data.state);
    Sol.toast(action === 'remove' ? t('toast_unqueued', { name: name }) : t('toast_queued', { name: name }));
    render();
  }

  async function deleteLocalBuild(id) {
    const build = ((state.data && state.data.builds) || []).find(function (b) { return b.id === id; });
    if (!build) return;
    const ok = await Sol.confirm({
      title: t('confirm_remove_title'),
      text: t('confirm_remove_text', { name: build.name || build.id }),
      confirmLabel: t('remove'),
      cancelLabel: t('keep'),
      danger: true
    });
    if (!ok) return;
    const res = await Sol.post('/api/builds/delete-local', { id: id });
    if (!res.ok) { Sol.toast(Sol.errText(res.data, 'err_generic'), { tone: 'bad' }); return; }
    acceptState(res.data.state);
    Sol.toast(t('toast_build_deleted', { name: build.name || build.id }));
    render();
  }

  /* ---------------- settings bindings / actions ---------------- */

  function markAccent(hex) {
    const up = String(hex || '').toUpperCase();
    const root = view();
    if (root) {
      root.querySelectorAll('.swatch').forEach(function (s) {
        const sel = String(s.getAttribute('data-value') || '').toUpperCase() === up;
        s.classList.toggle('selected', sel);
        s.setAttribute('aria-pressed', String(sel));
      });
      const hexInput = document.getElementById('accentHex');
      if (hexInput && document.activeElement !== hexInput) hexInput.value = up.replace('#', '');
      const box = document.getElementById('hexBox');
      if (box) box.classList.remove('invalid');
      const err = document.getElementById('accentError');
      if (err) err.hidden = true;
    }
  }

  async function saveAccent(hex) {
    hex = String(hex || '').toUpperCase();
    if (!/^#[0-9A-F]{6}$/.test(hex)) return false;
    if (hex === String(state.data.config.accent || '').toUpperCase()) { markAccent(hex); return true; }
    const prev = String(state.data.config.accent || '#C6F47C').toUpperCase();
    Sol.applyAppearance(Object.assign({}, state.data.config, { accent: hex }));
    markAccent(hex);
    const res = await Sol.post('/api/config', { accent: hex });
    if (!res.ok) {
      Sol.applyAppearance(Object.assign({}, state.data.config, { accent: prev }));
      const inp = document.getElementById('accentHex');
      if (inp) inp.value = prev.slice(1);
      markAccent(prev);
      Sol.toast(Sol.errText(res.data, 'accent_invalid'), { tone: 'bad' });
      return false;
    }
    acceptState(res.data.state);
    return true;
  }

  async function checkForUpdate(manual) {
    if (state.updateBusy) return;
    state.updateBusy = true;
    if (state.route === 'settings') render();
    let data = null;
    try {
      const res = await Sol.api('GET', '/api/update/check');
      data = res.data || null;
    } catch (e) { data = null; }
    state.updateBusy = false;
    state.updateChecked = true;
    state.updateCheck = data || { current: (state.data && state.data.version) || '', latest: '', available: false, error: 'check_failed' };
    if (state.route === 'settings') render();
    if (manual) {
      if (state.updateCheck.error) Sol.toast(t('update_failed'), { tone: 'bad' });
      else if (state.updateCheck.available) Sol.toast(t('update_available_toast', { version: state.updateCheck.latest }));
      else Sol.toast(t('update_uptodate_toast', { version: state.updateCheck.current || (state.data && state.data.version) || '' }));
    }
  }

  async function installAppUpdate() {
    if (state.updateBusy) return;
    state.updateBusy = true;
    if (state.route === 'settings') render();
    const res = await Sol.post('/api/update/install', {});
    state.updateBusy = false;
    if (!res.ok) {
      const err = res.data && res.data.error;
      if (err === 'job_running') Sol.toast(t('err_job_running'), { tone: 'bad' });
      else if (err === 'update_busy') Sol.toast(t('update_busy'), { tone: 'bad' });
      else if (err === 'no_update') Sol.toast(t('update_uptodate_toast', { version: (res.data && res.data.current) || (state.data && state.data.version) || '' }));
      else if (err === 'no_asset') Sol.toast(t('update_no_file', { version: (res.data && res.data.latest) || '' }), { tone: 'bad' });
      else Sol.toast((res.data && res.data.message) || t('update_failed'), { tone: 'bad' });
      if (state.route === 'settings') render();
      return;
    }
    Sol.toast(t('update_starting'));
    if (res.data && res.data.reloading) {
      setTimeout(function () { location.reload(); }, 3500);
      return;
    }
    if (window.__solUpdateTimer) clearInterval(window.__solUpdateTimer);
    window.__solUpdateTimer = setInterval(async function () {
      const st = await Sol.api('GET', '/api/state');
      if (!st || !st.ok || !st.data) return;
      state.data = st.data;
      if (state.route === 'settings') render();
      const up = st.data.update || {};
      if (!up.installing) {
        clearInterval(window.__solUpdateTimer);
        window.__solUpdateTimer = null;
        if (up.error) Sol.toast(t('update_failed') + ' ' + up.error, { tone: 'bad' });
      }
    }, 2000);
  }

  function bindSettings() {
    const root = view();
    root.querySelectorAll('[data-action="check-update"]').forEach(function (b) {
      b.addEventListener('click', function () { checkForUpdate(true); });
    });
    root.querySelectorAll('[data-action="install-update"]').forEach(function (b) {
      b.addEventListener('click', function () { installAppUpdate(); });
    });
    if (!state.updateChecked && !state.updateBusy) checkForUpdate(false);
    root.querySelectorAll('[data-action="set-theme"]').forEach(function (b) {
      b.addEventListener('click', function () { setTheme(b.getAttribute('data-value')); });
    });
    root.querySelectorAll('[data-action="set-accent"]').forEach(function (b) {
      b.addEventListener('click', function () { saveAccent(b.getAttribute('data-value')); });
    });
    root.querySelectorAll('[data-action="browse-results"]').forEach(function (b) {
      b.addEventListener('click', browseResults);
    });
    root.querySelectorAll('[data-action="open-logs"]').forEach(function (b) {
      b.addEventListener('click', function () {
        Sol.post('/api/open-logs').then(function (r) {
          if (!r.ok) Sol.toast('Could not open logs folder', true);
        });
      });
    });
    const notifBtn = document.getElementById('notifSwitch');
    if (notifBtn) notifBtn.addEventListener('click', toggleNotifications);
    const reportBtn = document.getElementById('reportSwitch');
    if (reportBtn) reportBtn.addEventListener('click', toggleOpenReport);
    const langSel = document.getElementById('langSelect');
    if (langSel) langSel.addEventListener('change', function () { setLanguage(langSel.value); });

    const hexInput = document.getElementById('accentHex');
    if (hexInput) {
      hexInput.addEventListener('input', function () {
        const clean = hexInput.value.replace(/[^0-9a-fA-F]/g, '').toUpperCase().slice(0, 6);
        if (clean !== hexInput.value) hexInput.value = clean;
        const err = document.getElementById('accentError');
        const box = document.getElementById('hexBox');
        if (clean.length === 6) {
          if (err) err.hidden = true;
          if (box) box.classList.remove('invalid');
          const hex = '#' + clean;
          Sol.applyAppearance(Object.assign({}, state.data.config, { accent: hex }));
          const up = hex.toUpperCase();
          root.querySelectorAll('.swatch').forEach(function (s) {
            const sel = String(s.getAttribute('data-value') || '').toUpperCase() === up;
            s.classList.toggle('selected', sel);
            s.setAttribute('aria-pressed', String(sel));
          });
          saveAccent(hex);
        } else {
          if (err) err.hidden = false;
          if (box) box.classList.add('invalid');
        }
      });
      hexInput.addEventListener('blur', function () {
        if (hexInput.value.length === 6) return;
        const wasInvalid = hexInput.value.length > 0;
        const cur = String(state.data.config.accent || '#C6F47C').slice(1).toUpperCase();
        hexInput.value = cur;
        const err = document.getElementById('accentError');
        const box = document.getElementById('hexBox');
        if (err) err.hidden = true;
        if (box) box.classList.remove('invalid');
        if (wasInvalid) Sol.toast(t('accent_invalid'), { tone: 'bad' });
      });
      hexInput.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') { ev.preventDefault(); hexInput.blur(); }
      });
    }
  }

  async function setTheme(value) {
    const cfg = state.data.config;
    if (cfg.theme === value) return;
    const prev = cfg.theme;
    Sol.applyAppearance(Object.assign({}, cfg, { theme: value }));
    const root = view();
    if (root) {
      root.querySelectorAll('#themeSeg button').forEach(function (b) {
        const on = b.getAttribute('data-value') === value;
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', String(on));
      });
    }
    const res = await Sol.post('/api/config', { theme: value });
    if (!res.ok) {
      Sol.applyAppearance(Object.assign({}, state.data.config, { theme: prev }));
      Sol.toast(Sol.errText(res.data, 'err_generic'), { tone: 'bad' });
      render();
      return;
    }
    acceptState(res.data.state);
  }

  async function setLanguage(value) {
    if (value === state.data.config.language) return;
    const sel = document.getElementById('langSelect');
    if (sel) sel.disabled = true;
    const res = await Sol.post('/api/config', { language: value });
    if (!res.ok) {
      if (sel) { sel.disabled = false; sel.value = state.data.config.language; }
      Sol.toast(Sol.errText(res.data, 'err_generic'), { tone: 'bad' });
      return;
    }
    acceptState(res.data.state);
    render();
  }

  function updateNotifUi() {
    const on = !!(state.data && state.data.config.notifications);
    const btn = document.getElementById('notifSwitch');
    if (btn) {
      btn.disabled = false;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-checked', String(on));
    }
    const box = document.getElementById('notifBlocked');
    if (box) box.hidden = !(typeof window.Notification !== 'undefined' && window.Notification.permission === 'denied');
  }

  async function toggleNotifications() {
    const next = !state.data.config.notifications;
    const btn = document.getElementById('notifSwitch');
    if (btn) btn.disabled = true;
    if (next && typeof window.Notification !== 'undefined' && window.Notification.permission === 'default') {
      try { await window.Notification.requestPermission(); } catch (e) { /* ignore */ }
    }
    const res = await Sol.post('/api/config', { notifications: next });
    if (!res.ok) {
      if (btn) btn.disabled = false;
      Sol.toast(Sol.errText(res.data, 'err_generic'), { tone: 'bad' });
      return;
    }
    acceptState(res.data.state);
    updateNotifUi();
  }

  async function toggleOpenReport() {
    const next = !state.data.config.openReport;
    const btn = document.getElementById('reportSwitch');
    if (btn) btn.disabled = true;
    const res = await Sol.post('/api/config', { openReport: next });
    if (!res.ok) {
      if (btn) btn.disabled = false;
      Sol.toast(Sol.errText(res.data, 'err_generic'), { tone: 'bad' });
      return;
    }
    acceptState(res.data.state);
    const b = document.getElementById('reportSwitch');
    if (b) {
      b.disabled = false;
      b.classList.toggle('on', !!state.data.config.openReport);
      b.setAttribute('aria-checked', String(!!state.data.config.openReport));
    }
  }

  function browseResults() {
    Sol.openFolderPicker({
      start: state.data.config.resultsFolder || '',
      title: t('results_folder'),
      onSelect: async function (path) {
        const res = await Sol.post('/api/config', { resultsFolder: path });
        if (!res.ok) { Sol.toast(Sol.errText(res.data, 'err_generic'), { tone: 'bad' }); return; }
        acceptState(res.data.state);
        Sol.toast(t('toast_results_folder'));
        render();
      }
    });
  }

  /* ---------------- shared actions ---------------- */

  async function openZipsFolder() {
    const res = await Sol.post('/api/zips/open', {});
    if (!res.ok) Sol.toast(t('toast_zips_open_failed'), { tone: 'bad' });
  }

  async function openSetup() {
    if (setupPending) return;
    setupPending = true;
    const res = await Sol.post('/api/kit/setup', {});
    setupPending = false;
    if (!res.ok) {
      const err = res.data && res.data.error;
      const msg = err === 'kit_invalid' ? t('err_kit_invalid') : t('toast_setup_failed');
      Sol.toast(msg, { tone: 'bad' });
      return;
    }
    Sol.toast(t('toast_setup_opened'));
  }

  async function stopRun() {
    const res = await Sol.post('/api/stop', {});
    if (!res.ok) { Sol.toast(Sol.errText(res.data, 'err_generic'), { tone: 'bad' }); return; }
    if (res.data.job) {
      state.job = res.data.job;
      state.jobKey = jobKey(state.job);
    }
    Sol.toast(t('toast_stop_sent'));
    if (state.logOpen) refreshLogModal(state.job || {});
    if (state.route === 'home') renderViewOnly(); else render();
  }

  /* ---------------- run modal ---------------- */

  function humanize(s) {
    return String(s || '').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/\b[a-z]/g, function (c) { return c.toUpperCase(); });
  }

  function openRunModal() {
    const kit = state.data.kit;
    const entries = kit.queueEntries || [];
    const qErr = kit.queueErrors || [];
    const buildsById = {};
    (state.data.builds || []).forEach(function (b) { buildsById[b.id] = b.name || b.id; });
    let top = '';
    if (qErr.length) {
      top += '<div class="banner">' + ic('alert') + '<span>' + esc(Sol.firstQueueError(qErr)) + '</span></div>';
    }
    if (!entries.length) {
      top += '<div class="banner">' + ic('alert') + '<span>' + esc(t('queue_empty_modal')) + '</span></div>';
    } else if (kit.allQueuedDone) {
      top += '<div class="banner info">' + ic('info') + '<span>' + esc(t('rerun_note')) + '</span></div>';
    }
    const list = entries.map(function (e) {
      const nm = buildsById[e.id] || humanize(e.id);
      return '<div class="run-item"><b>' + esc(nm) + '</b><span>Series S + Series X · ' + esc(e.timeout) + ' s</span></div>';
    }).join('');
    const body =
      top +
      '<label class="modal-label">' + esc(t('label_queue')) + '</label>' +
      '<div class="run-list">' + (list || '') + '</div>' +
      '<label class="modal-label" for="runCode">' + esc(t('label_code')) + '</label>' +
      '<input id="runCode" class="text-input code" type="text" maxlength="12" placeholder="AV-XXXX-XXXX" spellcheck="false" autocomplete="off" autocapitalize="characters" data-autofocus>' +
      '<div class="field-help">' + esc(t('code_help')) + '</div>' +
      '<div class="inline-error" id="runError" hidden></div>' +
      '<label class="modal-label">' + esc(t('label_before')) + '</label>' +
      '<ul class="checklist">' +
        '<li><span class="check-dot">' + ic('check') + '</span><span>' + esc(t('pre_1')) + '</span></li>' +
        '<li><span class="check-dot">' + ic('check') + '</span><span>' + esc(t('pre_2')) + '</span></li>' +
        '<li><span class="check-dot">' + ic('check') + '</span><span>' + esc(t('pre_3')) + '</span></li>' +
      '</ul>';
    const disabled = (!entries.length || qErr.length) ? ' disabled' : '';
    const footer =
      '<button type="button" class="btn btn-outline" data-close>' + esc(t('cancel')) + '</button>' +
      '<button type="button" class="btn btn-accent" id="runStartBtn"' + disabled + '>' + ic('play') + '<span>' + esc(t('start_bench')) + '</span></button>';

    Sol.showModal({
      title: esc(t('modal_run_title')),
      desc: esc(t('modal_run_desc')),
      body: body,
      footer: footer,
      onMount: function (ctx) {
        const el = ctx.el;
        const codeInput = el.querySelector('#runCode');
        const errEl = el.querySelector('#runError');
        const btn = el.querySelector('#runStartBtn');
        function showErr(msg) {
          errEl.hidden = !msg;
          errEl.innerHTML = msg ? ic('alert') + '<span>' + esc(msg) + '</span>' : '';
        }
        codeInput.addEventListener('input', function () {
          const pos = codeInput.selectionStart;
          const before = codeInput.value;
          const clean = before.toUpperCase().replace(/[^A-Z0-9-]/g, '');
          if (clean !== before) {
            codeInput.value = clean;
            try { codeInput.setSelectionRange(pos, pos); } catch (e) { /* ignore */ }
          }
          showErr('');
        });
        codeInput.addEventListener('keydown', function (ev) {
          if (ev.key === 'Enter') { ev.preventDefault(); submit(); }
        });
        btn.addEventListener('click', submit);

        async function submit() {
          if (btn.disabled) return;
          const code = codeInput.value.trim().toUpperCase();
          if (code && !/^AV-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) {
            showErr(t('code_invalid'));
            codeInput.focus();
            return;
          }
          if (code === 'AV-XXXX-XXXX' || code === 'AV-7K3Q-9M2P') {
            showErr(t('code_example'));
            codeInput.focus();
            return;
          }
          btn.disabled = true;
          showErr('');
          const res = await Sol.post('/api/run', { code: code });
          if (!res.ok) {
            const msg = (res.data && res.data.message) ? String(res.data.message) : Sol.errText(res.data, 'err_generic');
            if (el.isConnected) { showErr(msg); btn.disabled = false; }
            else Sol.toast(msg, { tone: 'bad' });
            return;
          }
          if (res.data.job) {
            state.job = res.data.job;
            state.jobKey = jobKey(state.job);
          }
          ctx.close();
          Sol.toast(t('toast_started'));
          renderViewOnly();
          setTimeout(pollJob, 700);
        }
      }
    });
  }

  /* ---------------- live log modal ---------------- */

  function labelForRun(name) {
    const m = /^(.*)-(ss|sx)(?:-.*)?$/.exec(name || '');
    const base = m ? m[1] : name;
    const suffix = m ? (m[2] === 'ss' ? 'Series S' : 'Series X') : '';
    const b = ((state.data && state.data.builds) || []).find(function (x) { return x.id === base; });
    return { name: (b && b.name) || humanize(base), suffix: suffix };
  }

  function progressHtml(job) {
    const expected = job.expected || [];
    if (!expected.length) return '';
    const done = {};
    (job.done || []).forEach(function (n) { done[n] = true; });
    let current = null;
    if (job.active) {
      for (let i = 0; i < expected.length; i++) { if (!done[expected[i]]) { current = expected[i]; break; } }
    }
    return expected.map(function (n) {
      const isDone = !!done[n];
      const isCur = !isDone && n === current;
      const lab = labelForRun(n);
      return '<div class="job-run' + (isDone ? ' done' : '') + (isCur ? ' current' : '') + '">' +
        '<span class="state-ic">' + (isDone ? ic('check') : '') + '</span>' +
        '<span class="run-name" title="' + esc(n) + '">' + esc(lab.name) + '</span>' +
        (lab.suffix ? '<span class="run-suffix">' + esc(lab.suffix) + '</span>' : '') +
      '</div>';
    }).join('');
  }

  function logText(job) {
    const out = (job.output || []).filter(function (l) { return typeof l === 'string'; }).map(function (l) { return l.replace(/^! /, '[stderr] '); });
    const tail = (job.logTail || []).filter(function (l) { return typeof l === 'string'; });
    return out.concat(tail).join('\n').trim();
  }

  function refreshLogModal(job) {
    if (!state.logOpen) return;
    const prog = document.getElementById('logProgress');
    const box = document.getElementById('logBox');
    const stopBtn = document.getElementById('logStopBtn');
    const repBtn = document.getElementById('logReportBtn');
    if (!prog || !box) return;
    const progKey = (job.expected || []).join(',') + '|' + (job.done || []).join(',') + '|' + (job.active ? 1 : 0);
    if (state._logProgKey !== progKey) {
      state._logProgKey = progKey;
      prog.innerHTML = progressHtml(job);
    }
    const nearBottom = state._logScrollBottom || (box.scrollHeight - box.scrollTop - box.clientHeight < 36);
    state._logScrollBottom = false;
    const text = logText(job);
    if (text) box.textContent = text;
    else {
      box.innerHTML = '<span class="dim">' + esc(job.active ? t('log_waiting') : (job.message || '')) + '</span>';
    }
    if (nearBottom) box.scrollTop = box.scrollHeight;
    if (stopBtn) stopBtn.hidden = !(job.active && !job.stopRequested);
    if (repBtn) repBtn.hidden = !job.reportRunId;
    const descEl = document.getElementById('logDesc');
    if (descEl) descEl.textContent = t('log_progress', { done: (job.done || []).length, total: (job.expected || []).length });
  }

  function openLogModal() {
    const job = state.job || {};
    const footer =
      '<button type="button" class="btn btn-danger" id="logStopBtn"' + (job.active && !job.stopRequested ? '' : ' hidden') + '>' + ic('stop') + '<span>' + esc(t('btn_stop')) + '</span></button>' +
      '<span class="spacer"></span>' +
      '<button type="button" class="btn btn-outline" data-close>' + esc(t('log_close')) + '</button>' +
      '<button type="button" class="btn btn-accent" id="logReportBtn"' + (job.reportRunId ? '' : ' hidden') + '>' + ic('link') + '<span>' + esc(t('log_open_report')) + '</span></button>';
    const body =
      '<div class="job-progress" id="logProgress"></div>' +
      '<div class="log-box" id="logBox"></div>';
    state._logScrollBottom = true;
    state._logProgKey = '';
    Sol.showModal({
      title: esc(t('modal_log_title')),
      desc: '<span id="logDesc"></span>',
      body: body,
      footer: footer,
      onMount: function (ctx) {
        state.logOpen = true;
        state.logCtx = ctx;
        const stopBtn = ctx.el.querySelector('#logStopBtn');
        const repBtn = ctx.el.querySelector('#logReportBtn');
        stopBtn.addEventListener('click', function () { stopRun(); });
        repBtn.addEventListener('click', function () {
          const id = state.job && state.job.reportRunId;
          Sol.closeModal();
          if (id) Sol.openReport(id, reportTitleFor(id));
        });
        refreshLogModal(state.job || {});
      },
      onClose: function () {
        state.logOpen = false;
        state.logCtx = null;
      }
    });
  }

  /* ---------------- boot ---------------- */

  function init() {
    Sol.applyAppearance({ theme: 'light', accent: '#C6F47C' });
    Sol.setTransientLang('en');
    if (window.matchMedia) {
      const mq = window.matchMedia('(prefers-color-scheme: dark)');
      const onMq = function () { if (state.data && state.data.config.theme === 'system') Sol.applyAppearance(state.data.config); };
      if (mq.addEventListener) mq.addEventListener('change', onMq);
      else if (mq.addListener) mq.addListener(onMq);
    }
    state.route = parseHash();
    if (!/^#\/(home|kit|builds|settings)/.test(location.hash || '')) {
      try { history.replaceState(null, '', '#/home'); } catch (e) { location.hash = '#/home'; }
    }
    window.addEventListener('hashchange', function () {
      const next = parseHash();
      if (next !== state.route) { state.route = next; render(); }
    });
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && state.ready) pollJob();
    });
    render();
    initialLoad();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
