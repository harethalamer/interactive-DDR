/* Interactive DDR: layout and timeline player (Phase 2).
   One state value drives everything: t = hours from spud.
   Phase 3 and 4 modules hook in with DDR.subscribe(fn); fn receives the state below. */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var HOURS_PER_SEC = 8;                 // rig hours per second at 1x (one day in 3 s)
  var SPEEDS = [0.5, 1, 2, 4];
  var NS = 'http://www.w3.org/2000/svg';
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var SHOES = [['csg-13.375', 'casing-13.375', '13-3/8"'], ['csg-9.625', 'casing-9.625', '9-5/8"'], ['liner-7', 'liner-7', '7" Liner']];
  var BORES = { main: 'Main Bore', lower_lateral: 'Lower Lateral', upper_lateral: 'Upper Lateral', dual_lateral: 'Dual Lateral' };
  var ACTIVITY = {
    BOP_NIPPLE_UP: 'BOP N/U', BOP_TEST: 'BOP P/T', CASING_TEST: 'Casing P/T', CEMENT_BOND_LOG: 'Cement Bond Log',
    COMPLETION_OTHER: 'Completion Operation', CT_OPERATION: 'Coiled Tubing', DRILL_OUT_CEMENT: 'Drill Out Cement',
    DST_STRING: 'DST String', FIT: 'FIT', NPT_DOWNHOLE_TROUBLE: 'Downhole Trouble', NPT_REPAIR: 'Repair',
    PCL_LOGGING: 'PCL Logging', PIPE_HANDLING: 'P/U and L/D Pipe', SLIP_CUT_DRILLING_LINE: 'Slip & Cut Drilling Line', WOC: 'WOC'
  };

  var ASSUMED_TOPS = 'Main bore Formation Tops applied to the upper lateral (assumed). No tops are reported for the upper lateral.';

  var data, days, ops, spudMs, T_END, knots, chart;
  var state = { t: 0, day: null, op: null, opProgress: 0, holeMD: 0, playing: false, speed: 1, pace: 0 };
  var pacer = null;                      // telemetry.js: rig hours per second for a step, or null for the normal rate
  var listeners = [];

  /* ---------- helpers ---------- */
  // Report text is always set as text, never as HTML.
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function add(parent) {
    for (var i = 1; i < arguments.length; i++) if (arguments[i]) parent.appendChild(arguments[i]);
    return parent;
  }
  function svg(tag, attrs, parent, text) {
    var n = document.createElementNS(NS, tag);
    for (var k in attrs) n.setAttribute(k, attrs[k]);
    if (text != null) n.textContent = text;
    if (parent) parent.appendChild(n);
    return n;
  }
  function clamp(v, a, b) { return Math.min(b, Math.max(a, v)); }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function num(v, dp) { return v.toLocaleString('en-US', { maximumFractionDigits: dp == null ? 2 : dp }); }
  function metres(v) { return v == null ? 'Not reported' : num(v) + ' m'; }
  function dateAt(t) { return new Date(spudMs + Math.round(t * 60) * 60000); }
  function clock(t) { var d = dateAt(t); return pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()); }
  function shortDate(t) { var d = dateAt(t); return d.getUTCDate() + ' ' + MONTHS[d.getUTCMonth()]; }
  function longDate(iso) { var p = iso.split('-'); return +p[2] + ' ' + MONTHS[p[1] - 1] + ' ' + p[0]; }
  // End of a step or day: midnight reads 24:00 and stays on the same date.
  function endClock(t) { var c = clock(t); return c === '00:00' ? '24:00' : c; }
  function opEnd(o) { return o.tStartHr + o.durationHr; }
  function opName(o) {
    if (o.activity === 'TRIPPING' && o.direction) return o.direction === 'down' ? 'RIH' : 'POOH';
    return ACTIVITY[o.activity] || o.activity.toLowerCase().replace(/_/g, ' ').replace(/\b\w/g, function (c) { return c.toUpperCase(); });
  }
  function opDepth(o) {
    if (o.fromMDm == null && o.toMDm == null) return '';
    if (o.fromMDm == null || o.toMDm == null || o.fromMDm === o.toMDm) return num(o.toMDm == null ? o.fromMDm : o.toMDm) + ' m';
    return num(o.fromMDm) + ' to ' + num(o.toMDm) + ' m';
  }
  // Last item whose start is at or before t.
  function findAt(list, t, start) {
    var lo = 0, hi = list.length - 1;
    while (lo < hi) { var m = (lo + hi + 1) >> 1; if (start(list[m]) <= t + 1e-6) lo = m; else hi = m - 1; }
    return lo;
  }
  function range(r) {
    if (!r || (r[0] == null && r[1] == null)) return null;
    if (r[0] == null || r[1] == null || r[0] === r[1]) return num(r[0] == null ? r[1] : r[0]);
    return num(r[0]) + '–' + num(r[1]);
  }

  /* ---------- model ---------- */
  function build(json) {
    data = json;
    days = json.days;
    ops = [];
    days.forEach(function (d, i) {
      d._i = i;
      d.operations.forEach(function (o) { o._i = ops.length; o._day = d; ops.push(o); });
      d._t0 = d.operations[0].tStartHr;
      d._t1 = opEnd(d.operations[d.operations.length - 1]);
    });
    T_END = opEnd(ops[ops.length - 1]);
    var s = json.well.spud.match(/\d+/g).map(Number);
    spudMs = Date.UTC(s[0], s[1] - 1, s[2], s[3], s[4]);

    // Hole depth: flat except in steps that make hole. seg changes at the sidetrack.
    var md = days[0].depth.startMDm, seg = 0;
    knots = [{ t: 0, md: md, seg: 0 }];
    ops.forEach(function (o) {
      if ((o.activity !== 'DRILLING' && o.activity !== 'WINDOW_MILLING') || o.toMDm == null) return;
      if (o.toMDm < md && o.fromMDm < md) {
        knots.push({ t: o.tStartHr, md: md, seg: seg });
        md = o.fromMDm; seg++;
      }
      knots.push({ t: o.tStartHr, md: md, seg: seg });
      md = Math.max(md, o.toMDm);
      knots.push({ t: opEnd(o), md: md, seg: seg });
    });
    knots.push({ t: T_END, md: md, seg: seg });
  }
  function holeAt(t) {
    var i = findAt(knots, t, function (k) { return k.t; }), a = knots[i], b = knots[i + 1];
    if (!b || b.seg !== a.seg || b.t === a.t) return a.md;
    return a.md + (b.md - a.md) * (t - a.t) / (b.t - a.t);
  }
  function nptUntil(t) {
    return ops.reduce(function (s, o) { return s + (o.npt ? clamp(t - o.tStartHr, 0, o.durationHr) : 0); }, 0);
  }

  /* ---------- state ---------- */
  function seek(t) {
    t = clamp(t, 0, T_END);
    var op = ops[findAt(ops, t, function (o) { return o.tStartHr; })];
    var newOp = op !== state.op, newDay = op._day !== state.day;
    state.t = t;
    state.op = op;
    state.day = op._day;
    state.opProgress = clamp((t - op.tStartHr) / op.durationHr, 0, 1);
    state.holeMD = holeAt(t);
    renderFrame();
    if (newOp) { renderStep(); renderDetail(newDay); }
    listeners.forEach(function (fn) { fn(state); });
  }
  function stepBy(n) {
    // Going back from the middle of a step returns to its start first.
    if (n < 0 && state.t > state.op.tStartHr + 0.01) return seek(state.op.tStartHr);
    var o = ops[state.op._i + n];
    seek(o ? o.tStartHr : n < 0 ? 0 : T_END);
  }
  function dayBy(n) {
    if (n < 0 && state.t > state.day._t0 + 0.01) return seek(state.day._t0);
    var d = days[state.day._i + n];
    seek(d ? d._t0 : n < 0 ? 0 : T_END);
  }

  var last = 0;
  function play(on) {
    if (on && state.t >= T_END) seek(0);
    state.playing = on;
    $('b-play').textContent = on ? 'Pause' : 'Play';
    last = 0;
    if (on) requestAnimationFrame(tick);
    listeners.forEach(function (fn) { fn(state); });
  }
  // Rig time after sec seconds of playback. Goes step by step, so a slowed step is never skipped over.
  function advance(t, sec) {
    var i = findAt(ops, t, function (o) { return o.tStartHr; });
    for (; sec > 0 && i < ops.length; i++) {
      var o = ops[i], end = i + 1 < ops.length ? ops[i + 1].tStartHr : T_END;
      state.pace = (pacer && pacer(o)) || HOURS_PER_SEC * state.speed;
      if (t + sec * state.pace < end) return t + sec * state.pace;
      sec -= Math.max(0, end - t) / state.pace;
      t = end;
    }
    return t;
  }
  function tick(now) {
    if (!state.playing) return;
    // A hidden tab stops frames; cap the gap so playback resumes where it was.
    if (last) seek(advance(state.t, Math.min(now - last, 250) / 1000));
    last = now;
    if (state.t >= T_END) play(false); else requestAnimationFrame(tick);
  }
  function setSpeed(s) {
    state.speed = s;
    Array.prototype.forEach.call($('speeds').children, function (b) { b.setAttribute('aria-pressed', String(+b.dataset.s === s)); });
  }

  /* ---------- per-frame rendering ---------- */
  function value(node, main, unit) { node.textContent = main + ' '; add(node, el('small', '', unit)); }
  function renderFrame() {
    var t = state.t, d = state.day, pct = t / T_END * 100 + '%';
    value($('r-time'), t >= T_END ? longDate(d.date) : shortDate(t) + ' ' + d.date.slice(0, 4), clock(t));
    value($('r-day'), d.dayNo, '/ ' + days.length);
    $('step-fill').style.width = state.opProgress * 100 + '%';
    $('scrub-fill').style.width = pct;
    $('scrub-head').style.left = pct;
    var s = $('scrub');
    s.setAttribute('aria-valuenow', t.toFixed(1));
    s.setAttribute('aria-valuetext', 'Day ' + d.dayNo + ', ' + longDate(d.date) + ' ' + clock(t));
    if (chart) chart.update();
  }
  function renderStep() {
    var o = state.op;
    $('step-name').textContent = opName(o);
    $('step-npt').hidden = !o.npt;
    $('step').classList.toggle('is-npt', o.npt);
    $('step-depth').textContent = opDepth(o);
    $('step-time').textContent = clock(o.tStartHr) + '–' + endClock(opEnd(o)) + ' (' + num(o.durationHr) + ' h)';
    $('step-desc').textContent = o.description;
    $('step-desc').title = o.description;
    $('view-scope').textContent = (state.day.holeSection || '') + ' ' + (BORES[o.wellbore] || '');
  }

  /* ---------- detail panel ---------- */
  function row(dl, label, body) { add(dl, el('dt', '', label), body); }
  function cell(main, sub, title) {
    var dd = el('dd', main == null ? 'none' : '', main == null ? 'Not reported' : main);
    if (sub) add(dd, document.createTextNode(' '), el('small', '', sub));
    if (title) dd.title = title;
    return dd;
  }
  function flag(label, check) {
    var b = el('button', 'flag', '⚑ ' + label);
    b.type = 'button';
    b.dataset.tip = check.note;
    b.setAttribute('aria-label', label + '. ' + check.note);
    return b;
  }

  // WOB, RPM and ROP exactly as reported: the step's own ranges, else the day's bit record.
  function parameters() {
    var o = state.op, sets = (o.parameters || []).filter(function (p) { return p.wobKN || p.rpmSurface || p.ropMPerHr; });
    function rpm(p) {
      var r = range(p.rpmSurface);
      if (!p.downholeMotor) return r;
      return (r || '0') + (p.rpmMotor ? ' + ' + num(p.rpmMotor) + ' motor' : ' + PDM');
    }
    if (sets.length) {
      if (!sets.some(function (p) { return p.mode; })) sets = [Object.assign.apply(null, [{}].concat(sets))];
      return {
        source: 'Reported for this step',
        rows: sets.map(function (p) {
          // A slide interval printed without RPM stays "not reported".
          return { mode: p.mode, wob: range(p.wobKN), rpm: p.rpmSurface || p.downholeMotor ? rpm(p) : null, rop: range(p.ropMPerHr) };
        })
      };
    }
    var bits = state.day.bits.filter(function (b) { return (b.wobKN && b.wobKN.raw) || (b.rpm && b.rpm.raw); }), b = bits[bits.length - 1];
    if (!b) return { source: 'No drilling parameters reported', rows: [{}] };
    return {
      source: 'No values for this step. Bit record of the day, run ' + b.run,
      rows: [{ wob: b.wobKN && b.wobKN.raw && b.wobKN.raw.replace('-', '–'), rpm: b.rpm && b.rpm.raw && b.rpm.raw.replace('-', '–').replace('+', ' + '), rop: null }]
    };
  }
  function paramSection() {
    var p = parameters(), modes = p.rows.some(function (r) { return r.mode; });
    var table = el('table', 'params'), head = el('tr'), sec = el('section');
    if (modes) add(head, el('th', 'c-mode', ''));
    ['WOB (kN)', 'RPM', 'ROP (m/h)'].forEach(function (h) { add(head, el('th', h === 'RPM' ? 'c-rpm' : '', h)); });
    add(table, head);
    p.rows.forEach(function (r) {
      var tr = el('tr');
      if (modes) add(tr, el('td', 'mode', r.mode === 'slide' ? 'Slide' : 'Rotary'));
      [r.wob, r.rpm, r.rop].forEach(function (v) {
        var td = el('td', v ? '' : 'none', v || '–');
        if (!v) td.title = 'Not reported';
        add(tr, td);
      });
      add(table, tr);
    });
    return add(sec, table, el('p', 'src', p.source));
  }

  // Split on "+" outside brackets, then drop crossovers and plain drill pipe / HWDP.
  function bhaKey(s) {
    var out = [], depth = 0, cur = '';
    (s + '+').split('').forEach(function (c) {
      if (c === '(') depth++;
      if (c === ')') depth--;
      if (c === '+' && depth <= 0) { if (cur.trim()) out.push(cur.trim()); cur = ''; } else cur += c;
    });
    return out.filter(function (p) { return !/^X\/?O/i.test(p) && !(/(HW)?DP/.test(p) && !/NM/.test(p)); });
  }

  function renderDetail(newDay) {
    var d = state.day, box = $('detail');
    var openBha = box.querySelector('.bha-full') && box.querySelector('.bha-full').open;
    var top = newDay ? 0 : box.scrollTop, focused = box.contains(document.activeElement) && document.activeElement.classList.contains('act');
    var f = document.createDocumentFragment(), sec, dl;

    // Date and depth
    sec = el('section');
    var title = add(el('div', 'd-title'), el('h2', '', longDate(d.date)),
      el('span', 'muted', d.reportNo == null ? 'No daily report issued' : 'Report No. ' + d.reportNo));
    dl = el('dl', 'trio');
    var at = 'at ' + endClock(d._t1);
    [['MD ' + at, d.depth.endMDm], ['TVD ' + at, d.depth.endTVDm], ['Progress', d.depth.progressM]].forEach(function (x) {
      var dd = el('dd', x[1] == null ? 'none' : '', x[1] == null ? 'Not reported' : num(x[1]) + ' ');
      if (x[1] != null) add(dd, el('small', '', 'm'));
      add(dl, add(el('div'), el('dt', '', x[0]), dd));
    });
    add(f, add(sec, title, dl), paramSection());

    // Mud, formation, FIT, rotary/slide
    sec = el('section'); dl = el('dl', 'rows');
    var checks = d.mudChecks.filter(function (c) { return c.mwSG != null; });
    var mc = checks.filter(function (c) { return c.time && c.time <= dateAt(state.t).toISOString().slice(0, 16); }).pop() || checks[0];
    row(dl, 'Mud Weight (MW)', mc ? cell(num(mc.mwSG) + ' SG', (mc.time ? 'check at ' + mc.time.slice(11, 16) : '') + (mc.fluidType ? ', ' + mc.fluidType : '')) : cell(null));
    var fm = d.formation || {};
    row(dl, 'Formation Top', fm.name ? cell(fm.name.replace(/\/\s+/g, '/'), num(fm.topMDm) + ' m MD, ' + num(fm.topTVDm) + ' m TVD') : cell(null));
    // The sidetrack has no reported tops of its own: the main bore values are shown, tagged as assumed.
    if (fm.name && d.wellbore === 'upper_lateral') add(dl.lastChild, document.createTextNode(' '), flag('(assumed)', { note: ASSUMED_TOPS }));
    var fit = data.events.filter(function (e) { return /^fit-/.test(e.id) && e.tHr <= state.t; }).pop();
    if (fit) {
      var fd = cell(fit.data.emwSG.toFixed(2) + ' SG EMW', fit.title.replace('FIT ', ''));
      if (fit.dataCheck) add(fd, document.createTextNode(' '), flag('Note', fit.dataCheck));
      row(dl, 'Last FIT', fd);
    }
    if (d.directional && d.directional.rotary && d.directional.slide) {
      var rs = cell(metres(d.directional.rotary.footageM) + ' / ' + metres(d.directional.slide.footageM));
      if (d.directional.dataCheck) add(rs, document.createTextNode(' '), flag('Data check', d.directional.dataCheck));
      row(dl, 'Rotary / Slide', rs);
    }

    // BHA
    var dd = el('dd'), runs = (d.bha && d.bha.runs) || [];
    if (!runs.length) { dd.className = 'none'; dd.textContent = 'Not reported'; }
    runs.forEach(function (r) {
      add(dd, add(el('div', 'bha'), el('span', '', 'No. ' + r.bhaNo + ' '), el('span', 'bha-str muted', bhaKey(r.assembly || '').join(' + '))));
    });
    if (runs.length) {
      var full = add(el('details', 'bha-full'), el('summary', '', 'Full string'));
      full.open = !!openBha;
      runs.forEach(function (r) { add(full, el('p', '', 'No. ' + r.bhaNo + ': ' + r.assembly)); });
      add(dd, full);
    }
    row(dl, 'BHA', dd);
    add(f, add(sec, dl));

    // Activities
    sec = el('section', 'acts');
    var h = el('h3', '', 'Activities ');
    add(h, el('span', '', d.operations.length + (d.operations.length === 1 ? ' step, ' : ' steps, ') + num(d.timeSummary.reportedHr) + ' h' +
      (d.timeSummary.nptHr ? ', NPT ' + num(d.timeSummary.nptHr) + ' h' : '')));
    var ol = el('ol'), current;
    d.operations.forEach(function (o) {
      var b = el('button', 'act'); b.type = 'button';
      if (o === state.op) { b.setAttribute('aria-current', 'step'); current = b; }
      var name = add(el('span', 'n'), document.createTextNode(opName(o) + ' '), o.npt ? el('span', 'tag-npt', 'NPT') : null);
      add(b, el('span', 't', clock(o.tStartHr) + '–' + endClock(opEnd(o))), name, el('span', 'h', num(o.durationHr) + ' h'), el('span', 'x', o.description));
      b.addEventListener('click', function () { seek(o.tStartHr); });
      add(ol, add(el('li'), b));
    });
    add(f, add(sec, h, ol));

    // Data notes for this report
    var qs = data.dataQuality.filter(function (q) { return q.reports.indexOf(d.dayNo) >= 0; });
    if (qs.length) {
      sec = el('section', 'notes');
      var det = add(el('details'), el('summary', '', 'Data notes (' + qs.length + ')')), ul = el('ul');
      qs.forEach(function (q) { add(ul, el('li', '', q.issue + ' ' + q.handling)); });
      add(f, add(sec, add(det, ul)));
    }

    box.replaceChildren(f);
    box.scrollTop = top;
    if (current) {
      // Scroll the panel only as far as needed to show the current step.
      var c = current.getBoundingClientRect(), p = box.getBoundingClientRect();
      if (box.scrollHeight > box.clientHeight) {
        if (c.bottom > p.bottom) box.scrollTop += c.bottom - p.bottom + 8;
        else if (c.top < p.top) box.scrollTop -= p.top - c.top + 8;
      }
      if (focused) current.focus({ preventScroll: true });
    }
  }

  /* ---------- depth vs. time chart ---------- */
  function drawChart() {
    var host = $('chart'), W = host.clientWidth, H = host.clientHeight;
    if (W < 50 || H < 50) return;
    var m = { l: 46, r: 14, t: 18, b: 36 }, maxMD = 4000, xMax = T_END;
    var x = function (t) { return m.l + t / xMax * (W - m.l - m.r); };
    var y = function (d) { return m.t + d / maxMD * (H - m.t - m.b); };
    var s = svg('svg', { viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': 'Hole depth in metres MD against days from spud, actual and planned, with NPT days highlighted' });
    var defs = svg('defs', {}, s), y0 = y(0), y1 = y(maxMD);
    svg('rect', { x: m.l, y: m.t, width: W - m.l - m.r, height: H - m.t - m.b }, svg('clipPath', { id: 'c-plot' }, defs));
    var done = svg('rect', { x: 0, y: 0, width: 0, height: H }, svg('clipPath', { id: 'c-done' }, defs));

    days.forEach(function (d) {
      if (d.timeSummary.nptHr > 0) svg('rect', { class: 'npt-day', x: x(d._t0), y: y0, width: x(d._t1) - x(d._t0), height: y1 - y0 }, s);
    });
    for (var md = 0; md <= maxMD; md += 500) {
      svg('line', { class: md ? 'grid' : 'axis', x1: m.l, x2: W - m.r, y1: y(md), y2: y(md) }, s);
      svg('text', { x: m.l - 6, y: y(md) + 4, 'text-anchor': 'end' }, s, num(md));
    }
    for (var k = 0; k <= 60; k += 10) svg('text', { x: x(k * 24), y: H - 20, 'text-anchor': 'middle' }, s, k);
    svg('text', { x: (m.l + W - m.r) / 2, y: H - 5, 'text-anchor': 'middle' }, s, 'Days from spud');
    svg('text', { x: 6, y: 11 }, s, 'MD (m)');
    ops.forEach(function (o) {
      if (o.npt) svg('rect', { class: 'npt-op', x: x(o.tStartHr), y: y1 - 5, width: Math.max(1.5, x(opEnd(o)) - x(o.tStartHr)), height: 5 }, s);
    });

    var plan = data.plan.depthCurve.map(function (p, i) { return (i ? 'L' : 'M') + x(p.days * 24).toFixed(1) + ' ' + y(p.mdM).toFixed(1); }).join('');
    svg('path', { class: 'plan', d: plan, 'clip-path': 'url(#c-plot)' }, s);
    var path = '', side = null;
    knots.forEach(function (p, i) {
      var move = !i || knots[i - 1].seg !== p.seg;
      if (i && move) side = [knots[i - 1], p];
      path += (move ? 'M' : 'L') + x(p.t).toFixed(1) + ' ' + y(p.md).toFixed(1);
    });
    svg('path', { class: 'actual ghost', d: path }, s);
    if (side) {
      svg('line', { class: 'sidetrack', x1: x(side[0].t), x2: x(side[1].t), y1: y(side[0].md), y2: y(side[1].md) }, s);
      svg('text', { class: 'lbl', x: x(side[1].t) + 4, y: y(side[1].md) - 8 }, s, 'Sidetrack');
    }
    svg('path', { class: 'actual', d: path, 'clip-path': 'url(#c-done)' }, s);

    SHOES.forEach(function (c) {
      var ev = data.events.filter(function (e) { return e.id === c[0]; })[0];
      var cs = data.wellbore.casing.filter(function (e) { return e.id === c[1]; })[0];
      if (!ev || !cs) return;
      var cx = x(ev.tHr), cy = y(cs.shoeMDm);
      svg('path', { class: 'shoe', d: 'M' + (cx - 4) + ' ' + (cy - 5) + 'v10l8 -5z' }, s);
      var nearAxis = cx - 24 < m.l;
      svg('text', { class: 'lbl', x: nearAxis ? m.l + 3 : cx, y: cy + 18, 'text-anchor': nearAxis ? 'start' : 'middle' }, s, c[2]);
    });

    var hover = svg('line', { class: 'hover', y1: y0, y2: y1, visibility: 'hidden' }, s);
    var head = svg('line', { class: 'playhead', y1: y0, y2: y1 }, s);
    var dot = svg('circle', { class: 'dot', r: 6 }, s);
    host.replaceChildren(s);

    chart = {
      timeAt: function (clientX) { return clamp((clientX - host.getBoundingClientRect().left - m.l) / (W - m.l - m.r), 0, 1) * xMax; },
      hover: function (t) {
        if (t == null) return hover.setAttribute('visibility', 'hidden');
        hover.setAttribute('visibility', 'visible'); hover.setAttribute('x1', x(t)); hover.setAttribute('x2', x(t));
      },
      update: function () {
        var px = x(state.t);
        done.setAttribute('width', px);
        head.setAttribute('x1', px); head.setAttribute('x2', px);
        dot.setAttribute('cx', px); dot.setAttribute('cy', y(state.holeMD));
      }
    };
    chart.update();
  }

  /* ---------- timeline ---------- */
  function drawTimeline() {
    var pos = function (t) { return t / T_END * 100 + '%'; }, phases = [];
    days.forEach(function (d) {
      var dual = d.wellbore === 'dual_lateral';
      var key = dual ? 'Completion' : d.holeSection + (d.wellbore === 'main' ? ' Section' : ' ' + BORES[d.wellbore]);
      var p = phases[phases.length - 1];
      if (p && p.key === key) p.t1 = d._t1; else phases.push({ key: key, brief: dual ? 'Compl.' : d.holeSection, t0: d._t0, t1: d._t1 });
    });
    phases.forEach(function (p) {
      var n = el('span', '', p.key);
      n.dataset.key = p.key; n.dataset.brief = p.brief;
      n.style.left = pos(p.t0); n.style.width = pos(p.t1 - p.t0);
      add($('scrub-phases'), n);
    });
    ops.forEach(function (o) {
      if (!o.npt) return;
      var n = el('i', 'npt'); n.style.left = pos(o.tStartHr); n.style.width = pos(o.durationHr);
      add($('scrub-track'), n);
    });
    days.forEach(function (d, i) {
      if (i % 7 && i !== days.length - 1) return;
      if (days.length - 1 - i < 5 && i !== days.length - 1) return;
      var n = el('span', '', shortDate(d._t0));
      if (i === days.length - 1) { n.style.right = 0; } else n.style.left = pos(d._t0);
      add($('scrub-ticks'), n);
    });
    var s = $('scrub');
    s.setAttribute('aria-valuemin', 0);
    s.setAttribute('aria-valuemax', T_END);
  }

  // Use the longest phase label that fits, or none.
  function fitPhases() {
    Array.prototype.forEach.call($('scrub-phases').children, function (n) {
      [n.dataset.key, n.dataset.brief, ''].some(function (txt) { n.textContent = txt; return n.scrollWidth <= n.clientWidth; });
    });
  }

  /* ---------- input ---------- */
  function showTip(text, cx, cy) {
    var tip = $('tip');
    tip.textContent = text; tip.hidden = false;
    var r = tip.getBoundingClientRect();
    tip.style.left = clamp(cx + 14, 4, innerWidth - r.width - 4) + 'px';
    tip.style.top = (cy - r.height - 12 < 4 ? cy + 16 : cy - r.height - 12) + 'px';
  }
  function hideTip() { $('tip').hidden = true; }
  function tipFor(t) {
    var o = ops[findAt(ops, t, function (q) { return q.tStartHr; })], d = o._day;
    return longDate(d.date) + ' ' + clock(t) + ' (Day ' + d.dayNo + ')\nHole depth ' + num(holeAt(t), 0) + ' m MD\n' + opName(o) +
      (d.timeSummary.nptHr ? '\nNPT this day ' + num(d.timeSummary.nptHr) + ' h' : '');
  }
  // Click or drag to seek, hover to inspect. Used by the chart and the timeline.
  function scrubber(node, timeAt) {
    var drag = false;
    node.addEventListener('pointerdown', function (e) {
      if (e.button) return;
      drag = true; node.setPointerCapture(e.pointerId); seek(timeAt(e.clientX));
    });
    node.addEventListener('pointermove', function (e) {
      var t = timeAt(e.clientX);
      if (drag) seek(t);
      chart && chart.hover(t);
      showTip(tipFor(t), e.clientX, e.clientY);
    });
    ['pointerup', 'pointercancel'].forEach(function (k) { node.addEventListener(k, function () { drag = false; }); });
    node.addEventListener('pointerleave', function () { hideTip(); chart && chart.hover(null); });
  }
  function bind() {
    $('b-play').addEventListener('click', function () { play(!state.playing); });
    $('b-step-prev').addEventListener('click', function () { stepBy(-1); });
    $('b-step-next').addEventListener('click', function () { stepBy(1); });
    $('b-day-prev').addEventListener('click', function () { dayBy(-1); });
    $('b-day-next').addEventListener('click', function () { dayBy(1); });
    SPEEDS.forEach(function (s) {
      var b = el('button', '', s + 'x'); b.type = 'button'; b.dataset.s = s;
      b.title = s * HOURS_PER_SEC + ' rig hours per second';
      b.addEventListener('click', function () { setSpeed(s); });
      add($('speeds'), b);
    });
    setSpeed(1);
    scrubber($('chart'), function (cx) { return chart ? chart.timeAt(cx) : state.t; });
    scrubber($('scrub'), function (cx) { var r = $('scrub').getBoundingClientRect(); return clamp((cx - r.left) / r.width, 0, 1) * T_END; });

    document.addEventListener('keydown', function (e) {
      if (e.ctrlKey || e.metaKey || e.altKey || document.querySelector('dialog[open]')) return;
      var tag = e.target.tagName;
      if (e.key === ' ') { if (tag === 'BUTTON' || tag === 'SUMMARY') return; play(!state.playing); }
      else if (e.key === 'ArrowRight') (e.shiftKey ? dayBy : stepBy)(1);
      else if (e.key === 'ArrowLeft') (e.shiftKey ? dayBy : stepBy)(-1);
      else if (e.key === 'Home') seek(0);
      else if (e.key === 'End') seek(T_END);
      else return;
      e.preventDefault();
    });
    // Flags show their note on hover, focus and tap.
    function flagTip(e) {
      var f = e.target.closest && e.target.closest('[data-tip]');
      if (f) { var r = f.getBoundingClientRect(); showTip(f.dataset.tip, r.left - 200, r.top); }
    }
    ['pointerover', 'focusin', 'click'].forEach(function (k) { $('detail').addEventListener(k, flagTip); });
    ['pointerout', 'focusout'].forEach(function (k) { $('detail').addEventListener(k, hideTip); });
    new ResizeObserver(drawChart).observe($('chart'));
    new ResizeObserver(fitPhases).observe($('scrub'));
  }

  /* ---------- start ---------- */
  function start(json) {
    build(json);
    var w = json.well;
    document.title = w.name + ' Interactive DDR';
    $('well-name').textContent = w.name + (w.alias ? ' (' + w.alias + ')' : '');
    $('well-meta').textContent = [w.type, w.field + ' Field', 'Rig ' + w.contractor + ' ' + w.rig].join(', ');
    drawTimeline();
    drawChart();
    bind();
    seek(0);
    $('loader').hidden = true;
  }
  function fail(msg) { $('loader-msg').textContent = msg; $('loader-help').hidden = false; }

  window.DDR = {
    state: state,
    get data() { return data; },
    subscribe: function (fn) { listeners.push(fn); if (state.op) fn(state); },
    seek: function (t) { seek(t); },
    play: function (on) { play(on); },
    holeAt: function (t) { return holeAt(t); },
    // For telemetry.js and schematic.js
    setPacer: function (fn) { pacer = fn; },
    hoursPerSec: HOURS_PER_SEC,
    assumedTops: ASSUMED_TOPS,
    ui: {
      el: el, add: add, num: num, range: range, clock: clock, endClock: endClock, shortDate: shortDate, longDate: longDate, opName: opName,
      opEnd: opEnd, bhaKey: bhaKey, nptUntil: nptUntil, parameters: parameters, showTip: showTip, hideTip: hideTip, end: function () { return T_END; }
    }
  };

  $('pick').addEventListener('change', function () {
    var f = this.files[0];
    if (f) f.text().then(JSON.parse).then(start).catch(function () { fail('This file is not a valid data.json'); });
  });
  fetch('./data.json', { cache: 'no-cache' })
    .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
    .then(start)
    .catch(function (e) { console.error(e); fail('data.json could not be loaded'); });
})();
