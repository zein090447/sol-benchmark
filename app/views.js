/* sol — screen renderers (pure HTML builders; events are bound in app.js) */
(function () {
  'use strict';

  const Sol = window.Sol;
  const esc = Sol.esc;
  const ic = Sol.ic;
  const t = function (k, v) { return Sol.t(k, v); };

  /* ---------------- shared bits ---------------- */

  function pageHead(name) {
    return '<header class="page-head">' +
      '<h1 class="page-title">' + esc(t('page_' + name)) + '</h1>' +
      '<p class="page-sub">' + esc(t('sub_' + name)) + '</p>' +
      '</header>';
  }

  function statusPill(run) {
    if ((run.status || 'completed') === 'crashed') {
      return '<span class="pill pill-red">' + ic('alert') + esc(t('status_crashed')) + '</span>';
    }
    return '<span class="pill pill-green">' + ic('check') + esc(t('status_completed')) + '</span>';
  }

  function smoothPath(pts) {
    if (!pts.length) return '';
    let d = 'M' + pts[0][0].toFixed(1) + ' ' + pts[0][1].toFixed(1);
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i - 1] || pts[i];
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p3 = pts[i + 2] || p2;
      const c1x = p1[0] + (p2[0] - p0[0]) / 6;
      const c1y = p1[1] + (p2[1] - p0[1]) / 6;
      const c2x = p2[0] - (p3[0] - p1[0]) / 6;
      const c2y = p2[1] - (p3[1] - p1[1]) / 6;
      d += ' C' + c1x.toFixed(1) + ' ' + c1y.toFixed(1) + ' ' + c2x.toFixed(1) + ' ' + c2y.toFixed(1) + ' ' + p2[0].toFixed(1) + ' ' + p2[1].toFixed(1);
    }
    return d;
  }

  function sparkline(series) {
    const w = 600;
    const h = 60;
    const padY = 8;
    const grid =
      '<line class="grid" x1="0" y1="14" x2="' + w + '" y2="14"/>' +
      '<line class="grid" x1="0" y1="31" x2="' + w + '" y2="31"/>' +
      '<line class="grid" x1="0" y1="48" x2="' + w + '" y2="48"/>';
    const vals = (series || []).filter(function (v) { return typeof v === 'number' && isFinite(v); });
    if (vals.length < 2) {
      return '<svg class="chart" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none" aria-hidden="true">' + grid +
        '<line class="line" x1="0" y1="' + (h / 2) + '" x2="' + w + '" y2="' + (h / 2) + '"/></svg>';
    }
    let min = Math.min.apply(null, vals);
    let max = Math.max.apply(null, vals);
    if (max - min < 0.0001) { max += 1; min -= 1; }
    const span = max - min;
    min -= span * 0.08;
    max += span * 0.08;
    const pts = vals.map(function (v, i) {
      return [ (i / (vals.length - 1)) * w, h - padY - ((v - min) / (max - min)) * (h - 2 * padY) ];
    });
    const d = smoothPath(pts);
    const area = d + ' L' + w + ' ' + h + ' L0 ' + h + ' Z';
    return '<svg class="chart" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none" aria-hidden="true">' +
      '<defs><linearGradient id="sparkFill" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0%" stop-color="var(--accent)" stop-opacity="0.34"/><stop offset="100%" stop-color="var(--accent)" stop-opacity="0.02"/>' +
      '</linearGradient></defs>' + grid +
      '<path class="area-bg" d="' + area + '" fill="url(#sparkFill)"/>' +
      '<path class="line" d="' + d + '"/></svg>';
  }

  function queuedStats(entries) {
    const builds = new Set(entries.map(function (e) { return e.id; })).size;
    return t(builds === 1 ? 'hero_queued_one' : 'hero_queued', { b: builds, r: entries.length * 2 });
  }

  function fmtSize(n) {
    const v = Number(n) || 0;
    if (v >= 1024 * 1024) return (v / (1024 * 1024)).toFixed(1) + ' MB';
    if (v >= 1024) return Math.round(v / 1024) + ' KB';
    return v + ' B';
  }

  /* ---------------- Home ---------------- */

  function hero(d, job) {
    const kit = d.kit || {};
    const entries = kit.queueEntries || [];
    const qErrors = kit.queueErrors || [];
    const running = !!(job && job.active);
    const stopping = running && (job.stopRequested || job.status === 'stopping');
    const label = kit.activeKitLabel || kit.gameName || t('the_kit');
    let eyebrow = '';
    let title = t('hero_run_title');
    let desc = '';
    let actions = '';
    let detail = '';
    let bar = '';
    let runningClass = '';
    let badTone = '';

    if (running) {
      runningClass = ' running';
      const done = (job.done || []).length;
      const total = (job.expected || []).length;
      eyebrow = stopping ? t('status_stopping') : t('status_running');
      title = stopping ? t('hero_stopping_title') : t('hero_running_title');
      desc = job.status === 'starting' && !job.elevated && !stopping
        ? t('hero_waiting', { name: label })
        : t('hero_progress', { done: done, total: total });
      actions =
        '<button type="button" class="hero-btn quiet" data-action="open-log">' + ic('terminal') + '<span>' + esc(t('btn_log')) + '</span></button>' +
        (stopping ? '' : '<button type="button" class="hero-btn" data-action="stop-run">' + ic('stop') + '<span>' + esc(t('btn_stop')) + '</span></button>');
      bar = '<div class="hero-bar"><span style="width:' + Math.max(0, Math.min(100, job.progress || 0)) + '%"></span></div>';
    } else if (!kit.valid) {
      eyebrow = t('status_kit_missing');
      badTone = ' tone-bad';
      desc = t('desc_kit_missing');
      actions = '<a class="hero-btn" href="#/kit">' + ic('folder') + '<span>' + esc(t('nav_kit')) + '</span></a>';
    } else if (!kit.gameExeFound) {
      eyebrow = t('status_setup_needed');
      desc = t('hero_setup_needed');
      actions =
        '<button type="button" class="hero-btn" data-action="open-setup">' + ic('terminal') + '<span>' + esc(t('btn_open_setup')) + '</span></button>' +
        '<a class="hero-btn quiet" href="#/kit">' + ic('sliders') + '<span>' + esc(t('nav_kit')) + '</span></a>';
    } else if (qErrors.length) {
      eyebrow = t('status_queue_error');
      badTone = ' tone-bad';
      desc = t('hero_queue_error');
      actions =
        '<a class="hero-btn" href="#/kit">' + ic('sliders') + '<span>' + esc(t('nav_kit')) + '</span></a>' +
        (kit.hasSetup ? '<button type="button" class="hero-btn quiet" data-action="open-setup">' + ic('terminal') + '<span>' + esc(t('btn_open_setup')) + '</span></button>' : '');
    } else if (!entries.length) {
      eyebrow = t('status_queue_empty');
      desc = t('hero_queue_empty');
      actions =
        '<a class="hero-btn" href="#/kit">' + ic('sliders') + '<span>' + esc(t('nav_kit')) + '</span></a>' +
        (kit.hasSetup ? '<button type="button" class="hero-btn quiet" data-action="open-setup">' + ic('terminal') + '<span>' + esc(t('btn_open_setup')) + '</span></button>' : '');
    } else {
      eyebrow = t('status_ready');
      desc = t('hero_desc', { kit: label });
      actions = '<button type="button" class="hero-btn" data-action="open-run">' + ic('play') + '<span>' + esc(t('btn_run')) + '</span></button>';
      detail = ic('pulse') + '<span>' + esc(queuedStats(entries)) + '</span>';
    }

    return '<section class="hero-card' + (running ? (stopping ? ' hero-stopping' : ' hero-running') : '') + '">' +
      '<div class="hero-row">' +
        '<div class="hero-main">' +
          '<div class="hero-status' + runningClass + badTone + '"><span class="dot"></span><span>' + esc(eyebrow) + '</span></div>' +
          '<h1 class="hero-title">' + esc(title) + '</h1>' +
          '<p class="hero-desc">' + esc(desc) + '</p>' +
          (detail ? '<div class="hero-detail">' + detail + '</div>' : '') +
        '</div>' +
        '<div class="hero-actions">' + actions + '</div>' +
      '</div>' + bar + '</section>';
  }

  function home() {
    const s = Sol.state;
    const d = s.data;
    const job = s.job || d.job || {};
    const runs = (d.results && d.results.runs) || [];
    const isDemo = !!(d.results && d.results.source === 'demo');
    const latest = runs[0] || null;

    let latestHtml = '';
    if (!latest) {
      latestHtml =
        '<div class="card empty-panel">' +
          '<div class="empty-icon">' + ic('pulse') + '</div>' +
          '<p class="empty-title">' + esc(t('empty_title')) + '</p>' +
          '<p class="empty-sub">' + esc(t('empty_sub')) + '</p>' +
        '</div>';
    } else {
      const avg = latest.avgFps;
      const low = latest.low1Fps;
      const ft = typeof latest.frameTimeMs === 'number' ? latest.frameTimeMs : (typeof avg === 'number' && avg > 0 ? 1000 / avg : null);
      const val = function (n, digits, unit) {
        return typeof n === 'number' && isFinite(n)
          ? '<span class="stat-num" data-value="' + n + '" data-digits="' + digits + '">' + Sol.fmtNum(n, digits) + '</span>' +
            '<span class="stat-unit">' + esc(unit) + '</span>'
          : '—';
      };
      const rows = runs.slice(0, 8);
      latestHtml =
        '<div class="stats">' +
          '<div class="card stat"><div class="stat-label">' + esc(t('stat_avg')) + '</div><div class="stat-value">' + val(avg, 1, t('unit_fps')) + '</div></div>' +
          '<div class="card stat"><div class="stat-label">' + esc(t('stat_low')) + '</div><div class="stat-value">' + val(low, 1, t('unit_fps')) + '</div></div>' +
          '<div class="card stat"><div class="stat-label">' + esc(t('stat_frame')) + '</div><div class="stat-value">' + val(ft, 2, t('unit_ms')) + '</div></div>' +
        '</div>' +
        '<div class="card chart-card">' +
          '<div class="chart-cap"><b>' + esc(t('chart_title')) + '</b><span>' + esc(t('chart_sub')) + '</span></div>' +
          sparkline(latest.series) +
        '</div>' +
        '<p class="preview-note" id="latestNote"' + (isDemo ? '' : ' hidden') + '>' + ic('info') + '<span>' + esc(t('demo_note')) + '</span></p>';
    }

    const tableRuns = runs.slice(0, 8);
    let tableHtml = '';
    if (tableRuns.length) {
      tableHtml =
        '<div class="section-head">' +
          '<h2 class="section-title">' + esc(t('recent_runs')) + '</h2>' +
          '<span class="section-meta">' + esc(t('last_n_runs', { n: tableRuns.length })) + '</span>' +
        '</div>' +
        '<div class="card table-card"><div class="table-scroll">' +
          '<table class="data home-table">' +
            '<thead><tr>' +
              '<th>' + esc(t('col_build')) + '</th>' +
              '<th>' + esc(t('col_date')) + '</th>' +
              '<th class="num">' + esc(t('col_avg')) + '</th>' +
              '<th class="right">' + esc(t('col_status')) + '</th>' +
            '</tr></thead>' +
            '<tbody>' +
              tableRuns.map(function (r) {
                const fps = typeof r.avgFps === 'number' && isFinite(r.avgFps) ? Sol.fmtNum(r.avgFps, 1) : '—';
                return '<tr class="clickable" data-action="open-report" data-run="' + esc(r.id) + '" tabindex="0" role="button" title="' + esc(t('view_report')) + '">' +
                  '<td class="cell-build">' + esc(r.build || r.title || r.id) + '</td>' +
                  '<td class="cell-date">' + esc(Sol.fmtDateTime(r.timestamp)) + '</td>' +
                  '<td class="num cell-fps">' + esc(fps) + '</td>' +
                  '<td class="right">' + statusPill(r) + '</td>' +
                '</tr>';
              }).join('') +
            '</tbody>' +
          '</table>' +
        '</div></div>';
    }

    const zipItems = (d.zips && d.zips.items) || [];
    const isTauri = !!(window.__TAURI__ || window.__TAURI_INTERNALS__);
    let zipsHtml = '';
    if (kit.valid) {
      const head =
        '<div class="section-head">' +
          '<h2 class="section-title">' + esc(t('zips_title')) + '</h2>' +
          '<div class="section-meta">' +
            (zipItems.length ? '<button type="button" class="btn btn-outline btn-sm" data-action="open-zips-folder">' + ic('folder') + '<span>' + esc(t('zips_open_folder')) + '</span></button>' : esc(t('zips_desc'))) +
          '</div>' +
        '</div>';
      if (!zipItems.length) {
        zipsHtml = head +
          '<div class="card empty-panel" style="padding:18px 8px">' +
            '<div class="empty-icon">' + ic('file') + '</div>' +
            '<p class="empty-title">' + esc(t('zips_empty_title')) + '</p>' +
            '<p class="empty-sub">' + esc(t('zips_empty')) + '</p>' +
          '</div>';
      } else {
        zipsHtml = head +
          '<div class="card table-card"><div class="table-scroll">' +
          '<table class="data home-table">' +
            '<thead><tr>' +
              '<th>' + esc(t('col_file')) + '</th>' +
              '<th>' + esc(t('col_size')) + '</th>' +
              '<th>' + esc(t('col_date')) + '</th>' +
              '<th class="right">' + esc(t('col_actions')) + '</th>' +
            '</tr></thead>' +
            '<tbody>' +
              zipItems.map(function (z) {
                return '<tr>' +
                  '<td class="cell-build">' + esc(z.name) + '</td>' +
                  '<td>' + esc(fmtSize(z.size)) + '</td>' +
                  '<td class="cell-date">' + esc(Sol.fmtDateTime(z.modified)) + '</td>' +
                  '<td class="right"><div class="row-actions">' +
                    '<button type="button" class="btn btn-outline btn-sm" data-action="show-zip" data-name="' + esc(z.name) + '">' + ic('folder') + '<span>' + esc(t('zips_show')) + '</span></button>' +
                    (!isTauri ? '<a class="btn btn-outline btn-sm" href="/api/zips/file?name=' + encodeURIComponent(z.name) + '" download>' + ic('download') + '<span>' + esc(t('zips_download')) + '</span></a>' : '') +
                  '</div></td>' +
                '</tr>';
              }).join('') +
            '</tbody>' +
          '</table>' +
          '</div></div>';
      }
    }

    return pageHead('home') + hero(d, job) +
      '<div class="section-head">' +
        '<h2 class="section-title">' + esc(t('latest_result')) +
          '<span class="pill pill-gray" id="previewPill"' + (isDemo ? '' : ' hidden') + '>' + esc(t('preview_data')) + '</span>' +
        '</h2>' +
        '<div class="section-meta">' + esc(latest ? Sol.fmtDateTime(latest.timestamp) : '') + '</div>' +
      '</div>' +
      latestHtml + tableHtml + zipsHtml;
  }

  /* ---------------- Kit settings ---------------- */

  function kit() {
    const s = Sol.state;
    const d = s.data;
    const kit = d.kit;
    const cfg = d.config;
    const ed = s.editor;
    const draft = s.kitDraft != null ? s.kitDraft : (cfg.kitPath || kit.path || '');
    const badge = kit.valid
      ? '<span class="pill pill-green">' + ic('check') + esc(t('kit_detected')) + '</span>'
      : '<span class="pill pill-red">' + ic('alert') + esc(t('kit_not_found')) + '</span>';

    let kitStatus = '';
    if (s.kitError) {
      kitStatus =
        '<div class="form-error">' + ic('alert') +
          '<span>' + esc(s.kitError) + '</span>' +
          '<button type="button" class="link-btn" data-action="reset-kit-path">' + esc(t('revert_saved')) + '</button>' +
        '</div>';
    } else if (kit.valid) {
      const parts = [];
      if (kit.gameExeFound) {
        const exe = String(kit.gameExe || '').split(/[\\/]/).pop();
        parts.push('<span class="ok-ic">' + ic('check') + '</span><span>' + esc(t('kit_found_game', { exe: exe })) + '</span>');
      } else {
        parts.push('<span class="warn-ic">' + ic('alert') + '</span><span>' + esc(t('kit_no_game')) + '</span>');
      }
      if (kit.hasSetup) {
        parts.push('<button type="button" class="link-btn" data-action="open-setup" title="' + esc(t('kit_setup_help')) + '">' + ic('terminal') + '<span>' + esc(t('open_setup')) + '</span></button>');
      }
      parts.push('<button type="button" class="link-btn" data-action="open-zips-folder" title="' + esc(t('zips_folder_help')) + '">' + ic('folder') + '<span>' + esc(t('zips_open_folder')) + '</span></button>');
      kitStatus = '<div class="status-line">' + parts.join('') + '</div>';
    } else {
      kitStatus =
        '<div class="form-error">' + ic('alert') +
          '<span>' + esc(s.kitError || t('kit_invalid_msg')) + '</span>' +
          '<button type="button" class="link-btn" data-action="reset-kit-path">' + esc(t('revert_saved')) + '</button>' +
        '</div>';
    }

    const folderCard =
      '<div class="card pad">' +
        '<div class="card-head-row">' +
          '<div><h2 class="card-title">' + esc(t('kit_folder')) + '</h2><p class="card-desc">' + esc(t('kit_folder_desc')) + '</p></div>' +
          badge +
        '</div>' +
        '<label class="field-label" for="kitPathInput">' + esc(t('folder_path')) + '</label>' +
        '<div class="input-row">' +
          '<div class="input-wrap">' + ic('folder') + '<input id="kitPathInput" type="text" value="' + esc(draft) + '" spellcheck="false" autocomplete="off" placeholder="' + esc(t('folder_path')) + '"></div>' +
          '<button type="button" class="btn btn-outline" data-action="browse-kit">' + ic('folder') + '<span>' + esc(t('browse')) + '</span></button>' +
        '</div>' +
        (kit.valid
          ? '<label class="field-label" for="gamePathInput" style="margin-top:14px">Game folder (or .exe)</label>' +
            '<div class="input-row">' +
              '<div class="input-wrap">' + ic('folder') + '<input id="gamePathInput" type="text" value="' + esc(s.gameDraft != null ? s.gameDraft : (kit.gameExe || '')) + '" spellcheck="false" autocomplete="off" placeholder="D:\\GTA6\\game_scarlett_master.exe"></div>' +
              '<button type="button" class="btn btn-outline" data-action="browse-game">' + ic('folder') + '<span>' + esc(t('browse')) + '</span></button>' +
            '</div>' +
            '<label class="field-label" for="buildsDirInput" style="margin-top:14px">Builds / work folder</label>' +
            '<div class="input-row">' +
              '<div class="input-wrap">' + ic('folder') + '<input id="buildsDirInput" type="text" value="' + esc(s.buildsDirDraft != null ? s.buildsDirDraft : (kit.buildsDir || '')) + '" spellcheck="false" autocomplete="off" placeholder="C:\\activity-bench-work"></div>' +
              '<button type="button" class="btn btn-outline" data-action="browse-builds-dir">' + ic('folder') + '<span>' + esc(t('browse')) + '</span></button>' +
            '</div>'
          : '') +
        kitStatus +
      '</div>';

    let queueCard = '';
    if (kit.valid) {
      if (!ed.inited) {
        ed.text = Sol.normText(kit.queueText);
        ed.savedText = ed.text;
        ed.errors = Sol.parseQueue(ed.text).errors;
        ed.inited = true;
      }
      const dirty = Sol.normText(ed.text) !== ed.savedText;
      const lines = ed.text.split('\n');
      const gutter = lines.map(function (_, i) { return i + 1; }).join('\n');
      const height = Math.min(420, Math.max(190, 28 + Math.max(1, lines.length) * 22));
      const parsed = Sol.parseQueue(ed.text);
      let footState;
      if (ed.errors.length) {
        footState = '<div class="save-state error">' + ic('alert') + '<span>' + esc(Sol.firstQueueError(ed.errors)) + '</span></div>';
      } else if (dirty) {
        footState = '<div class="save-state"><span class="warn-ic">' + ic('alert') + '</span><span>' + esc(t('unsaved_changes')) + '</span></div>';
      } else {
        footState = '<div class="save-state"><span class="ok-ic">' + ic('check') + '</span><span>' + esc(t('no_unsaved')) + '</span></div>';
      }
      const canSave = dirty && !ed.errors.length;
      const hint = !parsed.entries.length && !ed.errors.length
        ? '<p class="field-help" style="margin-top:10px">' + esc(t('queue_empty_hint')) + '</p>'
        : '';
      queueCard =
        '<div class="card pad" style="margin-top:20px">' +
          '<div class="card-head-row">' +
            '<div><h2 class="card-title">' + esc(t('queue_title')) + '</h2><p class="card-desc">' + esc(t('queue_desc')) + '</p></div>' +
            '<button type="button" class="btn btn-outline btn-sm" data-action="reload-queue">' + ic('refresh') + '<span>' + esc(t('reload_file')) + '</span></button>' +
          '</div>' +
          '<div class="editor">' +
            '<div class="editor-bar">' +
              '<span class="file">' + ic('file') + '<span>queue.txt</span></span>' +
              '<span class="state" id="editorState">' + esc(dirty ? t('unsaved_changes') : t('loaded_kit')) + '</span>' +
            '</div>' +
            '<div class="editor-body">' +
              '<div class="editor-gutter" aria-hidden="true"><div class="editor-gutter-inner" id="editorGutter">' + gutter + '</div></div>' +
              '<textarea id="queueEditor" wrap="off" spellcheck="false" autocomplete="off" autocapitalize="off" autocorrect="off" aria-label="' + esc(t('queue_title')) + '" style="height:' + height + 'px">' + esc(ed.text) + '</textarea>' +
            '</div>' +
          '</div>' +
          '<div class="editor-foot">' +
            '<div id="editorFootState">' + footState + '</div>' +
            '<button type="button" class="btn btn-accent" id="saveQueueBtn" data-action="save-queue"' + (canSave ? '' : ' disabled') + '>' + esc(t('save_queue')) + '</button>' +
          '</div>' +
          hint +
        '</div>';
    } else {
      queueCard =
        '<div class="card pad" style="margin-top:20px">' +
          '<div class="empty-panel" style="padding:18px 8px">' +
            '<div class="empty-icon">' + ic('sliders') + '</div>' +
            '<p class="empty-title">' + esc(t('queue_title')) + '</p>' +
            '<p class="empty-sub">' + esc(t('kit_invalid_msg')) + '</p>' +
          '</div>' +
        '</div>';
    }

    return pageHead('kit') + folderCard + queueCard;
  }

  /* ---------------- Builds ---------------- */

  function verLabel(v) {
    const s = String(v || '').trim().replace(/^v/i, '');
    return s ? 'v' + s : '';
  }

  function buildSub(b) {
    if (b.local) return t('src_local') + ' · ' + (b.localPath || '');
    const srcKey = b.source === 'activity' ? 'src_activity' : (b.source === 'github' ? 'src_github' : 'src_kit');
    const parts = [t(srcKey)];
    if (b.site && b.site.author) parts.push(b.site.author);
    const vl = verLabel(b.version);
    if (vl) parts.push(vl);
    if (b.updateAvailable && b.catalogVersion) parts.push('→ ' + verLabel(b.catalogVersion));
    if (b.cards) parts.push(b.cards);
    if (b.site && typeof b.site.fps === 'number') parts.push(Math.round(b.site.fps * 10) / 10 + ' fps');
    return parts.join(' · ');
  }

  function siteScoreChip(b) {
    if (!b.site || typeof b.site.score !== 'number') return '';
    const s = b.site;
    const tip = t('site_score', { n: s.score }) + (s.verified ? ' · ' + t('site_verified') : '');
    return '<span class="score-chip' + (s.verified ? ' verified' : '') + '" title="' + esc(tip) + '">' +
      (s.verified ? ic('check') : '') + esc(String(s.score)) + '</span>';
  }

  function buildPill(b) {
    if (b.local) return '<span class="pill pill-gray">' + esc(t('pill_local')) + '</span>';
    if (b.installed && b.updateAvailable) return '<span class="pill pill-amber">' + ic('refresh') + esc(t('pill_update')) + '</span>';
    if (b.installed && b.inQueue) return '<span class="pill pill-green">' + ic('check') + esc(t('pill_active')) + '</span>';
    if (b.installed) return '<span class="pill pill-green">' + ic('check') + esc(t('pill_installed')) + '</span>';
    return '<span class="pill pill-gray">' + esc(t('pill_not_installed')) + '</span>';
  }

  function queueActionBtn(b) {
    const id = esc(b.id);
    if (b.inQueue) {
      return '<button type="button" class="btn btn-outline btn-sm" data-action="queue-remove" data-id="' + id + '">' + ic('minus') + '<span>' + esc(t('act_remove')) + '</span></button>';
    }
    return '<button type="button" class="btn btn-outline btn-sm" data-action="queue-add" data-id="' + id + '">' + ic('plus') + '<span>' + esc(t('act_add_queue')) + '</span></button>';
  }

  function buildActions(b) {
    const id = esc(b.id);
    if (b.local) {
      return '<button type="button" class="btn btn-danger btn-sm" data-action="delete-local" data-id="' + id + '">' + ic('trash') + '<span>' + esc(t('act_delete')) + '</span></button>';
    }
    if (!b.installed) {
      return '<button type="button" class="btn btn-outline btn-sm" data-action="install-build" data-id="' + esc(b.id) + '" data-url="' + esc(b.url || '') + '" data-name="' + esc(b.name || b.id) + '">' + ic('download') + '<span>' + esc(t('act_install')) + '</span></button>';
    }
    if (b.updateAvailable) {
      return '<button type="button" class="btn btn-outline btn-sm" data-action="install-build" data-id="' + esc(b.id) + '" data-url="' + esc(b.url || '') + '" data-name="' + esc(b.name || b.id) + '">' + ic('download') + '<span>' + esc(t('act_update')) + '</span></button>' + queueActionBtn(b);
    }
    return queueActionBtn(b);
  }

  function builds() {
    const d = Sol.state.data;
    const list = d.builds || [];
    const installed = list.filter(function (b) { return b.installed; }).length;
    const localDraft = Sol.state.localDraft || '';
    const job = d.job || {};
    const jobLog = Array.isArray(job.log) ? job.log : [];
    const lastLine = jobLog.length ? jobLog[jobLog.length - 1] : '';
    const elapsedSec = job.startedAt ? Math.max(0, Math.round((Date.now() - new Date(job.startedAt).getTime()) / 1000)) : 0;
    const installBanner = (job.kind === 'install' && (job.running || lastLine))
      ? '<div class="card pad" style="margin-bottom:16px">' +
          '<div class="card-head-row">' +
            '<div>' +
              '<h2 class="card-title">' + (job.running ? 'Downloading and compiling build…' : (job.exitCode === 0 ? 'Build compiled' : 'Build status')) + '</h2>' +
              '<p class="card-desc" style="font-family:var(--mono);font-size:12px;margin-top:4px">' + esc(lastLine || 'Starting…') + (job.running ? ' (' + elapsedSec + 's elapsed)' : '') + '</p>' +
            '</div>' +
            (job.running ? '<button type="button" class="btn btn-outline btn-sm" data-action="stop-run">Stop</button>' : '') +
          '</div>' +
        '</div>'
      : '';

    const importCard =
      installBanner +
      '<div class="card pad">' +
        '<div class="card-head-row">' +
          '<div><h2 class="card-title">' + esc(t('import_title')) + '</h2><p class="card-desc">' + esc(t('import_desc')) + '</p></div>' +
        '</div>' +
        '<form id="importForm" class="input-row" style="margin-top:16px" novalidate>' +
          '<div class="input-wrap">' + ic('link') + '<input id="importUrl" type="text" value="' + esc(Sol.state.importDraft || '') + '" placeholder="' + esc(t('import_placeholder')) + '" spellcheck="false" autocomplete="off" autocapitalize="off" aria-label="' + esc(t('github_url')) + '"></div>' +
          '<button type="submit" class="btn btn-accent" id="importBtn">' + ic('plus') + '<span>' + esc(t('import_url')) + '</span></button>' +
        '</form>' +
        '<div class="form-error" id="importError" hidden></div>' +
      '</div>';

    const localCard =
      '<div class="card pad" style="margin-top:20px">' +
        '<div class="card-head-row">' +
          '<div><h2 class="card-title">' + esc(t('local_title')) + '</h2><p class="card-desc">' + esc(t('local_desc')) + '</p></div>' +
          '<span class="pill pill-gray">' + esc(t('local_only')) + '</span>' +
        '</div>' +
        '<form id="localForm" class="input-row" style="margin-top:16px" novalidate>' +
          '<div class="input-wrap">' + ic('folder') + '<input id="localPath" type="text" value="' + esc(localDraft) + '" placeholder="' + esc(t('local_placeholder')) + '" spellcheck="false" autocomplete="off" aria-label="' + esc(t('local_only')) + '"></div>' +
          '<button type="button" class="btn btn-outline" data-action="browse-local">' + ic('folder') + '<span>' + esc(t('browse')) + '</span></button>' +
          '<button type="submit" class="btn btn-accent" id="localBtn">' + ic('plus') + '<span>' + esc(t('use_local')) + '</span></button>' +
        '</form>' +
        '<div class="form-error" id="localError" hidden></div>' +
        '<div class="note-row"><span><b>' + esc(t('local_note_b')) + '.</b> ' + esc(t('local_note')) + '</span></div>' +
      '</div>';

    let library;
    if (!list.length) {
      library =
        '<div class="card empty-panel">' +
          '<div class="empty-icon">' + ic('cube') + '</div>' +
          '<p class="empty-title">' + esc(t('empty_builds_title')) + '</p>' +
          '<p class="empty-sub">' + esc(t('empty_builds_sub')) + '</p>' +
        '</div>';
    } else {
      const needSetup = list.some(function (b) { return !b.local && (!b.installed || b.updateAvailable); });
      library =
        '<div class="card table-card"><div class="table-scroll">' +
          '<table class="data builds-table">' +
            '<thead><tr>' +
              '<th>' + esc(t('col_build')) + '</th>' +
              '<th>' + esc(t('col_status')) + '</th>' +
              '<th class="right">' + esc(t('col_actions')) + '</th>' +
            '</tr></thead>' +
            '<tbody>' +
              list.map(function (b) {
                const iconName = b.local ? 'folder' : b.installed ? 'cube' : 'link';
                const titleBits = [];
                if (b.local) titleBits.push(b.localPath || '');
                else {
                  if (b.url) titleBits.push(b.url);
                  if (b.site && b.site.gpu) titleBits.push(b.site.gpu);
                }
                const titleAttr = titleBits.length ? ' title="' + esc(titleBits.join('\n')) + '"' : '';
                return '<tr>' +
                  '<td><div class="build-cell">' +
                    '<div class="build-icon">' + ic(iconName) + '</div>' +
                    '<div style="min-width:0">' +
                      '<div class="build-name"><span class="build-name-text">' + esc(b.name || b.id) + '</span>' + siteScoreChip(b) + '</div>' +
                      '<div class="build-sub"' + titleAttr + '>' + esc(buildSub(b)) + '</div>' +
                    '</div>' +
                  '</div></td>' +
                  '<td>' + buildPill(b) + '</td>' +
                  '<td class="right"><div class="row-actions">' + buildActions(b) + '</div></td>' +
                '</tr>';
              }).join('') +
            '</tbody>' +
          '</table>' +
        '</div></div>' +
        (needSetup ? '<p class="field-help" style="margin:10px 2px 0">' + esc(t('install_hint')) + '</p>' : '');
    }

    const act = d.activity || {};
    const actStatus = act.loading ? 'loading' : (act.status || 'ok');
    const syncClass = actStatus === 'ok' ? 'ok' : (actStatus === 'loading' ? 'loading' : (actStatus === 'stale' ? 'stale' : 'offline'));
    const syncLabel = actStatus === 'ok' ? t('sync_ok') : actStatus === 'loading' ? t('sync_loading') : actStatus === 'stale' ? t('sync_stale') : t('sync_offline');
    let syncTip = syncLabel;
    if (act.fetchedAt) {
      try { syncTip += ' · ' + new Date(act.fetchedAt).toLocaleString(); } catch (e) { /* ignore */ }
    }
    if (act.error) syncTip += ' (' + act.error + ')';
    const syncChip =
      '<div class="library-tools">' +
        '<span class="section-meta">' + esc(t('library_count', { n: list.length, m: installed })) + '</span>' +
        '<span class="sync-chip sync-' + syncClass + '" title="' + esc(syncTip) + '">' +
          '<span class="sync-dot" aria-hidden="true"></span>' + esc(syncLabel) +
        '</span>' +
        '<button type="button" class="icon-btn refresh-btn' + (act.loading ? ' spinning' : '') + '" data-action="refresh-activity" aria-label="' + esc(t('sync_refresh')) + '" title="' + esc(t('sync_refresh')) + '"' + (act.loading ? ' disabled' : '') + '>' + ic('refresh') + '</button>' +
      '</div>';

    return pageHead('builds') + importCard + localCard +
      '<div class="section-head library-head">' +
        '<h2 class="section-title">' + esc(t('library')) + '</h2>' +
        syncChip +
      '</div>' +
      library;
  }

  /* ---------------- Settings ---------------- */

  function settings() {
    const d = Sol.state.data;
    const cfg = d.config;
    const accent = (cfg.accent || '#C6F47C').toUpperCase();
    const notifSupported = typeof window.Notification !== 'undefined';
    const blocked = notifSupported && window.Notification.permission === 'denied';
    const themeButtons = ['light', 'dark', 'system'].map(function (v) {
      const active = cfg.theme === v;
      const icons = { light: 'sun', dark: 'moon', system: 'monitor' };
      return '<button type="button" data-action="set-theme" data-value="' + v + '" class="' + (active ? 'active' : '') + '" aria-pressed="' + active + '">' +
        ic(icons[v]) + '<span>' + esc(t('theme_' + v)) + '</span></button>';
    }).join('');
    const swatches = Sol.ACCENTS.map(function (c) {
      const selected = c.toUpperCase() === accent;
      return '<button type="button" class="swatch' + (selected ? ' selected' : '') + '" style="background:' + c + '" data-action="set-accent" data-value="' + c + '" title="' + c + '" aria-label="' + c + '" aria-pressed="' + selected + '"></button>';
    }).join('');
    const langOptions = Sol.LANGS.map(function (l) {
      return '<option value="' + l.code + '"' + (cfg.language === l.code ? ' selected' : '') + '>' + esc(l.label) + '</option>';
    }).join('');

    const appearanceCard =
      '<div class="card pad">' +
        '<div class="card-head-row">' +
          '<div><h2 class="card-title">' + esc(t('appearance')) + '</h2><p class="card-desc">' + esc(t('appearance_desc')) + '</p></div>' +
        '</div>' +
        '<div class="setting-row">' +
          '<div class="setting-info"><div class="setting-name">' + esc(t('theme')) + '</div><div class="setting-desc">' + esc(t('theme_desc')) + '</div></div>' +
          '<div class="setting-control"><div class="seg" id="themeSeg" role="group" aria-label="' + esc(t('theme')) + '">' + themeButtons + '</div></div>' +
        '</div>' +
        '<div class="setting-row">' +
          '<div class="setting-info"><div class="setting-name">' + esc(t('accent')) + '</div><div class="setting-desc">' + esc(t('accent_desc')) + '</div></div>' +
          '<div class="setting-control accent-control">' +
            '<div class="accent-line">' +
              '<div class="swatches" id="swatches">' + swatches + '</div>' +
              '<div class="hex-box" id="hexBox"><span>#</span><input id="accentHex" type="text" maxlength="6" value="' + esc(accent.slice(1)) + '" spellcheck="false" autocomplete="off" autocapitalize="off" aria-label="' + esc(t('hex')) + '"></div>' +
            '</div>' +
            '<div class="inline-error" id="accentError" hidden>' + ic('alert') + '<span>' + esc(t('accent_invalid')) + '</span></div>' +
          '</div>' +
        '</div>' +
        '<div class="setting-row">' +
          '<div class="setting-info"><div class="setting-name">' + esc(t('language')) + '</div><div class="setting-desc">' + esc(t('language_desc')) + '</div></div>' +
          '<div class="setting-control"><div class="select-wrap"><select id="langSelect" aria-label="' + esc(t('language')) + '">' + langOptions + '</select>' + ic('chevron-down') + '</div></div>' +
        '</div>' +
      '</div>';

    const prefsCard =
      '<div class="card pad" style="margin-top:20px">' +
        '<div class="card-head-row">' +
          '<div><h2 class="card-title">' + esc(t('prefs')) + '</h2><p class="card-desc">' + esc(t('prefs_desc')) + '</p></div>' +
        '</div>' +
        '<div class="setting-row">' +
          '<div class="setting-info"><div class="setting-name">' + esc(t('results_folder')) + '</div><div class="setting-desc">' + esc(t('results_folder_desc')) + '</div></div>' +
          '<div class="setting-control">' +
            '<button type="button" class="folder-btn" data-action="browse-results" title="' + esc(cfg.resultsFolder) + '">' + ic('folder') + '<span>' + esc(cfg.resultsFolder) + '</span></button>' +
            '<button type="button" class="btn btn-outline btn-sm" data-action="browse-results">' + esc(t('browse')) + '</button>' +
            '<button type="button" class="btn btn-outline btn-sm" data-action="open-logs">Open logs</button>' +
          '</div>' +
        '</div>' +
        '<div class="setting-row">' +
          '<div class="setting-info"><div class="setting-name">' + esc(t('notifications')) + '</div><div class="setting-desc">' + esc(t('notifications_desc')) + '</div>' +
            '<div class="setting-desc" id="notifBlocked" style="color:var(--danger)"' + (blocked ? '' : ' hidden') + '>' + esc(t('notif_blocked')) + '</div>' +
          '</div>' +
          '<div class="setting-control"><button type="button" id="notifSwitch" class="switch' + (cfg.notifications ? ' on' : '') + '" role="switch" aria-checked="' + (!!cfg.notifications) + '" aria-label="' + esc(t('notifications')) + '" data-action="toggle-notifications"></button></div>' +
        '</div>' +
        '<div class="setting-row">' +
          '<div class="setting-info"><div class="setting-name">' + esc(t('open_report')) + '</div><div class="setting-desc">' + esc(t('open_report_desc')) + '</div></div>' +
          '<div class="setting-control"><button type="button" id="reportSwitch" class="switch' + (cfg.openReport ? ' on' : '') + '" role="switch" aria-checked="' + (!!cfg.openReport) + '" aria-label="' + esc(t('open_report')) + '" data-action="toggle-open-report"></button></div>' +
        '</div>' +
      '</div>';

    const uc = Sol.state.updateCheck;
    const up = d.update || {};
    const cur = d.version || (uc && uc.current) || '';
    const busy = !!(Sol.state.updateBusy || up.installing);
    let updateStatus = '';
    let updateLatest = '';
    let updateBtns = '';
    const checkBtn = '<button type="button" class="btn btn-outline btn-sm" data-action="check-update"' + (busy ? ' disabled' : '') + '>' + ic('refresh') + '<span>' + esc(t(Sol.state.updateBusy && !up.installing ? 'update_checking' : 'update_check')) + '</span></button>';
    if (up.installing) {
      updateStatus = t('update_installing', { version: up.version || (uc && uc.latest) || '' });
    } else if (up.error) {
      updateStatus = t('update_failed') + ' ' + up.error;
      updateBtns = checkBtn;
    } else if (Sol.state.updateBusy && !uc) {
      updateStatus = t('update_checking');
      updateBtns = checkBtn;
    } else if (!uc) {
      updateStatus = t('update_idle');
      updateBtns = checkBtn;
    } else if (uc.error) {
      updateStatus = t('update_failed');
      updateBtns = checkBtn;
    } else if (uc.available) {
      if (uc.url) {
        updateStatus = t('update_available', { version: uc.latest });
        updateBtns = '<button type="button" class="btn btn-accent btn-sm" data-action="install-update"' + (Sol.state.updateBusy ? ' disabled' : '') + '>' + ic('download') + '<span>' + esc(t('update_install')) + '</span></button>' + checkBtn;
      } else {
        updateStatus = t('update_no_file', { version: uc.latest });
        updateBtns = checkBtn;
      }
    } else {
      updateStatus = t('update_latest', { version: cur });
      updateBtns = checkBtn;
    }
    if (uc && uc.latest) updateLatest = '<div class="setting-desc">' + esc(t('update_current', { current: cur, latest: uc.latest })) + '</div>';

    const updateCard =
      '<div class="card pad" style="margin-top:20px">' +
        '<div class="card-head-row">' +
          '<div><h2 class="card-title">' + esc(t('update_title')) + '</h2><p class="card-desc">' + esc(t('update_desc')) + '</p></div>' +
        '</div>' +
        '<div class="setting-row">' +
          '<div class="setting-info"><div class="setting-name">' + esc(t('update_name')) + '</div><div class="setting-desc" id="updateStatus">' + esc(updateStatus) + '</div>' + updateLatest + '</div>' +
          '<div class="setting-control">' + updateBtns + '</div>' +
        '</div>' +
      '</div>';

    return pageHead('settings') + appearanceCard + updateCard + prefsCard;
  }

  Sol.views = { home: home, kit: kit, builds: builds, settings: settings };
})();
