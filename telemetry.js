/* Interactive DDR: telemetry HUD, 24-hour breakdown, Smart Slow-Mo, auto-zoom, summary card and legend (Phase 4).
   Reads window.DDR and window.DDRSchematic. Reported ranges are shown as reported; only depth, NPT and time run as counters. */
(function () {
  'use strict';
  var DDR = window.DDR, U = DDR.ui, el = U.el, add = U.add, num = U.num, SCH = window.DDRSchematic;
  var $ = function (id) { return document.getElementById(id); };
  var calm = matchMedia('(prefers-reduced-motion: reduce)');
  var st = null, data = null, slowOn = true, zoomOn = true;

  /* ---------- time categories, from the DDR operation code ---------- */
  var CATS = [
    { id: 'drill', name: 'Drilling', note: 'Drilling, reaming, window milling', ink: '#04150c' },
    { id: 'trip', name: 'Tripping / Handling', note: 'POOH, RIH, wiper trips, P/U and L/D, whipstock and bridge plug runs', ink: '#03101f' },
    { id: 'casing', name: 'Casing / Cementing', note: 'Casing, cementing, WOC, wellhead, BOP, drill out cement, CBL', ink: '#06191b' },
    { id: 'compl', name: 'Completion / Testing', note: 'DST, acidizing, flowback, packer, tubing, Christmas Tree', ink: '#ffffff' },
    { id: 'eval', name: 'Logging / FIT / Survey', note: 'PCL logging, FIT, deviation survey', ink: '#1f0a18' },
    { id: 'circ', name: 'Circulation / Rig Service', note: 'Circulation, displacement, slip and cut, maintenance', ink: '#ffffff' },
    { id: 'npt', name: 'NPT: Downhole Trouble', note: 'Coded C51', ink: '#ffffff' },
    { id: 'repair', name: 'NPT: Repair', note: 'Coded C53', ink: '#1c1402' }
  ];
  var BY = {}, COLOR = {};
  CATS.forEach(function (c) { BY[c.id] = c; COLOR[c.id] = getComputedStyle(document.documentElement).getPropertyValue('--c-' + c.id).trim(); });
  function catOf(o) {
    var c = o.code || '';
    if (o.npt) return o.activity === 'NPT_REPAIR' ? 'repair' : 'npt';
    if (/^C0[23]$/.test(c) || o.activity === 'WINDOW_MILLING') return 'drill';
    if (/^C6/.test(c)) return 'compl';
    if (/^C(04|041|13|16)$/.test(c) || /^(WHIPSTOCK|BRIDGE_PLUG)$/.test(o.activity)) return 'trip';
    if (/^C3|^C40/.test(c)) return 'casing';
    if (/^C(12|2\d)/.test(c)) return 'eval';
    return 'circ';
  }
  function dayHours(d) {
    var h = {};
    d.operations.forEach(function (o) { var c = catOf(o); h[c] = (h[c] || 0) + o.durationHr; });
    return h;
  }
  function midnight(d) { return d._i * 24 - (24 - firstHr()); }
  // Hours reported on the spud day (spud was at 14:00, so the first report holds 10 h).
  function firstHr() { return data.days[0]._t1; }

  /* ---------- Smart Slow-Mo and auto-zoom ---------- */
  // Seconds a key step should last at 1x. Steps that already last longer are left alone.
  function holdSec(o) {
    if (o.activity === 'CEMENTING') return 8;
    if (o.activity === 'RUN_CASING' || o.code === 'C62') return 5;
    if (o.npt || /^C6/.test(o.code || '') || /^(LINER_HANGER_SET|CASING_TEST)$/.test(o.activity)) return 4;
    return 0;
  }
  function pace(o) {
    var s = slowOn ? holdSec(o) : 0, normal = DDR.hoursPerSec * DDR.state.speed;
    // Faster speeds shorten the hold less than in proportion, so key steps stay readable at 4x.
    return s ? Math.min(normal, o.durationHr / (s / Math.sqrt(DDR.state.speed))) : normal;
  }
  function wantsZoom(o) { return o.npt || o.activity === 'CEMENTING' || o.activity === 'LINER_HANGER_SET' || /^C6/.test(o.code || ''); }
  function focus() {
    var o = st.op, slow = st.playing && pace(o) < DDR.hoursPerSec * st.speed * .98;
    // A step that flashes by is not worth a camera move.
    var z = zoomOn && wantsZoom(o) && (!st.playing || o.durationHr / pace(o) > 1.2);
    SCH.zoom(z ? ($('viewport').clientWidth < 660 ? 1.35 : 1.5) : 1);
    $('focus').classList.toggle('on', z || slow);
    if (z || slow) {
      $('focus').style.setProperty('--fc', COLOR[catOf(o)]);
      $('focus-chip').textContent = [slow ? 'Smart Slow-Mo' : '', z ? 'Auto-Zoom' : ''].filter(Boolean).join(' + ') + ': ' + U.opName(o);
    }
  }
  function toggle(btn, on) { btn.setAttribute('aria-pressed', String(on)); btn.querySelector('b').textContent = on ? 'ON' : 'OFF'; }

  /* ---------- HUD ---------- */
  var tvdFix = {};
  // Survey TVD is nudged to meet the TVD printed in the daily reports, linearly between report depths.
  function buildTvd() {
    ['lower', 'upper'].forEach(function (b) {
      var L = [{ md: 0, r: 0 }];
      data.days.forEach(function (d) {
        var md = d.depth.endMDm, tvd = d.depth.endTVDm;
        if (tvd == null || md <= L[L.length - 1].md || (d.wellbore === 'upper_lateral') !== (b === 'upper') && !(b === 'upper' && md < 2029)) return;
        L.push({ md: md, r: tvd - SCH.tvdAt(b, md) });
      });
      tvdFix[b] = L;
    });
  }
  function tvd(md) {
    var b = st.t >= 1045 ? 'upper' : 'lower', L = tvdFix[b], i = 1, v = SCH.tvdAt(b, md);
    if (v == null || !L) return null;
    while (i < L.length && L[i].md < md) i++;
    var p = L[i - 1], q = L[i] || p;
    return v + (q === p ? p.r : p.r + (q.r - p.r) * (md - p.md) / (q.md - p.md));
  }
  function put(node, main, unit) {
    var k = main + '|' + unit;
    if (node._k === k) return;
    node._k = k;
    node.textContent = main;
    if (unit) add(node, document.createTextNode(' '), el('small', '', unit));
  }
  function text(node, s) { if (node._k !== s) { node._k = s; node.textContent = s; node.title = s; } }

  // Counters glide to a new value after a jump and follow playback directly.
  var shown = {}, raf = 0, prev = 0;
  function glide(key, target, dt) {
    var v = shown[key];
    if (v == null || calm.matches || Math.abs(target - v) < glide.eps[key]) return (shown[key] = target);
    moving = true;
    return (shown[key] = v + (target - v) * (1 - Math.exp(-dt * 14)));
  }
  glide.eps = { md: .5, tvd: .05, mw: .002, npt: .01, t: .1 };
  var moving = false;
  function frame(now) {
    raf = 0;
    var dt = prev ? Math.min(.1, (now - prev) / 1000) : .016;
    prev = now; moving = false;
    var t = st.t, end = U.end(), v = tvd(st.holeMD), tip = SCH.tip;
    put($('r-md'), num(glide('md', st.holeMD, dt), 0), 'm');
    if (v == null) put($('h-tvd'), '–', ''); else put($('h-tvd'), num(glide('tvd', v, dt), 0), 'm');
    text($('r-tip'), !tip || !tip.name ? '' : tip.md < 1 ? 'String at surface' : tip.name + ' at ' + num(tip.md, 0) + ' m');
    var mc = SCH.mw;
    if (mc) {
      put($('h-mw'), glide('mw', mc.mwSG, dt).toFixed(2), 'SG');
      text($('h-mw-sub'), (mc.time ? 'Check ' + (mc.time.slice(0, 10) === st.day.date ? '' : U.longDate(mc.time.slice(0, 10)).slice(0, -5) + ' ') + mc.time.slice(11, 16) : 'Daily report') + (mc.fluidType ? ', ' + mc.fluidType : ''));
    }
    var npt = U.nptUntil(t);
    put($('r-npt'), glide('npt', npt, dt).toFixed(2), 'h');
    var tt = glide('t', t, dt);
    put($('h-prog'), num(tt, 0), '/ ' + num(end) + ' h (' + (t / end * 100).toFixed(1) + '%)');
    $('h-prog-fill').style.width = t / end * 100 + '%';
    if (st.playing || moving || SCH.tip !== tip) kick(); else prev = 0;
  }
  function kick() { if (!raf) raf = requestAnimationFrame(frame); }

  function drawParams() {
    var p = U.parameters(), r = p.rows[0], r2 = p.rows[1], step = /this step$/.test(p.source) && !/^No/.test(p.source);
    [['wob', 'kN'], ['rpm', 'rpm'], ['rop', 'm/h']].forEach(function (k) {
      var n = $('h-' + k[0]), v = r[k[0]], motor = '';
      if (v && k[0] === 'rpm' && v.indexOf(' + ') > 0) { motor = ' + ' + v.split(' + ')[1]; v = v.split(' + ')[0]; }
      put(n, v || '–', v ? k[1] : '');
      n.classList.toggle('stale', !v || !step);
      var sub = !v ? 'Not reported' : step ? 'This step' : 'Day bit record';
      if (r.mode) sub = (v ? '' : 'No ') + (r.mode === 'slide' ? 'Slide' : 'Rotary') + (r2 ? '. ' + (r2.mode === 'slide' ? 'Slide ' : 'Rotary ') + (r2[k[0]] || 'not reported') : '');
      if (motor) sub = motor.trim() + (r.mode ? '. ' + sub : '');
      text($('h-' + k[0] + '-sub'), sub);
      n.parentNode.title = p.source;
    });
  }
  function drawNpt() {
    var h = st.day.timeSummary.nptHr, box = $('r-npt-box');
    box.classList.toggle('day-npt', h > 0);
    box.classList.toggle('now-npt', st.op.npt);
    text($('h-npt-sub'), st.op.npt ? 'NPT in progress' : h ? num(h) + ' h on this day' : 'None on this day');
  }

  /* ---------- 24-hour breakdown ---------- */
  var segs = [];
  function drawDay() {
    var d = st.day, m0 = midnight(d), box = $('day-segs'), W = $('day-bar').clientWidth, h = dayHours(d);
    $('day-title').replaceChildren(el('span', '', '24-Hour Breakdown, '), U.longDate(d.date));
    box.replaceChildren();
    segs = d.operations.map(function (o) {
      var c = catOf(o), n = el('div', 'seg'), px = o.durationHr / 24 * W - 2;
      n.style.left = (o.tStartHr - m0) / 24 * 100 + '%';
      n.style.width = 'max(2px, calc(' + o.durationHr / 24 * 100 + '% - 2px))';
      n.style.background = COLOR[c]; n.style.color = BY[c].ink;
      var name = U.opName(o);
      if (name.length * 6.4 + 10 < px) n.textContent = name; else n.style.padding = 0;
      box.appendChild(n);
      return { o: o, n: n };
    });
    $('day-legend').replaceChildren.apply($('day-legend'), CATS.map(function (c) {
      var sw = el('span', 'sw'), li = add(el('li', h[c.id] ? '' : 'off'), sw, document.createTextNode(c.name + (h[c.id] ? ' ' + num(h[c.id]) + ' h' : '')));
      sw.style.background = COLOR[c.id]; li.title = c.note;
      return li;
    }));
    $('day-bar').setAttribute('aria-label', CATS.filter(function (c) { return h[c.id]; }).map(function (c) { return c.name + ' ' + num(h[c.id]) + ' h'; }).join(', '));
  }
  function markOp() { segs.forEach(function (s) { s.n.classList.toggle('on', s.o === st.op); }); }
  function bindDay() {
    var bar = $('day-bar'), drag = null;
    for (var h = 0; h <= 24; h += 2) { var n = el('span', '', (h < 10 ? '0' : '') + h + ':00'); n.style.left = h / 24 * 100 + '%'; $('day-ticks').appendChild(n); }
    bar.setAttribute('role', 'img');
    function timeAt(e, d) {
      var r = bar.getBoundingClientRect(), t = midnight(d) + Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * 24;
      return Math.min(d._t1 - .001, Math.max(d._t0, t));               // stay on the day that is shown
    }
    bar.addEventListener('pointerdown', function (e) { if (e.button) return; drag = st.day; bar.setPointerCapture(e.pointerId); DDR.seek(timeAt(e, drag)); });
    bar.addEventListener('pointermove', function (e) {
      if (drag) DDR.seek(timeAt(e, drag));
      var r = bar.getBoundingClientRect(), t = midnight(st.day) + (e.clientX - r.left) / r.width * 24;
      if (t < st.day._t0) return U.showTip('Before spud (28 Jan 2026 14:00)', e.clientX, e.clientY);
      if (t > st.day._t1) return U.showTip('After rig release (5 Apr 2026 20:00)', e.clientX, e.clientY);
      var o = st.day.operations.filter(function (q) { return t >= q.tStartHr && t <= U.opEnd(q); })[0];
      if (o) U.showTip(U.opName(o) + ' (' + BY[catOf(o)].name + ')\n' + span(o) + ', ' + num(o.durationHr) + ' h\n' + o.description, e.clientX, e.clientY);
    });
    ['pointerup', 'pointercancel'].forEach(function (k) { bar.addEventListener(k, function () { drag = null; }); });
    bar.addEventListener('pointerleave', U.hideTip);
    var w = 0;
    new ResizeObserver(function () { if (st && bar.clientWidth !== w) { w = bar.clientWidth; drawDay(); markOp(); } }).observe(bar);
  }
  function span(o) { return U.clock(o.tStartHr) + '–' + U.endClock(U.opEnd(o)); }

  /* ---------- summary card ---------- */
  // Widest reported range over the day's drilling steps, by mode. Falls back to the bit record.
  function dayParams(d) {
    var by = {}, order = [];
    d.operations.forEach(function (o) {
      (o.parameters || []).forEach(function (p) {
        if (!p.wobKN && !p.ropMPerHr) return;
        var m = p.mode === 'slide' ? 'Slide' : p.mode ? 'Rotary' : '', g = by[m];
        if (!g) { g = by[m] = { motor: [] }; order.push(m); }
        ['wobKN', 'rpmSurface', 'ropMPerHr'].forEach(function (k) {
          (p[k] || []).forEach(function (v) { if (v != null) g[k] = g[k] ? [Math.min(g[k][0], v), Math.max(g[k][1], v)] : [v, v]; });
        });
        if (p.rpmMotor) g.motor.push(p.rpmMotor);
      });
    });
    function line(m, w, r, v) { return (m ? m + ': ' : '') + 'WOB ' + (w ? w + ' kN' : 'not reported') + ', RPM ' + (r || 'not reported') + ', ROP ' + (v ? v + ' m/h' : 'not reported'); }
    if (order.length) return order.map(function (m) {
      var g = by[m], mo = g.motor.length ? ' + ' + U.range([Math.min.apply(null, g.motor), Math.max.apply(null, g.motor)]) + ' motor' : '';
      return line(m, U.range(g.wobKN), g.rpmSurface ? U.range(g.rpmSurface) + mo : mo.slice(3), U.range(g.ropMPerHr));
    });
    var b = d.bits.filter(function (x) { return (x.wobKN && x.wobKN.raw) || (x.rpm && x.rpm.raw); }).pop();
    return b ? [line('Bit record, run ' + b.run, b.wobKN && b.wobKN.raw, b.rpm && b.rpm.raw, null)] : [];
  }
  function summary() {
    var d = st.day, w = data.well, h = dayHours(d), S = d.summary || {}, last = d._i === data.days.length - 1;
    var mw = d.mudChecks.filter(function (c) { return c.mwSG != null; }), sg = mw.map(function (c) { return c.mwSG; });
    var m = function (v, dp) { return v == null ? 'Not reported' : num(v, dp) + ' m'; };
    var cs = d.casing || {}, fm = d.formation || {}, facts = [], notes = [];
    var fit = data.events.filter(function (e) { return /^fit-/.test(e.id) && e.tHr <= d._t1; }).pop();
    facts.push(['Hole Section', ((d.holeSection || '') + ' ' + ({ main: 'Main Bore', lower_lateral: 'Lower Lateral', upper_lateral: 'Upper Lateral', dual_lateral: 'Dual Lateral' }[d.wellbore] || '')).trim()]);
    if (cs.last) facts.push(['Last Casing', cs.last + (cs.shoeMDm ? ', shoe ' + num(cs.shoeMDm) + ' m' : '')]);
    if (fm.name) facts.push(['Formation Top', fm.name.replace(/\/\s+/g, '/') + ', ' + num(fm.topMDm) + ' m MD' + (d.wellbore === 'upper_lateral' ? ' (assumed from main bore)' : '')]);
    facts.push(['Mud', mw.length ? U.range([Math.min.apply(null, sg), Math.max.apply(null, sg)]) + ' SG' + (mw[0].fluidType ? ', ' + mw[0].fluidType : '') : 'Not reported']);
    if (fit) { facts.push(['Last FIT', fit.data.emwSG.toFixed(2) + ' SG EMW, ' + fit.title.replace('FIT ', '')]); if (fit.dataCheck) notes.push(fit.dataCheck.note); }
    var par = dayParams(d);
    facts.push(['Drilling Parameters', par.length ? par.join('\n') : 'Not reported']);
    var runs = (d.bha && d.bha.runs) || [];
    facts.push(['BHA', runs.length ? runs.map(function (r) { return 'No. ' + r.bhaNo + ': ' + U.bhaKey(r.assembly || '').join(' + '); }).join('\n') : 'Not reported']);
    if (d.directional && d.directional.dataCheck) notes.push(d.directional.dataCheck.note);
    if (d.date === '2026-04-05') notes.push('No daily report was issued for this day. Operations come from the Time Analysis workbook.');
    return {
      well: w.name + (w.alias ? ' (' + w.alias + ')' : ''), meta: [w.type, w.field + ' Field', 'Rig ' + w.contractor + ' ' + w.rig].join(', '),
      date: U.longDate(d.date), report: (d.reportNo == null ? 'No daily report issued' : 'Report No. ' + d.reportNo) + ', Day ' + d.dayNo + ' of ' + data.days.length,
      kpi: [['MD at ' + U.endClock(d._t1), m(d.depth.endMDm)], ['TVD', m(d.depth.endTVDm)], ['Progress', m(d.depth.progressM)], ['NPT this day', num(d.timeSummary.nptHr) + ' h', d.timeSummary.nptHr > 0],
        ['Cumulative NPT', num(U.nptUntil(d._t1)) + ' h'], ['Well Time', num(d._t1) + ' / ' + num(U.end()) + ' h']],
      facts: facts, notes: notes, next: last ? null : S.next24HrForecast,
      cats: CATS.filter(function (c) { return h[c.id]; }).map(function (c) { return { c: c, h: h[c.id] }; }),
      ops: d.operations.map(function (o) { return { o: o, time: span(o), h: num(o.durationHr), cat: BY[catOf(o)].name, name: U.opName(o), x: o.description }; }),
      at: st.t >= U.end() ? 'Well completed, rig released' : U.shortDate(st.t) + ' ' + U.clock(st.t) + ', ' + U.opName(st.op) + ', hole depth ' + num(st.holeMD, 0) + ' m MD'
    };
  }
  function facts(list) {
    var dl = el('dl', 'facts');
    list.forEach(function (f) { var dd = el('dd', '', f[1]); dd.style.whiteSpace = 'pre-line'; add(dl, el('dt', '', f[0]), dd); });
    return dl;
  }
  var current = null;
  function openSnap() {
    DDR.play(false);
    var s = current = summary(), card = $('card'), m0 = midnight(st.day), pic = SCH.picture();
    var title = el('h2', '', s.well); title.id = 'snap-title';
    var kpi = el('dl', 'kpi');
    s.kpi.forEach(function (k) { add(kpi, add(el('div'), el('dt', '', k[0]), el('dd', k[2] ? 'bad' : '', k[1]))); });
    var left = add(el('div'), el('h3', '', 'Engineering Summary'), facts(s.facts)), right = el('div');
    if (pic) { var img = el('img'); img.alt = 'Rig and wellbore schematic at ' + s.at; img.src = pic.url; add(right, img, el('p', 'm', 'At ' + s.at)); }
    var strip = el('div', 'strip'), cats = el('ul', 'cats'), table = el('table'), head = el('tr');
    s.ops.forEach(function (r) { var i = el('i'); i.style.left = (r.o.tStartHr - m0) / 24 * 100 + '%'; i.style.width = r.o.durationHr / 24 * 100 + '%'; i.style.background = COLOR[catOf(r.o)]; add(strip, i); });
    s.cats.forEach(function (c) { var sw = el('span', 'sw'); sw.style.background = COLOR[c.c.id]; add(cats, add(el('li'), sw, document.createTextNode(c.c.name + ' ' + num(c.h) + ' h'))); });
    ['Time', 'Hours', 'Operation', 'Description'].forEach(function (t) { add(head, el('th', '', t)); });
    add(table, head);
    s.ops.forEach(function (r) { add(table, add(el('tr', r.o.npt ? 'bad' : ''), el('td', 'w', r.time), el('td', 'w', r.h), el('td', 'w', r.name + (r.o.npt ? ' (NPT)' : '')), el('td', '', r.x))); });
    card.replaceChildren(
      add(el('header'), add(el('div'), title, el('p', 'm', s.meta)), add(el('div'), el('h2', '', s.date), el('p', 'm', s.report))),
      kpi, add(el('div', 'two'), left, right), el('h3', '', '24-Hour Breakdown'), strip, cats, el('h3', '', 'Operations'), table);
    if (s.next) add(card, el('h3', '', 'Next 24 h Forecast'), el('p', '', s.next));
    add(card, el('footer', '', (s.notes.length ? 'Data checks: ' + s.notes.join(' ') + ' ' : '') + 'Source: daily drilling reports. WOB, RPM and ROP are reported ranges. Schematic is not to scale except TVD.'));
    $('snap-msg').textContent = 'Playback paused';
    $('snap').showModal();
    $('snap').scrollTop = 0;
  }
  function asText(s) {
    return [s.well, s.meta, s.date + ', ' + s.report, ''].concat(s.kpi.map(function (k) { return k[0] + ': ' + k[1]; }), '',
      s.facts.map(function (f) { return f[0] + ': ' + f[1].replace(/\n/g, '; '); }), '', '24-Hour Breakdown: ' + s.cats.map(function (c) { return c.c.name + ' ' + num(c.h) + ' h'; }).join(', '), '', 'Operations:',
      s.ops.map(function (r) { return r.time + '  ' + r.h + ' h  ' + r.name + (r.o.npt ? ' (NPT)' : '') + ': ' + r.x; }), s.next ? ['', 'Next 24 h Forecast: ' + s.next] : [], s.notes.length ? ['', 'Data checks: ' + s.notes.join(' ')] : []).join('\n');
  }
  // The same content as simple tables, so it pastes cleanly into Word or an email.
  function asHtml(s) {
    var esc = function (t) { return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/\n/g, '<br>'); };
    var rows = function (list, th) {
      return '<table style="border-collapse:collapse;font:10pt Arial">' + list.map(function (r, i) {
        var t = th && !i ? 'th' : 'td';
        return '<tr>' + r.map(function (c) { return '<' + t + ' style="border:1px solid #b8c2ca;padding:3px 7px;text-align:left;vertical-align:top">' + esc(c) + '</' + t + '>'; }).join('') + '</tr>';
      }).join('') + '</table>';
    };
    return '<div style="font:10pt Arial"><h2 style="font-size:14pt;margin:0">' + esc(s.well) + '</h2><p>' + esc(s.meta) + '<br><b>' + esc(s.date) + '</b>, ' + esc(s.report) + '</p>' +
      rows([s.kpi.map(function (k) { return k[0]; }), s.kpi.map(function (k) { return k[1]; })], true) + '<br>' + rows(s.facts) + '<p><b>24-Hour Breakdown:</b> ' +
      esc(s.cats.map(function (c) { return c.c.name + ' ' + num(c.h) + ' h'; }).join(', ')) + '</p>' +
      rows([['Time', 'Hours', 'Operation', 'Description']].concat(s.ops.map(function (r) { return [r.time, r.h, r.name + (r.o.npt ? ' (NPT)' : ''), r.x]; })), true) +
      (s.next ? '<p><b>Next 24 h Forecast:</b> ' + esc(s.next) + '</p>' : '') + (s.notes.length ? '<p>Data checks: ' + esc(s.notes.join(' ')) + '</p>' : '') + '</div>';
  }
  function copy() {
    var plain = asText(current), done = function () { $('snap-msg').textContent = 'Summary copied. Paste it into Word, Excel or an email.'; };
    function fallback() {
      var a = el('textarea'); a.value = plain; $('snap').appendChild(a); a.select();
      var ok = document.execCommand('copy'); a.remove();
      if (ok) done(); else $('snap-msg').textContent = 'The browser blocked copying. Use Print / Save as PDF instead.';
    }
    if (!navigator.clipboard || !window.ClipboardItem) return fallback();
    navigator.clipboard.write([new ClipboardItem({ 'text/plain': new Blob([plain], { type: 'text/plain' }), 'text/html': new Blob([asHtml(current)], { type: 'text/html' }) })]).then(done, fallback);
  }

  /* ---------- legend ---------- */
  function buildLegend() {
    var box = $('legend'), title = el('h2', '', 'Legend'), x = el('button', '', 'Close'), cols = el('div', 'cols');
    title.id = 'legend-title'; x.type = 'button';
    x.addEventListener('click', function () { box.close(); });
    function group(name, items) {
      var ul = el('ul');
      items.forEach(function (i) {
        var k = el('i'), t = el('span', '', i[1]);
        k.style.background = i[0];
        if (i[2]) add(t, document.createTextNode(' '), el('small', '', i[2]));
        add(ul, add(el('li'), k, t));
      });
      add(cols, add(el('section'), el('h3', '', name), ul));
    }
    group('24-Hour Breakdown', CATS.map(function (c) { return [COLOR[c.id], c.name, c.note]; }));
    group('Wellbore Schematic', [
      ['linear-gradient(#4b5661,#dfe8ee 40%,#4b5661)', 'Casing, liner, tubing'], ['linear-gradient(#5f6163,#a9aba9 40%,#55585a)', 'Cement'],
      ['linear-gradient(90deg,#3fa9e0,#58b89a,#d8953a)', 'Mud column by MW', '1.05 to 1.40 SG'], ['linear-gradient(#3c4650,#b9c6d0 40%,#3c4650)', 'Drill String and bit'],
      ['linear-gradient(#22455c,#8cc4e2 40%,#22455c)', 'MWD, LWD, SSD'], ['linear-gradient(#5a4a22,#e2c57d 40%,#5a4a22)', 'PDM, jar'],
      ['linear-gradient(#1f4f4a,#84d6c8 40%,#1f4f4a)', 'RSS, TR-SCSSSV'], ['linear-gradient(#5c2f1e,#dd8d68 40%,#5c2f1e)', 'Packer, bridge plug, whipstock'],
      ['linear-gradient(#6a5a14,#f3dc74 40%,#6a5a14)', 'Logging tools'], ['#6fe0b0', 'Control Line'], ['#d7f25a', '20% HCl during acidizing'],
      ['radial-gradient(circle,#ffc24d 20%,transparent 75%)', 'NPT on this day'], ['radial-gradient(circle,#ff5a50 20%,transparent 75%)', 'NPT in progress']
    ]);
    group('Depth vs. Time', [['var(--actual)', 'Actual hole depth'], ['repeating-linear-gradient(90deg,var(--plan) 0 5px,transparent 5px 8px)', 'Planned'], ['rgba(220,60,61,.35)', 'NPT day'], ['var(--npt)', 'NPT step, also on the timeline']]);
    group('Reading the Values', [['var(--ink)', 'Bright WOB, RPM, ROP', 'reported for this step'], ['var(--ink-2)', 'Dim WOB, RPM', 'bit record of the day'], ['var(--flag)', '(assumed) or flag', 'not confirmed by the reports, hover for the note']]);
    group('Keys', [['none', 'Space', 'Play / Pause'], ['none', 'Left, Right', 'previous or next step'], ['none', 'Shift + Left, Right', 'previous or next day'], ['none', 'Home, End', 'spud or rig release']]);
    add(box, add(el('div', 'top'), title, x), cols);
  }

  /* ---------- start ---------- */
  function onState(s) {
    var first = !st, day, op;
    st = s;
    if (first) { data = DDR.data; buildTvd(); bindDay(); buildLegend(); DDR.setPacer(pace); }
    day = onState.day !== s.day; op = onState.op !== s.op;
    onState.day = s.day; onState.op = s.op;
    if (day) { drawDay(); U.hideTip(); }
    if (op) { markOp(); drawParams(); drawNpt(); }
    // Also when playback starts or stops, because that changes the pace.
    var k = s.op._i + '/' + s.playing + s.speed + slowOn + zoomOn;
    if (onState.k !== k) { onState.k = k; focus(); }
    $('day-now').style.left = Math.min(100, (s.t - midnight(s.day)) / 24 * 100) + '%';
    kick();
  }
  $('b-slow').addEventListener('click', function () { slowOn = !slowOn; toggle(this, slowOn); if (st) onState(st); });
  $('b-zoom').addEventListener('click', function () { zoomOn = !zoomOn; toggle(this, zoomOn); if (st) onState(st); });
  $('speeds').addEventListener('click', function () { if (st) onState(st); });
  $('b-snap').addEventListener('click', openSnap);
  $('b-legend').addEventListener('click', function () { $('legend').showModal(); });
  $('snap-close').addEventListener('click', function () { $('snap').close(); });
  $('snap-copy').addEventListener('click', copy);
  $('snap-print').addEventListener('click', function () { window.print(); });
  ['snap', 'legend'].forEach(function (id) { $(id).addEventListener('click', function (e) { if (e.target === this) this.close(); }); });
  DDR.subscribe(onState);
})();
