/* Figures: draws the validated figure specs the server stores in the study guide
   and in chat (app/services/figure_service.py). The model never writes drawing
   code; this file re-checks the JSON defensively and draws it.

     <figure class="fig" data-fig-type="graph" data-fig='{"type":"graph",...}'>
       <figcaption>Caption (also the fallback text)</figcaption>
     </figure>

   Figures.render(rootEl) finds those elements and draws them. Libraries
   (Function Plot, SmilesDrawer, Mermaid) load lazily, only when a figure of
   that type exists. A figure that cannot be drawn is left as its plain caption,
   never raw JSON or an error box. */
;(function () {
  'use strict';

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var VENDOR = (function () {
    var s = document.currentScript && document.currentScript.src;
    return s ? s.replace(/\/js\/figures\.js.*$/, '/vendor/figures/') : '/static/vendor/figures/';
  })();
  var LIBS = {
    graph: 'function-plot.min.js',
    chem: 'smiles-drawer.min.js',
    flow: 'mermaid.min.js'
  };
  var MAX_SPEC = 4000;

  // ── Loading ─────────────────────────────────────────────────────────────

  var loading = {};
  function loadLib(type) {
    var file = LIBS[type];
    if (!file) return Promise.resolve();
    if (!loading[type]) {
      loading[type] = new Promise(function (resolve, reject) {
        var s = document.createElement('script');
        s.src = VENDOR + file;
        s.async = true;
        s.onload = resolve;
        s.onerror = function () { delete loading[type]; reject(new Error('load ' + file)); };
        document.head.appendChild(s);
      });
    }
    return loading[type];
  }

  // ── Safe expression evaluator (mirrors parse_expression in figure_service.py) ──

  var FUNCS = {
    sqrt: Math.sqrt, sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin,
    acos: Math.acos, atan: Math.atan, ln: Math.log, log: Math.log10, exp: Math.exp, abs: Math.abs
  };
  var CONSTS = { pi: Math.PI, e: Math.E };
  var TOKEN_RE = /\s*(?:(\d+(?:\.\d{1,8})?|\.\d{1,8})|([a-z]+)|([-+*\/^(),]))/y;

  function normalizeExpr(src) {
    return String(src).replace(/\u2212/g, '-').replace(/\u00d7/g, '*').replace(/\u00b7/g, '*')
      .replace(/\u03c0/g, 'pi').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function tokenize(src) {
    src = normalizeExpr(src);
    if (!src || src.length > 100) throw new Error('expr');
    var tokens = [], pos = 0;
    while (pos < src.length) {
      if (!src.slice(pos).trim()) break;
      TOKEN_RE.lastIndex = pos;
      var m = TOKEN_RE.exec(src);
      if (!m) throw new Error('expr char');
      pos = TOKEN_RE.lastIndex;
      if (m[1] !== undefined) {
        var v = parseFloat(m[1]);
        if (v > 1e6) throw new Error('expr num');
        tokens.push(['num', v]);
      } else if (m[2] !== undefined) tokens.push(['id', m[2]]);
      else tokens.push(['op', m[3]]);
    }
    return tokens;
  }

  function parseExpr(src) {
    var t = tokenize(src), i = 0, nodes = 0;
    function peek() { return t[i] || [null, null]; }
    function isOp(tok, op) { return tok[0] === 'op' && tok[1] === op; }
    function node(n, d) {
      if (++nodes > 60 || d > 12) throw new Error('expr complex');
      return n;
    }
    function expr(d) {
      var left = term(d + 1);
      for (;;) {
        var p = peek();
        if (isOp(p, '+') || isOp(p, '-')) { i++; left = node(['bin', p[1], left, term(d + 1)], d); } else return left;
      }
    }
    function term(d) {
      var left = unary(d + 1);
      for (;;) {
        var p = peek();
        if (isOp(p, '*') || isOp(p, '/')) { i++; left = node(['bin', p[1], left, unary(d + 1)], d); }
        else if (p[0] === 'num' || p[0] === 'id' || isOp(p, '(')) left = node(['bin', '*', left, power(d + 1)], d);
        else return left;
      }
    }
    function unary(d) {
      var p = peek();
      if (isOp(p, '-') || isOp(p, '+')) {
        i++;
        var inner = unary(d + 1);
        return p[1] === '-' ? node(['neg', inner], d) : inner;
      }
      return power(d + 1);
    }
    function power(d) {
      var base = atom(d + 1);
      if (isOp(peek(), '^')) {
        i++;
        var exp = unary(d + 1), lit = exp[0] === 'neg' ? exp[1] : exp;
        if (lit[0] === 'num' && lit[1] > 20) throw new Error('expr exponent');
        return node(['bin', '^', base, exp], d);
      }
      return base;
    }
    function atom(d) {
      var tok = t[i++] || [null, null];
      if (tok[0] === 'num') return node(['num', tok[1]], d);
      if (tok[0] === 'id') {
        if (tok[1] === 'x') return node(['x'], d);
        if (Object.prototype.hasOwnProperty.call(CONSTS, tok[1])) return node(['num', CONSTS[tok[1]]], d);
        if (Object.prototype.hasOwnProperty.call(FUNCS, tok[1])) {
          var open = t[i++];
          if (!open || !isOp(open, '(')) throw new Error('expr fn');
          var arg = expr(d + 1), close = t[i++];
          if (!close || !isOp(close, ')')) throw new Error('expr )');
          return node(['fn', tok[1], arg], d);
        }
        throw new Error('expr name');
      }
      if (isOp(tok, '(')) {
        var e = expr(d + 1), c = t[i++];
        if (!c || !isOp(c, ')')) throw new Error('expr )');
        return e;
      }
      throw new Error('expr token');
    }
    var tree = expr(0);
    if (i !== t.length) throw new Error('expr trailing');
    return tree;
  }

  function evalNode(n, x) {
    switch (n[0]) {
      case 'num': return n[1];
      case 'x': return x;
      case 'neg': return -evalNode(n[1], x);
      case 'fn': return FUNCS[n[1]](evalNode(n[2], x));
      default:
        var a = evalNode(n[2], x), b = evalNode(n[3], x);
        switch (n[1]) {
          case '+': return a + b;
          case '-': return a - b;
          case '*': return a * b;
          case '/': return a / b;
          default: return Math.pow(a, b);
        }
    }
  }

  // ── Defensive validation (the server already validated; never trust the DOM) ──

  function isNum(v, lim) { return typeof v === 'number' && isFinite(v) && Math.abs(v) <= (lim || 1e6); }
  function isPair(v, lim) { return Array.isArray(v) && v.length === 2 && isNum(v[0], lim) && isNum(v[1], lim) && v[0] < v[1]; }
  function isText(v, max) { return typeof v === 'string' && v.length <= max && !/[<>`]/.test(v); }

  var COMP_TYPES = ['resistor', 'bulb', 'switch', 'capacitor', 'ammeter', 'voltmeter'];

  function checkComp(c, allowed) {
    return c && typeof c === 'object' && allowed.indexOf(c.t) >= 0 &&
      (c.v === undefined || isText(c.v, 20)) && (c.n === undefined || isText(c.n, 24));
  }

  function validate(spec) {
    if (!spec || typeof spec !== 'object') return null;
    switch (spec.type) {
      case 'graph':
        if (!Array.isArray(spec.fn) || spec.fn.length < 1 || spec.fn.length > 3) return null;
        if (!isPair(spec.x, 1000) || !isPair(spec.y, 1e6)) return null;
        try { spec._trees = spec.fn.map(parseExpr); } catch (e) { return null; }
        if (spec.points !== undefined) {
          if (!Array.isArray(spec.points) || spec.points.length > 6) return null;
          for (var i = 0; i < spec.points.length; i++) {
            var p = spec.points[i];
            if (!Array.isArray(p) || p.length < 2 || p.length > 3 || !isNum(p[0]) || !isNum(p[1]) ||
                (p.length === 3 && !isText(p[2], 24))) return null;
          }
        }
        return spec;
      case 'chem':
        return typeof spec.smiles === 'string' && spec.smiles.length <= 200 &&
          /^[A-Za-z0-9@+\-\[\]()=#$:\/\\.%]+$/.test(spec.smiles) ? spec : null;
      case 'flow':
        return typeof spec.mermaid === 'string' && spec.mermaid.length <= 1500 &&
          /^flowchart (TD|LR|RL|BT)\n/.test(spec.mermaid) &&
          !/[<>`\\]|javascript:|\b(click|call|href|script|style|classDef|subgraph)\b/i.test(
            spec.mermaid.replace(/-->|==>|-\.->|---/g, '')) ? spec : null;
      case 'circuit':
        if (!spec.source || typeof spec.source !== 'object') return null;
        if (!Array.isArray(spec.series || []) || (spec.series || []).length > 3) return null;
        if (!(spec.series || []).every(function (c) {
          return checkComp(c, ['resistor', 'bulb', 'switch', 'capacitor', 'ammeter']);
        })) return null;
        if (spec.parallel !== undefined) {
          if (!Array.isArray(spec.parallel) || spec.parallel.length < 2 || spec.parallel.length > 3) return null;
          if (!spec.parallel.every(function (b) {
            return Array.isArray(b) && b.length >= 1 && b.length <= 2 && b.every(function (c) { return checkComp(c, COMP_TYPES); });
          })) return null;
        }
        return spec;
      default:
        return null;
    }
  }

  // ── Theme ───────────────────────────────────────────────────────────────

  function theme(fig) {
    var cs = getComputedStyle(fig);
    function v(name, fallback) { return cs.getPropertyValue(name).trim() || fallback; }
    return {
      ink: v('--fig-ink', '#e8e6e3'),
      dim: v('--fig-dim', 'rgba(232,230,227,.55)'),
      line: v('--fig-line', 'rgba(232,230,227,.14)'),
      accent: v('--fig-accent', '#7c6cfa'),
      accent2: v('--fig-accent2', '#34d399'),
      bg: v('--fig-bg', 'transparent'),
      dark: v('--fig-scheme', 'dark') === 'dark',
      font: cs.fontFamily
    };
  }

  function svgEl(name, attrs, parent) {
    var el = document.createElementNS(SVG_NS, name);
    Object.keys(attrs || {}).forEach(function (k) { el.setAttribute(k, attrs[k]); });
    if (parent) parent.appendChild(el);
    return el;
  }

  // ── graph (Function Plot, curves sampled here so no eval is ever needed) ──

  function sampleCurve(tree, x0, x1, ySpan) {
    var N = 480, segments = [], cur = [], prev = null, limit = ySpan * 40;
    for (var i = 0; i < N; i++) {
      var x = x0 + (x1 - x0) * i / (N - 1), y = evalNode(tree, x);
      if (!isFinite(y) || Math.abs(y) > limit * 50) { if (cur.length > 1) segments.push(cur); cur = []; prev = null; continue; }
      // A jump of several plot heights is an asymptote (tan, 1/x): lift the pen.
      if (prev !== null && Math.abs(y - prev) > ySpan * 3) { if (cur.length > 1) segments.push(cur); cur = []; }
      cur.push([x, y]);
      prev = y;
    }
    if (cur.length > 1) segments.push(cur);
    return segments;
  }

  function drawGraph(fig, holder, spec) {
    var t = theme(fig);
    var width = Math.max(260, Math.min(560, holder.clientWidth || 520));
    var height = Math.round(width * (width < 380 ? 0.8 : 0.62));
    var ySpan = spec.y[1] - spec.y[0];
    var colors = [t.accent, t.accent2, t.dim];
    var data = [];
    spec._trees.forEach(function (tree, idx) {
      sampleCurve(tree, spec.x[0], spec.x[1], ySpan).forEach(function (seg) {
        data.push({ fnType: 'points', graphType: 'polyline', points: seg, color: colors[idx], skipTip: true });
      });
    });
    var holderInner = document.createElement('div');
    holderInner.className = 'fig-plot';
    holder.appendChild(holderInner);
    var chart = window.functionPlot({
      target: holderInner,
      width: width,
      height: height,
      grid: true,
      disableZoom: true,
      xAxis: { domain: spec.x, label: spec.xlabel || '' },
      yAxis: { domain: spec.y, label: spec.ylabel || '' },
      data: data.length ? data : [{ fnType: 'points', graphType: 'polyline', points: [[spec.x[0], spec.y[0]], [spec.x[0], spec.y[0]]], skipTip: true }]
    });
    if (!data.length) throw new Error('nothing to draw');

    var xs = chart.meta.xScale, ys = chart.meta.yScale;
    var xs = chart.meta.xScale, ys = chart.meta.yScale;
    function drawPoints() {
      var zoom = holderInner.querySelector('.zoom-and-drag');
      var layer = zoom && zoom.parentNode;
      if (!layer) return;
      Array.prototype.forEach.call(layer.querySelectorAll('.fig-points'), function (old) { old.remove(); });
      var g = svgEl('g', { 'class': 'fig-points' }, layer);
      var placed = [];
          (spec.points || []).forEach(function (p) {
        var cx = xs(p[0]), cy = ys(p[1]);
        svgEl('circle', { cx: cx, cy: cy, r: 4.5, fill: t.ink, stroke: t.bg === 'transparent' ? 'none' : t.bg, 'stroke-width': 1.5 }, g);
        if (p.length < 3) return;
        var text = svgEl('text', { 'class': 'fig-point-label', fill: t.ink, 'font-size': 12 }, g);
        text.textContent = p[2];
        var w = text.getComputedTextLength ? text.getComputedTextLength() : p[2].length * 7;
        // Prefer above-right, then above-left, below-right, below-left; skip a corner
        // that would leave the plot or touch a label already placed.
        var spots = [[7, -8], [-7 - w, -8], [7, 16], [-7 - w, 16]];
        var chosen = spots[0];
        for (var k = 0; k < spots.length; k++) {
          var lx = cx + spots[k][0], ly = cy + spots[k][1];
          var clash = placed.some(function (b) { return Math.abs(b[0] - lx) < Math.max(w, b[2]) + 4 && Math.abs(b[1] - ly) < 14; });
          if (lx >= 0 && lx + w <= xs.range()[1] && ly >= 10 && ly <= ys.range()[0] && !clash) { chosen = spots[k]; break; }
        }
        text.setAttribute('x', Math.max(2, Math.min(cx + chosen[0], xs.range()[1] - w - 2)));
        text.setAttribute('y', cy + chosen[1]);
        placed.push([cx + chosen[0], cy + chosen[1], w]);
      });
    }
    drawPoints();
    if (chart.on) chart.on('after:draw', drawPoints);
    var svg = holderInner.querySelector('svg');
    if (svg) {
      svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
      svg.removeAttribute('width');
      svg.removeAttribute('height');
      svg.style.width = '100%';
      svg.style.height = 'auto';
      svg.style.maxWidth = width + 'px';
    }
  }

  // ── chem (SmilesDrawer) ─────────────────────────────────────────────────

  function drawChem(fig, holder, spec) {
    var t = theme(fig);
    var width = Math.max(240, Math.min(300, holder.clientWidth || 300));
    var height = Math.round(width * 0.62);
    var svg = svgEl('svg', { 'class': 'fig-chem' }, holder);
    var SD = window.SmilesDrawer;
    var themes = {
      fig: { C: t.ink, O: '#e5484d', N: '#4a7bf7', F: '#2f9e6f', CL: '#2f9e6f', BR: '#b6572a', I: '#8a4fc7',
             P: '#c97a00', S: '#b89a00', B: '#c97a00', SI: '#c97a00', H: t.ink, BACKGROUND: 'transparent' }
    };
    var drawer = new SD.SvgDrawer({ width: width, height: height, padding: 14, bondThickness: 1.4, themes: themes });
    return new Promise(function (resolve, reject) {
      SD.parse(spec.smiles, function (tree) {
        try {
          drawer.draw(tree, svg, 'fig');
          if (!svg.getAttribute('viewBox')) svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
          svg.removeAttribute('width');
          svg.removeAttribute('height');
          svg.style.width = '100%';
          svg.style.height = 'auto';
          svg.style.maxWidth = width + 'px';
          resolve();
        } catch (e) { reject(e); }
      }, reject);
    });
  }

  // ── flow (Mermaid, strict) ──────────────────────────────────────────────

  var mermaidSeq = 0;
  function drawFlow(fig, holder, spec) {
    var t = theme(fig);
    window.mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: 'base',
      fontFamily: t.font,
      flowchart: { htmlLabels: false, curve: 'basis', useMaxWidth: true, padding: 12 },
      themeVariables: {
        fontSize: '14px',
        background: 'transparent',
        primaryColor: t.dark ? 'rgba(124,108,250,.18)' : 'rgba(91,76,219,.10)',
        primaryTextColor: t.ink,
        primaryBorderColor: t.accent,
        lineColor: t.dim,
        secondaryColor: t.line,
        tertiaryColor: t.line,
        edgeLabelBackground: t.bg === 'transparent' ? (t.dark ? '#151515' : '#ffffff') : t.bg,
        textColor: t.ink
      }
    });
    return window.mermaid.render('figmmd' + (++mermaidSeq), spec.mermaid).then(function (out) {
      var box = document.createElement('div');
      box.className = 'fig-flow';
      holder.appendChild(box);
      // Mermaid (securityLevel strict) has already sanitised this SVG.
      box.innerHTML = out.svg;
      var svg = box.querySelector('svg');
      if (!svg) throw new Error('no svg');
      svg.removeAttribute('height');
      svg.style.maxWidth = '100%';
      svg.style.height = 'auto';
    });
  }

  // ── circuit (own SVG renderer) ──────────────────────────────────────────

  var SLOT = 96, RAIL_TOP = 54, RAIL_H = 176, X0 = 56;

  function drawSymbol(g, kind, t) {
    var stroke = { stroke: t.ink, 'stroke-width': 2, fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
    function s(name, attrs) { return svgEl(name, Object.assign({}, stroke, attrs), g); }
    var bg = t.bg === 'transparent' ? (t.dark ? '#151515' : '#ffffff') : t.bg;
    switch (kind) {
      case 'resistor': s('rect', { x: -20, y: -8, width: 40, height: 16, fill: bg }); break;
      case 'bulb':
        s('circle', { r: 15, fill: bg });
        s('path', { d: 'M-10.6 -10.6 L10.6 10.6 M-10.6 10.6 L10.6 -10.6' });
        break;
      case 'switch':
        s('rect', { x: -22, y: -4, width: 44, height: 8, fill: bg, stroke: 'none' });
        s('circle', { cx: -18, cy: 0, r: 3, fill: t.ink });
        s('circle', { cx: 18, cy: 0, r: 3, fill: t.ink });
        s('path', { d: 'M-18 0 L18 0', 'stroke-width': 2.5 });
        break;
      case 'capacitor':
        s('rect', { x: -4, y: -4, width: 8, height: 8, fill: bg, stroke: 'none' });
        s('path', { d: 'M-4 -14 V14 M4 -14 V14' });
        break;
      case 'battery':
        s('rect', { x: -4, y: -4, width: 8, height: 8, fill: bg, stroke: 'none' });
        s('path', { d: 'M4 -15 V15', 'stroke-width': 2.4 });
        s('path', { d: 'M-4 -8 V8', 'stroke-width': 3.4 });
        break;
      default: // ammeter, voltmeter
        s('circle', { r: 15, fill: bg });
        var txt = svgEl('text', { x: 0, y: 5, 'text-anchor': 'middle', 'font-size': 15, 'font-weight': 600, fill: t.ink }, g);
        txt.textContent = kind === 'ammeter' ? 'A' : 'V';
        txt.setAttribute('transform', 'rotate(' + (t.vertical ? -90 : 0) + ')');
    }
  }

  function place(svg, t, kind, cx, cy, vertical, comp, side) {
    var g = svgEl('g', { transform: 'translate(' + cx + ' ' + cy + ')' + (vertical ? ' rotate(90)' : '') }, svg);
    drawSymbol(g, kind, Object.assign({}, t, { vertical: vertical }));
    var name = comp && comp.n, value = comp && comp.v;
    function label(text, x, y, anchor, strong) {
      var el = svgEl('text', { x: x, y: y, 'text-anchor': anchor, 'font-size': 13, fill: strong ? t.ink : t.dim, 'font-weight': strong ? 600 : 400 }, svg);
      el.textContent = text;
    }
    if (vertical) {
      var left = side === 'left';
      var x = cx + (left ? -24 : 24), a = left ? 'end' : 'start';
      if (name && value) { label(name, x, cy - 3, a, true); label(value, x, cy + 13, a); }
      else if (name || value) label(name || value, x, cy + 4, a, !!name);
    } else {
      if (name) label(name, cx, cy - 22, 'middle', true);
      if (value) label(value, cx, cy + 32, 'middle');
    }
  }

  function drawCircuit(fig, holder, spec) {
    var t = theme(fig);
    var series = spec.series || [], branches = spec.parallel || [];
    var nS = series.length, nB = branches.length;
    var top = RAIL_TOP, bottom = RAIL_TOP + RAIL_H, mid = (top + bottom) / 2;
    var xEnd = X0 + SLOT * (nS + 1 + Math.max(nB - 1, 0)) + (nB ? 0 : 0);
    if (!nB) xEnd = X0 + SLOT * (nS + 1);
    var vbW = xEnd + 56, vbH = bottom + 52;
    var svg = svgEl('svg', {
      'class': 'fig-circuit', viewBox: '0 0 ' + vbW + ' ' + vbH, role: 'presentation',
      'font-family': t.font
    }, holder);
    svg.style.width = '100%';
    svg.style.maxWidth = vbW + 'px';
    svg.style.minWidth = Math.min(vbW, 340) + 'px';
    var wire = { stroke: t.ink, 'stroke-width': 2, fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
    // Wires first; symbols mask the part of a wire they sit on.
    var path = 'M' + X0 + ' ' + mid + ' V' + top + ' H' + xEnd + ' V' + bottom + ' H' + X0 + ' Z';
    svgEl('path', Object.assign({ d: path }, wire), svg);
    for (var j = 0; j < nB; j++) {
      var bx = X0 + SLOT * (nS + 1 + j);
      if (j < nB - 1) {
        svgEl('path', Object.assign({ d: 'M' + bx + ' ' + top + ' V' + bottom }, wire), svg);
        svgEl('circle', { cx: bx, cy: top, r: 3.5, fill: t.ink }, svg);
        svgEl('circle', { cx: bx, cy: bottom, r: 3.5, fill: t.ink }, svg);
      }
    }
    place(svg, t, 'battery', X0, mid, true, { n: spec.source.n, v: spec.source.v }, 'left');
    series.forEach(function (c, i) {
      place(svg, t, c.t, X0 + SLOT * (i + 1), top, false, c);
    });
    branches.forEach(function (br, j) {
      var bx = X0 + SLOT * (nS + 1 + j);
      br.forEach(function (c, k) {
        var cy = br.length === 1 ? mid : top + RAIL_H * (k + 1) / (br.length + 1);
        place(svg, t, c.t, bx, cy, true, c, 'right');
      });
    });
  }

  // ── Orchestration ───────────────────────────────────────────────────────

  var DRAW = { graph: drawGraph, chem: drawChem, flow: drawFlow, circuit: drawCircuit };

  function fail(fig) {
    var canvas = fig.querySelector('.fig-canvas');
    if (canvas) canvas.remove();
    fig.setAttribute('data-fig-state', 'failed');
    fig.removeAttribute('role');
    fig.removeAttribute('aria-label');
  }

  function renderOne(fig) {
    if (fig.getAttribute('data-fig-state')) return Promise.resolve();
    var spec = null;
    try {
      var raw = fig.getAttribute('data-fig') || '';
      if (raw.length <= MAX_SPEC) spec = validate(JSON.parse(raw));
    } catch (e) { spec = null; }
    if (!spec) { fail(fig); return Promise.resolve(); }

    var caption = fig.querySelector('figcaption');
    var label = (caption && caption.textContent.trim()) || 'Figure';
    fig.setAttribute('data-fig-state', 'loading');
    fig.setAttribute('role', 'img');
    fig.setAttribute('aria-label', label);
    var holder = document.createElement('div');
    holder.className = 'fig-canvas fig-canvas--' + spec.type;
    holder.setAttribute('aria-hidden', 'true');
    fig.insertBefore(holder, fig.firstChild);

    return loadLib(spec.type).then(function () {
      return DRAW[spec.type](fig, holder, spec);
    }).then(function () {
      fig.setAttribute('data-fig-state', 'ready');
      if (typeof window.motownTypesetMath === 'function' && caption && /\$/.test(caption.textContent)) {
        window.motownTypesetMath(caption);
      }
    }).catch(function (err) { if (window.console) console.debug('figure not drawn:', err); fail(fig); });
  }

  function render(root) {
    root = root || document;
    var figs = root.matches && root.matches('figure.fig[data-fig]') ? [root] : [];
    figs = figs.concat(Array.prototype.slice.call(root.querySelectorAll('figure.fig[data-fig]')));
    return Promise.all(figs.map(renderOne));
  }

  // Drawn colours are baked into the SVG, so redraw when the theme switches.
  var redrawTimer = null;
  if (window.MutationObserver) {
    new MutationObserver(function () {
      clearTimeout(redrawTimer);
      redrawTimer = setTimeout(function () {
        document.querySelectorAll('figure.fig[data-fig-state="ready"]').forEach(function (fig) {
          var canvas = fig.querySelector('.fig-canvas');
          if (canvas) canvas.remove();
          fig.removeAttribute('data-fig-state');
        });
        render(document);
      }, 150);
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  window.Figures = { render: render, _parse: parseExpr, _eval: evalNode, _validate: validate };
})();
