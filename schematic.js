/* Interactive DDR: 2.5D rig and wellbore schematic (Phase 3).
   Reads window.DDR only. Three SVG layers sit in #viewport:
     geology and static rig  ->  #wellbore-svg (well, string, moving rig parts)  ->  downhole detail panel.
   Sections: 1 helpers, 2 operation model, 3 trajectory, 4 drawing kit, 5 scene, 6 downhole detail, 7 frame loop. */
(function () {
  'use strict';
  var NS = 'http://www.w3.org/2000/svg';
  var STAND_M = 28.5;                    // one stand of drill pipe, for the traveling block stroke
  var STROKE_HZ = 1.1;                   // block strokes per second are capped here, or they would strobe

  /* ================= 1 helpers ================= */
  function clamp(v, a, b) { return Math.min(b, Math.max(a, v)); }
  function lerp(a, b, f) { return a + (b - a) * f; }
  function smooth(f) { f = clamp(f, 0, 1); return f * f * (3 - 2 * f); }
  function r1(v) { return Math.round(v * 10) / 10; }
  function num(v, dp) { return v.toLocaleString('en-US', { maximumFractionDigits: dp || 0 }); }
  // Attribute writes are cached, so an unchanged value never causes a repaint.
  function set(n, a) {
    var c = n._c || (n._c = {});
    for (var k in a) if (c[k] !== a[k]) { c[k] = a[k]; n.setAttribute(k, a[k]); }
    return n;
  }
  function E(p, tag, a) { var n = document.createElementNS(NS, tag); if (a) set(n, a); if (p) p.appendChild(n); return n; }
  function T(p, x, y, s, cls, anchor) {
    var n = E(p, 'text', { x: r1(x), y: r1(y) });
    if (cls) n.setAttribute('class', cls);
    if (anchor) n.setAttribute('text-anchor', anchor);
    n.textContent = s; n._s = s;
    return n;
  }
  function say(n, s) { if (n._s !== s) { n._s = s; n.textContent = s; } }
  function show(n, on) { set(n, { display: on ? 'inline' : 'none' }); }
  function rect(p, x, y, w, h, fill, more) {
    var n = E(p, 'rect', { x: r1(x), y: r1(y), width: r1(Math.max(0, w)), height: r1(Math.max(0, h)), fill: fill });
    return more ? set(n, more) : n;
  }
  function line(p, x1, y1, x2, y2, stroke, w) { return E(p, 'line', { x1: r1(x1), y1: r1(y1), x2: r1(x2), y2: r1(y2), stroke: stroke, 'stroke-width': w || 1 }); }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function hex(c) { return [1, 3, 5].map(function (i) { return parseInt(c.substr(i, 2), 16); }); }
  function mix(a, b, f) {
    var x = hex(a), y = hex(b);
    return '#' + x.map(function (v, i) { return ('0' + Math.round(lerp(v, y[i], f)).toString(16)).slice(-2); }).join('');
  }
  // Mud colour: light fluid is blue, heavy mud is amber.
  var MW_LO = 1.05, MW_HI = 1.40, MW_STOPS = ['#3fa9e0', '#58b89a', '#d8953a'];
  function mudColor(mw) {
    var f = clamp((mw - MW_LO) / (MW_HI - MW_LO), 0, 1) * 2;
    return f < 1 ? mix(MW_STOPS[0], MW_STOPS[1], f) : mix(MW_STOPS[1], MW_STOPS[2], f - 1);
  }
  function inches(s) {
    var m = s.match(/(\d+)-(\d+)\/(\d+)/);
    if (m) return +m[1] + m[2] / m[3];
    m = s.match(/(\d+)\s*"/);
    if (m) return +m[1];
    return /475/.test(s) ? 4.75 : null;
  }

  /* ================= 2 operation model ================= */
  // Every step becomes a plan: what is in the hole, its MD path, rotation and flow.
  var data, ops, plans, ev, casings, tdMD;

  function sizeName(o) { return o.replace(/X\/?O.*$/, ''); }
  // BHA string from the report -> components, bottom to top.
  function parseBha(s) {
    var parts = [], depth = 0, cur = '';
    (s + '+').split('').forEach(function (c) {
      if (c === '(') depth++;
      if (c === ')') depth--;
      if (c === '+' && depth <= 0) { if (cur.trim()) parts.push(cur.trim()); cur = ''; } else cur += c;
    });
    var RULES = [
      [/^X\/?O/i, null], [/retriev/i, 'overshot'], [/whipstock/i, 'whipstock'], [/bridge ?plug/i, 'bridgeplug'], [/logging/i, 'logging'],
      [/cone.*bit/i, 'cone'], [/mill/i, 'mill'], [/bit|^6"\s*PDC/i, 'pdc'], [/PDM/, 'pdm'], [/RSS/, 'rss'], [/scraper/i, 'scraper'],
      [/STB/, 'stb'], [/JAR/i, 'jar'], [/MWD.*LWD|LWD.*MWD/, 'lwd'], [/LWD/, 'lwd'], [/MWD/, 'mwd'], [/flex/i, 'sub'], [/NMDC|SNMDC|NM-?HWDP/, 'nmdc'],
      [/HWDP/, 'hwdp'], [/DC/, 'dc'], [/DP/, 'dp'], [/F\/V|by ?pass|sub/i, 'sub']
    ];
    var LABEL = { overshot: 'Retrieving Tool', whipstock: '7" Whipstock', bridgeplug: '7" Bridge Plug', logging: 'PCL-SLAM Tools', cone: 'Tri-cone Bit', pdc: 'PDC Bit',
      mill: 'Mill', pdm: 'PDM', rss: 'RSS', scraper: 'Scraper', stb: 'Stabilizer', jar: 'Jar', lwd: 'LWD', mwd: 'MWD', nmdc: 'NMDC', hwdp: 'HWDP', dc: 'Drill Collar', dp: 'Drill Pipe', sub: 'Float Sub' };
    var out = [], seen = {};
    parts.forEach(function (p) {
      var r = RULES.filter(function (q) { return q[0].test(p); })[0];
      if (!r || !r[1]) return;
      var type = r[1], label = LABEL[type], od = inches(p), size = (p.match(/^\d+(-\d+\/\d+)?/) || [''])[0];
      if (/MWD/.test(p) && /LWD/.test(p)) label = 'MWD / LWD';
      if (/NM-?HWDP/.test(p)) label = 'NM HWDP';
      if (/flex/i.test(p)) label = 'Flex Joint';
      if (/by ?pass/i.test(p)) label = 'By-pass Sub';
      if (/bit sub/i.test(p)) label = 'Bit Sub (F/V)';
      if (/secondary/i.test(p)) label = 'Secondary Mill';
      if (/multi/i.test(p)) label = 'Multi Mill';
      if (od && size && !/^475|"/.test(label)) label = size + '" ' + label;
      if (type === 'hwdp' || type === 'dp') label = type === 'dp' ? 'Drill Pipe' : 'HWDP';
      if (seen[label]) return;
      seen[label] = 1;
      out.push({ type: type, label: label, od: od || 5 });
    });
    // Drill pipe always closes the string at the top.
    var dp = out.filter(function (c) { return c.type === 'dp'; })[0];
    if (dp) { out.splice(out.indexOf(dp), 1); out.push(dp); }
    return out;
  }

  function comp(type, label, od) { return { type: type, label: label, od: od }; }
  var DP5 = comp('dp', '5-1/2" Drill Pipe', 5.5), DP4 = comp('dp', '4" Drill Pipe', 4);
  var TOOLS = {
    openend: { tip: 'Open End', comps: [comp('hwdp', '5" HWDP', 5), comp('dp', '5" Drill Pipe', 5)] },
    cbl: { tip: 'CBL Tool', wire: 1, comps: [comp('logging', 'CBL Tools', 3.4), comp('wire', 'Wireline', .5)] },
    wlplug: { tip: 'Bridge Plug', wire: 1, comps: [comp('bridgeplug', '7" Bridge Plug', 5.7), comp('logging', 'Setting Tool', 3.4), comp('wire', 'Wireline', .5)] },
    setting: { tip: 'Running Tool', comps: [comp('sub', 'Liner Running Tool', 6), DP5] },
    dst: { tip: 'Guide Shoe', comps: [comp('guide', 'Guide Shoe', 4.5), comp('rtts', '7" RTTS Packer', 5.9), comp('sub', 'RTTS Safety Joint', 4.6), comp('tubing', '3-1/2" DST String', 3.5)] },
    ct: { tip: 'CT', comps: [comp('nozzle', 'CT Nozzle', 2.4), comp('ct', 'Coiled Tubing', 2)] },
    completion: { tip: 'Tubing Shoe', comps: [comp('guide', 'Ball Seat, Re-entry Guide', 4.5), comp('nipple', 'Landing Nipple', 4), comp('packer', '7" WH-6 Packer', 5.9),
      comp('ssd', 'Sliding Sleeve (SSD)', 4.3), comp('sssv', 'TR-SCSSSV', 5), comp('tubing', '3-1/2" Tubing', 3.5)] }
  };
  for (var tk in TOOLS) TOOLS[tk].id = tk;
  var bhaCache = {};
  function bhaTool(run) {
    if (!run) return null;
    if (!bhaCache[run.bhaNo]) {
      var c = parseBha(run.assembly);
      var tip = { pdc: 'Bit', cone: 'Bit', mill: 'Mill', logging: 'Logging Tools', overshot: 'Retrieving Tool', bridgeplug: 'Bridge Plug', whipstock: 'Whipstock', scraper: 'Scraper', sub: 'BHA' }[c[0].type] || 'BHA';
      bhaCache[run.bhaNo] = { id: 'bha' + run.bhaNo, no: run.bhaNo, tip: tip, comps: c };
    }
    return bhaCache[run.bhaNo];
  }

  function buildModel() {
    data = window.DDR.data;
    ops = [];
    data.days.forEach(function (d) { d.operations.forEach(function (o) { ops.push(o); }); });
    ev = {};
    data.events.forEach(function (e) { ev[e.id] = e; });
    tdMD = { lower: data.well.td.lower_lateral.mdM, upper: data.well.td.upper_lateral.mdM };

    casings = data.wellbore.casing.filter(function (c) { return c.landedEvent; }).map(function (c) {
      var cm = data.wellbore.cement.filter(function (q) { return q.casing === c.id; })[0], e = ev[cm.id.replace('cement', 'cmt')];
      var o = ops.filter(function (q) { return q.id === e.sourceOperation; })[0];
      var sum = function (l) { return l.reduce(function (s, q) { return s + (q.volumeM3 || 0); }, 0); };
      return {
        id: c.id, od: c.odIn, size: c.name.split(' ')[0], name: c.name.replace(/^\S+ /, ''), top: c.topMDm, shoe: c.shoeMDm, liner: c.topMDm > 0,
        landed: ev[c.landedEvent].tHr, runStart: null,
        // The cement job is driven by the reported volumes at a constant rate.
        job: { t0: o.tStartHr, t1: e.tHr, pre: sum(cm.preflush), slurry: sum(cm.slurries), disp: cm.displacementM3, ret: cm.returnsM3.contaminated + cm.returnsM3.pure, top: cm.topMDm }
      };
    });
    // Cement left inside the casing until it is drilled out.
    casings.forEach(function (c) {
      c.drillOut = ops.filter(function (o) { return o.activity === 'DRILL_OUT_CEMENT' && o.tStartHr > c.job.t1 && o.fromMDm >= c.shoe - 60 && o.toMDm <= c.shoe + 8; });
      c.toc = c.drillOut.length ? c.drillOut[0].fromMDm : c.shoe;
    });

    var pos = 0, ct = 0, tool = null, runIx = 0, day = null, csg = null;
    plans = ops.map(function (o) {
      var d = o._day, runs = (d.bha && d.bha.runs) || [], s = o.description, a = o.activity, w, t0 = o.tStartHr, isCT = false;
      if (d !== day) { day = d; runIx = 0; }
      var from = o.fromMDm, to = o.toMDm, prev = pos;

      // MD waypoints. Logging steps can hold several passes in one description.
      if (/RIH\.? with cable (and connection|to )/i.test(s) || /RIH\. with cable/i.test(s)) w = [pos];
      else if (o.direction === 'round_trip') { var m = s.match(/to (\d+)m and/); w = [from, m ? +m[1] : 0, to]; }
      else {
        w = [];
        if (a === 'PCL_LOGGING') s.replace(/from ([\d.]+) ?m to ([\d.]+) ?m/g, function (_, x, y) { if (w[w.length - 1] !== +x) w.push(+x); w.push(+y); });
        if (!w.length) {
          if (from != null) w.push(from); else if (to != null) w.push(pos);
          if (to != null) w.push(to);
        }
        if (/POOH (the tools to surface|wireline)/i.test(s) && a !== 'PCL_LOGGING') { if (!w.length) w.push(pos); w.push(0); }
        if (!w.length) w = [pos];
      }

      // Casing and liner runs.
      var next = casings.filter(function (c) { return c.landed > t0; })[0];
      if (a === 'RUN_CASING' && next && !(csg && csg !== next && csg.liner)) {
        if (csg !== next) { csg = next; csg.runStart = t0; pos = prev = 0; if (from == null && to == null) w = [0, next.shoe]; }
        if (next.runStart === t0 && w[0] === pos && w.length < 2) w = [0, next.shoe];
        tool = null;
      }
      var inCsg = csg && t0 < csg.job.t1 + .3 && csg.runStart != null && t0 >= csg.runStart;
      if (csg && csg.liner && t0 >= ev['liner-hanger'].tHr - 1e-6 && a !== 'RUN_CASING' && inCsg) w = [csg.top];
      if (csg && !csg.liner && t0 >= csg.landed && t0 < csg.job.t1 + 6 && a !== 'TRIPPING') w = [0];

      // Pick the tool when a new string leaves surface.
      if (a === 'CT_OPERATION' || a === 'ACIDIZING') {
        isCT = true;
        var c0 = ct;
        w = from != null ? [from, to] : /Shut-in/i.test(s) && a === 'ACIDIZING' ? [ct, 0] : [a === 'ACIDIZING' ? ct : 0];
        ct = w[w.length - 1];
        w._ct = c0;
      } else if (a === 'RUN_COMPLETION') tool = TOOLS.completion;
      else if (a === 'DST_STRING' && w[0] === 0) tool = TOOLS.dst;
      else if (a === 'CEMENT_BOND_LOG') tool = TOOLS.cbl;
      else if (csg && csg.liner && t0 >= ev['liner-hanger'].tHr - 1e-6 && t0 < ev['liner-top-packer'].tHr + 5.7) tool = TOOLS.setting;
      else if (!inCsg && w[0] === 0 && (w.length > 1 || !pos)) {
        if (w.length > 1) tool = /open end/i.test(s) ? TOOLS.openend : /with cable/i.test(s) ? TOOLS.wlplug : bhaTool(runs[Math.min(runIx, runs.length - 1)]);
        else if (a === 'TRIPPING' || a === 'PIPE_HANDLING' || a === 'PCL_LOGGING') tool = bhaTool(runs[Math.min(runIx, runs.length - 1)]) || tool;
      } else if (!tool && !inCsg) tool = bhaTool(runs[0]);
      // The report can renumber the BHA while it stays in the hole.
      if (tool && tool.no && pos > 0 && runs.length && !runs.some(function (r) { return r.bhaNo === tool.no; })) tool = bhaTool(runs[0]);

      var p = { op: o, csg: inCsg ? csg : null, tool: tool, isCT: isCT };
      if (isCT) { p.ctW = w; p.w = [pos]; }
      else { p.w = w; pos = w[w.length - 1]; p.ctW = [0]; if (a === 'FLOWBACK' || a === 'WELL_KILL') ct = 0; }
      if (pos === 0 && prev > 0 && !isCT && !p.csg && tool && tool.no) runIx++;
      if (/^RUN_CASING$/.test(a) && !p.csg) p.tool = TOOLS.setting;

      var text = s + ' ' + (o.details || []).join(' ');
      p.bore = o.wellbore === 'upper_lateral' && t0 < ev['whipstock-out'].tHr - 9 ? 'upper' : 'lower';
      p.moves = p.w.length > 1 && Math.abs(p.w[p.w.length - 1] - p.w[0]) + (p.w.length > 2 ? 1 : 0) > 0;
      p.making = a === 'DRILLING' || a === 'DRILL_OUT_CEMENT' || a === 'WINDOW_MILLING' || a === 'REAMING';
      p.rot = p.making || /ream/i.test(s) || (/^CIRC/i.test(a) && /RPM: ?[1-9]/i.test(text));
      p.reverse = /revers\w* circulat/i.test(s);
      p.acid = a === 'ACIDIZING' && !/Shut-in/i.test(s);
      p.flowUp = a === 'FLOWBACK';
      p.squeeze = a === 'WELL_KILL';
      p.cement = a === 'CEMENTING' && p.csg && p.csg.job.t0 === t0;
      p.flow = p.making || p.reverse || p.acid || p.flowUp || p.squeeze || p.cement || p.rot ||
        ((a === 'CIRCULATION' || a === 'DISPLACEMENT' || (o.npt && /^Circulation/i.test(s))) && !/jet wash/i.test(s));
      p.surface = /BOP|WELLHEAD|CASING_PREP/.test(a) || /BOP stack|X-tree|X-mass/i.test(s);
      if (o.npt) p.npt = nptInfo(o);
      return p;
    });
    data.days.forEach(function (d) {
      var l = d.operations.filter(function (o) { return o.npt; });
      d._npt = l.length ? nptInfo(l[0]) : null;
    });
  }
  function nptInfo(o) {
    var s = o.description;
    if (/drawworks/i.test(s)) return { at: 'drawworks', label: 'Drawworks Repair' };
    if (/TDS|top drive/i.test(s)) return { at: 'topdrive', label: 'Top Drive Repair' };
    var md = ev['npt-wireline'].data.mdM;
    return { at: 'well', md: md, label: 'Downhole Trouble, ' + num(md, 2) + ' m' };
  }
  function along(w, f) {
    if (w.length < 2) return w[0];
    var L = 0, i, d;
    for (i = 1; i < w.length; i++) L += Math.abs(w[i] - w[i - 1]);
    if (!L) return w[0];
    f *= L;
    for (i = 1; i < w.length; i++) { d = Math.abs(w[i] - w[i - 1]); if (f <= d && d) return lerp(w[i - 1], w[i], f / d); f -= d; }
    return w[w.length - 1];
  }
  function mwAt(st) {
    var iso = new Date(Date.parse(data.well.spud + ':00Z') + st.t * 36e5).toISOString().slice(0, 16), d = st.day, c;
    for (var i = d._i; i >= 0; i--) {
      c = data.days[i].mudChecks.filter(function (q) { return q.mwSG != null; });
      if (c.length) return (i === d._i ? c.filter(function (q) { return q.time && q.time <= iso; }).pop() || c[0] : c[c.length - 1]);
    }
    return { mwSG: 1.06 };
  }
  // Fluid fronts of the cement job: fractions inside the string and up the annulus.
  function cementAt(c, t) {
    var j = c.job;
    if (t >= j.t1) return { done: true, ann: 1, a: 1, b: 1 };
    if (t < j.t0) return { ann: 0, a: 0, b: 0 };
    var V = (t - j.t0) / (j.t1 - j.t0) * (j.pre + j.slurry + j.disp);
    return { ann: clamp((V - j.pre - j.disp) / (j.slurry - j.ret), 0, 1), b: clamp((V - j.pre) / j.disp, 0, 1), a: clamp((V - j.pre - j.slurry) / j.disp, 0, 1) };
  }

  /* ================= 3 trajectory ================= */
  // Built from the reported survey stations (minimum curvature in the vertical plane), straight between gaps.
  var KOP_INC = 0.009;
  function walk(stations, start, td) {
    var R = [start], st = stations.filter(function (s) { return s.mdM > start.md + 1 && s.incDeg != null; });
    st = st.concat([{ mdM: td, incDeg: st[st.length - 1].incDeg }]);
    st.forEach(function (s) {
      var a = R[R.length - 1], i = s.incDeg * Math.PI / 180, L = s.mdM - a.md, m = (a.inc + i) / 2, h = (i - a.inc) / 2, f = Math.abs(h) < 1e-6 ? 1 : Math.sin(h) / h;
      if (L > 0) R.push({ md: s.mdM, tvd: a.tvd + L * Math.cos(m) * f, vs: a.vs + L * Math.sin(m) * f, inc: i });
    });
    return R;
  }
  function interp(R, md) {
    var i = 1;
    while (i < R.length - 1 && R[i].md < md) i++;
    var a = R[i - 1], b = R[i], f = (md - a.md) / (b.md - a.md), inc = lerp(a.inc, b.inc, f), m = (a.inc + inc) / 2, L = md - a.md;
    return { md: md, tvd: a.tvd + L * Math.cos(m), vs: a.vs + L * Math.sin(m), inc: inc };
  }
  var traj, KO;
  function buildTrajectory() {
    var S = data.surveys, kop = data.well.kopMDm;
    KO = data.wellbore.sidetrack.window.topMDm;
    var lo = [{ md: 0, tvd: 0, vs: 0, inc: 0 }].concat(walk(S.lower_lateral.filter(function (s) { return s.mdM > kop; }), { md: kop, tvd: kop, vs: 0, inc: KOP_INC }, tdMD.lower));
    var up = lo.filter(function (r) { return r.md < KO; }).concat(walk(S.upper_lateral, interp(lo, KO), tdMD.upper));
    traj = { lower: lo, upper: up };
  }

  /* ================= 4 drawing kit ================= */
  var STEEL = { dp: ['#3c4650', '#b9c6d0', '#59656f'], dc: ['#343c45', '#98a5b0', '#4a545e'], tool: ['#22455c', '#8cc4e2', '#2f5d79'], motor: ['#5a4a22', '#e2c57d', '#77622f'],
    rss: ['#1f4f4a', '#84d6c8', '#2c6b64'], log: ['#6a5a14', '#f3dc74', '#8a7620'], brass: ['#5b3d1c', '#e5ac6b', '#7a5427'], csg: ['#4b5661', '#dfe8ee', '#69757f'], rubber: ['#17191c', '#565d65', '#22262a'], plug: ['#5c2f1e', '#dd8d68', '#7a4029'] };
  var KIND = { dp: 'dp', hwdp: 'dc', dc: 'dc', nmdc: 'brass', stb: 'dc', jar: 'motor', sub: 'dp', pdc: 'dc', cone: 'dc', mill: 'dc', pdm: 'motor', rss: 'rss', lwd: 'tool', mwd: 'tool', scraper: 'dc', overshot: 'plug',
    whipstock: 'plug', bridgeplug: 'plug', logging: 'log', guide: 'dp', rtts: 'plug', packer: 'plug', tubing: 'csg', nozzle: 'brass', ct: 'csg', nipple: 'brass', ssd: 'tool', sssv: 'rss', wire: 'dp' };

  function buildDefs(svg) {
    var d = E(svg, 'defs');
    function lin(id, stops, vertical) {
      var g = E(d, 'linearGradient', vertical ? { id: id, x1: 0, y1: 0, x2: 0, y2: 1 } : { id: id });
      stops.forEach(function (s) { var a = { offset: s[0], 'stop-color': s[1] }; if (s[2] != null) a['stop-opacity'] = s[2]; E(g, 'stop', a); });
    }
    // Cylinder shading: dark edge, specular band left of centre, reflected light on the far edge.
    for (var k in STEEL) {
      var c = STEEL[k], st = [[0, mix(c[0], '#000000', .45)], [.1, c[0]], [.32, c[1]], [.4, mix(c[1], '#ffffff', .45)], [.5, c[1]], [.8, c[0]], [.94, mix(c[0], '#000000', .4)], [1, c[2]]];
      lin('s-' + k, st); lin('s-' + k + '-v', st, true);
    }
    lin('s-bore', [[0, '#000000', .75], [.25, '#000000', .25], [.55, '#ffffff', .1], [.8, '#000000', .2], [1, '#000000', .7]]);
    lin('s-cem', [[0, '#5f6163'], [.4, '#a9aba9'], [.7, '#8b8d8c'], [1, '#55585a']]);
    lin('s-bevel', [[0, '#ffffff', .13], [.06, '#ffffff', .03], [.6, '#000000', 0], [1, '#000000', .3]], true);
    lin('s-side', [[0, '#000000', .55], [.3, '#000000', .08], [.6, '#000000', 0], [1, '#000000', .55]]);
    lin('s-ground', [[0, '#5d5344'], [.25, '#3a332a'], [1, '#1d1a16']], true);
    lin('s-deck', [[0, '#8b98a3'], [.3, '#46515b'], [1, '#20272e']], true);
    lin('s-box', [[0, '#3a4854'], [.5, '#263039'], [1, '#161d24']], true);
    lin('s-sky', [[0, '#0a1119'], [1, '#13202b']], true);
    lin('s-mw', [[0, MW_STOPS[0]], [.5, MW_STOPS[1]], [1, MW_STOPS[2]]]);
    lin('s-panel', [[0, '#111b24'], [1, '#0a1118']], true);
    function rad(id, stops, a) {
      var g = E(d, 'radialGradient', a || {}); g.setAttribute('id', id);
      stops.forEach(function (s) { E(g, 'stop', { offset: s[0], 'stop-color': s[1], 'stop-opacity': s[2] == null ? 1 : s[2] }); });
    }
    rad('s-ball', [[0, '#eef4f8'], [.35, '#94a3af'], [.8, '#3e4953'], [1, '#1b2127']], { cx: .36, cy: .32, r: .7 });
    rad('s-red', [[0, '#ff5a50', .85], [.45, '#f0423d', .4], [1, '#dc3c3d', 0]]);
    rad('s-acid', [[0, '#e4ff5e', .75], [.5, '#c8f03c', .25], [1, '#c8f03c', 0]]);
    rad('s-amber', [[0, '#ffc24d', .6], [.45, '#fbb315', .25], [1, '#fbb315', 0]]);
    var f = E(d, 'filter', { id: 's-shadow', x: '-20%', y: '-20%', width: '150%', height: '150%' });
    E(f, 'feDropShadow', { dx: 2, dy: 2.5, stdDeviation: 2, 'flood-color': '#000', 'flood-opacity': .6 });

    // Lithology textures, one tile per rock type.
    function tex(id, base, w, h, draw) {
      var p = E(d, 'pattern', { id: id, width: w, height: h, patternUnits: 'userSpaceOnUse' });
      rect(p, 0, 0, w, h, base); draw(p, mix(base, '#ffffff', .2), mix(base, '#000000', .45));
      return p;
    }
    function path(p, dd, c, w) { E(p, 'path', { d: dd, stroke: c, 'stroke-width': w || 1, fill: 'none' }); }
    var bricks = function (p, hi, lo) { path(p, 'M0 .5H24M0 8.5H24M6 .5V8M18 8.5V16', lo); path(p, 'M0 1.5H24M0 9.5H24', hi, .5); };
    TEX.forEach(function (x) {
      if (x[1] === 'clay') tex(x[0], x[2], 22, 12, function (p, hi, lo) { path(p, 'M2 3.5H11M13 9.5H21', lo, 1.2); path(p, 'M14 3.5H18M3 9.5H8', hi, .8); });
      else if (x[1] === 'anhy') tex(x[0], x[2], 18, 14, function (p, hi, lo) { path(p, 'M2 12L6 3M7 12L11 3M12 12L16 3', hi, .9); path(p, 'M0 13.5H18', lo); });
      else if (x[1] === 'dolo') tex(x[0], x[2], 24, 16, function (p, hi, lo) { path(p, 'M0 .5H24M0 8.5H24M8 .5L5 8M20 8.5L17 16', lo); path(p, 'M0 1.5H24M0 9.5H24', hi, .5); });
      else if (x[1] === 'argi') tex(x[0], x[2], 24, 16, function (p, hi, lo) { bricks(p, hi, lo); path(p, 'M9 4.5H15M3 12.5H10', hi, 1); });
      else tex(x[0], x[2], 24, 16, bricks);
    });
  }
  // One texture per formation, in order. Type follows the reported lithology, the tint separates neighbours.
  var TEX = [];
  function buildTextures() {
    var TINT = ['#3d4336', '#4a3d4c', '#574a33', '#4c4a38', '#33424b', '#3a3f45', '#41494a', '#3f4d57', '#57513d', '#434a50', '#4f4c42'];
    TEX = data.formations.map(function (f, i) {
      var l = f.lithology.toLowerCase();
      return ['s-fm' + i, /anhydrite/.test(l) ? 'anhy' : /clay/.test(l) ? 'clay' : /dolomite/.test(l) ? 'dolo' : /argil/.test(l) ? 'argi' : 'lime', TINT[i % TINT.length]];
    });
  }

  // Blade faces of a rotating tool: only those on the near side are drawn, wider at the centre.
  function blades(cx, y0, y1, rf, n, twist, phi, wid) {
    var d = '', K = 5, i, k, th, a, b, l0, r0, l1, r1_, ya;
    for (i = 0; i < n; i++) for (k = 0; k < K; k++) {
      a = phi + i * 2 * Math.PI / n + twist * k / K; b = a + twist / K; th = (a + b) / 2;
      if (Math.cos(th) < .12) continue;
      ya = lerp(y0, y1, k / K); var yb = lerp(y0, y1, (k + 1) / K), ra = rf(k / K), rb = rf((k + 1) / K);
      l0 = cx + ra * Math.sin(a - wid); r0 = cx + ra * Math.sin(a + wid); l1 = cx + rb * Math.sin(b - wid); r1_ = cx + rb * Math.sin(b + wid);
      d += 'M' + r1(l0) + ' ' + r1(ya) + 'H' + r1(r0) + 'L' + r1(r1_) + ' ' + r1(yb) + 'H' + r1(l1) + 'Z';
    }
    return d || 'M0 0';
  }

  /* Wellhead stack from the ground up, for time t. Drawn at rig scale and again in the detail panel. */
  function stackParts(t) {
    var p = [];
    if (t >= ev['wh-13.375'].tHr) p.push(['spool', '13-3/8" Casing Head', 9, 24]);
    if (t >= ev['wh-tubing-spool'].tHr) p.push(['spool', '11" Tubing Head Spool', 9, 21]);
    var bopOn = (t >= 43.5 && t < 261) || (t >= 270 && t < ev['bop-out'].tHr);
    var nu = t >= 37.25 && t < 43.5 ? (t - 37.25) / 6.25 : t >= 267 && t < 270 ? (t - 267) / 3 : 0;
    if (bopOn || nu) {
      var b = [['spool', 'Drilling Spool, Choke and Kill Lines', 9, 19, 1], ['ram', 'Pipe Rams', 9, 27], ['ram', 'Blind / Shear Rams', 9, 27], ['annular', 'Annular Preventer', 13, 25]];
      p = p.concat(bopOn ? b : b.slice(0, Math.ceil(nu * 4)));
    } else if (t >= ev['bop-out'].tHr) {
      var x = [['spool', 'Tubing Hanger / Tree Flange', 6, 17], ['valve', 'Lower Master Valve', 9, 11], ['valve', 'Upper Master Valve', 9, 11], ['cross', 'Cross, Wing Valves', 9, 13], ['valve', 'Swab Valve', 8, 11], ['cap', 'Tree Cap', 6, 10]];
      p = p.concat(t >= ev['xmas-tree'].tHr ? x : x.slice(0, Math.floor((t - ev['bop-out'].tHr) / 3 * 6)));
    }
    p.key = p.length + '/' + (p.length ? p[p.length - 1][1] : '');
    p.tree = t >= ev['bop-out'].tHr;
    return p;
  }
  function drawStack(g, parts, cx, y, u, onPart, uy) {
    parts.forEach(function (p) {
      var h = p[2] * (uy || u), w = p[3] * u, y0 = y - h, f = 1.6 * u, m = p[0] === 'valve' || p[0] === 'cross' || p[0] === 'cap' ? 'rss' : 'tool';
      if (p[0] === 'annular') {
        E(g, 'path', { d: 'M' + [cx - w / 2, y - f] + 'V' + (y0 + h * .55) + 'Q' + [cx - w / 2, y0 + h * .2, cx - w * .28, y0 + f] + 'H' + (cx + w * .28) + 'Q' + [cx + w / 2, y0 + h * .2, cx + w / 2, y0 + h * .55] + 'V' + (y - f) + 'Z', fill: 'url(#s-tool)' });
        rect(g, cx - w / 2, y0 + h * .56, w, 1 * u, '#0c151c', { opacity: .55 });
      } else if (p[0] === 'ram') {
        rect(g, cx - w * .68, y0 + h * .26, w * 1.36, h * .5, 'url(#s-dc-v)', { rx: u });
        rect(g, cx - w * .78, y0 + h * .34, w * .1, h * .34, 'url(#s-brass-v)');
        rect(g, cx + w * .68, y0 + h * .34, w * .1, h * .34, 'url(#s-brass-v)');
        rect(g, cx - w * .38, y0 + f * .5, w * .76, h - f, 'url(#s-tool)', { rx: u });
      } else {
        if (p[4] || p[0] === 'cross') [-1, 1].forEach(function (s) {
          var L = (p[4] ? 26 : 15) * u;
          rect(g, s < 0 ? cx - L : cx, y0 + h * .34, L, h * .32, 'url(#s-dc-v)');
          rect(g, cx + s * L * .62 - 2 * u, y0 + h * .16, 4 * u, h * .68, 'url(#s-brass)', { rx: u * .6 });
        });
        if (p[0] === 'valve') { rect(g, cx, y0 + h * .4, w * .95, h * .2, 'url(#s-dc-v)'); E(g, 'circle', { cx: cx + w * .98, cy: y0 + h / 2, r: r1(2.4 * u), fill: 'none', stroke: '#c2525a', 'stroke-width': r1(u) }); }
        rect(g, cx - w * .36, y0, w * .72, h, 'url(#s-' + m + ')');
      }
      rect(g, cx - w / 2, y - f, w, f, 'url(#s-csg)');
      rect(g, cx - w * (p[0] === 'annular' ? .28 : .5), y0, w * (p[0] === 'annular' ? .56 : 1), f, 'url(#s-csg)');
      if (onPart) onPart(p[1], y0 + h / 2, w * .5);
      y = y0;
    });
    return y;
  }

  /* ================= 5 scene ================= */
  var S = null;                          // everything that depends on the viewport size
  var view = document.getElementById('viewport'), well = document.getElementById('wellbore-svg');
  var back = document.createElementNS(NS, 'svg'), panel = document.createElementNS(NS, 'svg');
  var over = document.createElementNS(NS, 'svg');              // mud key: stays put while the camera moves
  [back, panel, over].forEach(function (s) { s.setAttribute('class', 'sch-layer'); s.setAttribute('aria-hidden', 'true'); });
  view.insertBefore(back, well); view.appendChild(over); view.appendChild(panel); well.setAttribute('class', 'sch-layer');

  function smoothPath(pts) { return 'M' + pts.map(function (p) { return r1(p.x) + ' ' + r1(p.y); }).join('L'); }

  function buildScene() {
    var W = view.clientWidth, H = view.clientHeight;
    if (W < 200 || H < 150) return;
    var narrow = W < 480, tight = W < 660, k = clamp(H * .315, 105, 235) / 215;
    var s = S = { W: W, H: H, k: k, narrow: narrow, tight: tight, short: H < 620, gy: Math.round(215 * k) };
    s.wx = narrow ? Math.round(W * .42) : Math.round(clamp(W * .285, 208, 250));
    s.pw = narrow ? 0 : Math.round(clamp(W * .29, 172, 236));
    s.sc = (H - s.gy - 10) / 2430;                                   // px per metre TVD
    s.sx = Math.min(s.sc, (W - s.wx - (narrow ? 12 : 100)) / 1830);  // px per metre horizontal, 1:1 when it fits
    s.rin = clamp(1.75 * k, 1.05, 2);                                // px per inch of diameter
    s.sep = { upper: 3 * k, lower: 22 * clamp(k, .7, 1.1) };         // drawn apart so both laterals stay readable
    s.path = { lower: buildPath('lower'), upper: buildPath('upper') };
    [back, well, over, panel].forEach(clear);
    buildDefs(back);
    drawGeology(); drawRigStatic(); buildWell(); buildRigMoving(); buildPanel();
    frame.key = {}; cam.key = null; cam.snap = true;
  }
  function buildPath(b) {
    var R = traj[b], td = tdMD[b], pts = [], acc = 0, md;
    for (md = 0; ; md = Math.min(td, md + (md < 1560 ? 60 : 12))) {
      var q = interp(R, md), off = S.sep[b] * smooth((md - KO) / 700);
      pts.push({ md: md, x: S.wx + q.vs * S.sx, y: S.gy + q.tvd * S.sc + off, inc: q.inc, tvd: q.tvd });
      if (md >= td) break;
    }
    pts.forEach(function (p, i) {
      var a = pts[Math.max(0, i - 1)], c = pts[Math.min(pts.length - 1, i + 1)], L = Math.hypot(c.x - a.x, c.y - a.y);
      if (i) acc += Math.hypot(p.x - a.x, p.y - a.y);
      p.s = acc; p.tx = (c.x - a.x) / L; p.ty = (c.y - a.y) / L;
    });
    return { pts: pts, d: smoothPath(pts), td: td, end: acc };
  }
  function at(b, md) {
    var P = S.path[b].pts, lo = 0, hi = P.length - 1;
    md = clamp(md, 0, P[hi].md);
    while (lo < hi - 1) { var m = (lo + hi) >> 1; if (P[m].md <= md) lo = m; else hi = m; }
    var a = P[lo], c = P[hi], f = (md - a.md) / (c.md - a.md);
    return { x: lerp(a.x, c.x, f), y: lerp(a.y, c.y, f), s: lerp(a.s, c.s, f), tx: lerp(a.tx, c.tx, f), ty: lerp(a.ty, c.ty, f), i: lo, inc: lerp(a.inc, c.inc, f) };
  }

  function drawGeology() {
    var s = S, W = s.W, H = s.H, F = data.formations, g = E(back, 'g');
    rect(g, 0, 0, W, s.gy, 'url(#s-sky)');
    s.fmY = F.map(function (f) { return s.gy + f.topTVDm * s.sc; });
    F.forEach(function (f, i) {
      var y = i ? s.fmY[i] : s.gy, y2 = i < F.length - 1 ? s.fmY[i + 1] : H;
      rect(g, 0, y, W, y2 - y, 'url(#s-fm' + i + ')');
      rect(g, 0, y, W, y2 - y, 'url(#s-bevel)');
      line(g, 0, y + .5, W, y + .5, '#000', 1).setAttribute('opacity', '.55');
    });
    rect(g, 0, s.gy, W, H - s.gy, '#060b10', { opacity: .3 });
    rect(g, 0, s.gy, W, H - s.gy, 'url(#s-side)', { opacity: .7 });
    rect(g, 0, s.gy - 1, W, 6 * s.k + 2, 'url(#s-ground)');
    // TVD ruler
    if (!s.narrow) {
      rect(g, 0, s.gy, 40, H - s.gy, '#080d12', { opacity: .82 });
      line(g, 40.5, s.gy, 40.5, H, '#334554');
      for (var m = 0; m <= 2250; m += 50) {
        var y = s.gy + m * s.sc, big = m % 500 === 0;
        if (m % 100 && s.sc < .16) continue;
        line(g, big ? 33 : 36, y, 40, y, big ? '#9aabba' : '#506273');
        if (big && m) T(g, 31, y + 4, num(m), 'sm', 'end');
      }
      T(g, 3, s.gy + 14, 'TVD m', 'sm');
    }
    // Formation Tops, spread apart where they crowd, with a leader back to the true top.
    s.fmT = [];
    var gap = 12.5, ys = s.fmY.map(function (y) { return y + 11; });
    ys[0] += 6;
    for (var pass = 0; pass < 60; pass++) for (var i = 1; i < ys.length; i++) {
      var o = gap - (ys[i] - ys[i - 1]);
      if (o > 0) { ys[i - 1] -= o / 2; ys[i] += o / 2; }
      if (ys[ys.length - 1] > H - 18) ys[ys.length - 1] = H - 18;
      if (ys[0] < s.gy + 20) ys[0] = s.gy + 20;
    }
    var lx = s.narrow ? 4 : 51;
    F.forEach(function (f, i) {
      if (!s.narrow) E(g, 'path', { d: 'M40 ' + r1(s.fmY[i] + .5) + 'H43L48 ' + r1(ys[i] - 4), 'class': 'lead' });
      var t = T(g, lx, ys[i], f.name, 'fm halo');
      if (!s.narrow) T(g, s.wx - 22 * s.k - 4, ys[i], num(f.topMDm), 'halo', 'end');
      s.fmT.push(t);
    });
    if (!s.narrow) T(g, s.wx - 22 * s.k - 4, Math.min(ys[1] - 16, s.fmY[1] - 5), 'Top m MD', 'sm halo', 'end');
    if (!s.narrow) T(g, 46, H - 5, 'TVD to scale. Rig, diameters and lateral separation are not to scale.', 'sm halo');
  }

  /* Static rig: local units, origin at the well centre on the ground, scaled by k. */
  var FLOOR = -62, CROWN = -203;
  function drawRigStatic() {
    var s = S, r = E(back, 'g', { transform: 'translate(' + s.wx + ' ' + s.gy + ') scale(' + s.k + ')' });
    var g = E(r, 'g', { filter: 'url(#s-shadow)' }), i, y, a;
    // Mud tanks and shale shaker, left
    rect(g, -178, -24, 92, 22, 'url(#s-box)', { stroke: '#4b5b68', 'stroke-width': .7 });
    for (i = 0; i < 6; i++) rect(g, -174 + i * 15, -24, 1.6, 22, 'url(#s-dc)');
    rect(g, -178, -26, 92, 2.4, 'url(#s-deck)');
    [-116, -144].forEach(function (x) { E(g, 'path', { d: 'M' + x + ' -26l3 -9h18l5 9z', fill: 'url(#s-dc)', stroke: '#1a2229', 'stroke-width': .5 }); rect(g, x + 4, -37, 14, 3, 'url(#s-brass)'); });
    for (i = 0; i < 7; i++) line(g, -177 + i * 15, -26, -177 + i * 15, -33, '#6d7d8a', .6);
    line(g, -178, -33, -148, -33, '#6d7d8a', .6);
    // Catwalk, V-door ramp and pipe rack, right
    E(g, 'path', { d: 'M58 ' + (FLOOR + 2) + 'L96 -8H168V-4H94L56 ' + (FLOOR + 8) + 'Z', fill: 'url(#s-deck)' });
    [104, 124, 144, 162].forEach(function (x) { rect(g, x, -5, 2.4, 5, 'url(#s-dc)'); });
    for (i = 0; i < 7; i++) E(g, 'circle', { cx: 112 + i * 7, cy: -11.4, r: 3.1, fill: 'url(#s-ball)' });
    for (i = 0; i < 6; i++) E(g, 'circle', { cx: 115.5 + i * 7, cy: -17, r: 3.1, fill: 'url(#s-ball)' });
    // Substructure
    E(g, 'path', { d: 'M-54 -4L-30 -54M-30 -4L-54 -54M54 -4L30 -54M30 -4L54 -54', stroke: '#4a5966', 'stroke-width': 1.8, fill: 'none' });
    [-56, -31, 27.5, 52.5].forEach(function (x) { rect(g, x, -56, 3.6, 54, 'url(#s-dp)'); });
    rect(g, -60, -3.5, 36, 3.5, 'url(#s-deck)'); rect(g, 24, -3.5, 36, 3.5, 'url(#s-deck)');
    // Doghouse
    rect(g, -92, FLOOR + 1, 32, 5, 'url(#s-deck)');
    line(g, -90, FLOOR + 6, -57, -16, '#4a5966', 1.6);
    rect(g, -91, FLOOR - 24, 27, 25, 'url(#s-box)', { stroke: '#51626f', 'stroke-width': .7 });
    rect(g, -87, FLOOR - 18, 8, 7, '#ffd98a', { opacity: .8 }); rect(g, -76, FLOOR - 18, 8, 7, '#ffd98a', { opacity: .55 });
    rect(g, -93, FLOOR - 26, 31, 2.6, 'url(#s-deck)');
    // Mast: far face first, then the near face
    [[3.5, '#2c3740', 1.1], [0, null, 2.6]].forEach(function (f) {
      var m = E(g, 'g', { transform: 'translate(' + f[0] + ' ' + (-f[0] * .6) + ')' }), L = function (t) { return lerp(36, 11, t); }, n = 9;
      for (i = 0; i < n; i++) {
        var t0 = i / n, t1 = (i + 1) / n, y0 = lerp(FLOOR, CROWN, t0), y1 = lerp(FLOOR, CROWN, t1), c = f[1] || '#7f909d';
        if (i > 1 || f[1]) E(m, 'path', { d: 'M' + [-L(t0), y0] + 'L' + [-L(t1) + 7, y1] + 'M' + [-L(t0) + 7, y0] + 'L' + [-L(t1), y1] + 'M' + [L(t0), y0] + 'L' + [L(t1) - 7, y1] + 'M' + [L(t0) - 7, y0] + 'L' + [L(t1), y1], stroke: c, 'stroke-width': .7, fill: 'none' });
        E(m, 'path', { d: 'M' + [-L(t1), y1] + 'h7M' + [L(t1), y1] + 'h-7', stroke: c, 'stroke-width': 1 });
        if (f[1]) line(m, -L(t1), y1, L(t1), y1, c, .8);
      }
      [-1, 1].forEach(function (q) {
        [0, 7].forEach(function (inn) {
          E(m, 'path', { d: 'M' + [q * (L(0) - inn) - 1.3, FLOOR] + 'L' + [q * (L(1) - inn * .8) - 1, CROWN] + 'h2L' + [q * (L(0) - inn) + 1.3, FLOOR] + 'Z', fill: f[1] || 'url(#s-dp)' });
        });
      });
    });
    // Monkey board, crown
    rect(g, -40, -150, 22, 2.4, 'url(#s-deck)'); line(g, -40, -150, -40, -158, '#8b9aa6', .7); line(g, -40, -158, -20, -158, '#8b9aa6', .7); line(g, -30, -150, -30, -158, '#8b9aa6', .7);
    rect(g, -15, CROWN - 2, 30, 4, 'url(#s-deck)');
    [-7, 0, 7].forEach(function (x) { E(g, 'circle', { cx: x, cy: CROWN - 5, r: 4, fill: 'url(#s-ball)', stroke: '#11181e', 'stroke-width': .5 }); });
    rect(g, -11, CROWN - 10, 22, 1.8, 'url(#s-deck)');
    // Floor, handrail, drawworks
    rect(g, -62, FLOOR, 124, 6.5, 'url(#s-deck)');
    for (i = 0; i < 5; i++) { a = 40 + i * 5; line(g, a, FLOOR, a, FLOOR - 7, '#8b9aa6', .6); }
    rect(g, 38, FLOOR - 16, 24, 16, 'url(#s-box)', { stroke: '#51626f', 'stroke-width': .6 });
    rect(g, 41, FLOOR - 13, 18, 10, 'url(#s-brass-v)', { rx: 1 });
    for (i = 0; i < 6; i++) line(g, 43 + i * 2.8, FLOOR - 13, 43 + i * 2.8, FLOOR - 3, '#3b2815', .6);
    rect(g, -9, FLOOR - 3, 18, 3, 'url(#s-dc)');                       // rotary table
    // Standpipe
    rect(g, 26, -132, 2, 70, 'url(#s-tool)');
    E(g, 'path', { d: 'M27 -62V-10H86', stroke: '#4f8fb3', 'stroke-width': 1.8, fill: 'none' });
    // Mud pump
    rect(g, 72, -14, 18, 9, 'url(#s-tool)', { rx: 1.5 }); rect(g, 70, -5, 24, 4, 'url(#s-deck)'); E(g, 'circle', { cx: 77, cy: -9.5, r: 4.2, fill: 'url(#s-ball)' });

    if (s.narrow) return;
    var lab = E(back, 'g'), x0 = s.wx + 74 * s.k;
    s.rigLabelX = x0;
    [['Crown Block', 12, CROWN - 4], ['Standpipe', 28, -118], ['Drawworks', 62, FLOOR - 9], ['Drill Floor', 62, FLOOR + 3]].forEach(function (l) {
      var yy = s.gy + l[2] * s.k, dy = l[0] === 'Drill Floor' ? 7 : l[0] === 'Drawworks' ? -4 : 0;
      E(lab, 'path', { d: 'M' + r1(s.wx + l[1] * s.k + 2) + ' ' + r1(yy) + 'L' + r1(x0 - 3) + ' ' + r1(yy + dy), 'class': 'lead' });
      T(lab, x0, yy + dy + 4, l[0], 'halo');
    });
  }

  /* Tubes are stacks of strokes along the well path: wide and dark first, then narrow and bright. */
  function Tube(parent, layers) {
    this.g = E(parent, 'g', { fill: 'none' });
    this.p = layers.map(function (l) {
      var a = { stroke: l[1], 'stroke-width': r1(l[0]) };
      if (l[2] != null) a.opacity = l[2];
      if (l[3]) a.transform = 'translate(' + (-l[3]) + ' ' + (-l[3]) + ')';
      return E(this.g, 'path', a);
    }, this);
    show(this.g, false);
  }
  Tube.prototype.range = function (b, m0, m1) {
    if (!(m1 > m0 + .05)) { show(this.g, false); return this; }
    var s0 = at(b, m0).s, s1 = at(b, m1).s, da = '0 ' + r1(s0) + ' ' + r1(Math.max(.4, s1 - s0)) + ' 99999', d = S.path[b].d;
    this.p.forEach(function (p) { set(p, { d: d, 'stroke-dasharray': da }); });
    show(this.g, true);
    return this;
  };
  function steel(w, c) {
    var q = STEEL[c];
    return [[w, mix(q[0], '#000000', .5)], [w * .82, q[0]], [w * .52, mix(q[0], q[1], .55), 1, w * .07], [w * .24, mix(q[1], '#ffffff', .25), 1, w * .11]];
  }

  function buildWell() {
    var s = S, q = s.rin, g = E(well, 'g'), WB = data.wellbore;
    s.holes = WB.openHole.map(function (h) {
      var w = h.sizeIn * q, b = h.wellbore === 'upper_lateral' ? 'upper' : 'lower';
      return { h: h, b: b, tube: new Tube(g, [[w + 9, '#000', .22], [w + 5, '#000', .3], [w + 2, '#8c7a5c'], [w, '#17130d'], [w * .8, '#241d14'], [w * .45, '#33291b', 1, w * .06]]),
        mud: null, w: w, start: ops.filter(function (o) { return o.id === h.startOperation; })[0].tStartHr };
    });
    // Conductor
    new Tube(g, [[20 * q + 3, '#11171c'], [20 * q + 1.5, '#5d6a75']]).range('lower', 0, 15.21);
    s.cement = {}; s.csg = {}; s.fluid = {}; s.icem = {};
    var prevHole = { 'casing-13.375': 17.5, 'casing-9.625': 12.25, 'liner-7': 8.5 };
    casings.forEach(function (c) {
      var w = prevHole[c.id] * q;
      s.cement[c.id] = new Tube(g, [[w, '#55585b'], [w * .86, '#85888a'], [w * .7, '#a3a5a3', 1, w * .04]]);
    });
    casings.forEach(function (c) {
      var w = c.od * q + 1.5, i = c.od * .8 * q;
      s.csg[c.id] = new Tube(g, [[w, '#11171c'], [w - .8, '#6d7b87'], [w - 1.8, '#c4d0d9'], [i + 1, '#39444d'], [i, '#0d1217']]);
      s.csg[c.id].w = w;
    });
    // Mud column over the bore, tinted by MW, with a concave shade on top.
    s.mud = {};
    s.mudSeg = [['lower', 0, 1282.37], ['lower', 1282.37, 2414], ['lower', 2414, 3614], ['upper', 2029, 3664]].map(function (m) {
      return { b: m[0], a: m[1], z: m[2], tube: new Tube(g, [[1, '#fff', .34], [1, '#fff', .2]]) };
    });
    casings.forEach(function (c) { s.icem[c.id] = new Tube(g, [[c.od * .8 * q, '#7b7e80'], [c.od * .5 * q, '#a7a9a7', 1, c.od * .05 * q]]); });
    // Sidetrack hardware
    s.hw = E(g, 'g');
    s.bpTemp = new Tube(g, steel(5.9 * q, 'plug')); s.bp = new Tube(g, steel(5.9 * q, 'plug')); s.ws = new Tube(g, steel(5.6 * q, 'plug'));
    s.window = E(g, 'g');
    // Fixed strings, then the moving string
    s.tubing = new Tube(g, steel(Math.max(3, 3.5 * q * .85), 'csg'));
    s.ctl = E(g, 'path', { fill: 'none', stroke: '#6fe0b0', 'stroke-width': 1.1 });
    s.pkr = new Tube(g, steel(5.9 * q, 'plug')); s.sssv = new Tube(g, steel(4.9 * q, 'rss')); s.ssd = new Tube(g, steel(4.3 * q, 'tool'));
    s.pipe = new Tube(g, steel(Math.max(3, 4.6 * q * .72), 'dp'));
    s.wire = new Tube(g, [[1.6, '#000'], [1, '#d9e3ea']]);
    s.runCsg = {};
    casings.forEach(function (c) { s.runCsg[c.id] = new Tube(g, steel(c.od * q, 'csg')); });
    // BHA silhouette: drawn oversize so it stays readable
    s.bha = ['dc', 'tool', 'motor', 'plug', 'log'].reduce(function (o, k) { o[k] = new Tube(g, steel(10, k)); return o; }, {});
    s.bit = E(g, 'g');
    s.ct = new Tube(g, steel(2.6, 'brass'));
    // Flow
    var dots = function (c, w, da) { return E(g, 'path', { fill: 'none', stroke: c, 'stroke-width': w, 'stroke-linecap': 'round', 'stroke-dasharray': da }); };
    s.fDown = dots('#fff', r1(clamp(2.4 * s.k, 1.7, 2.6)), '.1 9'); s.fUpL = dots('#fff', r1(clamp(2.1 * s.k, 1.5, 2.3)), '.1 8'); s.fUpR = dots('#fff', r1(clamp(2.1 * s.k, 1.5, 2.3)), '.1 8');
    s.cutL = dots('#c9a36b', 1.5, '.1 23');
    s.acid = E(g, 'circle', { r: r1(20 * s.k), fill: 'url(#s-acid)' });
    // NPT halo
    s.nptG = E(g, 'g'); s.nptC = E(s.nptG, 'ellipse', { rx: 10, ry: 10, fill: 'url(#s-red)' }); s.nptRing = E(s.nptG, 'ellipse', { fill: 'none', stroke: '#ff5a50', 'stroke-width': 1.4 });
    // Labels
    s.lab = E(g, 'g');
    s.md = E(g, 'g');
    if (!s.tight) [['lower', [3000, 3500], 1], ['upper', [3000, 3500], -1]].forEach(function (m) {
      m[1].forEach(function (v) {
        if (s.short && v < 3500 && m[0] === 'lower') return;      // would run into the 7" Shoe label
        var p = at(m[0], v), n = E(s.md, 'g'), o = m[2] * (6 * q / 2 + 3);
        line(n, p.x, p.y + o, p.x, p.y + o + m[2] * 5, '#9aabba');
        T(n, p.x, p.y + o + (m[2] > 0 ? 15 : -8), num(v), 'sm halo', 'middle');
        n._b = m[0]; n._md = v; show(n, false);
        (s.mdT = s.mdT || []).push(n);
      });
    });
    s.tip = E(g, 'g'); s.tipR = rect(s.tip, 0, 0, 10, 17, '#0d151d', { rx: 2, 'class': 'chip' }); s.tipT = T(s.tip, 6, 12.5, '', 'hi');
    s.nptTag = E(g, 'g'); s.nptTagR = rect(s.nptTag, 0, 0, 10, 18, '#c9302f', { rx: 2 }); s.nptTagT = T(s.nptTag, 7, 13, '', 'npt-t');
  }

  // Everything that sits in the well at time t and carries a label.
  function wellLabels(t) {
    var L = [], q = S.rin, c = data.wellbore.completion.items, sd = data.wellbore.sidetrack;
    casings.forEach(function (k) {
      if (t < k.landed) return;
      if (k.liner && t >= ev['liner-hanger'].tHr) L.push({ md: k.top, s: (S.tight ? 'TOL ' : 'Liner Hanger, TOL ') + num(k.top) + ' m' });
      L.push(k.liner ? { md: k.shoe, s: k.size + ' Shoe ' + num(k.shoe) + ' m', low: 1 } : { md: k.shoe, s: k.size + ' Shoe ' + num(k.shoe) + ' m' });
    });
    if (t >= 322 && t < ev['dst-packer'].tHr) L.push({ md: data.well.kopMDm, s: 'KOP ' + num(data.well.kopMDm) + ' m' });
    if (t >= 1457.25 && t < 1511.5) L.push({ md: ev['dst-packer'].data.mdM, s: 'RTTS Packer ' + num(ev['dst-packer'].data.mdM) + ' m' });
    if (t >= ev['completion-landed'].tHr) {
      L.push({ md: SSSV_MD, s: 'TR-SCSSSV ' + (S.tight ? '' : '~' + num(SSSV_MD) + ' m '), tag: '(assumed)', tip: 'Assumed setting depth — pending confirmation' });
      L.push({ md: c[2].topMDm, s: 'SSD ' + num(c[2].topMDm) + ' m' }, { md: c[3].topMDm, s: '7" Packer ' + num(c[3].topMDm) + ' m' }, { md: c[5].bottomMDm, s: '3-1/2" Tubing Shoe ' + num(c[5].bottomMDm) + ' m' });
    }
    if (t >= 1062) L.push({ md: sd.window.topMDm, s: 'Window ' + num(sd.window.topMDm) + (S.tight ? '' : ' to ' + num(sd.window.bottomMDm)) + ' m', b: 'upper', win: 1 });
    if (t >= 1041.5 && t < ev['whipstock-out'].tHr) L.push({ md: sd.window.topMDm, s: 'Whipstock ' + num(sd.whipstock.topMDm) + ' m', b: 'upper', win: 2 });
    if (t >= 997 && t < ev['bp-out'].tHr) L.push({ md: sd.bridgePlug.topMDm, s: (S.tight ? 'BP ' : 'Bridge Plug ') + num(sd.bridgePlug.topMDm) + ' m', low: 1 });
    if (t >= 953 && t < 961.25) L.push({ md: ev['bp-temp-set'].data.mdM, s: 'Bridge Plug (temporary)', low: 1 });
    if (t >= ev['td-lower'].tHr) L.push({ md: tdMD.lower, s: 'Lower Lateral', s2: 'TD ' + num(tdMD.lower) + ' m', end: 'lower' });
    if (t >= ev['td-upper'].tHr) L.push({ md: tdMD.upper, s: 'Upper Lateral', s2: 'TD ' + num(tdMD.upper) + ' m', end: 'upper' });
    return L;
  }
  // The reports give no SCSSSV depth. It was made up with the shoe at 1,519 m, then the string ran to 1,568.05 m.
  var SSSV_MD = 1568.05 - 1519;
  // Subtle tag on a label whose value is an assumption. The note shows on hover or tap.
  function assumed(n, tag, tip) {
    var a = E(n, 'tspan', { 'class': 'tipped' });
    a.textContent = tag;
    ['pointerenter', 'click'].forEach(function (k) { a.addEventListener(k, function (e) { window.DDR.ui.showTip(tip, e.clientX, e.clientY); }); });
    a.addEventListener('pointerleave', window.DDR.ui.hideTip);
  }
  function drawWellLabels(t) {
    var L = wellLabels(t), key = L.map(function (l) { return l.s; }).join('|');
    if (frame.key.lab === key) return;
    frame.key.lab = key;
    var g = S.lab, s = S, side = [], low = [];
    if (g.querySelector('.tipped')) window.DDR.ui.hideTip();
    clear(g);
    if (s.narrow) return;
    L.forEach(function (l) {
      var p = at(l.b || 'lower', l.md);
      l.x = p.x; l.y = p.y;
      if (l.end && (s.tight || s.short)) T(g, p.x + 6, p.y + (l.end === 'upper' ? -4 : 10), l.s.replace(' Lateral', s.tight ? ' ' : ' Lateral ') + l.s2, 'hi halo');
      else if (l.end) {
        T(g, p.x + 9, p.y + (l.end === 'upper' ? -9 : 5), l.s, 'hi halo'); T(g, p.x + 9, p.y + (l.end === 'upper' ? 2 : 16), l.s2, 'sm halo');
      } else if (l.win) {
        var wlx = s.tight ? s.W - 122 : Math.min(p.x + 108, s.W - 160);
        E(g, 'path', { d: 'M' + [r1(p.x + 5), r1(p.y - 5)] + 'l14 -13H' + r1(wlx - 3), 'class': 'lead' }); T(g, wlx, p.y - (l.win > 1 ? 27 : 14), l.s, 'hi halo');
      } else (l.low ? low : side).push(l);
    });
    side.sort(function (a, b) { return a.md - b.md; });
    var x = s.wx + 17.5 * s.rin / 2 + 14, last = -99, bot = s.gy + 1880 * s.sc;
    side.forEach(function (l) { l.ly = Math.max(l.y, last + 12.5, s.gy + 14); last = l.ly; });
    for (var i = side.length - 1, lim = bot; i >= 0; i--) { side[i].ly = Math.min(side[i].ly, lim); lim = side[i].ly - 12.5; }
    side.forEach(function (l) {
      E(g, 'path', { d: 'M' + [r1(l.x + 5 * s.rin), r1(l.y)] + 'L' + [r1(x - 8), r1(l.ly)] + 'H' + r1(x - 2), 'class': 'lead' });
      var n = T(g, x, l.ly + 4, l.s, 'hi halo');
      if (l.tag) assumed(n, l.tag, l.tip);
    });
    low.sort(function (a, b) { return a.md - b.md; });
    var yb = Math.min(s.H - 21, at('lower', 2414).y + 24), prev = s.wx - 34;
    low.forEach(function (l) {
      var lx = Math.max(prev, l.x - (l.md < 2200 ? 80 : 14)), row = yb;
      E(g, 'path', { d: 'M' + [r1(l.x - 3), r1(l.y + 5 * s.rin)] + 'L' + [r1(lx + 14), r1(row - 10)], 'class': 'lead' });
      var n = T(g, lx, row, l.s, 'hi halo');
      prev = lx + n.getComputedTextLength() + 12;
    });
  }

  function buildRigMoving() {
    var s = S, r = s.rig = E(well, 'g', { transform: 'translate(' + s.wx + ' ' + s.gy + ') scale(' + s.k + ')' }), i;
    // Racked stands
    s.rack = [];
    for (i = 0; i < 10; i++) s.rack.push(E(r, 'path', { d: 'M' + (-31 + i * 1.7) + ' ' + FLOOR + 'L' + (-25 + i * 1.05) + ' -152', stroke: i % 2 ? '#8796a2' : '#b7c4ce', 'stroke-width': 1.1 }));
    s.nipple = E(r, 'g'); rect(s.nipple, -5, FLOOR + 6, 10, 9, 'url(#s-dc)'); 
    s.flowline = E(r, 'g');
    E(s.flowline, 'path', { d: 'M-4 -47L-90 -33L-104 -33', stroke: '#1b242b', 'stroke-width': 4.4, fill: 'none' });
    E(s.flowline, 'path', { d: 'M-4 -47L-90 -33L-104 -33', stroke: '#7f8f9b', 'stroke-width': 2.8, fill: 'none' });
    s.fLine = E(r, 'path', { d: 'M-4 -47L-90 -33L-104 -33', stroke: '#fff', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-dasharray': '.1 5', fill: 'none' });
    s.stackG = E(r, 'g');
    s.riser = E(r, 'g');
    s.lines = E(r, 'path', { stroke: '#a9b6c0', 'stroke-width': .6, fill: 'none' });
    s.fast = E(r, 'path', { d: 'M9 ' + (CROWN - 4) + 'L44 ' + (FLOOR - 13), stroke: '#a9b6c0', 'stroke-width': .6, fill: 'none' });
    s.hose = E(r, 'path', { stroke: '#1c242b', 'stroke-width': 2.6, fill: 'none' });
    s.hose2 = E(r, 'path', { stroke: '#5b6d7a', 'stroke-width': 1.2, fill: 'none' });
    s.fHose = E(r, 'path', { stroke: '#fff', 'stroke-width': 1.3, 'stroke-linecap': 'round', 'stroke-dasharray': '.1 5', fill: 'none' });
    s.fStand = E(r, 'path', { d: 'M86 -10H27V-132', stroke: '#fff', 'stroke-width': 1.3, 'stroke-linecap': 'round', 'stroke-dasharray': '.1 5', fill: 'none' });
    s.kelly = rect(r, -1.8, -100, 3.6, 40, 'url(#s-dp)');
    s.kellyM = E(r, 'path', { stroke: '#27313a', 'stroke-width': .8, fill: 'none' });
    var b = s.block = E(r, 'g');
    rect(b, -7, -17, 14, 9, 'url(#s-motor)', { rx: 2 }); [-3.4, 3.4].forEach(function (x) { E(b, 'circle', { cx: x, cy: -14, r: 3.2, fill: 'url(#s-ball)' }); });
    rect(b, -2, -8, 4, 4, 'url(#s-dc)');
    rect(b, -8, -4, 16, 13, 'url(#s-tool)', { rx: 1.5 }); rect(b, -11, -1, 3.4, 8, 'url(#s-motor)', { rx: 1 }); rect(b, 7.6, -1, 3.4, 8, 'url(#s-motor)', { rx: 1 });
    rect(b, -3, 9, 6, 4, 'url(#s-dc)');
    E(b, 'path', { d: 'M-4.5 9L-3.4 17M4.5 9L3.4 17', stroke: '#c0ccd5', 'stroke-width': 1.1 }); rect(b, -4.2, 16, 8.4, 2.6, 'url(#s-brass)');
    // Coiled tubing injector and reel, wireline cable
    var c = s.ctG = E(r, 'g');
    E(c, 'path', { d: 'M0 -92Q2 -116 26 -108L104 -34', stroke: '#e5ac6b', 'stroke-width': 1.6, fill: 'none' });
    rect(c, -6, -92, 12, 15, 'url(#s-motor)', { rx: 1 }); rect(c, -3.5, -77, 7, 15, 'url(#s-dc)');
    E(c, 'circle', { cx: 108, cy: -36, r: 15, fill: 'url(#s-ball)', stroke: '#8a5c2b', 'stroke-width': 4 });
    s.reel = E(c, 'path', { d: 'M96 -36H120M108 -48V-24', stroke: '#222b33', 'stroke-width': 1.6, transform: 'rotate(0 108 -36)' });
    s.wlG = E(r, 'g'); E(s.wlG, 'path', { d: 'M0 -62V-176M3 -176L62 -66', stroke: '#e4ecf3', 'stroke-width': .8, fill: 'none' }); E(s.wlG, 'circle', { cx: 1.5, cy: -177, r: 3.4, fill: 'url(#s-ball)' });

    var g = s.rigLab = E(well, 'g');
    if (!s.narrow) {
      s.tdLead = E(g, 'path', { 'class': 'lead' }); s.tdLab = T(g, s.rigLabelX, 0, 'Top Drive', 'hi halo');
      s.stLead = E(g, 'path', { 'class': 'lead' }); s.stLab = T(g, s.rigLabelX, 0, 'BOP Stack', 'hi halo');
    }
    // Mud key
    g = over;
    if (!s.narrow) {
      s.mwBg = rect(g, 4, 3, 138, 64, '#0a1016', { rx: 3, opacity: 0 });
      s.mwT = T(g, 10, 17, '', 'hd');
      s.mwF = T(g, 10, 47, '', 'sm');
      rect(g, 10, 24, 104, 6, 'url(#s-mw)', { rx: 1 });
      s.mwM = E(g, 'path', { d: 'M0 22v10M-3 22h6M-3 32h6', stroke: '#fff', 'stroke-width': 1.5 });
      s.circD = E(g, 'circle', { cx: 13, cy: 57, r: 3.4 }); s.circT = T(g, 21, 61, '', 'hi');
    }
  }

  /* ================= 6 downhole detail ================= */
  function buildPanel() {
    var s = S;
    s.P = null;
    if (s.narrow) return;
    var w = s.pw, h = Math.round(Math.min(s.gy + (s.tight ? 1640 : 1800) * s.sc, s.H * .78) - 8), x = s.W - w - 8;
    panel.style.cssText = 'left:auto;right:8px;top:8px;width:' + w + 'px;height:' + h + 'px';
    rect(panel, .5, .5, w - 1, h - 1, 'url(#s-panel)', { rx: 3, stroke: '#3b5060' });
    var P = s.P = { w: w, h: h, x: x, top: 44, bot: h - 8, cx: w < 200 ? 46 : 58, half: w < 200 ? 40 : 50 };
    P.lx = P.cx + P.half + 9;
    P.title = T(panel, 9, 17, '', 'hd'); P.sub = T(panel, 9, 33, '');
    P.g = E(panel, 'g');
    P.scroll = 0; P.dyn = {};
  }
  function wrap(s, chars) {
    var out = [''];
    s.split(' ').forEach(function (w) { var l = out[out.length - 1]; if (l && (l + ' ' + w).length > chars) out.push(w); else out[out.length - 1] = l ? l + ' ' + w : w; });
    return out;
  }
  function sideLabel(P, g, y, s, r) { P.L.push({ y: y, r: r, lines: wrap(s, Math.floor((P.w - P.lx - 4) / 5.9)) }); }
  // Component labels are spread so that they never overlap, with a leader back to the part.
  function flushLabels(P, g) {
    var L = P.L.sort(function (a, b) { return a.y - b.y; }), end = P.h - 4, i;
    L.forEach(function (l) { l.h = l.lines.length * 12 + 2; l.c = l.y; });
    for (i = 0; i < L.length; i++) L[i].c = Math.max(L[i].c, i ? L[i - 1].c + (L[i - 1].h + L[i].h) / 2 : P.top + L[i].h / 2);
    for (i = L.length - 1; i >= 0; i--) { L[i].c = Math.min(L[i].c, end - L[i].h / 2); end = L[i].c - L[i].h / 2; }
    L.forEach(function (l) {
      E(g, 'path', { d: 'M' + r1(P.cx + l.r + 1) + ' ' + r1(l.y) + 'L' + r1(P.lx - 3) + ' ' + r1(l.c), 'class': 'lead' });
      l.lines.forEach(function (t, k) { T(g, P.lx, l.c + 4 + (k - (l.lines.length - 1) / 2) * 12, t, 'hi'); });
    });
  }

  var HGT = { dp: 2, hwdp: 1.5, dc: 1.5, nmdc: 1.1, stb: .9, jar: 1.1, sub: .65, pdc: .85, cone: .8, mill: .8, pdm: 1.5, rss: 1.5, lwd: 1.4, mwd: 1.2, scraper: 1, overshot: 1, whipstock: 1.8, bridgeplug: 1.2,
    logging: 2, guide: .7, rtts: 1.2, packer: 1.2, tubing: 1.7, nozzle: .6, ct: 2, nipple: .7, ssd: 1, sssv: 1.1, wire: 2.4 };
  // Draws one component, returns an updater when it has rotating faces.
  function drawComp(g, c, cx, y, h, z) {
    var w = c.od * z, x = cx - w / 2, f = 'url(#s-' + (KIND[c.type] || 'dp') + ')', R = w / 2, rot = null, i, n;
    var body = function (ww, yy, hh, ff, rx) { return rect(g, cx - ww / 2, yy, ww, hh, ff || f, rx ? { rx: rx } : null); };
    var ring = function (yy, hh, c2) { rect(g, x, yy, w, hh, c2 || '#0a0f14', { opacity: .45 }); };
    var joint = function () { body(w * 1.02, y + h - 5, 5, 'url(#s-dc)'); body(w * 1.02, y, 4, 'url(#s-dc)'); };
    var spin = function (y0, y1, rf, nb, tw, wid, col, edge) {
      var p = E(g, 'path', { fill: col || '#c9d5de', stroke: edge || '#1a2128', 'stroke-width': .6 });
      rot = function (phi) { set(p, { d: blades(cx, y0, y1, rf, nb, tw, phi, wid) }); };
    };
    switch (c.type) {
      case 'pdc':
        body(w * .62, y, h * .3); 
        E(g, 'path', { d: 'M' + [x, y + h * .3] + 'V' + r1(y + h * .62) + 'Q' + [x + w * .06, y + h, cx, y + h] + 'Q' + [x + w * .94, y + h, x + w, y + h * .62] + 'V' + r1(y + h * .3) + 'Z', fill: 'url(#s-dc)' });
        spin(y + h * .3, y + h * .97, function (q) { return R * (q < .5 ? 1 : Math.sqrt(Math.max(.02, 1 - Math.pow((q - .5) / .5, 2)))); }, 6, .5, .2, '#d9e4ec');
        var cut = E(g, 'path', { stroke: '#ffcf66', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-dasharray': '.1 4', fill: 'none' }), r0 = rot;
        rot = function (phi) {
          r0(phi);
          for (var d = '', j = 0; j < 6; j++) { var a = phi + j * Math.PI / 3; if (Math.cos(a) > .1) d += 'M' + r1(cx + R * Math.sin(a + .16)) + ' ' + r1(y + h * .34) + 'Q' + r1(cx + R * Math.sin(a + .5)) + ' ' + r1(y + h * .8) + ' ' + r1(cx + R * .3 * Math.sin(a + .5)) + ' ' + r1(y + h * .95); }
          set(cut, { d: d || 'M0 0' });
        };
        break;
      case 'cone':
        body(w * .7, y, h * .45);
        spin(y + h * .35, y + h, function (q) { return R * (q < .3 ? .75 + q * .8 : 1 - (q - .3) * .75); }, 3, .15, .75, 'url(#s-dc)', '#0f151a');
        var teeth = E(g, 'path', { stroke: '#e5edf2', 'stroke-width': 2, 'stroke-dasharray': '1.6 2.4', fill: 'none' }), r2 = rot;
        rot = function (phi) { r2(phi); set(teeth, { d: 'M' + r1(x + 3) + ' ' + r1(y + h * .62) + 'H' + r1(x + w - 3) + 'M' + r1(x + w * .14) + ' ' + r1(y + h * .82) + 'H' + r1(x + w * .86), 'stroke-dashoffset': r1(phi * 6 % 4) }); };
        break;
      case 'mill':
        body(w * .6, y, h); spin(y + h * .25, y + h * .98, function () { return R; }, 8, .4, .16, '#d0a869'); break;
      case 'stb':
        body(w * .62, y, h); spin(y + h * .16, y + h * .84, function (q) { return R * (q < .12 ? .8 : q > .85 ? .8 : 1); }, 4, 1.1, .3, '#b4c1cb'); break;
      case 'rss':
        body(w, y, h); ring(y + h * .3, 1.5); ring(y + h * .55, 1.5);
        spin(y + h * .62, y + h * .86, function () { return R * 1.13; }, 3, 0, .34, '#bff0e6'); break;
      case 'pdm':
        body(w, y, h); ring(y + h * .72, 1.5);
        n = E(g, 'path', { d: 'M' + [x + w * .2, y + h * .1] + 'V' + (y + h * .64) + 'H' + (x + w * .8) + 'V' + (y + h * .1) + 'Z', fill: '#191309', opacity: .85 });
        var ro = E(g, 'path', { stroke: '#f0d48d', 'stroke-width': r1(w * .24), fill: 'none', 'stroke-linejoin': 'round' });
        rot = function (phi) { for (var d = '', j = 0; j <= 12; j++) d += (j ? 'L' : 'M') + r1(cx + w * .13 * Math.sin(j * 1.1 + phi * 2)) + ' ' + r1(lerp(y + h * .12, y + h * .62, j / 12)); set(ro, { d: d }); };
        break;
      case 'lwd': case 'mwd':
        body(w, y, h); for (i = 0; i < 3; i++) { ring(y + h * (.2 + i * .2), 2, '#062032'); } E(g, 'circle', { cx: cx - w * .08, cy: y + h * .82, r: r1(w * .13), fill: '#8fe3ff', stroke: '#0a2430' }); break;
      case 'dc': case 'nmdc':
        body(w, y, h); joint();
        n = E(g, 'path', { fill: '#000', opacity: .3 }); rot = function (phi) { set(n, { d: blades(cx, y + 6, y + h - 6, function () { return R; }, 3, 2.4, phi, .1) }); }; break;
      case 'hwdp':
        body(w * .84, y, h); body(w * 1.1, y + h * .44, h * .14, 'url(#s-dc)', 1); body(w * 1.16, y + h - 7, 7, 'url(#s-dc)', 1); body(w * 1.16, y, 6, 'url(#s-dc)', 1); break;
      case 'dp': case 'tubing': case 'ct':
        body(w * .86, y, h);
        if (c.type !== 'ct') { body(w * 1.12, y + h - 8, 8, 'url(#s-dc)', 1); body(w * 1.12, y + h * .42, 8, 'url(#s-dc)', 1); }
        break;
      case 'jar':
        body(w, y, h); body(w * .7, y + h * .36, h * .2, 'url(#s-csg)'); joint(); break;
      case 'scraper':
        body(w * .5, y, h); w = w * .9;
        for (i = 0; i < 3; i++) for (n = 0; n < 3; n++) rect(g, cx - w / 2 + n * w * .35, y + h * (.14 + i * .25), w * .3, h * .17, 'url(#s-csg)', { stroke: '#11181e', 'stroke-width': .6 });
        break;
      case 'bridgeplug': case 'rtts': case 'packer':
        body(w * .72, y, h); body(w, y + h * .32, h * .3, 'url(#s-rubber)', 3);
        body(w * .94, y + h * .12, h * .13); body(w * .94, y + h * .7, h * .13);
        for (i = 0; i < 4; i++) { rect(g, cx - w * .44, y + h * (.13 + i * .03), w * .88, .8, '#000', { opacity: .4 }); rect(g, cx - w * .44, y + h * (.71 + i * .03), w * .88, .8, '#000', { opacity: .4 }); }
        break;
      case 'whipstock':
        body(w, y + h * .62, h * .38); E(g, 'path', { d: 'M' + [x, y] + 'L' + [x + w, y + h * .62] + 'H' + x + 'Z', fill: f }); E(g, 'path', { d: 'M' + [x + 1, y] + 'L' + [x + w, y + h * .62], stroke: '#ffd0b5', 'stroke-width': 1.6 });
        body(w * 1.02, y + h * .78, h * .13, 'url(#s-rubber)', 2); break;
      case 'overshot':
        body(w * .8, y, h * .5); E(g, 'path', { d: 'M' + [cx - w * .5, y + h * .45] + 'H' + (cx + w * .5) + 'V' + (y + h) + 'L' + [cx + w * .3, y + h * .8] + 'H' + (cx - w * .3) + 'L' + [cx - w * .5, y + h] + 'Z', fill: f }); break;
      case 'logging':
        body(w, y, h, f, 3); for (i = 1; i < 6; i++) ring(y + h * i / 6, 1.6);
        [.22, .72].forEach(function (q) { E(g, 'path', { d: 'M' + [x, y + h * q - 9] + 'q' + [-w * .3, 9, 0, 18] + 'M' + [x + w, y + h * q - 9] + 'q' + [w * .3, 9, 0, 18], stroke: '#cfd9e0', 'stroke-width': 1.4, fill: 'none' }); }); break;
      case 'ssd':
        body(w, y, h); [0, 1, 2].forEach(function (j) { rect(g, cx - w * .32 + j * w * .24, y + h * .36, w * .14, h * .28, '#07131b', { rx: 1 }); }); break;
      case 'sssv':
        body(w, y, h, f, 2); E(g, 'path', { d: 'M' + [cx - w * .28, y + h * .52] + 'L' + [cx + w * .22, y + h * .36], stroke: '#0a1c1a', 'stroke-width': 3 }); ring(y + h * .16, 1.6); ring(y + h * .8, 1.6); break;
      case 'nipple': body(w, y + h * .1, h * .8, f, 2); ring(y + h * .5, 1.6); break;
      case 'guide': body(w * .8, y, h * .4); E(g, 'path', { d: 'M' + [cx - w * .5, y + h * .3] + 'H' + (cx + w * .5) + 'V' + (y + h * .8) + 'L' + [cx + w * .3, y + h] + 'H' + (cx - w * .5) + 'Z', fill: f }); break;
      case 'nozzle': body(w, y, h, f, 3); break;
      case 'wire': rect(g, cx - .9, y, 1.8, h, '#d9e3ea'); break;
      default: body(w, y, h); joint();
    }
    return rot;
  }

  // What surrounds the tool at a given MD: the innermost casing already landed, or open hole.
  function enclosure(t, md, bore) {
    var c = casings.filter(function (q) { return t >= q.landed && md >= q.top - 1 && md <= q.shoe && !(bore === 'upper' && md > KO); }).pop();
    if (c) return { key: c.id, od: c.od, id: c.od * .895, csg: c };
    var h = data.wellbore.openHole.filter(function (q) { return md >= q.topMDm - 1 && (q.wellbore === 'upper_lateral') === (bore === 'upper' && md >= KO); }).pop();
    if (!h) h = data.wellbore.openHole[0];
    return { key: h.id, od: h.sizeIn, id: h.sizeIn };
  }

  function rebuildPanel(v) {
    var P = S.P, g = P.g, D = P.dyn = { rot: [] }, top = P.top, H = P.h - top - 1;
    clear(g); P.L = [];
    var clip = E(E(g, 'defs'), 'clipPath', { id: 's-pclip' }); rect(clip, P.cx - P.half, top, P.half * 2, H, '#fff');
    var fclip = E(E(g, 'defs'), 'clipPath', { id: 's-fclip' }); rect(fclip, P.cx - P.half, top, P.half * 2, P.h - (v.tail ? 14 : 40) - top, '#fff');
    if (v.mode === 'stack') {
      var n = v.stack.reduce(function (a, p) { return a + p[2]; }, 0) || 1, u = Math.min((P.h - top - 40) / n, P.half / 21);
      var by = P.h - 22;
      rect(g, 6, by, P.w - 12, 8, 'url(#s-ground)');
      if (!v.stack.length) T(g, 9, top + 14, 'Conductor only', '');
      drawStack(g, v.stack, P.cx, by, u, function (s, y, r) { sideLabel(P, g, y, s, Math.min(r, P.half)); }, Math.min((P.h - top - 40) / n, u * 3));
      flushLabels(P, g);
      return;
    }
    var col = E(g, 'g', { 'clip-path': 'url(#s-pclip)' }), en = v.enc, cx = P.cx;
    var z = (P.half * 2 - 26) / (v.csg ? en.od : Math.max(en.od, v.surf.od)), rI = en.id / 2 * z, rO = en.od / 2 * z;
    D.z = z;
    // Rock, then cement and casing or a rough hole wall, then the mud column
    D.rock = [rect(col, cx - P.half, top, P.half * 2, H, 'url(#s-fm0)')]; rect(col, cx - P.half, top, P.half * 2, H, 'url(#s-side)');
    if (en.csg) {
      rect(col, cx - rO - 9, top, rO * 2 + 18, H, 'url(#s-cem)');
      rect(col, cx - rO, top, rO * 2, H, '#10161b');
      D.wall = E(col, 'g');
      [-1, 1].forEach(function (q) {
        rect(D.wall, q < 0 ? cx - rO : cx + rI, top - 90, rO - rI, H + 180, 'url(#s-csg)');
        for (var y = top - 90; y < top + H + 90; y += 90) rect(D.wall, q < 0 ? cx - rO - 1.5 : cx + rI, y, rO - rI + 1.5, 13, 'url(#s-dc)', { stroke: '#0c1116', 'stroke-width': .5 });
      });
      D.wallMod = 90;
    } else {
      var wall = function (q) { for (var d = 'M' + (cx + q * rI), y = top - 48, i = 0; y <= top + H + 48; y += 6, i++) d += ' ' + r1(cx + q * (rI + [0, 1.6, .4, 2.2, .8, 1.2, -.4, 1.8][i % 8])) + ' ' + r1(y); return d; };
      D.wall = E(col, 'path', { d: wall(-1).replace(/^M\S+ /, 'M') + ' ' + wall(1).replace(/^M\S+ /, '').split(' ').reduce(function (a, w, i, l) { return i % 2 ? a : [l[i] + ' ' + l[i + 1]].concat(a); }, []).join(' ') + 'Z', fill: '#0e0c09', stroke: '#a58f69', 'stroke-width': 1.4 });
      D.wallMod = 48;
    }
    D.mud = rect(col, cx - rI + 1, top, rI * 2 - 2, H, '#3fa9e0', { opacity: .3 });
    rect(col, cx - rI, top, rI * 2, H, 'url(#s-bore)');

    // Rock left to drill, below the tool
    var tipY = P.h - (v.tail ? 14 : 40);
    if (v.window) {
      E(col, 'path', { d: 'M' + [cx - rI, tipY - H * .3] + 'L' + [cx + rI, tipY + 6] + 'V' + P.h + 'H' + (cx - rI) + 'Z', fill: 'url(#s-plug)', stroke: '#ffd0b5', 'stroke-width': 1.2 });
      rect(col, cx + rI - .5, tipY - 74, P.half, 78, 'url(#s-fm9)', { opacity: 1 }); rect(col, cx + rI - .5, tipY - 74, 2, 78, '#ffcf66', { opacity: .8 });
    }
    D.floor = E(col, 'g'); D.rock.push(rect(D.floor, cx - rI - 1, tipY + 1, rI * 2 + 2, P.h, 'url(#s-fm0)')); rect(D.floor, cx - rI - 1, tipY + 1, rI * 2 + 2, 5, '#000', { opacity: .5 });

    var tool = E(g, 'g', { filter: 'url(#s-shadow)' }), y1 = tipY, y0 = top + 2;
    var fl = D.flow = E(g, 'g', { 'clip-path': 'url(#s-fclip)' });
    if (v.csg) {                                                       // casing or liner being run and cemented
      var c = v.csg, w = c.od * z, wt = Math.max(3, w * .07), L = y1 - y0;
      D.ann = E(tool, 'g'); D.annR = rect(D.ann, cx - rI + 1, 0, rI * 2 - 2, 10, 'url(#s-cem)');
      rect(tool, cx - w / 2, y0, w, L, '#0c1217');
      D.inMud = rect(tool, cx - w / 2 + wt, y0, w - 2 * wt, L, '#3fa9e0', { opacity: .45 });
      D.inCem = rect(tool, cx - w / 2 + wt, y0, w - 2 * wt, 0, 'url(#s-cem)');
      rect(tool, cx - w / 2 + wt, y0, w - 2 * wt, L, 'url(#s-bore)', { opacity: .8 });
      [-1, 1].forEach(function (q) { rect(tool, q < 0 ? cx - w / 2 : cx + w / 2 - wt, y0, wt, L, 'url(#s-csg)'); });
      var parts = [[.93, 'Float Shoe'], [.74, 'Float Collar'], [.55, 'Centralizer'], [.33, c.size + ' ' + (c.liner ? 'Liner' : 'Casing')]];
      if (c.liner) parts.push([.12, 'Liner Hanger, Top Packer']); else parts.push([.14, 'Centralizer']);
      parts.forEach(function (p) {
        var y = y0 + L * p[0];
        if (/Centr/.test(p[1])) [-1, 1].forEach(function (q) { E(tool, 'path', { d: 'M' + [cx + q * w / 2, y - 16] + 'Q' + [cx + q * (rI + (rI - w / 2) * .6), y, cx + q * w / 2, y + 16], stroke: '#e2c57d', 'stroke-width': 2.2, fill: 'none' }); });
        else if (/Collar/.test(p[1])) { rect(tool, cx - w / 2, y - 7, w, 14, 'url(#s-brass)'); E(tool, 'circle', { cx: cx, cy: y, r: 4, fill: 'url(#s-ball)' }); }
        else if (/Shoe/.test(p[1])) E(tool, 'path', { d: 'M' + [cx - w / 2, y - 12] + 'H' + (cx + w / 2) + 'V' + (y1 - 8) + 'Q' + [cx + w * .3, y1 + 4, cx, y1 + 4] + 'Q' + [cx - w * .3, y1 + 4, cx - w / 2, y1 - 8] + 'Z', fill: 'url(#s-brass)' });
        else if (/Hanger/.test(p[1])) { rect(tool, cx - w * .56, y - 16, w * 1.12, 12, 'url(#s-rubber)', { rx: 3 }); rect(tool, cx - w * .54, y, w * 1.08, 10, 'url(#s-plug)'); }
        else { rect(tool, cx - w / 2 - 2, y - 8, w + 4, 16, 'url(#s-csg)', { opacity: .9 }); }
        sideLabel(P, g, y, p[1], w / 2 + 2);
      });
      D.toolR = w / 2; D.bore = w / 2 - wt; D.boreEnd = y0 + L * .92; D.cemY = [y0, y1];
    } else if (v.tool) {
      var list = v.tool.comps.slice();
      if (v.drop) list = list.filter(function (q) { return q.type !== v.drop; });
      if (v.tail) list.unshift(v.tail);
      var max = Math.max(5, Math.floor((y1 - y0) / 24));
      ['sub', 'nmdc', 'dc', 'hwdp', 'jar'].forEach(function (ty) { while (list.length > max) { var ix = list.map(function (q) { return q.type; }).lastIndexOf(ty); if (ix < 1) break; list.splice(ix, 1); } });
      var tot = list.reduce(function (a, q) { return a + (HGT[q.type] || 1); }, 0), y = y1, big = 0;
      list.forEach(function (q) {
        var h = (y1 - y0) * (HGT[q.type] || 1) / tot;
        y -= h;
        var r = drawComp(tool, { type: q.type, od: Math.min(q.od, en.id * 1.0) }, cx, y, h, z);
        if (r) D.rot.push(r);
        sideLabel(P, g, y + h / 2, q.label, q.od * z / 2);
        big = Math.max(big, q.od * z / 2);
      });
      D.toolR = Math.min(list[list.length - 1].od * z / 2, rI * .8);
      D.bore = /^(wire)$/.test(list[list.length - 1].type) ? 0 : Math.max(2.4, D.toolR * .34); D.boreEnd = y1 - (y1 - y0) * (HGT[list[0].type] || 1) / tot * .75;
      if (D.bore) { D.boreR = rect(fl, cx - D.bore, y0, D.bore * 2, D.boreEnd - y0, '#071017', { opacity: .8 }); D.boreM = rect(fl, cx - D.bore, y0, D.bore * 2, D.boreEnd - y0, '#3fa9e0', { opacity: .4 }); }
      if (v.ctl) E(tool, 'path', { d: 'M' + (cx + D.toolR + 3) + ' ' + y0 + 'V' + r1(y0 + (y1 - y0) * .32), stroke: '#6fe0b0', 'stroke-width': 1.6 });
    }
    flushLabels(P, g);
    // Flow arrows
    var chev = function (x, y, ww, up) { return 'M' + r1(x - ww) + ' ' + r1(up ? y + ww : y - ww) + 'L' + r1(x) + ' ' + r1(y) + 'L' + r1(x + ww) + ' ' + r1(up ? y + ww : y - ww); };
    var mk = function (x, ww, up, y2) { for (var d = '', y = top - 24; y < y2 + 24; y += 24) d += chev(x, y, ww, up); return d; };
    var cp = E(E(fl, 'defs'), 'clipPath', { id: 's-bclip' }); rect(cp, cx - 30, top, 60, D.boreEnd - top, '#fff');
    var inG = E(fl, 'g', { 'clip-path': 'url(#s-bclip)' }), rm = (Math.max(D.toolR || 0, v.ann || 0) + rI) / 2, aw = clamp((rI - (D.toolR || 0)) * .28, 1.6, 4.5);
    D.inA = E(inG, 'path', { d: mk(cx, clamp((D.bore || 0) * .75, 2, 6), !!v.inUp, P.h), stroke: '#fff', 'stroke-width': 2, fill: 'none', 'stroke-linejoin': 'round' });
    D.anA = E(fl, 'path', { d: mk(cx - rm, aw, !v.anDown, P.h) + mk(cx + rm, aw, !v.anDown, P.h), stroke: '#fff', 'stroke-width': 1.8, fill: 'none', 'stroke-linejoin': 'round' });
    for (var d = '', i = 0; i < 26; i++) { var yy = top - 48 + i * (H + 96) / 26, q = i % 2 ? 1 : -1; d += 'M' + r1(cx + q * (rm + ((i * 7) % 5 - 2) * aw * .35)) + ' ' + r1(yy) + 'h.1'; }
    D.cut = E(fl, 'path', { d: d, stroke: '#d3aa6d', 'stroke-width': 2.6, 'stroke-linecap': 'round' });
    D.dirs = [v.inUp ? -1 : 1, v.anDown ? 1 : -1];
  }

  /* ================= 7 frame loop ================= */
  var frame = { key: {}, phase: .5, block: .5, phi: 0, flow: 0, lastMD: null, lastT: null, lastOp: null };
  var st = null, dirty = false, raf = 0, prevNow = 0;
  var calm = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)');

  function clockStep(now) {
    raf = 0;
    var dt = prevNow ? Math.min(.1, (now - prevNow) / 1000) : .016;
    prevNow = now;
    try { render(dt); } catch (e) { console.error('Schematic:', e); S = null; return; }
    // Rotation, circulation and alerts keep moving on a paused step; otherwise the loop sleeps.
    if (st.playing || dirty || (S && S.live && !(calm && calm.matches))) kick(); else prevNow = 0;
  }
  function kick() { if (!raf) raf = requestAnimationFrame(clockStep); }

  function render(dt) {
    dirty = false;
    if (!S || !st || !st.op) return;
    var s = S, t = st.t, o = st.op, p = plans[o._i], f = st.opProgress, b = p.bore, q = s.rin, K = frame.key, mdLimit = tdMD[b];
    var pos = clamp(along(p.w, f), 0, mdLimit), ct = p.isCT ? along(p.ctW, f) : 0, still = calm && calm.matches;
    if (p.making && o.activity === 'DRILLING') pos = Math.min(mdLimit, st.holeMD);
    var csg = p.csg, hanging = csg && t < csg.landed, mw = mwAt(st), col = mudColor(mw.mwSG), hot = mix(col, '#ffffff', .4);

    // Animation clocks
    var dMD = frame.lastMD == null || frame.lastOp !== p.w && !p.moves ? 0 : pos - frame.lastMD;
    frame.lastMD = pos; frame.lastOp = p.w;
    if (!still) { frame.phi = (frame.phi + (p.rot ? dt * 7 : 0)) % (Math.PI * 2 * 60); frame.flow = (frame.flow + (p.flow ? dt : 0)) % 7200; }
    var strokes = Math.min(Math.abs(dMD) / STAND_M, STROKE_HZ * dt * (p.making ? .8 : 1));
    if (!st.playing && Math.abs(dMD) > .5) frame.phase = (pos / STAND_M) % 1; else if (p.moves) frame.phase = (frame.phase + strokes) % 1;

    /* --- holes --- */
    s.holes.forEach(function (h) {
      var H = h.h, end = t < h.start ? 0 : (h.b === 'upper' ? (t >= h.start ? st.holeMD : 0) : t >= 1045 ? H.bottomMDm : Math.min(H.bottomMDm, st.holeMD));
      if (h.b === 'upper') h.tube.range('upper', KO, Math.max(KO, end)); else h.tube.range('lower', H.id === 'hole-17.5' ? 0 : H.topMDm, end);
      h.end = end;
    });
    var deep = st.holeMD, lowEnd = t >= 1045 ? tdMD.lower : deep;

    /* --- casing, cement --- */
    casings.forEach(function (c) {
      var on = t >= c.landed, j = cementAt(c, t), run = csg === c && hanging;
      s.csg[c.id].range('lower', c.top, on ? c.shoe : 0);
      s.runCsg[c.id].range('lower', run ? Math.max(0, c.liner ? pos - (c.shoe - c.top) : 0) : 0, run ? pos : 0);
      s.cement[c.id].range('lower', lerp(c.shoe, c.job.top, j.ann), j.ann > 0 ? c.shoe : 0);
      if (j.done) {
        var toc = c.toc;
        c.drillOut.forEach(function (d) { if (t >= d.tStartHr) toc = lerp(d.fromMDm, d.toMDm, clamp((t - d.tStartHr) / d.durationHr, 0, 1)); });
        s.icem[c.id].range('lower', toc, c.shoe);
      } else s.icem[c.id].range('lower', j.a * c.shoe, j.b * c.shoe);
      if (csg === c) p._cem = j;
    });

    /* --- mud column --- */
    var lined = t >= casings[2].landed, two = t >= casings[1].landed, one = t >= casings[0].landed;
    s.mudSeg.forEach(function (m, i) {
      var dia = i === 0 ? (two ? 9.625 * .8 : one ? 12.25 : 17.5) : i === 1 ? (lined ? 5.6 : 8.5) : 6;
      var z = m.b === 'upper' ? (t >= 1045 ? deep : 0) : Math.min(m.z, lowEnd), w = r1(dia * q - .6);
      set(m.tube.p[0], { stroke: col, 'stroke-width': w }); set(m.tube.p[1], { stroke: hot, 'stroke-width': r1(w * .4) });
      m.tube.range(m.b, m.a, z);
    });

    /* --- sidetrack and completion hardware --- */
    s.bpTemp.range('lower', 1895, t >= 953 && t < 960.6 ? 1925 : 0);
    s.bp.range('lower', 2068, t >= 997 && t < 1548.5 ? 2095 : 0);
    s.ws.range('lower', 2030, t >= 1041.5 && t < 1530.5 ? 2062 : 0);
    var win = t >= 1045, wk = win + '';
    if (K.win !== wk) {
      K.win = wk; clear(s.window);
      if (win) { var pw = at('upper', KO + 2), a = Math.atan2(pw.ty, pw.tx) * 180 / Math.PI; E(s.window, 'ellipse', { cx: r1(pw.x + 3), cy: r1(pw.y - 3), rx: 9 * s.k, ry: 3.2 * s.k, fill: '#0a0d10', stroke: '#ffcf66', 'stroke-width': 1.5, transform: 'rotate(' + r1(a) + ' ' + r1(pw.x + 3) + ' ' + r1(pw.y - 3) + ')' }); }
    }
    var isTub = p.tool === TOOLS.dst || p.tool === TOOLS.completion, comp3 = p.tool === TOOLS.completion;
    s.tubing.range('lower', 0, isTub ? pos : 0);
    var pk = comp3 ? pos - 21.5 : p.tool === TOOLS.dst ? pos - 18.5 : 0;
    s.pkr.range('lower', Math.max(0, pk - 14), isTub && pk > 0 ? pk + 14 : 0);
    s.ssd.range('lower', Math.max(0, pos - 62), comp3 && pos > 70 ? pos - 40 : 0);
    var sv = pos - 1519;
    s.sssv.range('lower', Math.max(0, sv - 12), comp3 && sv > 0 ? sv + 12 : 0);
    show(s.ctl, comp3 && sv > 0);
    if (comp3 && sv > 0) set(s.ctl, { d: 'M' + r1(s.wx + 2.9 * q) + ' ' + s.gy + 'V' + r1(s.gy + sv * s.sc) });

    /* --- moving string --- */
    var tool = p.tool, inHole = pos > .5 && tool && !isTub && !(hanging && !csg.liner);
    var linerDP = hanging && csg.liner ? Math.max(0, pos - (csg.shoe - csg.top)) : 0;
    s.pipe.range(b, 0, linerDP || (inHole && !tool.wire && !hanging ? pos : 0));
    s.wire.range(b, 0, inHole && tool.wire && !hanging ? pos : 0);
    s.ct.range('upper', 0, ct);
    var body = inHole && !hanging && !(csg && !csg.liner && !csg._x && t < csg.landed) ? tool : null, tipP = null;
    var LEN = 34 * s.k / s.sc, mk = body && body.comps[0].type;       // BHA length on screen, in metres
    var len = body ? Math.min(pos, LEN) : 0, seg = function (k, a, z, w) {
      var u = s.bha[k];
      if (body && len > 1) { var q4 = steel(w, k); u.p.forEach(function (n, i) { set(n, { 'stroke-width': r1(q4[i][0]) }); }); u.range(b, Math.max(0, pos - len * a), pos - len * z); } else u.range(b, 0, 0);
    };
    if (body) {
      var bw = clamp(body.comps[0].od * q * .86, 7, 22), cw = clamp((body.comps[1] || body.comps[0]).od * q * .82, 5, bw * .85);
      var plug = /bridgeplug|whipstock|overshot/.test(mk), lg = mk === 'logging', has = function (ty) { return body.comps.some(function (c) { return c.type === ty; }); };
      var gone = (mk === 'whipstock' && t >= 1041.5) || (mk === 'bridgeplug' && ((t >= 997 && t < 1100) || (body.id === 'wlplug' && t >= 953)));
      var carry = mk === 'overshot' && ((t >= 1531 && t < 1538.5) || t >= 1549 || (t >= 961.25 && t < 969));
      seg('dc', 1, 0, cw);
      seg('tool', has('lwd') || has('rss') ? .55 : 0, has('lwd') || has('rss') ? .3 : 0, cw * 1.04);
      seg('motor', has('pdm') ? .3 : has('scraper') ? .8 : 0, has('pdm') ? .08 : has('scraper') ? .6 : 0, has('scraper') ? 5.9 * q : cw * 1.04);
      seg('log', lg ? .8 : 0, 0, cw);
      seg('plug', (plug && !gone) || carry ? .5 : 0, 0, 5.4 * q);
      tipP = at(b, pos);
    } else for (var k0 in s.bha) s.bha[k0].range(b, 0, 0);
    var bitOn = body && /pdc|cone|mill/.test(mk), bk = bitOn ? mk + r1(bw) : '';
    if (K.bit !== bk) {
      K.bit = bk; clear(s.bit); s.bitR = null;
      if (bitOn) {
        E(s.bit, 'path', { d: 'M-9 ' + (-bw * .3) + 'H-5V' + (-bw / 2) + 'H0Q5 ' + (-bw * .4) + ' 5.5 0Q5 ' + (bw * .4) + ' 0 ' + (bw / 2) + 'H-5V' + (bw * .3) + 'H-9Z', fill: 'url(#s-dc-v)', stroke: '#0a0f13', 'stroke-width': .8 });
        s.bitR = E(s.bit, 'path', { stroke: '#ffcf66', 'stroke-width': 1.5, fill: 'none' });
      }
    }
    show(s.bit, !!bitOn);
    if (bitOn) {
      set(s.bit, { transform: 'translate(' + r1(tipP.x) + ' ' + r1(tipP.y) + ') rotate(' + r1(Math.atan2(tipP.ty, tipP.tx) * 180 / Math.PI) + ')' });
      for (var d = '', j = 0; j < 5; j++) { var an = frame.phi + j * 1.2566; if (Math.cos(an) > 0) d += 'M-4 ' + r1(Math.sin(an) * bw / 2) + 'L4 ' + r1(Math.sin(an + .25) * bw * .36); }
      set(s.bitR, { d: d || 'M0 0' });
    }

    /* --- flow in the main view --- */
    var conduitEnd = p.isCT ? ct : csg ? (hanging ? pos : csg.shoe) : p.flowUp || p.squeeze ? tdMD.upper : pos, flowing = p.flow && conduitEnd > 5, bF = p.isCT || p.flowUp || p.squeeze ? 'upper' : b;
    var strR = csg ? csg.od * q / 2 : isTub ? 1.75 * q : 2.3 * q * .8, cF = p.acid ? '#d7f25a' : p.flowUp ? '#e0a04a' : p.cement ? '#d5d6d2' : hot;
    var anOn = flowing && !p.isCT && !p.flowUp && !p.squeeze, off = frame.flow * 34;
    [s.fDown, s.fUpL, s.fUpR, s.cutL].forEach(function (n, i) { show(n, i === 0 ? flowing : i === 3 ? anOn && o.activity === 'DRILLING' : anOn); });
    if (flowing) {
      var fk = bF + r1(at(bF, conduitEnd).s) + '/' + strR + lined + two + one;
      var reach = p.flowUp || p.squeeze ? 0 : 1;
      if (K.flow !== fk) {
        K.flow = fk;
        set(s.fDown, { d: sub(bF, conduitEnd, 0) });
        if (reach && !p.isCT) { set(s.fUpL, { d: sub(bF, conduitEnd, -1, strR, t) }); set(s.fUpR, { d: sub(bF, conduitEnd, 1, strR, t) }); set(s.cutL, { d: sub(bF, conduitEnd, 1, strR + 1, t) }); }
      }
      var inDir = p.reverse || p.flowUp ? 1 : -1, vis = clamp(.6 + (mw.mwSG - 1.05) * 1.1, .6, 1);
      set(s.fDown, { stroke: mix(cF, '#ffffff', .25), 'stroke-dashoffset': r1(inDir * off % 900), opacity: r1(vis) });
      set(s.fUpL, { stroke: cF, 'stroke-dashoffset': r1(-inDir * off * .8 % 800), opacity: r1(vis) }); set(s.fUpR, { stroke: cF, 'stroke-dashoffset': r1(-inDir * off * .8 % 800), opacity: r1(vis) });
      set(s.cutL, { 'stroke-dashoffset': r1(off * .8 % 920) });
    } else K.flow = '';

    /* --- labels --- */
    drawWellLabels(t);
    if (s.mdT) s.mdT.forEach(function (n) { show(n, n._b === 'lower' ? lowEnd >= n._md : t >= 1083 && deep >= n._md); });
    var lith = 0, F = data.formations, y = st.holeMD;
    F.forEach(function (fm, i) { if ((t >= 1045 ? 3000 : y) >= fm.topMDm) lith = i; });
    var tipMD = p.isCT ? ct : csg ? (hanging ? pos : csg.shoe) : pos, tp = at(bF, tipMD), tipTVD = interp(traj[bF], clamp(tipMD, 0, tdMD[bF])).tvd, here = 0;
    F.forEach(function (fm, i) { if (tipTVD >= fm.topTVDm - .1) here = i; });
    if (K.fm !== lith + '/' + here) { K.fm = lith + '/' + here; s.fmT.forEach(function (n, i) { n.setAttribute('class', 'fm halo' + (i <= lith ? ' open' : '') + (i === here && tipMD > 5 ? ' now' : '')); }); }
    // Below the window, the upper lateral borrows the main bore tops.
    var borrow = t >= 1045 && bF === 'upper' && !s.narrow;
    if (K.asm !== borrow) {
      K.asm = borrow;
      s.fmT.forEach(function (n, i) {
        if (F[i].topMDm <= KO) return;
        var old = n.querySelector('tspan');
        if (old) { window.DDR.ui.hideTip(); n.removeChild(old); }
        if (borrow) assumed(n, ' (assumed)', window.DDR.assumedTops);
      });
    }
    var name = p.isCT ? 'CT Nozzle' : csg ? (hanging ? csg.size + (csg.liner ? ' Liner Shoe' : ' Casing Shoe') : '') : tool ? tool.tip : '';
    if (tool && gone) name = mk === 'whipstock' ? 'Mill' : 'Setting Tool';
    var tagOn = !!name && tipMD > 5 && !(isTub && !p.moves && !p.isCT);
    show(s.tip, tagOn);
    if (tagOn) {
      say(s.tipT, name + ' ' + num(tipMD) + ' m');
      var tw = s.tipT._w && s.tipT._l === s.tipT._s.length ? s.tipT._w : (s.tipT._l = s.tipT._s.length, s.tipT._w = Math.ceil(s.tipT.getComputedTextLength()) + 13);
      set(s.tipR, { width: tw });
      var hz = tp.inc > .75, tx = hz ? tp.x + 14 : tp.x + 17.5 * q / 2 + 4, ty = hz ? tp.y + (bF === 'upper' ? -30 : 12) : tp.y - 9;
      if (!hz && tipTVD > 1700) { tx = tp.x + 16; ty = tp.y - 16; }
      set(s.tip, { transform: 'translate(' + r1(Math.min(tx, s.W - tw - 6)) + ' ' + r1(clamp(ty, s.gy + 8, s.H - 20)) + ')' });
    }

    show(s.acid, p.acid && flowing);
    if (p.acid) set(s.acid, { cx: r1(tp.x), cy: r1(tp.y), opacity: r1(.65 + .35 * Math.sin(frame.flow * 6)) });
    renderRig(s, p, t, pos, ct, hanging, flowing, cF, off, dt);

    /* --- NPT --- */
    var np = p.npt || st.day._npt, act = !!p.npt;
    show(s.nptG, !!np); show(s.nptTag, !!np);
    if (np) {
      var nx, ny, nr;
      if (np.at === 'drawworks') { nx = s.wx + 50 * s.k; ny = s.gy + (FLOOR - 8) * s.k; nr = 30 * s.k; }
      else if (np.at === 'topdrive') { nx = s.wx; ny = s.gy + s.blockY * s.k; nr = 34 * s.k; }
      else { var z0 = at('lower', np.md); nx = z0.x; ny = z0.y; nr = 34 * s.k; }
      frame.npt = (frame.npt || 0) + (still ? 0 : dt);
      var pul = still ? .8 : .5 + .5 * Math.sin(frame.npt * (act ? 5 : 2.6));
      set(s.nptC, { fill: act ? 'url(#s-red)' : 'url(#s-amber)', cx: r1(nx), cy: r1(ny), rx: r1(nr * 1.35), ry: r1(nr * 1.35), opacity: r1(act ? .55 + .45 * pul : .35 + .45 * pul) });
      set(s.nptRing, { stroke: act ? '#ff5a50' : '#fbb315', cx: r1(nx), cy: r1(ny), rx: r1(nr * (.7 + .35 * pul)), ry: r1(nr * (.7 + .35 * pul)), opacity: r1((act ? .95 : .7) * (1 - .7 * pul)) });
      say(s.nptTagT, (act ? 'NPT: ' : 'NPT this day: ') + np.label);
      if (s.nptTagT._k !== s.nptTagT._s) { s.nptTagT._k = s.nptTagT._s; set(s.nptTagR, { width: Math.ceil(s.nptTagT.getComputedTextLength()) + 14 }); }
      set(s.nptTagR, { fill: act ? '#c9302f' : '#8a5f0c' });
      var lim = (s.P ? s.P.x : s.W) - s.nptTagR._c.width - 6;
      set(s.nptTag, { transform: 'translate(' + r1(clamp(nx + nr * .9, 4, Math.max(4, lim))) + ' ' + r1(np.at === 'well' ? ny - 34 * s.k : ny - 27 * s.k - 9) + ')' });
    }

    var foc = p.surface && !p.moves ? { x: s.wx, y: s.gy - 25 * s.k } : np && act ? { x: nx, y: ny } :
      p.cement ? (p._cem.ann > 0 ? at('lower', lerp(csg.shoe, csg.job.top, p._cem.ann)) : at('lower', p._cem.b * csg.shoe)) : at(bF, tipMD);
    if (o.activity === 'PRODUCTION_PACKER_SET') foc = at('lower', Math.max(0, pk));
    camera(s, foc, dt, still);
    window.DDRSchematic.tip = { name: p.isCT ? 'CT Nozzle' : csg ? (hanging ? csg.size + ' Shoe' : '') : tool ? name || tool.tip : '', md: tipMD };
    window.DDRSchematic.mw = mw;

    if (s.P) renderPanel(s, p, t, pos, ct, tipMD, here, bF, hanging, flowing, col, cF, dMD, gone, carry);
    s.live = p.rot || flowing || !!np || cam.busy;
  }

  /* Auto-zoom: telemetry.js sets the wanted zoom, the camera eases there and follows the point of interest.
     The mud key and the downhole detail panel sit outside the camera. */
  var cam = { want: 1, z: 1, x: 0, y: 0, busy: false, key: '' };
  function camera(s, f, dt, still) {
    var e = still || cam.snap ? 1 : 1 - Math.exp(-dt * 3.2), z = cam.want;
    var tx = z > 1 ? clamp((s.W - s.pw) / 2 - f.x * z, s.W * (1 - z), 0) : 0, ty = z > 1 ? clamp(s.H * .52 - f.y * z, s.H * (1 - z), 0) : 0;
    cam.z += (z - cam.z) * e; cam.x += (tx - cam.x) * e; cam.y += (ty - cam.y) * e;
    cam.snap = false;
    cam.busy = Math.abs(z - cam.z) > .002 || Math.abs(tx - cam.x) > .4 || Math.abs(ty - cam.y) > .4;
    if (!cam.busy) { cam.z = z; cam.x = tx; cam.y = ty; }
    var on = cam.z !== 1, m = on ? 'translate3d(' + cam.x.toFixed(2) + 'px,' + cam.y.toFixed(2) + 'px,0) scale(' + cam.z.toFixed(4) + ')' : '';
    if (cam.key === m) return;
    cam.key = m;
    if (s.mwBg) set(s.mwBg, { opacity: r1(clamp((cam.z - 1) * 3, 0, .8)) });
    // will-change would keep the unscaled bitmap and blur the labels, so it is dropped while zoomed.
    [back, well].forEach(function (n) { n.style.transform = m; n.style.willChange = on ? 'auto' : ''; });
  }
  // One self-contained SVG of the current picture, without zoom, for the summary card.
  function picture() {
    if (!S) return null;
    var css = '', out = document.createElementNS(NS, 'svg'), W = S.W, H = S.H, root = getComputedStyle(document.documentElement);
    Array.prototype.forEach.call(document.styleSheets, function (sh) {
      if (!/schematic\.css/.test(sh.href || '')) return;
      Array.prototype.forEach.call(sh.cssRules, function (r) { if (/^\.viewport (\.|text)/.test(r.selectorText || '')) css += r.cssText.replace('.viewport ', ''); });
    });
    css = css.replace(/var\((--[\w-]+)\)/g, function (_, v) { return root.getPropertyValue(v).trim(); });
    set(out, { width: W, height: H, viewBox: '0 0 ' + W + ' ' + H });
    E(out, 'style').textContent = css;
    rect(out, 0, 0, W, H, '#070b10');
    [back, well, over, panel].forEach(function (n) {
      if (n === panel && !S.P) return;
      var c = n.cloneNode(true), b = n === panel ? { x: S.P.x, y: 8, width: S.P.w, height: S.P.h } : { width: W, height: H };
      ['style', 'class', 'id'].forEach(function (a) { c.removeAttribute(a); });
      out.appendChild(set(c, b));
    });
    return { url: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(out)), w: W, h: H };
  }

  // Path from surface to md; side -1 or 1 runs in the middle of the annulus.
  function sub(b, md, side, strR, t) {
    var P = S.path[b].pts, e = at(b, md), d = '', i, q = S.rin, r = 0;
    var lined = t >= casings[2].landed, two = t >= casings[1].landed, one = t >= casings[0].landed;
    function put(p, m) {
      if (side) {
        var id = m < 247 && one && !two ? 12.4 : m < 1503 && two && !(lined && m > 1282) ? 8.7 : lined && m < 2412 && !(b === 'upper' && m > KO) ? 6.2 : m < 247 ? 17.5 : m < 1504 ? 12.25 : m < 2414 && !(b === 'upper' && m > KO) ? 8.5 : 6;
        r = side * Math.max(strR + .8, (strR + id * q / 2) / 2);
      }
      d += (d ? 'L' : 'M') + r1(p.x + p.ty * r) + ' ' + r1(p.y - p.tx * r);
    }
    for (i = 0; i < P.length && P[i].md < md; i++) put(P[i], P[i].md);
    put(e, md);
    return d;
  }

  function renderRig(s, p, t, pos, ct, hanging, flowing, cF, off, dt) {
    var K = frame.key, a = p.op.activity, ph = frame.phase, h = .45, loaded = pos > 1, u;
    if (p.moves && !p.isCT) {
      if (p.making) h = ph < .86 ? 1 - ph / .86 : (ph - .86) / .14;
      else {
        var down = p.w[p.w.length - 1] >= p.w[0]; 
        u = ph < .68 ? ph / .68 : 1 - (ph - .68) / .32;                // stroke out, then back
        h = down ? 1 - u : u; loaded = ph < .68;
      }
      h = smooth(h);
    } else if (p.making) h = .3;
    // Ease the block so step changes never make it jump.
    frame.block += (h - frame.block) * Math.min(1, dt * 14);
    var y = lerp(-84, -176, frame.block); s.blockY = y;
    var wire = p.tool && p.tool.wire && (p.moves || pos > 1) && !hanging, treeOn = t >= ev['bop-out'].tHr;
    set(s.block, { transform: 'translate(0 ' + r1(y) + ')' });
    set(s.lines, { d: [-5, -2, 2, 5].map(function (x) { return 'M' + x + ' ' + (CROWN - 2) + 'V' + r1(y - 15); }).join('') });
    var hd = 'M27 -132C27 -112 16 ' + r1(y + 26) + ' 10 ' + r1(y + 4);
    set(s.hose, { d: hd }); set(s.hose2, { d: hd });
    var cg = hanging && !(p.csg.liner && pos > p.csg.shoe - p.csg.top + 5), pw = cg ? p.csg.od * .62 : 3.6, stringIn = pos > 1 && !wire && !treeOn && !p.isCT;
    show(s.kelly, stringIn);
    var topY = loaded || p.making || !p.moves ? y + 13 : FLOOR - 9;
    set(s.kelly, { x: r1(-pw / 2), width: r1(pw), y: r1(topY), height: r1(Math.max(0, FLOOR - topY)), fill: cg ? 'url(#s-csg)' : 'url(#s-dp)' });
    show(s.kellyM, stringIn && p.rot);
    if (stringIn && p.rot) { for (var d = '', yy = topY + 4; yy < FLOOR - 3; yy += 9) { var c = Math.sin(frame.phi + yy * .3); d += 'M' + r1(c * pw * .4) + ' ' + r1(yy) + 'v4'; } set(s.kellyM, { d: d || 'M0 0' }); }

    var fl = flowing && !p.isCT && !p.flowUp && !p.squeeze && !p.csg;
    show(s.fHose, fl); show(s.fStand, fl); show(s.fLine, flowing && !p.isCT && !p.squeeze);
    if (flowing) { set(s.fHose, { d: hd, stroke: cF, 'stroke-dashoffset': r1(-off % 500) }); set(s.fStand, { stroke: cF, 'stroke-dashoffset': r1(-off % 500) }); set(s.fLine, { stroke: cF, 'stroke-dashoffset': r1(-off * .7 % 500) }); }

    // Pipe racked back: full derrick with the string out, empty at TD.
    var out = treeOn ? clamp((1600 - t) / 26, 0, 1) : (p.tool && (p.tool.wire || p.tool === TOOLS.dst || p.tool === TOOLS.completion)) || (p.csg && !p.csg.liner) ? 1 : 1 - clamp(pos / Math.max(600, st.holeMD), 0, 1);
    if (t < 24) out *= .4;
    var n = Math.round(out * 10);
    if (K.rack !== n) { K.rack = n; s.rack.forEach(function (r, i) { show(r, i < n); }); }

    var parts = stackParts(t);
    if (K.stack !== parts.key) {
      K.stack = parts.key; clear(s.stackG);
      var tot = parts.reduce(function (q, r) { return q + r[2]; }, 0);
      drawStack(s.stackG, parts, 0, 0, parts.tree ? .78 : Math.min(.86, 47 / Math.max(tot, 1)));
      show(s.flowline, !parts.tree); show(s.nipple, !parts.tree);
      clear(s.riser);
      if (!parts.tree) rect(s.riser, -4, FLOOR + 14, 8, Math.max(0, -FLOOR - 14 - tot * Math.min(.86, 47 / Math.max(tot, 1))), 'url(#s-dp)');
      if (s.stLab) {
        var has = parts.some(function (q) { return /Annular/.test(q[1]); });
        say(s.stLab, parts.tree ? (parts.length > 7 ? 'Christmas Tree' : 'Tree N/U') : has ? 'BOP Stack' : parts.length ? 'Wellhead' : 'Conductor');
        var ly = s.gy - 25 * s.k;
        set(s.stLead, { d: 'M' + r1(s.wx + 13 * s.k) + ' ' + r1(ly) + 'H' + r1(s.rigLabelX - 3) }); set(s.stLab, { y: r1(ly + 4) });
      }
    }
    show(s.ctG, t >= 1465 && t < 1510); if (p.isCT && ct > 0) set(s.reel, { transform: 'rotate(' + r1(ct * .9 % 360) + ' 108 -36)' });
    show(s.wlG, !!wire);
    if (s.tdLab) {
      var ty = clamp(s.gy + y * s.k, s.gy - 192 * s.k, s.gy - 96 * s.k), avoid = s.gy - 118 * s.k;
      if (Math.abs(ty - avoid) < 13) ty = ty < avoid ? avoid - 13 : avoid + 13;
      set(s.tdLab, { y: r1(ty + 4) }); set(s.tdLead, { d: 'M' + r1(s.wx + 12 * s.k) + ' ' + r1(s.gy + (y + 2) * s.k) + 'L' + r1(s.rigLabelX - 3) + ' ' + r1(ty) });
    }
    if (s.mwT) {
      var m = mwAt(st);
      say(s.mwT, 'MW ' + m.mwSG.toFixed(2) + ' SG'); say(s.mwF, m.fluidType || '');
      set(s.mwM, { transform: 'translate(' + r1(10 + 104 * clamp((m.mwSG - MW_LO) / (MW_HI - MW_LO), 0, 1)) + ' 0)' });
      say(s.circT, !flowing ? 'No circulation' : p.cement ? 'Pumping cement job' : p.acid ? 'Pumping 20% HCl via CT' : p.flowUp ? 'Flowback to surface' : p.squeeze ? 'Bullheading kill brine' : p.reverse ? 'Reverse circulation' : 'Circulating');
      set(s.circD, { fill: flowing ? cF : '#33424e' });
    }
  }

  function renderPanel(s, p, t, pos, ct, tipMD, here, b, hanging, flowing, col, cF, dMD, gone, carry) {
    var P = s.P, K = frame.key, v, title, sub2, o = p.op, still = calm && calm.matches, csg = p.csg && t < p.csg.job.t1 + 6 ? p.csg : null;
    var idle = !csg && !p.isCT && pos <= .5 && !p.moves, stackOn = (p.surface && !p.moves) || (idle && !p.tool);
    if (stackOn) {
      var sp = stackParts(t);
      v = { mode: 'stack', stack: sp, key: 'stack' + sp.key };
      title = sp.tree ? 'Christmas Tree' : sp.length > 2 ? 'BOP Stack' : 'Wellhead'; sub2 = sp.length ? 'Schematic arrangement' : 'Before casing head N/U';
    } else {
      var md = Math.max(1, tipMD), en = enclosure(t, md, b), tool = p.isCT && ct > 0 ? TOOLS.ct : p.tool, sfc = enclosure(t, 1, 'lower');
      if (csg) en = enclosure(csg.landed - .01, Math.max(1, pos && hanging ? pos : csg.shoe - 1), 'lower');
      if (o.activity === 'WINDOW_MILLING' || o.activity === 'WHIPSTOCK') en = enclosure(t, 2020, 'lower');
      if (!csg && tool === TOOLS.setting) en = enclosure(t, 1200, 'lower');
      if (p.tool === TOOLS.dst && p.isCT && ct <= 0) tool = p.tool;
      var onBtm = !csg && Math.abs(tipMD - st.holeMD) < 1.5 && !en.csg, drillCem = o.activity === 'DRILL_OUT_CEMENT', win = o.activity === 'WINDOW_MILLING';
      v = { mode: 'tool', enc: en, surf: sfc, csg: csg, tool: tool, inUp: p.reverse || p.flowUp, anDown: p.reverse, window: win || (o.activity === 'WHIPSTOCK' && gone), ctl: tool === TOOLS.completion,
        drop: gone ? tool.comps[0].type : null, tail: carry ? (t >= 1531 && t < 1538.5 ? comp('whipstock', '7" Whipstock', 5.6) : comp('bridgeplug', '7" Bridge Plug', 5.7)) : null };
      v.key = [tool && tool.id, csg && csg.id, en.key, v.inUp, v.anDown, v.window, v.drop, v.tail && v.tail.type].join();
      title = csg ? csg.size + ' ' + (csg.liner ? 'Production Liner' : csg.name) : tool ? (tool.no ? 'BHA No. ' + tool.no : { openend: 'Open-end Drill Pipe', cbl: 'Cement Bond Log', wlplug: 'Bridge Plug on Wireline', setting: 'Liner Running Tool', dst: 'DST String', ct: 'Coiled Tubing', completion: 'Completion String' }[tool.id]) : 'No String in Hole';
      sub2 = csg ? (hanging ? 'Shoe at ' + num(pos) + ' m MD' : p._cem && p._cem.done ? 'Cement in place' : p.cement ? (p._cem.ann > 0 ? 'TOC ' + num(lerp(csg.shoe, csg.job.top, p._cem.ann)) + ' m MD' : 'Displacing down the string') : 'Landed at ' + num(csg.shoe) + ' m') :
        idle ? 'At surface' : (en.csg ? 'In ' + en.csg.size + (en.csg.liner ? ' liner' : ' casing') : 'In ' + ({ 17.5: '17-1/2"', 12.25: '12-1/4"', 8.5: '8-1/2"', 6: '6"' }[en.od]) + ' open hole') + ', ' + num(tipMD) + ' m';
    }
    say(P.title, title); say(P.sub, sub2);
    if (K.panel !== v.key) { K.panel = v.key; rebuildPanel(v); P.first = 1; }
    if (v.mode === 'stack') return;
    var D = P.dyn, H = P.h - P.top;
    if (p.rot || P.first) D.rot.forEach(function (f) { f(frame.phi); });
    P.first = 0;
    // The wall slides past the tool. Capped, or it would strobe at playback speed.
    P.scroll -= clamp(dMD * 2.2, -7, 7);
    var off = ((P.scroll % D.wallMod) + D.wallMod) % D.wallMod - D.wallMod / 2;
    if (D.wall) set(D.wall, { transform: 'translate(0 ' + r1(off) + ')' });
    D.rock.forEach(function (r) { set(r, { fill: 'url(#s-fm' + here + ')' }); });
    show(D.floor, onBtm || drillCem);
    if (drillCem) set(D.rock[1], { fill: 'url(#s-cem)' });
    set(D.mud, { fill: col });
    if (D.boreM) set(D.boreM, { fill: cF });
    if (v.csg) {
      var j = p._cem || cementAt(v.csg, t), y0 = D.cemY[0], L = D.cemY[1] - y0;
      set(D.inMud, { fill: col });
      var i0 = j.done ? .74 : j.a * .74, i1 = j.done ? .97 : j.b * .97;
      set(D.inCem, { y: r1(y0 + L * i0), height: r1(Math.max(0, L * (i1 - i0))) });
      show(D.ann, j.ann > 0); set(D.annR, { y: r1(lerp(D.cemY[1] + 4, P.top, j.ann)), height: r1((D.cemY[1] + 4 - P.top) * j.ann + 40) });
    }
    var on = flowing && !(p.isCT && !ct), fl = frame.flow * 46;
    show(D.inA, on && !!D.bore); show(D.anA, on && !p.isCT && !p.flowUp && !p.squeeze); show(D.cut, on && p.making);
    if (on) {
      set(D.inA, { stroke: mix(cF, '#ffffff', .35), transform: 'translate(0 ' + r1(D.dirs[0] * (fl % 24)) + ')' });
      set(D.anA, { stroke: cF, transform: 'translate(0 ' + r1(D.dirs[1] * (fl * .8 % 24)) + ')' });
      set(D.cut, { transform: 'translate(0 ' + r1(-(fl * .7 % ((H + 95) / 13))) + ')' });
    }
  }

  /* ================= start ================= */
  function onState(state) {
    st = state;
    if (!plans) {
      try { buildModel(); buildTrajectory(); buildTextures(); buildScene(); } catch (e) { console.error('Schematic:', e); plans = []; S = null; }
      new ResizeObserver(function () {
        if (S && S.W === view.clientWidth && S.H === view.clientHeight) return;
        if (!plans.length) return;
        buildScene(); dirty = true; kick();
      }).observe(view);
    }
    dirty = true;
    kick();
  }
  window.DDRSchematic = {
    plans: function () { return plans; }, trajectory: function () { return traj; }, picture: picture, tip: null, mw: null,
    tvdAt: function (bore, md) { return traj ? interp(traj[bore], clamp(md, 0, tdMD[bore])).tvd : null; },
    zoom: function (z) { if (cam.want !== z) { cam.want = z; dirty = true; if (st) kick(); } }
  };
  if (window.DDR) window.DDR.subscribe(onState);
})();
