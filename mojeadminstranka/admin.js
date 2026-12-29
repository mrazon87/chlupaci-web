/* Moji chlupáči – správcovský přehled (https://mojichlupaci.cz/mojeadminstranka/). Bez knihoven; všechno se vykresluje přes textContent / SVG, takže text ze serveru nikdy neskončí jako HTML.
   Stránka je veřejná a sama nic neobsahuje. Data chrání server: Edge Function admin-stats pustí jen přihlášení Supabase Auth s ověřeným druhým faktorem (aal2)
   a s id uživatele na seznamu ADMIN_USER_IDS. Tady se jen mluví s /auth/v1 přes fetch (heslo → TOTP → access_token). Anon klíč je veřejný (je i v aplikaci).
   Tokeny jen v paměti tohoto skriptu (žádné localStorage ani sessionStorage): obnovení stránky, Odhlásit a 15 minut nečinnosti je zahodí.
   ?demo=1 vykreslí ukázková data bez volání serveru (&stav=pred|bezi|slabe|chyba|stara stav předpovědi a služeb, &empty=1 stav „nic k řešení“, &brake=1 nastavená nouzová brzda). CSP nepovoluje inline style, proto se rozměry nastavují přes CSSOM (el.style.x), ne přes atribut style. */
(function () {
  'use strict';

  /* GitHub Pages neumí hlavičky a frame-ancestors v meta CSP prohlížeč ignoruje: ve cizím rámu stránka zůstane skrytá (admin.css) a zkusí se z něj vymanit. */
  if (window.top !== window.self) {
    try { window.top.location.replace(window.self.location.href); } catch (e) { /* jiná doména nebo sandbox: zůstane skrytá */ }
    return;
  }
  document.documentElement.classList.add('unframed');

  var SUPABASE = 'https://wyqyqblpddsvfqhokhjb.supabase.co';
  var API = SUPABASE + '/functions/v1/admin-stats';
  var ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Ind5cXlxYmxwZGRzdmZxaG9raGpiIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTMzNTk0ODEsImV4cCI6MjEwODkzNTQ4MX0.cNsbvhmmKUa4Yj0SzwxO8UGwXX3knlGVf8wEp3oAag8';
  var SVGNS = 'http://www.w3.org/2000/svg';
  var DAY = 86400000;
  var qs = new URLSearchParams(location.search);
  var demo = qs.get('demo') === '1';
  var demoEmpty = demo && qs.get('empty') === '1';   // ?demo=1&empty=1: stav „nic k řešení“
  var demoBrake = demo && qs.get('brake') === '1';   // ?demo=1&brake=1: nouzová brzda nastavená
  var demoFailed = demo && qs.get('failed') === '1'; // ?demo=1&failed=1: server nevyhodnotil některá pravidla
  var demoPart = demo ? qs.get('part') : null;       // ?demo=1&part=error (část = null) nebo part=missing (část chybí)

  var $ = function (id) { return document.getElementById(id); };
  var nf = new Intl.NumberFormat('cs-CZ');
  var nf1 = new Intl.NumberFormat('cs-CZ', { maximumFractionDigits: 1 });
  var nf2 = new Intl.NumberFormat('cs-CZ', { maximumFractionDigits: 2 });
  var gid = 0;

  /* ---------- Předpověď a adresy: čisté funkce (bez DOM) ---------- */

  /* Uzavřený měsíc předpovědi, o kterém se hodnotí (poslední), nebo null. */
  function closedMonth(f) {
    if (!f || f.last_closed === null || f.last_closed === undefined || !Array.isArray(f.months)) return null;
    return f.months.filter(function (m) { return m.n === f.last_closed; })[0] || null;
  }
  /* Skutečnost proti pásmu. Porovnávají se čísla zaokrouhlená tak, jak jsou vidět (digits desetinných míst). */
  function rate(v, low, mid, high, digits) {
    var k = Math.pow(10, digits || 0), r = function (x) { return Math.round(x * k) / k; };
    if (r(v) < r(low)) return { key: 'below', cls: 'bad', text: 'Pod předpovědí' };
    if (r(v) < r(mid)) return { key: 'low', cls: 'w', text: 'Pod středním odhadem' };
    if (r(v) <= r(high)) return { key: 'ok', cls: 'ok', text: 'Podle předpovědi' };
    return { key: 'above', cls: 'ok', text: 'Nad předpovědí' };
  }
  /* Celkový verdikt: platící na konci posledního uzavřeného měsíce. */
  function payingVerdict(f) {
    var off = function (key, text) { return { key: key, cls: 'off', text: text }; };
    if (f.phase === 'before') return off('before', 'Čeká na vydání');
    var m = closedMonth(f);
    if (!m) return f.last_closed === null ? off('first', 'První měsíc běží') : off('nodata', 'Chybí data');
    if (Math.round(m.high.paying) === 0) return off('nopay', 'Platící čekáme až od druhého měsíce');
    if (m.actual.paying === null || m.actual.paying === undefined) return off('nodata', 'Chybí data');
    return rate(m.actual.paying, m.low.paying, m.mid.paying, m.high.paying, 0);
  }

  /* Staré adresy (i hodnoty `page` ze serveru, který posílá dál staré názvy) → nová stránka a sekce, která se rozbalí. */
  var ROUTES = {
    'prehled': ['prehled', null], 'uzivatele': ['uzivatele', null], 'penize': ['penize', null], 'provoz': ['provoz', null],
    'k-reseni': ['prehled', 's-resit'], 'kvalita': ['provoz', 's-selhani'], 'data': ['provoz', 's-spravnost'],
    'hlaseni': ['uzivatele', 's-hlaseni'], 'vydani': ['provoz', 's-vydani'], 'brzda': ['provoz', 's-brzda'],
    'kapacita': ['provoz', 's-bezpecnost']
  };
  function route(name) {
    return Object.prototype.hasOwnProperty.call(ROUTES, name) ? { page: ROUTES[name][0], section: ROUTES[name][1] } : null;
  }

  /* Položka K řešení: místo v úložišti server posílá se stejnou stránkou jako správnost dat, sekce je ale jiná. */
  function itemTarget(it) { return it.key === 'storage' || it.key === 'videos' ? 'kapacita' : it.page; }
  /* Rady ze serveru jmenují dřívější stránky. */
  function actionText(s) {
    return String(s).replace('Provoz serveru', 'Provoz').replace('Kvalitu aplikace', 'Selhání aplikace').replace('Data a bezpečnost', 'Bezpečnost a kapacitu');
  }

  /* ---------- Pomocné funkce ---------- */

  function h(tag, cls, content) {
    var el = document.createElement(tag);
    if (cls) el.className = cls;
    add(el, content);
    return el;
  }
  function add(el, content) {
    if (content == null) return el;
    if (Array.isArray(content)) content.forEach(function (c) { add(el, c); });
    else if (content instanceof Node) el.appendChild(content);
    else el.appendChild(document.createTextNode(String(content)));
    return el;
  }
  function sv(tag, attrs, kids) {
    var el = document.createElementNS(SVGNS, tag);
    Object.keys(attrs || {}).forEach(function (k) { el.setAttribute(k, String(attrs[k])); });
    (kids || []).forEach(function (k) { el.appendChild(k); });
    return el;
  }
  function icon(name, cls) {
    return sv('svg', { 'class': 'ic' + (cls ? ' ' + cls : ''), 'aria-hidden': 'true', focusable: 'false' }, [sv('use', { href: '#i-' + name })]);
  }
  function num(v) { return typeof v === 'number' && isFinite(v) ? v : null; }
  function int(v) { return num(v) === null ? '–' : nf.format(v); }
  function pct(part, whole) { return whole > 0 ? Math.round(100 * part / whole) : null; }
  function pctText(part, whole) { var p = pct(part, whole); return p === null ? '–' : p + ' %'; }
  function bytes(v) {
    if (num(v) === null) return '–';
    if (v >= 1073741824) return nf2.format(v / 1073741824) + ' GB';
    if (v >= 1048576) return nf1.format(v / 1048576) + ' MB';
    if (v >= 1024) return nf.format(Math.round(v / 1024)) + ' kB';
    return nf.format(v) + ' B';
  }
  function kc(v) { return num(v) === null ? '–' : nf.format(Math.round(v)) + ' Kč'; }
  function dayText(iso) { var d = new Date(iso + 'T00:00:00'); return isNaN(d) ? iso : d.getDate() + '. ' + (d.getMonth() + 1) + '.'; }
  function tText(t) { var d = new Date(t); return d.getDate() + '. ' + (d.getMonth() + 1) + '.'; }
  function dateTime(iso) {
    var d = new Date(iso);
    return isNaN(d) ? '–' : d.toLocaleString('cs-CZ', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
  function niceMax(v) {
    if (!(v > 0)) return 1;
    var p = Math.pow(10, Math.floor(Math.log10(v))), m = v / p;
    return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
  }

  /* Řada ze snapshotů: jen body s číslem, seřazené podle dne. */
  function pts(series, field) {
    return series.map(function (p) { return { t: new Date(p.day + 'T00:00:00').getTime(), day: p.day, v: num(p[field]) }; })
      .filter(function (p) { return p.v !== null && !isNaN(p.t); });
  }
  /* Změna za N dní: poslední bod proti poslednímu bodu starému aspoň N dní; bez takové historie null. */
  function change(list, days) {
    if (list.length < 2) return null;
    var last = list[list.length - 1], target = last.t - days * DAY, prev = null;
    list.forEach(function (p) { if (p.t <= target) prev = p; });
    return prev ? last.v - prev.v : null;
  }

  /* ---------- Stavební kameny ---------- */

  function card(o, body) {
    var tid = o.id ? o.id + '-t' : null;
    var head = h('header', 'card-head', [
      h('span', 'cic', icon(o.icon)),
      h('h2', null, o.title),
      o.note ? h('span', 'note', o.note) : null,
      o.extra || null
    ]);
    if (tid) head.querySelector('h2').id = tid;
    var sec = h('section', 'card ' + (o.cls || ''), [head].concat(body));
    if (o.id) { sec.id = o.id; sec.setAttribute('aria-labelledby', tid); }
    return sec;
  }
  function empty(text, ic) {
    return h('div', 'empty', [h('span', 'cic', icon(ic || 'chart')), h('p', null, text)]);
  }
  function note(text) { return h('p', 'sub', text); }
  function mini(list, two) {
    return h('dl', 'mini' + (two ? ' two' : ''), list.map(function (r) {
      return h('div', null, [h('dt', null, r[0]), h('dd', null, [r[1], r[2] ? h('small', null, ' ' + r[2]) : null])]);
    }));
  }
  /* Malý čárový graf bez os (kapacita). */
  function sparkline(list, cls, label) {
    if (list.length < 2) return null;
    var W = 200, H = 48, id = 'g' + (++gid);
    var t0 = list[0].t, t1 = list[list.length - 1].t, max = 0, min = Infinity;
    list.forEach(function (p) { max = Math.max(max, p.v); min = Math.min(min, p.v); });
    var span = max - min || 1;
    var d = list.map(function (p, i) {
      var x = t1 === t0 ? 0 : (p.t - t0) / (t1 - t0) * W, y = H - 4 - (p.v - min) / span * (H - 10);
      return (i ? 'L' : 'M') + x.toFixed(1) + ' ' + y.toFixed(1);
    }).join(' ');
    var svg = sv('svg', { 'class': 'spark ' + (cls || ''), viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'none', role: 'img', 'aria-label': label + ' od ' + list[0].v + ' do ' + list[list.length - 1].v }, [
      sv('defs', {}, [sv('linearGradient', { id: id, x1: 0, y1: 0, x2: 0, y2: 1 }, [sv('stop', { offset: '0', 'class': 'g0' }), sv('stop', { offset: '1', 'class': 'g1' })])]),
      sv('path', { d: d + ' L' + W + ' ' + H + ' L0 ' + H + ' Z', fill: 'url(#' + id + ')', stroke: 'none' }),
      sv('path', { d: d, fill: 'none', 'class': 'ln', 'vector-effect': 'non-scaling-stroke' })
    ]);
    return svg;
  }

  /* Plošný / čárový graf s popisky na osách (jen pár) a hover tooltipem.
     lines: [{ name, cls: 'a'|'b', pts, fill }], fmt formátuje hodnotu. */
  function areaChart(lines, fmt, label) {
    var all = [];
    lines.forEach(function (l) { all = all.concat(l.pts); });
    var tmin = Infinity, tmax = -Infinity, vmax = 0;
    all.forEach(function (p) { tmin = Math.min(tmin, p.t); tmax = Math.max(tmax, p.t); vmax = Math.max(vmax, p.v); });
    if (all.length < 2 || tmax === tmin) {
      return empty('Historie se plní od prvního denního snímku (cron každý den ve 3:43 UTC). Graf se objeví, až budou aspoň dva dny.');
    }
    var top = niceMax(vmax), W = 1000, H = 200;
    var X = function (t) { return (t - tmin) / (tmax - tmin); };
    var Y = function (v) { return 1 - v / top; };
    var defs = sv('defs', {}), svg = sv('svg', { 'class': 'plot-svg', viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'none', 'aria-hidden': 'true' }, [defs]);
    lines.forEach(function (l) {
      if (l.pts.length < 2) return;
      var d = l.pts.map(function (p, i) { return (i ? 'L' : 'M') + (X(p.t) * W).toFixed(1) + ' ' + (3 + Y(p.v) * (H - 6)).toFixed(1); }).join(' ');
      if (l.fill) {
        var id = 'g' + (++gid);
        defs.appendChild(sv('linearGradient', { id: id, x1: 0, y1: 0, x2: 0, y2: 1 }, [sv('stop', { offset: '0', 'class': 'g0 ' + l.cls }), sv('stop', { offset: '1', 'class': 'g1 ' + l.cls })]));
        svg.appendChild(sv('path', { d: d + ' L' + (X(l.pts[l.pts.length - 1].t) * W).toFixed(1) + ' ' + H + ' L' + (X(l.pts[0].t) * W).toFixed(1) + ' ' + H + ' Z', fill: 'url(#' + id + ')', stroke: 'none' }));
      }
      svg.appendChild(sv('path', { d: d, fill: 'none', 'class': 'ln ' + l.cls, 'vector-effect': 'non-scaling-stroke' }));
    });

    var plot = h('div', 'plot');
    plot.setAttribute('role', 'img');
    plot.setAttribute('aria-label', label + ' od ' + tText(tmin) + ' do ' + tText(tmax) + ': ' + lines.map(function (l) {
      return l.name + ' z ' + fmt(l.pts[0].v) + ' na ' + fmt(l.pts[l.pts.length - 1].v);
    }).join(', ') + '.');
    plot.appendChild(svg);
    [0, 0.5, 1].forEach(function (f) { var g = h('i', 'grid'); g.style.top = (f * 100) + '%'; plot.appendChild(g); });
    var vline = h('i', 'vline'), tip = h('div', 'tip');
    var dots = lines.map(function (l) { var d = h('i', 'dot ' + l.cls); plot.appendChild(d); return d; });
    plot.appendChild(vline);
    plot.appendChild(tip);

    function nearest(list, t) {
      var best = null, bd = Infinity;
      list.forEach(function (p) { var dd = Math.abs(p.t - t); if (dd < bd) { bd = dd; best = p; } });
      return best;
    }
    function hover(e) {
      var r = plot.getBoundingClientRect();
      var f = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), t = tmin + f * (tmax - tmin);
      var ref = nearest(lines[0].pts, t);
      if (!ref) return;
      var fx = X(ref.t);
      vline.style.left = (fx * 100) + '%';
      tip.textContent = '';
      tip.appendChild(h('b', null, tText(ref.t)));
      lines.forEach(function (l, i) {
        var p = nearest(l.pts, ref.t);
        if (!p) return;
        dots[i].style.left = (fx * 100) + '%';
        dots[i].style.top = (Y(p.v) * 100) + '%';
        dots[i].hidden = false;
        tip.appendChild(h('span', null, [h('i', 'sw ' + l.cls), l.name + ' ', h('b', null, fmt(p.v))]));
      });
      tip.style.left = fx > 0.6 ? 'auto' : (fx * 100) + '%';
      tip.style.right = fx > 0.6 ? ((1 - fx) * 100) + '%' : 'auto';
      plot.classList.add('on');
    }
    plot.addEventListener('pointermove', hover);
    plot.addEventListener('pointerdown', hover);
    plot.addEventListener('pointerleave', function () { plot.classList.remove('on'); });

    var yax = h('div', 'yax', [top, top / 2, 0].map(function (v) { return h('span', null, fmt(v)); }));
    var xax = h('div', 'xax', [0, 1 / 3, 2 / 3, 1].map(function (f) { return h('span', null, tText(tmin + f * (tmax - tmin))); }));
    return h('div', 'chart', [h('div', 'plot-row', [yax, plot]), xax]);
  }

  /* Prstenec s jedním podílem a volitelnou značkou 80 % limitu. */
  function ring(percent, o) {
    var p = Math.min(100, Math.max(0, percent || 0)), r = 42;
    var kids = [sv('circle', { cx: 50, cy: 50, r: r, 'class': 'rtrack', fill: 'none', 'stroke-width': 10 })];
    if (p > 0) kids.push(sv('circle', { cx: 50, cy: 50, r: r, 'class': 'rfill ' + (o.cls || ''), fill: 'none', 'stroke-width': 10, 'stroke-linecap': 'round', pathLength: 100, 'stroke-dasharray': p + ' 100', transform: 'rotate(-90 50 50)' }));
    if (o.tick) {
      var a = (-90 + 0.8 * 360) * Math.PI / 180;
      kids.push(sv('line', { 'class': 'rtick', x1: 50 + 35 * Math.cos(a), y1: 50 + 35 * Math.sin(a), x2: 50 + 49 * Math.cos(a), y2: 50 + 49 * Math.sin(a), 'stroke-width': 2.4, 'stroke-linecap': 'round' }));
    }
    var box = h('div', 'ring' + (o.small ? ' small' : ''), [sv('svg', { viewBox: '0 0 100 100', 'aria-hidden': 'true' }, kids), h('div', 'ring-c', [h('b', null, o.center), o.sub ? h('small', null, o.sub) : null])]);
    box.setAttribute('role', 'img');
    box.setAttribute('aria-label', o.label);
    return box;
  }

  function donut(parts, total, centerSub, label) {
    var r = 40, cum = 0, gap = parts.filter(function (x) { return x.value > 0; }).length > 1 ? 1.4 : 0;
    var kids = [sv('circle', { cx: 50, cy: 50, r: r, 'class': 'rtrack', fill: 'none', 'stroke-width': 14 })];
    parts.forEach(function (x) {
      if (!(x.value > 0)) return;
      var len = 100 * x.value / total;
      kids.push(sv('circle', { cx: 50, cy: 50, r: r, 'class': 'seg ' + x.cls, fill: 'none', 'stroke-width': 14, pathLength: 100, 'stroke-dasharray': Math.max(0.1, len - gap) + ' 100', 'stroke-dashoffset': -(cum + gap / 2), transform: 'rotate(-90 50 50)' }));
      cum += len;
    });
    var box = h('div', 'ring big', [sv('svg', { viewBox: '0 0 100 100', 'aria-hidden': 'true' }, kids), h('div', 'ring-c', [h('b', null, int(total)), h('small', null, centerSub)])]);
    box.setAttribute('role', 'img');
    box.setAttribute('aria-label', label);
    return box;
  }

  /* Vodorovné pruhy: rows = [[název, hodnota, text vpravo, popisek pod názvem?]]. */
  function hbars(list, max, cls) {
    return h('ul', 'hbars', list.map(function (r) {
      var fill = h('i', 'fill ' + (cls || ''));
      fill.style.width = Math.max(r[1] > 0 ? 2 : 0, Math.round(100 * r[1] / (max || 1))) + '%';
      return h('li', null, [h('span', 'name', r[0]), h('b', null, r[2] != null ? r[2] : int(r[1])), h('span', 'track', fill)]);
    }));
  }

  /* Odhad zaplnění z růstu za posledních ≤ 30 dní historie. */
  function fullIn(series, field, used, limit) {
    var list = series.filter(function (p) { return num(p[field]) !== null; }).slice(-31);
    if (list.length < 4) return 'Na odhad zaplnění je zatím málo historie (potřeba aspoň 4 dny).';
    var first = list[0], last = list[list.length - 1];
    var days = (new Date(last.day) - new Date(first.day)) / DAY;
    var perDay = days > 0 ? (last[field] - first[field]) / days : 0;
    if (perDay <= 0) return 'Neroste, zaplnění nehrozí.';
    var left = Math.max(0, (limit - used) / perDay);
    var text = left > 730 ? 'za víc než 2 roky' : left > 60 ? 'asi za ' + Math.round(left / 30) + ' měsíců' : 'asi za ' + Math.round(left) + ' dní';
    return 'Při růstu ' + bytes(perDay) + ' denně se zaplní ' + text + '.';
  }

  /* ---------- Karty ---------- */

  function growthCard(s, series) {
    var u = s.users || {};
    var host = h('div', 'chart-host');
    var buttons = [];
    var all = [pts(series, 'users'), pts(series, 'active_7d')];
    function draw(days) {
      var from = all[0].length ? all[0][all[0].length - 1].t - days * DAY : 0;
      host.textContent = '';
      host.appendChild(areaChart([
        { name: 'Registrovaní', cls: 'a', pts: all[0].filter(function (p) { return p.t >= from; }), fill: true },
        { name: 'Aktivní 7 dní', cls: 'b', pts: all[1].filter(function (p) { return p.t >= from; }), fill: false }
      ], int, 'Registrovaní a aktivní uživatelé'));
      buttons.forEach(function (b) { b.setAttribute('aria-pressed', String(Number(b.dataset.days) === days)); });
    }
    var seg = h('div', 'seg-ctl');
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', 'Období grafu');
    [30, 90].forEach(function (d) {
      var b = h('button', null, d + ' dní');
      b.type = 'button';
      b.dataset.days = String(d);
      b.addEventListener('click', function () { draw(d); });
      buttons.push(b);
      seg.appendChild(b);
    });
    var c = card({ id: 'sec-uzivatele', icon: 'users', title: 'Růst uživatelů', extra: seg }, [
      h('div', 'legend', [h('span', null, [h('i', 'sw a'), 'Registrovaní']), h('span', null, [h('i', 'sw b'), 'Aktivní za 7 dní'])]),
      host,
      mini([
        ['Noví 7 dní', int(u.new_7d)],
        ['Noví 30 dní', int(u.new_30d)],
        ['Aktivní 30 dní', int(u.active_30d), pctText(u.active_30d, u.total)],
        ['S Premium', int(u.with_premium), pctText(u.with_premium, u.total)]
      ]),
      note('Aktivní = přihlášení nebo změna dat v domácnosti. Z TelemetryDeck se nebere.')
    ]);
    draw(90);
    return c;
  }

  function petsCard(s) {
    var p = s.pets || {}, dogs = p.dogs || 0, cats = p.cats || 0, total = dogs + cats;
    var body;
    if (!total) body = [empty('Zatím žádný aktivní mazlíček.', 'paw')];
    else body = [
      h('div', 'donut-wrap', [
        donut([{ value: dogs, cls: 'dogs' }, { value: cats, cls: 'cats' }], total, 'mazlíčků', 'Psi ' + dogs + ', kočky ' + cats),
        h('ul', 'legend col', [
          h('li', null, [h('i', 'sw dogs'), 'Psi ', h('b', null, int(dogs)), h('small', null, ' ' + pctText(dogs, total))]),
          h('li', null, [h('i', 'sw cats'), 'Kočky ', h('b', null, int(cats)), h('small', null, ' ' + pctText(cats, total))])
        ])
      ])
    ];
    body.push(note('Archivovaní mazlíčci: ' + int(p.archived) + '. Do grafu se nepočítají.'));
    return card({ icon: 'paw', title: 'Psi a kočky' }, body);
  }

  function revenueCard(s, series) {
    var r = s.revenue || {};
    var names = { individual: 'Premium', family: 'Rodinné' }, periods = { monthly: 'měsíčně', yearly: 'ročně' };
    var mrr = pts(series, 'mrr_czk');
    /* Týdenní vzorky od konce (nejvýš 13 týdnů); při krátké historii denní sloupce. */
    var bars = [];
    if (mrr.length) {
      var lastT = mrr[mrr.length - 1].t;
      for (var k = 0; k < 13; k++) {
        var target = lastT - k * 7 * DAY, found = null;
        mrr.forEach(function (p) { if (p.t <= target) found = p; });
        if (!found) break;
        bars.unshift(found);
      }
      if (bars.length < 3) bars = mrr.slice(-14);
    }
    var chart;
    if (bars.length < 2) chart = empty('Sloupce výnosu se objeví, až bude aspoň několik denních snímků.', 'money');
    else {
      var max = Math.max.apply(null, bars.map(function (b) { return b.v; })) || 1;
      var cols = h('div', 'cols', bars.map(function (b, i) {
        var col = h('div', 'col' + (i === bars.length - 1 ? ' last' : ''));
        var fill = h('i', 'bar');
        fill.style.height = Math.max(b.v > 0 ? 3 : 0, Math.round(100 * b.v / max)) + '%';
        col.appendChild(fill);
        col.title = tText(b.t) + ': ' + kc(b.v);
        return col;
      }));
      chart = h('div', 'chart cols-chart', [cols, h('div', 'xax', [h('span', null, tText(bars[0].t)), h('span', null, tText(bars[bars.length - 1].t))])]);
      chart.setAttribute('role', 'img');
      chart.setAttribute('aria-label', 'Měsíční výnos (odhad) po týdnech od ' + tText(bars[0].t) + ' do ' + tText(bars[bars.length - 1].t) + ': z ' + kc(bars[0].v) + ' na ' + kc(bars[bars.length - 1].v));
    }
    var prods = (r.by_product || []).filter(function (p) { return !(p.plan === 'family' && !p.active && !p.trial); });
    var maxP = Math.max.apply(null, prods.map(function (p) { return p.monthly_czk || 0; }).concat([1]));
    return card({ id: 'sec-vynos', icon: 'money', title: 'Výnos', note: 'odhad' }, [
      h('div', 'kpi', [h('b', null, kc(r.arr_czk)), h('span', null, 'ročně · ' + kc(r.mrr_czk) + ' měsíčně')]),
      chart,
      mini([['Platící', int(r.paying)], ['Zkušební doba', int(r.trial)], ['Neobnoví se', int(r.not_renewing)]]),
      prods.length ? hbars(prods.map(function (p) {
        return [(names[p.plan] || p.plan) + ' ' + (periods[p.period] || p.period) + ' · ' + p.price_czk + ' Kč', p.monthly_czk || 0, int(p.active) + (p.trial ? ' + ' + p.trial + ' zk.' : '')];
      }), maxP) : null,
      note('Odhad z předplatných od RevenueCat, před provizí obchodu a DPH, roční ceny přepočtené na měsíc. Bez dat z App Store Connect.')
    ]);
  }

  function trialCard(s) {
    var u = s.users || {}, t = s.trial;
    if (!t) return card({ id: 'sec-zkouska', icon: 'funnel', title: 'Zkušební doba' }, [empty('Statistika zkušební doby zatím v datech není.', 'funnel')]);
    var total = u.total || 0;
    var stages = [['Registrovaní', total], ['Ve zkoušce', t.in_trial], ['Zkouška skončila', t.ended], ['Zaplatili', t.converted], ['Platí teď', t.paying_now]];
    var funnel = h('ol', 'funnel', stages.map(function (st, i) {
      var v = num(st[1]) || 0, fill = h('i', 'fill f' + i);
      fill.style.width = total ? Math.max(v > 0 ? 1.5 : 0, 100 * v / total) + '%' : '0%';
      return h('li', null, [h('span', 'name', st[0]), h('b', null, int(st[1])), h('small', null, i ? pctText(v, total) : ''), h('span', 'track', fill)]);
    }));
    funnel.setAttribute('aria-label', 'Trychtýř: ' + stages.map(function (st) { return st[0] + ' ' + int(st[1]); }).join(', '));
    var cohorts = t.cohorts || [];
    var coh = cohorts.length ? h('ul', 'cohorts', cohorts.map(function (c) {
      var sg = c.signups || 0, conv = h('i', 'conv'), tri = h('i', 'tri');
      conv.style.width = (sg ? 100 * (c.converted || 0) / sg : 0) + '%';
      tri.style.width = (sg ? 100 * (c.in_trial || 0) / sg : 0) + '%';
      return h('li', null, [
        h('span', 'name', 'od ' + dayText(c.week)),
        h('span', 'bar', [conv, tri]),
        h('b', null, int(c.converted) + ' z ' + int(sg)),
        h('small', null, c.in_trial ? int(c.in_trial) + ' ve zkoušce' : pctText(c.converted, sg))
      ]);
    })) : empty('Kohorty se objeví po prvních registracích.', 'calendar');
    return card({ id: 'sec-zkouska', icon: 'funnel', title: 'Zkušební doba a konverze', note: int(t.trial_days || 30) + ' dní zdarma' }, [
      funnel,
      mini([['Zaplatili během zkoušky', int(t.in_trial_paying)], ['Po zkoušce jen ke čtení', int(t.read_only), pctText(t.read_only, t.ended)], ['Končí do 3 dní', int(t.ending_3d)]]),
      h('h3', null, 'Týdenní kohorty registrací'),
      coh,
      cohorts.length ? h('div', 'legend small', [h('span', null, [h('i', 'sw a'), 'Zaplatili']), h('span', null, [h('i', 'sw mint'), 'Ve zkoušce']), h('span', null, [h('i', 'sw rest'), 'Ostatní'])]) : null,
      note('Zkušební doba = ' + int(t.trial_days || 30) + ' dní od založení účtu (hodnotu bere ze serveru, výchozí 30), jako v aplikaci. Premium = vlastní předplatné nebo člen rodinného Premium.')
    ]);
  }

  /* Zařízení: iOS / Android, verze systému, velikost telefonu, verze aplikace. Data z admin_devices(): anonymní instalace, skupiny pod 3 už server slučuje do „other“. */
  var DEVICE_CLASSES = [['maly', 'Malý', 'šířka do 380 b, např. SE a mini'], ['bezny', 'Běžný', '380 až 427 b'], ['velky', 'Velký', 'od 428 b, Plus a Pro Max'], ['tablet', 'Tablet', 'iPad a tablety']];
  var PLATFORMS = [['ios', 'iOS', 'ios'], ['android', 'Android', 'android']];

  function appVersionOrder(key) {
    var m = /^([\d.]+) \((\d+)\)$/.exec(key);
    if (!m) return [0];
    return m[1].split('.').map(Number).concat([Number(m[2])]);
  }
  function compareDesc(a, b) {
    for (var i = 0; i < Math.max(a.length, b.length); i++) { var d = (b[i] || 0) - (a[i] || 0); if (d) return d; }
    return 0;
  }

  function devicesCard(s) {
    var d = s.devices, id = 'sec-zarizeni';
    if (!d || !d.total) {
      return card({ id: id, icon: 'phone', title: 'Zařízení' }, [
        empty('Zatím žádná data. Aplikace hlásí anonymní záznam instalace jednou denně, přehled se naplní s prvním buildem, který to umí.', 'phone'),
        note('Android aplikace zatím není.')
      ]);
    }
    var mode = 'active', host = h('div', 'devs'), buttons = [];
    var rows = function (k) { return Array.isArray(d[k]) ? d[k] : []; };
    var count = function (r) { return num(mode === 'active' ? r.active : r.total) || 0; };
    var other = 'Ostatní (méně než 3 zařízení)';

    function column(title, body) { return h('div', 'dev', [h('h3', null, title)].concat(body)); }

    function platformCol() {
      var parts = PLATFORMS.map(function (p) {
        var r = rows('platform').filter(function (x) { return x.key === p[0]; })[0];
        return { key: p[0], name: p[1], cls: p[2], value: r ? count(r) : 0 };
      });
      var rest = rows('platform').filter(function (x) { return x.key === 'other'; })[0];
      var restN = rest ? count(rest) : 0;
      var total = parts.reduce(function (a, b) { return a + b.value; }, restN);
      var body = [];
      if (!total) body.push(empty('Za posledních 30 dní se nikdo nehlásil.', 'phone'));
      else {
        var segs = parts.map(function (p) { return { value: p.value, cls: p.cls }; });
        if (restN) segs.push({ value: restN, cls: 'mint' });
        var items = parts.map(function (p) {
          return h('li', null, [h('i', 'sw ' + p.cls), p.name + ' ', h('b', null, int(p.value)), h('small', null, ' ' + pctText(p.value, total))]);
        });
        if (restN) items.push(h('li', null, [h('i', 'sw mint'), 'Ostatní ', h('b', null, int(restN))]));
        body.push(h('div', 'donut-wrap', [
          donut(segs, total, mode === 'active' ? 'aktivních' : 'instalací', 'iOS ' + parts[0].value + ', Android ' + parts[1].value + (restN ? ', ostatní ' + restN : '')),
          h('ul', 'legend col', items)
        ]));
      }
      if (!parts[1].value) body.push(note('Android aplikace zatím není.'));
      return column('Platforma', body);
    }

    function osCol() {
      var list = rows('os').map(function (r) {
        var m = /^(ios|android):(\d+)$/.exec(r.key);
        return { r: r, platform: m ? m[1] : null, v: m ? Number(m[2]) : 0, n: count(r) };
      }).filter(function (x) { return x.n > 0; });
      var named = list.filter(function (x) { return x.platform; }).sort(function (a, b) {
        return a.platform === b.platform ? b.v - a.v : a.platform === 'ios' ? -1 : 1;
      });
      var rest = list.filter(function (x) { return !x.platform; });
      var out = named.map(function (x) { return [(x.platform === 'ios' ? 'iOS ' : 'Android ') + x.v, x.n]; })
        .concat(rest.map(function (x) { return [other, x.n]; }));
      var max = Math.max.apply(null, out.map(function (r) { return r[1]; }).concat([1]));
      return column('Verze systému', [out.length ? hbars(out, max) : empty('Zatím žádná data.', 'phone')]);
    }

    function classCol() {
      var byKey = {};
      rows('device_class').forEach(function (r) { byKey[r.key] = count(r); });
      var out = DEVICE_CLASSES.map(function (c) { return [c[1] + ' · ' + c[2], byKey[c[0]] || 0]; });
      if (byKey.other) out.push([other, byKey.other]);
      var max = Math.max.apply(null, out.map(function (r) { return r[1]; }).concat([1]));
      return column('Velikost telefonu', [hbars(out, max), note('Podle šířky displeje v bodech. Malé telefony (SE) mají vlastní odložený lístek #18.')]);
    }

    function versionCol() {
      var list = rows('app_version').map(function (r) { return { key: r.key, n: count(r) }; }).filter(function (x) { return x.n > 0; });
      var named = list.filter(function (x) { return x.key !== 'other'; }).sort(function (a, b) { return compareDesc(appVersionOrder(a.key), appVersionOrder(b.key)); });
      var rest = list.filter(function (x) { return x.key === 'other'; });
      var all = named.concat(rest), total = all.reduce(function (a, b) { return a + b.n; }, 0);
      if (!total) return column('Verze aplikace', [empty('Zatím žádná data.', 'phone')]);
      var max = Math.max.apply(null, all.map(function (x) { return x.n; }).concat([1]));
      var bars = hbars(all.map(function (x) { return [x.key === 'other' ? other : x.key, x.n]; }), max);
      for (var i = 1; i < bars.children.length; i++) bars.children[i].querySelector('.fill').classList.add('old');
      var latest = named[0] ? named[0].n : 0;
      return column('Verze aplikace', [
        mini([['Na nejnovější', int(latest), pctText(latest, total)], ['Na starším buildu', int(total - latest), pctText(total - latest, total)]], true),
        bars,
        note(named[0] ? 'Nejnovější build v datech: ' + named[0].key + '. Starší buildy jsou žlutě.' : 'Starší buildy jsou žlutě.')
      ]);
    }

    function draw(m) {
      mode = m;
      host.textContent = '';
      [platformCol(), osCol(), classCol(), versionCol()].forEach(function (c) { host.appendChild(c); });
      buttons.forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.mode === m)); });
    }
    var seg = h('div', 'seg-ctl');
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', 'Které instalace počítat');
    [['active', 'Aktivní 30 dní'], ['total', 'Všechny']].forEach(function (o) {
      var b = h('button', null, o[1]);
      b.type = 'button';
      b.dataset.mode = o[0];
      b.addEventListener('click', function () { draw(o[0]); });
      buttons.push(b);
      seg.appendChild(b);
    });
    var c = card({ id: id, icon: 'phone', title: 'Zařízení', extra: seg }, [
      note('Instalací celkem ' + int(d.total) + ', za posledních 30 dní se hlásilo ' + int(d.active_30d) + '.'),
      host,
      note('Anonymní instalace, bez vazby na uživatele; aplikace se hlásí jednou denně a jen s zapnutými anonymními statistikami. Skupiny pod 3 instalace jsou sloučené do „Ostatní“.')
    ]);
    draw('active');
    return c;
  }

  function capacityCard(s, series) {
    var c = s.capacity || {}, db = c.database || {}, st = c.storage || {};
    function part(name, o, field) {
      var warn = !!o.warn, p = num(o.percent);
      return h('div', 'cap', [
        ring(p, { center: p === null ? '–' : nf1.format(p) + ' %', tick: true, cls: warn ? 'warn' : '', label: name + ': ' + (p === null ? 'neznámo' : nf1.format(p) + ' % limitu, ' + bytes(o.bytes) + ' z ' + bytes(o.limit_bytes)) + ', značka 80 %' }),
        h('div', 'cap-t', [
          h('h3', null, name),
          h('p', 'cap-v', [h('b', null, bytes(o.bytes)), ' z ' + bytes(o.limit_bytes)]),
          warn ? h('span', 'flag', 'Nad 80 % limitu tarifu') : null,
          note(fullIn(series, field, o.bytes, o.limit_bytes)),
          sparkline(pts(series, field).slice(-90), warn ? 'warn' : 'accent', 'Vývoj: ' + name)
        ])
      ]);
    }
    var buckets = st.buckets || [], maxB = Math.max.apply(null, buckets.map(function (b) { return b.bytes || 0; }).concat([1]));
    return card({ id: 'sec-kapacita', icon: 'db', title: 'Kapacita', note: 'značka = 80 % limitu' }, [
      h('div', 'caps', [part('Databáze', db, 'db_bytes'), part('Úložiště souborů', st, 'storage_bytes'),
        h('div', 'cap-files', [h('h3', null, 'Soubory podle složek'), buckets.length ? hbars(buckets.map(function (b) { return [b.bucket + ' · ' + int(b.files) + ' souborů', b.bytes || 0, bytes(b.bytes)]; }), maxB) : note('Úložiště je zatím prázdné.')])]),
      note('Limity tarifu Free: databáze 500 MB, úložiště 1 GB. Přenos dat (egress) tu zatím není, je jen v administraci Supabase.')
    ]);
  }

  function externalCard(ext) {
    var head = { id: 'sec-externi', icon: 'chart', title: 'Externí služby', note: 'limity a stav z jiných služeb' };
    if (!ext) return card(head, [partFallback(ext)]);
    var CHIP = { unconfigured: 'Nenastaveno', unavailable: 'Nedostupné' };
    function fmt(v, suffix) { return v === null || v === undefined || !isFinite(v) ? '–' : nf1.format(v) + (suffix || ''); }
    function svc(name, d, rows, hint) {
      var ok = d && d.status === 'ok', st = (d && d.status) || 'unconfigured';
      return h('div', 'svc', [
        h('h3', null, name),
        ok ? mini(rows(d), true) : h('span', 'flag', CHIP[st] || CHIP.unconfigured),
        hint ? note(hint) : null
      ]);
    }
    var apple = ext.apple, rc = ext.revenuecat, sb = ext.supabase;
    return card(head, [
      h('div', 'ext', [
        svc('App Store Connect', apple, function (d) { return [['Stažení, 7 dní', int(d.downloads)], ['Jednotky, 7 dní', int(d.units)]]; }, 'Data o 1–2 dny zpožděná, malé počty Apple skrývá.' + (apple && apple.missing ? ' Dny bez dat: ' + apple.missing + '.' : '')),
        svc('RevenueCat', rc, function (d) {
          return (d.metrics || []).map(function (m) { return [m.name, fmt(m.value), m.unit]; });
        }),
        svc('Supabase', sb, function (d) { return [['REST', int(d.rest)], ['Auth', int(d.auth)], ['Úložiště', int(d.storage)], ['Realtime', int(d.realtime)]]; }, 'Počty požadavků za 7 dní. Přenos (egress) je jen v administraci Supabase.')
      ])
    ]);
  }

  function breedsCard(s) {
    var p = s.pets || {}, top = p.breeds_top || [];
    var list = top.map(function (b) { return [b.breed, b.count]; });
    if (p.breeds_other) list.push(['Ostatní (méně než 3 stejného plemene)', p.breeds_other]);
    var max = Math.max.apply(null, list.map(function (b) { return b[1]; }).concat([1]));
    return card({ icon: 'paw', title: 'Nejčastější plemena', note: 'jen agregáty' }, [
      list.length ? hbars(list, max) : empty('Zatím žádné plemeno se třemi a víc mazlíčky.', 'paw'),
      note('Neuvedené plemeno: ' + int(p.breed_unknown) + '. Plemena s méně než 3 mazlíčky se slučují, aby nešlo nikoho poznat.')
    ]);
  }

  function householdsCard(s) {
    var p = s.pets || {}, hh = s.households || {}, total = p.total || 0;
    function share(label, v) {
      var pc = pct(v || 0, total);
      return h('div', 'share', [
        ring(pc || 0, { center: pc === null ? '–' : pc + ' %', small: true, label: label + ': ' + pctText(v || 0, total) + ' (' + int(v || 0) + ' z ' + int(total) + ')' }),
        h('span', null, label),
        h('small', null, int(v || 0) + ' z ' + int(total))
      ]);
    }
    return card({ id: 'sec-data', icon: 'heart', title: 'Domácnosti a mazlíčci' }, [
      mini([
        ['Domácnosti', int(hh.total)],
        ['Členů na domácnost', num(hh.avg_members) === null ? '–' : nf2.format(hh.avg_members)],
        ['Mazlíčci', int(p.total)],
        ['Mazlíčků na domácnost', num(p.avg_per_household) === null ? '–' : nf2.format(p.avg_per_household)]
      ], true),
      total ? h('div', 'shares', [share('S čipem', p.with_chip), share('S veterinářem', p.with_vet), share('Platné očkování proti vzteklině', p.rabies_valid)]) : empty('Podíly se spočítají po prvním mazlíčkovi.', 'paw')
    ]);
  }

  function recordsCard(s) {
    var rec = s.records || {};
    var labels = { medications: 'Léky', preventions: 'Prevence', weights: 'Váhy', expenses: 'Výdaje', health_issues: 'Potíže', documents: 'Dokumenty', diary_notes: 'Deník', vaccinations: 'Očkování' };
    var list = Object.keys(labels).map(function (k) { return [labels[k], num(rec[k]) || 0]; }).sort(function (a, b) { return b[1] - a[1]; });
    var sum = list.reduce(function (a, b) { return a + b[1]; }, 0);
    return card({ icon: 'list', title: 'Záznamy v aplikaci', note: int(sum) + ' celkem' }, [
      sum ? hbars(list, list[0][1]) : empty('Zatím nikdo nezapsal žádný záznam.', 'list')
    ]);
  }

  /* Stavová tečka: level ok | warn | bad | off (text pro čtečky je součástí). */
  function srow(level, label, detail) {
    var words = { ok: 'v pořádku', warn: 'pozor', bad: 'chyba', off: 'bez údaje' };
    return h('li', 'srow', [h('i', 'sdot ' + level), h('span', 'sr-only', words[level] + ': '), h('span', 'name', label), h('span', 'detail', detail)]);
  }
  function stateCard(s, ms) {
    var st = s.state || {}, rank = { ok: 0, off: 0, warn: 1, bad: 2 };
    var server = new Date(st.server_time), rows = [];
    rows.push(ms === null ? srow('off', 'Server a databáze', 'ukázková data') : srow('ok', 'Server a databáze', 'odpovídá · ' + ms + ' ms'));
    var cron = st.cron || [];
    if (!cron.length) rows.push(srow('warn', 'Plánované úlohy', 'žádný záznam o běhu'));
    cron.forEach(function (j) {
      var last = new Date(j.last_run), stale = !isNaN(last) && !isNaN(server) && server - last > 36 * 3600000;
      if (j.status !== 'succeeded') rows.push(srow(j.status ? 'bad' : 'warn', j.job, j.status || 'neběželo'));
      else rows.push(srow(stale ? 'warn' : 'ok', j.job, (stale ? 'naposledy ' : 'OK ') + dateTime(j.last_run)));
    });
    var q = num(st.storage_purge_queue), tr = num(st.trash_rows);
    rows.push(srow(q === null ? 'off' : q > 100 ? 'warn' : 'ok', 'Fronta mazání souborů', q === null ? '–' : q ? int(q) + ' souborů čeká' : 'prázdná'));
    rows.push(srow(tr === null ? 'off' : tr > 5000 ? 'warn' : 'ok', 'Koš', tr === null ? '–' : int(tr) + ' řádků'));
    var worst = 0;
    rows.forEach(function (r) { worst = Math.max(worst, rank[r.querySelector('.sdot').className.split(' ')[1]]); });
    var verdict = worst === 2 ? ['bad', 'Chyba'] : worst === 1 ? ['warn', 'Pozor'] : ['ok', 'Vše v pořádku'];
    return card({ id: 'sec-stav', icon: 'pulse', title: 'Stav systému', extra: h('span', 'verdict ' + verdict[0], verdict[1]) }, [
      h('ul', 'states', rows),
      note('Čas serveru: ' + dateTime(st.server_time) + '. Build v TestFlight a App Store se sem nenačítá.')
    ]);
  }

  function supportCard() {
    var a = h('a', 'btn-soft', [h('span', null, 'podpora@mojichlupaci.cz'), icon('mail')]);
    a.href = 'mailto:podpora@mojichlupaci.cz';
    return card({ id: 'sec-podpora', cls: 'slim', icon: 'mail', title: 'Podpora' }, [
      note('Zprávy chodí na podpůrný e-mail do iCloudu. Čtení přímo tady přibude později.'),
      a
    ]);
  }

  /* ---------- Správnost dat (#1076) ----------
     Server vrací jen počty a stavy (`integrity`: { checks, history } nebo null, dokud migrace není nasazená). Názvy a rady „Jak opravit“ jsou tady podle id kontroly;
     neznámé id (server je novější než stránka) se ukáže pod svým id bez rady. Žádná data ze serveru se nevkládají jinak než přes textContent. */
  var IG_GROUPS = [
    ['domacnosti', 'Domácnosti a členství', 'users'],
    ['soubory', 'Soubory a úložiště', 'db'],
    ['vazby', 'Vazby mezi záznamy', 'list'],
    ['pristup', 'Předplatné a přístup', 'shield']
  ];
  var IG = {
    hh_bez_clenu: ['Domácnost bez členů',
      'Vznikne, když se účet smaže mimo aplikaci (například v dashboardu Supabase) a domácnost po něm zůstane.',
      'Nikoho neohrožuje: nikdo se k ní nedostane, jen zabírá místo.',
      'Smazat prázdnou domácnost. Od migrace no_empty_household to server dělá sám při každém dalším smazání člena; kontrola tu zůstává jako pojistka.'],
    hh_bez_vlastnika: ['Domácnost bez právě jednoho vlastníka',
      'Vlastník zmizel (smazaný účet mimo aplikaci) nebo vznikli dva vlastníci.',
      'Členové domácnosti ji nemohou spravovat (zvát, odebírat členy), data jim ale zůstávají.',
      'Určit nového vlastníka u nejstaršího člena. Od migrace no_empty_household to server dělá sám; zbylé případy opravit ručně v databázi.'],
    uziv_vice_hh: ['Uživatel ve více domácnostech',
      'Aplikace i server počítají s jednou domácností na člověka; dvě vzniknou jen obejitím pravidel nebo chybou při přijetí pozvánky.',
      'Může vidět data obou domácností. Pro ostatní členy to riziko není větší než běžné členství.',
      'Rozhodnout, ve které domácnosti uživatel zůstane, z ostatních ho odebrat a doplnit jedinečnost (postup v docs/postupy.md, Zpevnění serveru, bod 9).'],
    hh_nad_5: ['Domácnost nad 5 členů',
      'Limit 5 členů hlídají pozvánky; víc členů vznikne jen ruční úpravou databáze.',
      'Nikoho neohrožuje, jen se rozcházejí pravidla s tím, co slibuje aplikace.',
      'Odebrat nadbytečné členy nebo limit vědomě změnit.'],
    ucty_bez_clenstvi: ['Účet bez domácnosti',
      'Nový účet nemá domácnost, dokud se aplikace poprvé neotevře; stejně tak účet správce nebo účet po smazané domácnosti.',
      'Nikoho neohrožuje. Je to jen informace, nepočítá se mezi chyby.',
      'Nic, pokud číslo zůstává malé. Trvale rostoucí číslo znamená, že se lidé registrují, ale aplikaci neotevřou.'],
    bkp_soubory: ['Staré zálohy z testovací doby',
      'Do složky záloh se od 2. 11. 2026 nic nezapisuje; zůstaly soubory z doby, kdy se zálohovalo na server.',
      'Soubory může číst jejich autor i po odchodu z domácnosti, proto je dobré je uklidit.',
      'Smazat soubory ručně podle docs/postupy.md (Zpevnění serveru, bod 10) a ověřit, že číslo spadne na 0.'],
    hh_sirotci: ['Soubory domácností, které už neexistují',
      'Domácnost se smazala, ale její soubory nejsou ve frontě mazání (úklid selhal nebo se přeskočil).',
      'Nikoho neohrožuje, soubory ale zbytečně zabírají místo a patřily lidem, kteří o ně přišli.',
      'Zařadit soubory do fronty mazání nebo je smazat ručně; příčinu hledat v noční úloze storage-purge.'],
    radek_bez_souboru: ['Záznam ukazuje na soubor, který chybí',
      'Fotka nebo příloha se nenahrála (telefon byl bez sítě déle než den) nebo se soubor smazal bez záznamu.',
      'Nikoho neohrožuje. Uživatel v aplikaci uvidí prázdné místo místo fotky.',
      'Počkat na další synchronizaci telefonu. Když číslo neklesá, dohledat řádek dotazem v databázi a fotku vyřadit.'],
    soubor_bez_radku: ['Soubor bez záznamu (starší než 7 dní)',
      'Fotka se nahradila novou, ale stará zůstala, nebo se řádek smazal a soubor zůstal.',
      'Nikoho neohrožuje, jen zabírá místo a počítá se do limitu domácnosti.',
      'Smazat zbylé soubory ručně (nejdřív ověřit dotazem, že k nim opravdu není záznam). Opakuje-li se to, hledat příčinu v aplikaci.'],
    fronta_stara: ['Fronta úklidu čeká déle než 24 hodin',
      'Noční úloha storage-purge nedoběhla nebo soubor nejde smazat.',
      'Nikoho neohrožuje; smazané soubory ale zůstávají déle, než mají.',
      'Zkontrolovat poslední běh úlohy storage-purge a funkci storage-purge v dashboardu; po opravě se fronta vyprázdní sama.'],
    nad_kvotou: ['Domácnost výrazně nad limitem 300 MB',
      'Soubory domácnosti přesáhly 360 MB. Limit 300 MB se kontroluje před nahráním, takže domácnost smí přerůst o jeden soubor (největší je video 60 MB); hlásí se až skutečné překročení.',
      'Nikoho neohrožuje. Domácnost nové soubory nenahraje, dokud nějaké nesmaže.',
      'Nic, nebo domácnosti pomoci s úklidem. Opakuje-li se to u víc domácností, rozhodnout o změně limitu.'],
    nazvy_mimo_vzor: ['Název souboru v neočekávaném tvaru',
      'Starší záznam má cestu souboru, která nesedí na dnešní pravidlo (omezení platí jen pro nové záznamy).',
      'Cizí nebo upravená cesta by mohla ukazovat mimo domácnost, proto je to chyba, ne varování.',
      'Opravit nebo smazat záznam, pak potvrdit omezení (docs/postupy.md, Zpevnění serveru, body 7 a 8).'],
    cizi_rodic: ['Záznam navázaný na data jiné domácnosti',
      'Záznam (například očkování) ukazuje na mazlíčka z jiné domácnosti. Server to běžně odmítne, vznikne jen obejitím pravidel.',
      'Ano: mohl by odhalit nebo propojit data dvou domácností.',
      'Záznam smazat nebo přesunout, dohledat, jak vznikl, a před dalším nasazením ověřit hlídací pravidla.'],
    zivy_pod_smazanym: ['Živý záznam pod smazaným mazlíčkem',
      'Smazání mazlíčka smaže i jeho záznamy; živý záznam vznikne pozdním zápisem ze starého zařízení nebo vrácením jednoho záznamu z Koše.',
      'Nikoho neohrožuje. Záznam není nikde vidět, protože mazlíček je v Koši.',
      'Smazat záznam, nebo mazlíčka vrátit z Koše, pokud o něj uživatel stojí.'],
    kos_stary: ['Koš starší než 32 dní',
      'Koš se vysype po 30 dnech nočním úklidem; starší řádek znamená, že úklid některou tabulku přeskočil.',
      'Uživatelům jejich smazaná data zůstávají déle, než slibují zásady ochrany údajů.',
      'Zkontrolovat poslední běh úlohy purge-trash a varování v logu databáze, opravit příčinu a úklid spustit znovu.'],
    pozvanky_prosle: ['Prošlé pozvánky neuklizené',
      'Pozvánky maže až další vytvoření pozvánky, takže prošlá pozvánka běžně chvíli leží.',
      'Nikoho neohrožuje, kód je po vypršení nepoužitelný. Je to jen informace.',
      'Nic. Uklidí se při dalším zvaní.'],
    karty_prosle: ['Prošlé odkazy na kartu neuklizené',
      'Hodinová úloha card-share-cleanup maže prošlé odkazy; leží-li déle než pár hodin, úloha nedoběhla.',
      'Prošlý odkaz už nic neotevře, ale jeho snímek dat zbytečně leží v databázi.',
      'Zkontrolovat poslední běh úlohy card-share-cleanup.'],
    pes_nad_50_dok: ['Mazlíček nad 50 dokumentů',
      'Limit 50 dokumentů platí jen pro nově přidané; starší mazlíčci ho mohli mít překročený.',
      'Nikoho neohrožuje, jen zabírá místo.',
      'Nic: nic se nemaže. Další dokument ale uživatel nepřidá, dokud některý nesmaže.'],
    predplatne_bez_uctu: ['Chybí pojistka mazání předplatného s účtem',
      'Číslo je počet chybějících cizích klíčů s mazáním spolu s účtem (předplatné a členství v domácnosti). Bez nich by po smazání účtu zůstalo předplatné nebo členství bez účtu.',
      'Nikoho přímo neohrožuje, ale po smazání účtu by zůstala data bez majitele a platící člověk by mohl o Premium přijít.',
      'Obnovit cizí klíč (references auth.users on delete cascade) v migraci a ověřit kontrolou; příčinu hledat v nedávné změně schématu.'],
    predplatne_prosle: ['Aktivní předplatné s prošlým datem',
      'Konec ostrého předplatného uplynul před víc než třemi dny a stav se nezměnil na „vypršelo“ (chybějící zpráva z RevenueCat).',
      'Uživatel může mít Premium zdarma, nebo naopak o něj přijít, když se stav opraví zpětně.',
      'Zkontrolovat zprávy RevenueCat v logu funkce revenuecat-webhook a stav předplatného v RevenueCat.'],
    tabulky_bez_rls: ['Tabulka bez pravidel přístupu',
      'Nová tabulka vznikla bez zapnutých pravidel přístupu k řádkům.',
      'Ano, vážné: kdo má přístup k rozhraní databáze, může číst a měnit celou tabulku.',
      'Okamžitě zapnout pravidla (alter table … enable row level security) a doplnit politiky.'],
    anon_funkce: ['Funkce volatelná bez přihlášení navíc',
      'Nová funkce dostala výchozí právo pro nepřihlášené.',
      'Ano: kdokoli bez účtu ji může zavolat. Závažnost závisí na tom, co funkce dělá.',
      'Odebrat právo (revoke execute … from public, anon) a v migraci udělat totéž natrvalo.'],
    verejny_bucket: ['Veřejné úložiště',
      'Složka úložiště je nastavená jako veřejná (soubory jde otevřít bez přihlášení).',
      'Ano: fotky a dokumenty by byly dostupné komukoli, kdo zná adresu.',
      'Přepnout složku na soukromou v dashboardu Supabase (Storage).'],
    siroka_politika: ['Příliš široké pravidlo přístupu',
      'Pravidlo přístupu povoluje vše („true“) nebo je určené pro nepřihlášené.',
      'Ano: data by mohl číst nebo měnit kdokoli.',
      'Pravidlo opravit nebo smazat a ověřit zkouškou izolace (rls_isolation_test.sql).'],
    cron_ulohy: ['Noční úlohy: poslední běh v pořádku',
      'Některá plánovaná úloha (úklid Koše, souborů, pozvánek, snímek přehledu) naposledy selhala.',
      'Nikoho přímo neohrožuje, ale úklid neběží, takže se hromadí data.',
      'V dashboardu Supabase (Integrations, Cron) otevřít úlohu, přečíst chybu posledního běhu a opravit příčinu.']
  };

  function plural(n, one, few, many) { return n === 1 ? one : n >= 2 && n <= 4 ? few : many; }
  function dayShort(iso) { var d = new Date(iso + 'T00:00:00'); return isNaN(d) ? '' : d.getDate() + '. ' + (d.getMonth() + 1) + '.'; }
  function isoDay(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function showVal(v) { return typeof v === 'string' ? v : num(v) === null ? '–' : int(v); }

  /* Souhrn: počítá se jen chyba a varování; informace a „bez údaje“ (ok null) se do celku nepočítají. */
  function igSummary(checks) {
    var s = { total: 0, ok: 0, bad: 0, warn: 0 };
    checks.forEach(function (c) {
      if (c.level === 'informace' || c.ok === null) return;
      s.total++;
      if (c.ok) s.ok++;
      else if (c.level === 'chyba') s.bad++;
      else s.warn++;
    });
    s.level = s.bad ? 'bad' : s.warn ? 'warn' : 'ok';
    return s;
  }

  function igRow(c, since) {
    var info = c.level === 'informace', failed = c.ok === false;
    var state = c.ok === null ? 'off' : info ? 'off' : failed ? (c.level === 'chyba' ? 'bad' : 'warn') : 'ok';
    var def = IG[c.id], name = def ? def[0] : c.id;
    var words = { ok: 'v pořádku', warn: 'varování', bad: 'chyba', off: info ? 'informace' : 'bez údaje' };
    var detail = null;
    if (c.ok === null) detail = 'nelze zjistit';
    else if (failed && !info) detail = 'selhává od ' + (since ? dayShort(since) : 'dnes') + ' · má být ' + showVal(c.expected);
    else if (info) detail = 'informace, nehlásí se';
    var li = h('li', 'srow irow ' + state, [
      h('i', 'sdot ' + (state === 'off' ? '' : state) + (info ? ' info' : '')),
      h('span', 'sr-only', words[state] + ': '),
      h('span', 'name', [name, detail ? h('small', 'idetail', detail) : null]),
      h('span', 'detail ival', showVal(c.value))
    ]);
    if (def && ((failed && c.ok === false) || (info && num(c.value) > 0))) {
      li.appendChild(h('details', 'how', [
        h('summary', null, 'Jak opravit'),
        h('dl', null, [
          h('dt', null, 'Proč vzniká'), h('dd', null, def[1]),
          h('dt', null, 'Ohrožuje někoho?'), h('dd', null, def[2]),
          h('dt', null, 'Co s tím'), h('dd', null, def[3])
        ])
      ]));
    }
    return li;
  }

  function igStrip(history, summary) {
    var byDay = {}, now = new Date(), i, cells = [];
    (history.days || []).forEach(function (d) { byDay[d.day] = d; });
    var bad = 0, warn = 0, none = 0;
    for (i = 29; i >= 0; i--) {
      var d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i), key = isoDay(d), r = byDay[key];
      var cls = !r ? 'n' : r.failed > 0 ? 'b' : r.warned > 0 ? 'w' : 'g';
      if (cls === 'b') bad++; else if (cls === 'w') warn++; else if (cls === 'n') none++;
      cells.push(h('i', cls));
    }
    var el = h('div', 'istrip', cells);
    el.setAttribute('role', 'img');
    el.setAttribute('aria-label', 'Posledních 30 dní: ' + bad + ' ' + plural(bad, 'den s chybou', 'dny s chybou', 'dní s chybou') + ', ' + warn + ' ' +
      plural(warn, 'den s varováním', 'dny s varováním', 'dní s varováním') + ', ' + none + ' ' + plural(none, 'den bez záznamu', 'dny bez záznamu', 'dní bez záznamu') + '.');
    return el;
  }

  /* Kdy byl stav pořízen: noční snímek („stav z noci 4:23“) nebo živý výpočet („právě teď“). */
  function takenText(ig) {
    if (ig.source === 'live') return 'Spočítáno právě teď.';
    if (!ig.taken_at) return 'Server kontroluje každou noc.';
    var d = new Date(ig.taken_at), n = new Date();
    if (isNaN(d)) return 'Server kontroluje každou noc.';
    return d.toDateString() === n.toDateString() ? 'Stav z noci ' + timeText(ig.taken_at) + '.' : 'Stav z ' + d.getDate() + '. ' + (d.getMonth() + 1) + '. ' + timeText(ig.taken_at) + '.';
  }

  function integrityCards(ig) {
    if (!ig) return [card({ id: 'sec-spravnost', icon: 'shield', title: 'Správnost dat' }, [partFallback(ig)])];
    if (!Array.isArray(ig.checks) || !ig.checks.length) {
      return [card({ id: 'sec-spravnost', cls: 'slim', icon: 'shield', title: 'Správnost dat' }, [
        note('Kontrola správnosti dat ještě není na serveru zapnutá.')
      ])];
    }
    var checks = ig.checks, hist = ig.history || { days: [], failing: [] }, s = igSummary(checks), since = {};
    (hist.failing || []).forEach(function (f) { since[f.id] = f.since; });
    var verdict = s.bad || s.warn
      ? [s.bad ? s.bad + ' ' + plural(s.bad, 'chyba', 'chyby', 'chyb') : null, s.warn ? s.warn + ' ' + plural(s.warn, 'varování', 'varování', 'varování') : null].filter(Boolean).join(' · ')
      : 'Vše v pořádku';
    var sentence = s.bad ? 'Aspoň jedna chyba čeká na opravu.' : s.warn ? 'Jen varování, nic nepospíchá.' : 'Všechno sedí, není co opravovat.';
    var btn = h('button', 'btn-dark', [h('span', null, 'Zkontrolovat teď'), h('span', 'nest', icon('refresh'))]);
    btn.type = 'button';
    btn.addEventListener('click', function () { checkNow(btn); });
    var main = card({ id: 'sec-spravnost', icon: 'shield', title: 'Správnost dat' }, [
      h('p', 'igbig', [h('b', null, String(s.ok)), h('small', null, ' z ' + s.total + ' ' + plural(s.total, 'kontroly', 'kontrol', 'kontrol') + ' v pořádku')]),
      h('span', 'verdict ' + s.level, verdict),
      note(sentence),
      h('p', 'sub', ['Naposledy vše v pořádku: ', h('strong', null, hist.last_all_ok ? dayShort(hist.last_all_ok) : 'zatím není záznam')]),
      igStrip(hist, s),
      h('div', 'istrip-l', [h('span', null, 'před 30 dny'), h('span', null, 'dnes')]),
      btn,
      note(takenText(ig) + ' Do přehledu jdou jen počty, žádná data uživatelů.')
    ]);
    var cards = [main];
    IG_GROUPS.forEach(function (g) {
      var rows = checks.filter(function (c) { return c.group === g[0]; }).map(function (c) { return igRow(c, since[c.id]); });
      cards.push(card({ icon: g[2], title: g[1] }, [h('ul', 'states', rows)]));
    });
    return cards;
  }

  function igNav(ig) {
    var s = ig && Array.isArray(ig.checks) && ig.checks.length ? igSummary(ig.checks) : null;
    setDot('spravnost', s && s.level !== 'ok' ? s.level : null);
  }

  /* ---------- Rozšíření přehledu (#1076): Od včera, Hlášení, Zdraví aplikace, Cesta uživatele, Platby, Bezpečnost, Připravenost ----------
     Server vrací jen počty a anonymní údaje (Edge Function každou část ořízne na povolené klíče); část, která na serveru ještě není, je null a panel to řekne větou.
     Jediná výjimka jsou texty hlášení od lidí (bez vazby na účet): vždy přes textContent. Dva zápisy: Vyřízeno u hlášení a bod seznamu před vydáním (POST s malým tělem). */
  var HOURS = 3600000;

  var CHECKLIST = [
    ['paid_apps', 'Smlouva Paid Apps, banka a daně'], ['dsa', 'Stav obchodníka a adresa (DSA)'], ['prices', 'Ceny 69 a 499 Kč a rodinné produkty z prodeje'],
    ['rc_annual', 'RevenueCat: Annual na premium.yearly2'], ['review_demo', 'Demo účet pro recenzenta'], ['lawyer', 'Právník přečetl podmínky a zásady'],
    ['shots_69', 'Snímky 6,9″ z iPhonu'], ['backup_test', 'Zkouška zálohy a obnovy na iPhonu'], ['sandbox_buy', 'Zkouška nákupu v sandboxu'],
    ['web_prs', 'Webové změny sloučeny (pull requesty)'], ['supabase_plan', 'Supabase placený tarif a zálohy'], ['small_business', 'Apple Small Business Program']
  ];
  var HEALTH_COLS = [['sync_auth', 'Sync: přihlášení'], ['sync_server', 'Sync: server'], ['sync_rows', 'Sync: řádky'], ['signin', 'Přihlášení'], ['purchase', 'Nákup'],
    ['upload', 'Soubor'], ['backup', 'Záloha'], ['restore', 'Obnova'], ['crash', 'Pád']];
  var DEMO_SHOT = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABsSFBcUERsXFhceHBsgKEIrKCUlKFE6PTBCYFVlZF9VXVtqeJmBanGQc1tdhbWGkJ6jq62rZ4C8ybqmx5moq6T/2wBDARweHigjKE4rK06kbl1upKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKT/wAARCAC0AFoDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwCnRS0VqcYlFLRQAlFLRQAlFLRQAlFLRQAlFLRQAVpWek/abZJvP27s8bM98etZ1dJpH/INi/H+ZpN2NIJN6lL+wf8Ap5/8c/8Ar0f2D/08/wDjn/162aKjmZryRMb+wf8Ap5/8c/8Ar0f2D/08/wDjn/162aKOZhyRMb+wf+nn/wAc/wDr0f2D/wBPP/jn/wBetmijmYckTG/sH/p5/wDHP/r0f2D/ANPP/jn/ANetmijmYckTkZo/KmkjznYxXPrg0yp7z/j8n/66N/Ooa0OdhV621Se2gWJEjKrnGQc9c+tUqKQ02tjR/tu5/uRfkf8AGj+27n+5F+R/xrOoosh8z7mj/bdz/ci/I/40f23c/wByL8j/AI1nUUWQcz7mj/bdz/ci/I/40f23c/3IvyP+NZ1FFkHM+5o/23c/3IvyP+NH9t3P9yL8j/jWdRRZBzPuOlcyyvI2MsxY496ZS0UyQra06wtprKOSSLcxzk7iO596xq6LSf8AkHRfj/M1MjSmrsP7Lsv+eP8A48f8aP7Lsv8Anj/48f8AGrlFTdm3KuxT/suy/wCeP/jx/wAaP7Lsv+eP/jx/xq5RRdhyrsU/7Lsv+eP/AI8f8aP7Lsv+eP8A48f8auUUXYcq7FP+y7L/AJ4/+PH/ABo/suy/54/+PH/GrlFF2HKuxytyipcyoowquQB7ZqKp7z/j8n/66N/Ooas5nuLXQ6T/AMg6L8f5muerodK/5B8X4/zNKWxpT3LlFFFQbBRRRQAUUUUAFFFFAHL3n/H5P/10b+dRVNef8fk//XRv51DWhyvcWuh0r/kHxfj/ADNc9XQ6V/yD4vx/maUjSnuW6KKKg2CiiigAooooAKKKKAOYu/8Aj7m/66N/Ooqmu/8Aj7m/66N/Ooa0OZ7i10Glf8g+L8f5mufrc02eFLGNXljVhnILAHqaUi6e5foqH7Vb/wDPeL/vsUfarf8A57xf99ioNbomoqH7Vb/894v++xR9qt/+e8X/AH2KAuiaioftVv8A894v++xR9qt/+e8X/fYoC6JqKh+1W/8Az3i/77FH2q3/AOe8X/fYoC6Ofu/+Pub/AK6N/OoqluiGupSCCC5II781FWhzvcWilqaO2eRAwK4PrScktxqLloiCirP2KT+8n5mj7FJ/eT8zU+0j3K9lPsVqKs/YpP7yfmaPsUn95PzNHtI9w9lPsVqKkliaJgrEE4zxTKpO+qIas7MSilopgJRS0UAFaFr/AMe6/j/Os+tC1/491/H+dYV/hN6HxE1FFFch2BRRRQBRvv8AXD/dqvVi9/1o/wB2q9d1P4UcFT42FFFFaGYUUUUALUizSIoVWwB7CmUUmk9xptbEn2mb+/8AoKPtM39/9BUdFTyR7Fc8u5J9pm/v/oKPtM39/wDQVHRRyR7Bzy7iu7SHLHJ6U2loqloS3cSilopiEopaKACilopDEopaKAEopaKAEopaKAEopaKAEopaKACiiigAooooAKKKKACiiigAooooAKKKKAP/2Q==';

  function ageText(iso, now) {
    var d = new Date(iso), ms = (now || Date.now()) - d.getTime();
    if (isNaN(d) || ms < 0) return '–';
    var m = Math.floor(ms / 60000), hr = Math.floor(ms / HOURS), dd = Math.floor(ms / DAY);
    if (m < 1) return 'právě teď';
    if (hr < 1) return 'před ' + m + ' ' + (m === 1 ? 'minutou' : 'minutami');
    if (dd < 1) return 'před ' + hr + ' ' + (hr === 1 ? 'hodinou' : 'hodinami');
    return 'před ' + dd + ' ' + (dd === 1 ? 'dnem' : 'dny');
  }
  function signed(n, fmt) { return (n > 0 ? '+' : n < 0 ? '−' : '±') + (fmt || int)(Math.abs(n)); }
  function timeText(iso) { var d = new Date(iso); return isNaN(d) ? '' : d.getHours() + ':' + String(d.getMinutes()).padStart(2, '0'); }

  /* Řádek se stavem: level ok | warn | bad | off, popisek, volitelný druhý řádek a hodnota vpravo (stejné třídy jako řádky Správnosti dat). */
  function trow(level, label, sub, value) {
    var words = { ok: 'v pořádku', warn: 'pozor', bad: 'chyba', off: 'bez údaje' };
    return h('li', 'srow irow ' + level, [
      h('i', 'sdot ' + (level === 'off' ? '' : level)), h('span', 'sr-only', words[level] + ': '),
      h('span', 'name', [label, sub ? h('small', 'idetail', sub) : null]), h('span', 'detail ival', value)
    ]);
  }
  function table(head, rows, cls) {
    var wrap = h('div', 'tbl-wrap', h('table', 'tbl ' + (cls || ''), [
      h('thead', null, h('tr', null, head.map(function (c) { return h('th', null, c); }))),
      h('tbody', null, rows.map(function (r) { return h('tr', null, r.map(function (c, i) { return h(i ? 'td' : 'th', c && c.cls ? c.cls : null, c && c.cls !== undefined ? c.text : c); })); }))
    ]));
    wrap.tabIndex = 0;
    wrap.setAttribute('role', 'region');
    wrap.setAttribute('aria-label', 'Tabulka, na úzkém displeji se posouvá do stran');
    return wrap;
  }
  var DOTS = ['hlaseni', 'zdravi', 'spravnost', 'platby'];
  var DOT_PAGE = { hlaseni: 'uzivatele', zdravi: 'provoz', spravnost: 'provoz', platby: 'penize' };
  var dotLevels = {};
  /* Dnešní „tečky“ z existujících dat (červená = chyba, jantarová = pozor) se počítají do odznaku stránky v nabídce, jako jedna položka. */
  function setDot(key, level) {
    dotLevels[key] = level;
    refreshBadges();
  }

  /* ---- Zdraví aplikace ---- */
  function healthCell(installs, active) {
    if (!(active > 0)) return { text: '–', cls: '', level: 'ok' };
    if (active < 20) return { text: installs + ' z ' + active, cls: 'few', level: 'ok' };
    var p = Math.min(100, 100 * installs / active), level = p > 10 ? 'bad' : p > 3 ? 'warn' : 'ok';
    return { text: nf1.format(p) + ' %', cls: level, level: level };
  }
  function kindInstalls(kinds, kind) {
    var n = 0;
    (kinds || []).forEach(function (k) { if (k.kind === kind) n = k.installs; });
    return n;
  }
  /* Nejhorší buňka (jen vzorek od 20 aktivních instalací): { level, text } pro semafor a tečku; sync_* se NESČÍTAJÍ (různá zařízení se mezi druhy překrývají), bere se nejhorší z nich. */
  function healthWorst(hl) {
    var worst = { level: 'ok', text: '', p: 0 };
    ((hl && hl.builds) || []).forEach(function (b) {
      HEALTH_COLS.forEach(function (c) {
        var inst = kindInstalls(b.kinds, c[0]), cell = healthCell(inst, b.active);
        var p = b.active >= 20 ? Math.min(100, 100 * inst / b.active) : 0, rank = { ok: 0, warn: 1, bad: 2 };
        if (rank[cell.level] > rank[worst.level] || (cell.level === worst.level && cell.level !== 'ok' && p > worst.p)) {
          worst = { level: cell.level, p: p, text: 'Build ' + b.build + ': selhání ' + (c[0].indexOf('sync_') === 0 ? 'synchronizace' : c[1].toLowerCase()) + ' ' + nf1.format(p) + ' %' };
        }
      });
    });
    return worst;
  }
  function healthCard(hl) {
    var head = { id: 'sec-zdravi', icon: 'pulse', title: 'Zdraví aplikace' };
    if (!hl) return card(head, [partFallback(hl)]);
    if (!hl.builds.length) {
      return card(head, [empty(hl ? 'Za posledních 7 dní se nehlásila žádná aktivní instalace.' : 'Zatím bez dat: přibude s buildem 41.', 'pulse'),
        note('Aplikace pošle jen druh selhání a svou verzi, žádný text, žádný účet; řídí se přepínačem anonymních statistik.')]);
    }
    var cols = hl.builds.map(function (b) { return { label: 'build ' + b.build, active: b.active, kinds: b.kinds }; });
    if (hl.older && hl.older.active > 0) cols.push({ label: 'starší', active: hl.older.active, kinds: hl.older.kinds });
    var rows = [['Aktivní instalace'].concat(cols.map(function (c) { return { text: int(c.active), cls: 'few' }; }))];
    HEALTH_COLS.forEach(function (k) {
      rows.push([k[1]].concat(cols.map(function (c) { var x = healthCell(kindInstalls(c.kinds, k[0]), c.active); return { text: x.text, cls: x.cls }; })));
    });
    head.note = 'posledních ' + hl.days + ' dní';
    return card(head, [
      table(['Druh selhání'].concat(cols.map(function (c) { return c.label; })), rows, 'htab'),
      note('Podíl aktivních instalací buildu, na kterých selhání za ' + hl.days + ' dní nastalo (nad 3 % jantarově, nad 10 % červeně; do 20 aktivních instalací jen počet „zařízení z aktivních“).')
    ]);
  }

  /* ---- Hlášení od lidí ---- */
  function reportsCard(rp, ctx, onOpen) {
    var head = { id: 'sec-hlaseni', icon: 'list', title: 'Hlášení od lidí' };
    if (!rp) { onOpen(0); return card(head, [partFallback(rp)]); }
    var st = { items: rp.items.slice(), has_more: rp.has_more, open: rp.open, total: rp.total };
    var noteEl = h('span', 'note'), list = h('ul', 'reps'), foot = h('div', 'rep-foot');
    head.extra = noteEl;
    function dots() { setDot('hlaseni', st.open > 0 ? 'warn' : null); onOpen(st.open); }
    function fail(e) { if (e !== null) { $('dash-error').textContent = (e && e.message) || 'Požadavek se nepodařil.'; $('dash-error').hidden = false; } }
    function item(it) {
      var li = h('li', 'rep' + (it.resolved_at ? ' done' : ''));
      var os = (it.device === 'iPad' ? 'iPadOS ' : it.device === 'Android' ? 'Android ' : 'iOS ') + it.os_major;
      var done = h('button', 'btn-soft sm', it.resolved_at ? 'Vrátit' : 'Vyřízeno');
      done.type = 'button';
      done.setAttribute('aria-label', (it.resolved_at ? 'Vrátit mezi nevyřízená: ' : 'Označit jako vyřízené: ') + it.body.slice(0, 40));
      done.addEventListener('click', function () {
        var want = !it.resolved_at;
        done.disabled = true;
        var p = ctx.demo ? Promise.resolve() : ctx.api('POST', '', { op: 'resolve', id: it.id, done: want });
        p.then(function () { it.resolved_at = want ? new Date().toISOString() : null; st.open += want ? -1 : 1; draw(); })
          .catch(function (e) { done.disabled = false; fail(e); });
      });
      var acts = [];
      if (it.has_screenshot) {
        var shot = h('button', 'btn-soft sm', 'Snímek'), box = h('div', 'rep-shot'), loaded = false;
        shot.type = 'button';
        shot.setAttribute('aria-expanded', 'false');
        shot.addEventListener('click', function () {
          if (loaded) { box.hidden = !box.hidden; shot.setAttribute('aria-expanded', String(!box.hidden)); return; }
          shot.disabled = true;
          var p = ctx.demo ? Promise.resolve({ screenshot: DEMO_SHOT }) : ctx.api('GET', 'shot=' + encodeURIComponent(it.id));
          p.then(function (r) {
            shot.disabled = false;
            loaded = true;
            var uri = r && r.screenshot;
            if (typeof uri === 'string' && /^data:image\/jpeg;base64,[A-Za-z0-9+\/]+={0,2}$/.test(uri)) {
              var img = h('img'); img.alt = 'Snímek obrazovky z hlášení'; img.src = uri; box.appendChild(img);
            } else box.appendChild(h('p', 'sub', 'Snímek už není k dispozici (maže se po 30 dnech).'));
            shot.setAttribute('aria-expanded', 'true');
          }).catch(function (e) { shot.disabled = false; fail(e); });
        });
        acts.push(shot);
        li.appendChild(h('div', 'rep-h', [h('span', 'rtag ' + it.kind, it.kind === 'bug' ? 'chyba' : 'nápad'), h('span', 'rep-t', it.body)]));
        li.appendChild(h('p', 'rep-m', [dateTime(it.created_at), ' · ', it.device, ' · ', os, ' · build ', it.build, ' · se snímkem', it.resolved_at ? ' · vyřízeno' : '']));
        acts.push(done);
        li.appendChild(h('div', 'rep-a', acts));
        li.appendChild(box);
        return li;
      }
      li.appendChild(h('div', 'rep-h', [h('span', 'rtag ' + it.kind, it.kind === 'bug' ? 'chyba' : 'nápad'), h('span', 'rep-t', it.body)]));
      li.appendChild(h('p', 'rep-m', [dateTime(it.created_at), ' · ', it.device, ' · ', os, ' · build ', it.build, it.resolved_at ? ' · vyřízeno' : '']));
      li.appendChild(h('div', 'rep-a', [done]));
      return li;
    }
    function draw() {
      rp.items = st.items; rp.has_more = st.has_more; rp.open = st.open;
      noteEl.textContent = st.open + ' nevyřízených · ' + st.total + ' celkem';
      list.textContent = '';
      st.items.forEach(function (it) { list.appendChild(item(it)); });
      foot.textContent = '';
      if (!st.items.length) foot.appendChild(empty('Zatím nikdo nic nenahlásil.', 'list'));
      if (st.has_more) {
        var more = h('button', 'btn-soft', 'Starší hlášení');
        more.type = 'button';
        more.addEventListener('click', function () {
          more.disabled = true;
          var last = st.items.length ? st.items[st.items.length - 1].created_at : '';
          var p = ctx.demo ? Promise.resolve({ reports: demoMoreReports() }) : ctx.api('GET', 'reports_before=' + encodeURIComponent(last));
          p.then(function (r) {
            if (!r || !r.reports || !Array.isArray(r.reports.items)) throw new Error('Starší hlášení se nepodařilo načíst.');
            var seen = {};
            st.items.forEach(function (x) { seen[x.id] = true; });
            r.reports.items.forEach(function (x) { if (!seen[x.id]) st.items.push(x); });
            st.has_more = !!r.reports.has_more;
            draw();
          }).catch(function (e) { more.disabled = false; fail(e); });
        });
        foot.appendChild(more);
      }
      dots();
    }
    draw();
    return card(head, [list, foot, note('Hlášení od lidí z aplikace, bez vazby na účet: text se maže po 12 měsících, snímek po 30 dnech.')]);
  }

  /* ---- Cesta nového uživatele ---- */
  function funnelCard(f) {
    var head = { id: 'sec-cesta', icon: 'funnel', title: 'Kde noví lidé končí' };
    if (!f) return card(head, [partFallback(f)]);
    var t = f.total;
    head.note = 'registrace za 30 dní';
    if (!t.signups) return card(head, [empty('Za posledních 30 dní se nikdo nezaregistroval.', 'users')]);
    var wid = function (v, ref) { return ref > 0 ? Math.min(100, 100 * v / ref) : 0; };
    var steps = [
      { name: 'Instalace (jen informativně)', v: t.installs, shown: int(t.installs), pct: '', w: wid(t.installs, Math.max(t.installs, t.signups)), info: true },
      { name: 'Registrace', v: t.signups, shown: int(t.signups), pct: '', w: wid(t.signups, Math.max(t.installs, t.signups)) },
      { name: 'Ověřený e-mail nebo Apple', v: t.verified, shown: int(t.verified), ratio: t.signups > 0 ? t.verified / t.signups : null, w: wid(t.verified, t.signups) },
      { name: 'První mazlíček', v: t.pet, shown: int(t.pet), ratio: t.verified - t.invited > 0 ? t.pet / (t.verified - t.invited) : null, w: wid(t.pet, t.signups) },
      { name: 'První odškrtnutý úkol', v: t.done, shown: int(t.done), ratio: t.pet > 0 ? t.done / t.pet : null, w: wid(t.done, t.signups) },
      { name: 'Návrat po 7 dnech', v: t.returned, shown: t.ret_base > 0 ? int(t.returned) + ' z ' + int(t.ret_base) : '–', ratio: t.ret_base > 0 ? t.returned / t.ret_base : null,
        w: t.ret_base > 0 ? wid(t.done, t.signups) * t.returned / t.ret_base : 0 }
    ];
    var worstI = -1, worstR = 1;
    steps.forEach(function (s, i) { if (s.ratio !== null && s.ratio !== undefined && s.ratio < worstR) { worstR = s.ratio; worstI = i; } });
    var ol = h('ol', 'funnel', steps.map(function (s, i) {
      var fill = h('i', 'fill f' + Math.min(4, Math.max(0, i - 1)));
      fill.style.width = Math.max(s.w > 0 ? 1.5 : 0, s.w) + '%';
      var pct = s.info ? s.pct : s.ratio === null || s.ratio === undefined ? (s.pct || '') : Math.round(100 * s.ratio) + ' %';
      return h('li', (s.info ? 'info ' : '') + (i === worstI ? 'worst' : ''), [h('span', 'name', s.name), h('b', null, s.shown), h('small', null, pct), h('span', 'track', fill)]);
    }));
    ol.setAttribute('aria-label', 'Cesta uživatele: ' + steps.map(function (s) { return s.name + ' ' + s.shown; }).join(', '));
    var defs = h('details', 'defs', [h('summary', null, 'Co přesně se počítá'), h('dl', null, [
      h('dt', null, 'Instalace'), h('dd', null, 'První hlášení anonymní instalace v období. Instalaci nejde spojit s účtem, proto je to jen informace a nepočítá se do procent ani do největšího úbytku.'),
      h('dt', null, 'Registrace'), h('dd', null, 'Účty založené za posledních 30 dní. Každý další krok jsou jen ti, kdo prošli všemi předchozími.'),
      h('dt', null, 'Ověřený e-mail nebo Apple'), h('dd', null, 'Potvrzený e-mail, nebo přihlášení přes Apple, Google či Facebook.'),
      h('dt', null, 'První mazlíček'), h('dd', null, 'Uživatel je vlastníkem domácnosti, která má aspoň jednoho mazlíčka (i smazaného). Pozvaní členové cizí domácnosti se od tohoto kroku nepočítají a jsou zvlášť jako „pozvaní členové“.'),
      h('dt', null, 'První odškrtnutý úkol'), h('dd', null, 'V domácnosti, jejímž je vlastníkem, je po jeho registraci aspoň jedno odškrtnuté krmení nebo podaná dávka léku (vynechaná dávka se nepočítá, smazaný záznam také ne).'),
      h('dt', null, 'Návrat po 7 dnech'), h('dd', null, 'V jeho domácnosti vznikl nový záznam 7. až 14. den po registraci. Počítají se jen účty starší 14 dní, u mladších krok ještě není uzavřený, proto nejsou ani v čitateli, ani ve jmenovateli.')
    ])]);
    return card(head, [ol, note('Procento je proti předchozímu kroku, největší úbytek je zvýrazněný jantarově. Pozvaní členové: ' + int(t.invited) + ' (vstoupili do cizí domácnosti, od mazlíčka dál se nepočítají).'), defs]);
  }

  function cohortsCard(f) {
    var head = { icon: 'calendar', title: 'Týdenní skupiny registrací' };
    if (!f) return card(head, [partFallback(f)]);
    if (!f.weeks.length) return card(head, [note('Skupiny se objeví po prvních registracích.')]);
    return card(head, [table(['Týden', 'Registrace', 'Ověřeno', 'Mazlíček', 'Úkol', 'Návrat 7 dní'], f.weeks.map(function (w) {
      return ['od ' + dayText(w.week), int(w.signups), int(w.verified), int(w.pet), int(w.done), w.ret_base > 0 ? int(w.returned) + ' z ' + int(w.ret_base) : '–'];
    }), 'wk')]);
  }

  /* ---- Platby ---- */
  function paymentsCard(py) {
    var head = { id: 'sec-platby', icon: 'money', title: 'Platby', note: 'stav předplatných' };
    if (!py) { setDot('platby', null); return card(head, [partFallback(py)]); }
    var rows = [], last = py.last_event_at || py.last_update_at;
    var ageMs = last ? Date.now() - new Date(last).getTime() : null;
    /* upozornění na mlčící webhook jen podle produkčních zpráv; sandbox se ukazuje zvlášť a nikdy nevaruje */
    var stale = ageMs !== null && ageMs > 7 * DAY && py.paying > 0;
    rows.push(last
      ? trow(stale ? 'warn' : 'ok', 'Poslední zpráva z RevenueCat (produkce)', 'událost ' + (py.last_event_at ? ageText(py.last_event_at) : '–') + ' · zápis ' + (py.last_update_at ? ageText(py.last_update_at) : '–'), stale ? 'starší než 7 dní' : 'v pořádku')
      : trow('off', 'Poslední zpráva z RevenueCat (produkce)', 'zatím žádná produkční zpráva', '–'));
    var sb = py.sandbox_last_event_at || py.sandbox_last_update_at;
    rows.push(trow('off', 'Poslední zpráva z RevenueCat (sandbox)', sb ? 'událost ' + (py.sandbox_last_event_at ? ageText(py.sandbox_last_event_at) : '–') + ' · zápis ' + (py.sandbox_last_update_at ? ageText(py.sandbox_last_update_at) : '–') : 'zatím žádná', sb ? '' : '–'));
    rows.push(trow(py.grace ? 'warn' : 'ok', 'Odklad platby', 'předplatné běží, platba neprošla', int(py.grace)));
    rows.push(trow('off', 'Zkušební nákupy (sandbox)', 'jen počet, do výnosu nejdou', int(py.sandbox)));
    setDot('platby', py.billing_retry || stale ? 'warn' : null);
    return card(head, [h('ul', 'states', rows), note('Počty z RevenueCat (jen produkční, sandbox zvlášť).')]);
  }

  /* ---- Bezpečnost ---- */
  function securityCard(sc) {
    var head = { id: 'sec-bezpecnost', icon: 'shield', title: 'Bezpečnost', note: 'aktuální stav' };
    if (!sc) return card(head, [partFallback(sc)]);
    var rows = [];
    rows.push(trow(sc.invite_exhausted ? 'warn' : 'ok', 'Vyčerpané pokusy o kód pozvánky', 'poslední hodina, 10 pokusů na uživatele', int(sc.invite_exhausted)));
    rows.push(trow(sc.card_miss >= 10 ? 'warn' : 'ok', 'Neplatné otevření sdílené karty', 'aktuální okno 10 minut', int(sc.card_miss)));
    rows.push(trow('ok', 'Aktivní sdílené karty', null, int(sc.cards_active)));
    rows.push(sc.admin_logins_unmeasured ? trow('off', 'Přihlášení správce za 7 dní', 'Server záznamy o přihlášení neukládá.', 'neměří se') : sc.admin_logins_7d === null ? trow('off', 'Přihlášení správce za 7 dní', 'nelze zjistit', '–') : trow('ok', 'Přihlášení správce za 7 dní', null, int(sc.admin_logins_7d)));
    rows.push(trow('ok', 'Opakované zkušební doby za 30 dní', 'e-mail znám dřív než účet', int(sc.repeat_trials_30d)));
    return card(head, [h('ul', 'states', rows),
      note('Počítadla pokusů jsou krátkodobá (hodina, 10 minut), historie se nevede; smazané účty se nesledují, protože server o nich nic nezapisuje.')]);
  }

  /* ---- Připravenost k vydání ---- */
  function readinessCard(rd, data, ctx) {
    var head = { id: 'sec-pripravenost', icon: 'calendar', title: 'Připravenost k vydání' };
    if (!rd) return card(head, [partFallback(rd)]);
    var ig = data.integrity && Array.isArray(data.integrity.checks) && data.integrity.checks.length ? igSummary(data.integrity.checks) : null;
    var m = rd.migration, measured = [];
    measured.push(m.ok === null ? trow('off', 'Migrace na serveru jsou aktuální', 'verzi nelze přečíst', '–')
      : trow(m.ok ? 'ok' : 'bad', 'Migrace na serveru jsou aktuální', m.ok ? 'měří se samo' : 'server má ' + m.server + ', očekává se ' + m.expected, m.ok ? 'ano' : 'ne'));
    measured.push(rd.cron ? trow(rd.cron.failed ? 'bad' : 'ok', 'Noční úlohy běží', rd.cron.never ? rd.cron.never + ' ještě neběželo (první den po nasazení)' : null, rd.cron.ok + ' z ' + rd.cron.total + (rd.cron.never ? ', ' + rd.cron.never + ' ještě neběželo' : '')) : trow('off', 'Noční úlohy běží', 'nelze zjistit', '–'));
    measured.push(ig ? trow(ig.bad ? 'bad' : ig.warn ? 'warn' : 'ok', 'Kontroly správnosti dat', null, ig.ok + ' z ' + ig.total) : trow('off', 'Kontroly správnosti dat', 'kontrola není zapnutá', '–'));
    measured.push(trow(rd.apple_revoke ? 'ok' : 'bad', 'Odvolání přihlášení přes Apple', rd.apple_revoke ? null : 'chybí klíč na serveru', rd.apple_revoke ? 'ano' : 'ne'));
    measured.push(rd.sandbox_mode === null ? trow('off', 'Nákupy v sandboxu', 'režim nelze přečíst', '–')
      : trow(rd.sandbox_mode === 'all' ? 'warn' : 'ok', 'Nákupy v sandboxu jen testerům', rd.sandbox_mode === 'all' ? 'přepnout po schválení' : null, rd.sandbox_mode === 'all' ? 'všem' : 'testerům'));
    measured.push(trow(rd.secrets.set === rd.secrets.total ? 'ok' : 'warn', 'Tajemství funkcí nastavená', 'jen ano / ne, hodnoty se nečtou', rd.secrets.set + ' z ' + rd.secrets.total));
    measured.push(trow('off', 'Nejvyšší build za 7 dní', 'orientačně, podle hlášení instalací', rd.max_build === null ? '–' : String(rd.max_build)));
    var doneN = rd.checklist.filter(function (c) { return c.done_at; }).length;
    var countEl = h('span', 'note', doneN + ' z ' + rd.checklist.length + ' hotovo');
    head.extra = countEl;
    var manual = h('ul', 'states');
    rd.checklist.forEach(function (c) {
      var label = (CHECKLIST.filter(function (x) { return x[0] === c.key; })[0] || [c.key, c.key])[1];
      var btn = h('button', 'chk', [h('span', 'box', ''), h('span', 'name', label), h('span', 'detail ival', '')]);
      btn.type = 'button';
      function paint() {
        btn.setAttribute('aria-pressed', String(!!c.done_at));
        btn.querySelector('.box').textContent = c.done_at ? '✓' : '';
        btn.querySelector('.ival').textContent = c.done_at ? 'hotovo' : 'ručně';
        countEl.textContent = rd.checklist.filter(function (x) { return x.done_at; }).length + ' z ' + rd.checklist.length + ' hotovo';
      }
      btn.addEventListener('click', function () {
        var want = !c.done_at;
        btn.disabled = true;
        var p = ctx.demo ? Promise.resolve() : ctx.api('POST', '', { op: 'checklist', key: c.key, done: want });
        p.then(function () { c.done_at = want ? new Date().toISOString() : null; btn.disabled = false; paint(); })
          .catch(function (e) { btn.disabled = false; if (e !== null) { $('dash-error').textContent = (e && e.message) || 'Požadavek se nepodařil.'; $('dash-error').hidden = false; } });
      });
      paint();
      manual.appendChild(h('li', 'srow', btn));
    });
    return card(head, [
      h('div', 'ready', [
        h('div', null, [h('h3', null, 'Měří se samo'), h('ul', 'states', measured)]),
        h('div', null, [h('h3', null, 'Ručně: klepnutím označíte hotovo'), manual])
      ]),
      note('Měřené body se čtou ze serveru při každém načtení; ruční body si server pamatuje (jen bod seznamu a čas, nic dalšího).')
    ]);
  }

  /* ---------- Předpověď a skutečnost (část odpovědi `forecast`) ---------- */

  var MONTHS = ['Leden', 'Únor', 'Březen', 'Duben', 'Květen', 'Červen', 'Červenec', 'Srpen', 'Září', 'Říjen', 'Listopad', 'Prosinec'];
  var MONTHS_IN = ['lednu', 'únoru', 'březnu', 'dubnu', 'květnu', 'červnu', 'červenci', 'srpnu', 'září', 'říjnu', 'listopadu', 'prosinci'];
  var MONTHS_SHORT = ['led', 'úno', 'bře', 'dub', 'kvě', 'čvn', 'čvc', 'srp', 'zář', 'říj', 'lis', 'pro'];
  var SCENARIOS = [['low', 'Opatrný'], ['mid', 'Střední'], ['high', 'Optimistický']];

  function monthDate(m) { return new Date((m.to || m.from) + 'T00:00:00'); }
  function pill(cls, text) { return h('span', 'st ' + cls, text); }
  function has(v) { return num(v) !== null; }
  function households(n) {
    return n === 0 ? 'neplatila žádná domácnost' : n === 1 ? 'platila 1 domácnost' : n >= 2 && n <= 4 ? 'platily ' + int(n) + ' domácnosti' : 'platilo ' + int(n) + ' domácností';
  }
  function noDownloads(f) {
    return f.downloads_status === 'unconfigured' ? 'chybí klíč k App Store Connect' : f.downloads_status === 'unavailable' ? 'App Store teď neodpovídá' : 'Apple report za měsíc ještě nevydal';
  }
  function big(text) { return h('p', 'big', text); }
  function pageLink(href, text) { var a = h('a', null, text); a.href = href; return a; }

  /* Karta na Přehledu: jedna věta, jestli se jede podle předpovědi. */
  function verdictCard(f) {
    var head = { cls: 'sum', icon: 'chart', title: 'Jedeme podle předpovědi?' };
    if (!f) return card(head, [partFallback(f)]);
    var v = payingVerdict(f), m = closedMonth(f), body;
    head.extra = pill(v.cls, v.text);
    if (v.key === 'before') {
      var t = (f.totals || {}).mid;
      body = [big('Aplikace ještě není v App Store'),
        note('Porovnání začne po vydání.' + (t ? ' Za první rok čekáme ' + int(t.downloads) + ' stažení a na jeho konci ' + int(t.paying_end) + ' platících domácností (střední odhad).' : ''))];
    } else if (v.key === 'first') {
      var first = f.months[0];
      body = [big('První měsíc po vydání běží'), note('Porovnání se ukáže po jeho uzavření' + (first && first.to ? ' (po ' + dayText(first.to) + ')' : '') + '.')];
    } else if (v.key === 'nopay') {
      body = [big('Platící čekáme až od druhého měsíce'), h('p', 'sub', ['Zatím se hodnotí jen stažení. ', pageLink('#penize', 'Zobrazit předpověď')])];
    } else if (v.key === 'nodata') {
      body = [big('Chybí data'), h('p', 'sub', ['Počet platících za poslední uzavřený měsíc zatím nemáme. ', pageLink('#penize', 'Zobrazit předpověď')])];
    } else {
      var when = 'V ' + MONTHS_IN[monthDate(m).getMonth()] + (m.n === 12 ? ' ' + monthDate(m).getFullYear() : ''), actual = Math.round(m.actual.paying), expected = Math.round(m.mid.paying);
      var yes = v.key === 'low' ? 'Skoro.' : v.key === 'below' ? 'Ne.' : 'Ano.';
      var more = [];
      if (v.key === 'below') {
        more.push('Je to méně než nejopatrnější odhad (' + int(Math.round(m.low.paying)) + '). ');
        if (has(m.actual.downloads) && m.actual.downloads < m.low.downloads) more.push('Lidé aplikaci málo stahují: ' + int(m.actual.downloads) + ' proti ' + int(Math.round(m.mid.downloads)) + '. ');
      } else {
        more.push('Stažení ' + (has(m.actual.downloads) ? int(m.actual.downloads) : 'zatím nemáme') + ' (čekali jsme ' + int(Math.round(m.mid.downloads)) + '), měsíční výnos ' +
          (has(m.actual.mrr) ? kc(m.actual.mrr) : 'zatím nemáme') + ' (čekali jsme ' + kc(m.mid.mrr) + '). ');
      }
      body = [big(yes + ' ' + when + ' ' + households(actual) + ', čekali jsme ' + int(expected) + '.'), h('p', 'sub', more.concat([pageLink('#penize', 'Zobrazit předpověď')]))];
    }
    return card(head, body);
  }

  function bandKey() {
    return h('div', 'key', [h('span', null, [h('i', 'k-band'), 'opatrný až optimistický odhad']), h('span', null, [h('i', 'k-mid'), 'střední odhad']), h('span', null, [h('i', 'k-dot'), 'skutečnost'])]);
  }
  /* Řádek se skutečností, pásmem předpovědi a slovním stavem. */
  function metricRow(name, value, low, mid, high, fmt, digits, reason) {
    var known = has(value), none = fmt === kc || fmt === int ? Math.round(high) === 0 : false;
    var max = Math.max(high * 1.3, known ? value * 1.05 : 0) || 1, at = function (v) { return Math.min(100, Math.max(0, 100 * v / max)) + '%'; };
    var band = h('i'), line = h('u'), dot = h('em');
    band.style.left = at(low); band.style.width = 'calc(' + at(high) + ' - ' + at(low) + ')';
    line.style.left = at(mid);
    if (known) dot.style.left = at(value);
    var bar = h('div', 'bar', [band, line, known ? dot : null]);
    bar.setAttribute('aria-hidden', 'true');
    var v = none ? { cls: 'off', text: 'Čekáme až od druhého měsíce' } : known ? rate(value, low, mid, high, digits) : { cls: 'off', text: 'Chybí data' };
    return h('div', 'metric', [
      h('div', null, [h('p', 'sub', name), h('p', known ? 'big' : 'big none', known ? fmt(value) : 'zatím nemáme'), !known && reason ? h('p', 'sub', reason) : null]),
      bar,
      h('div', 'm-r', [pill(v.cls, v.text.toLowerCase()), h('p', 'sub', 'čekáme ' + fmt(mid))])
    ]);
  }
  function percent1(v) { return num(v) === null ? '–' : nf1.format(v) + ' %'; }

  function forecastCard(f) {
    var title = { cls: 'sum', icon: 'chart', title: 'Předpověď a skutečnost' };
    if (!f) return card(title, [partFallback(f)]);
    var v = payingVerdict(f), m = closedMonth(f);
    title.extra = pill(v.cls, v.text);
    if (v.key === 'before') {
      return card(title, [big('Porovnání začne po vydání v App Store'), note('Měsíc 1 běží od dne vydání do konce prvního celého kalendářního měsíce, aby se neztratila stažení z prvních dní. Datum vydání se zadá jednou na serveru.')]);
    }
    if (!m) return card(title, [big(v.text), note('Hodnotí se jen uzavřené měsíce.')]);
    var d = monthDate(m), a = m.actual, c = f.conversion;
    title.title = MONTHS[d.getMonth()] + ' ' + d.getFullYear() + ', poslední uzavřený měsíc';
    var rows = [
      metricRow('Stažení', a.downloads, m.low.downloads, m.mid.downloads, m.high.downloads, int, 0, noDownloads(f)),
      metricRow('Platící na konci měsíce', a.paying, m.low.paying, m.mid.paying, m.high.paying, int, 0, 'chybí denní snímek za konec měsíce'),
      metricRow('Měsíční výnos', a.mrr, m.low.mrr, m.mid.mrr, m.high.mrr, kc, 0, 'chybí denní snímek za konec měsíce')
    ];
    if (c) rows.push(metricRow('Zaplatí ze stažení', c.actual, c.low, c.mid, c.high, percent1, 1, has(a.downloads) ? 'zatím není dost dat' : noDownloads(f)));
    return card(title, [h('div', 'metrics', rows), bandKey(), note('O celkovém stavu rozhodují platící domácnosti.')]);
  }

  /* Platící domácnosti po měsících: pásmo, střední odhad a skutečnost uzavřených měsíců. */
  function forecastChart(f) {
    var ms = f.months, actual = ms.filter(function (m) { return m.state === 'closed' && has(m.actual.paying); });
    var top = niceMax(Math.max.apply(null, ms.map(function (m) { return m.high.paying; }).concat(actual.map(function (m) { return m.actual.paying; }))));
    var X = function (i) { return i / 11; }, Y = function (v) { return 1 - v / top; };
    var at = function (i, v) { return (X(i) * 1000).toFixed(1) + ' ' + (Y(v) * 200).toFixed(1); };
    var path = function (list) { return list.map(function (p, i) { return (i ? 'L' : 'M') + p; }).join(' '); };
    var band = path(ms.map(function (m, i) { return at(i, m.high.paying); }).concat(ms.map(function (m, i) { return at(i, m.low.paying); }).reverse())) + ' Z';
    var svg = sv('svg', { 'class': 'plot-svg', viewBox: '0 0 1000 200', preserveAspectRatio: 'none', 'aria-hidden': 'true' }, [
      sv('path', { d: band, 'class': 'fc-band', 'vector-effect': 'non-scaling-stroke' }),
      sv('path', { d: path(ms.map(function (m, i) { return at(i, m.mid.paying); })), 'class': 'fc-mid', 'vector-effect': 'non-scaling-stroke' }),
      sv('path', { d: path(actual.map(function (m) { return at(m.n - 1, m.actual.paying); })), 'class': 'fc-act', 'vector-effect': 'non-scaling-stroke' })
    ]);
    var plot = h('div', 'plot fc-plot');
    plot.setAttribute('role', 'img');
    plot.setAttribute('aria-label', 'Platící domácnosti po měsících: pásmo předpovědi a skutečnost. Čísla jsou v tabulce Čísla po měsících.');
    plot.appendChild(svg);
    [0, 0.5, 1].forEach(function (g) { var line = h('i', 'grid'); line.style.top = (g * 100) + '%'; plot.appendChild(line); });
    actual.forEach(function (m) {
      var dot = h('i', 'fc-dot');
      dot.style.left = (X(m.n - 1) * 100) + '%';
      dot.style.top = (Y(m.actual.paying) * 100) + '%';
      plot.appendChild(dot);
    });
    var yax = h('div', 'yax', [top, top / 2, 0].map(function (v) { return h('span', null, int(v)); }));
    var xax = h('div', 'fc-x', ms.map(function (m, i) {
      var label = h('span', (m.n % 2 && m.n < 11) || m.n === 12 ? null : 'liche', m.n + '.');   // liche = na úzkém displeji skryté
      label.style.left = (X(i) * 100) + '%';
      return label;
    }));
    return card({ cls: 'sum', icon: 'chart', title: 'Platící domácnosti, první rok' }, [
      h('div', 'chart', [h('div', 'plot-row', [yax, plot]), xax]),
      bandKey(),
      note('Vodorovně měsíce po vydání. Plná čára je skutečnost, čárkovaná střední odhad.')
    ]);
  }

  function monthName(m) {
    var label = m.to || m.from ? MONTHS_SHORT[monthDate(m).getMonth()] + ' ' + monthDate(m).getFullYear() : m.n + '.';
    return label + (m.state === 'running' ? ' · běží' : '');
  }
  function monthsBody(f) {
    var cols = [['Stažení', 'downloads', int], ['Platící', 'paying', int], ['Výnos', 'mrr', kc]];
    var actual = function (m, c) { return m.state !== 'future' && has(m.actual[c[1]]) ? c[2](m.actual[c[1]]) : null; };
    var rows = f.months.map(function (m) {
      var cells = [monthName(m)];
      cols.forEach(function (c) { cells.push(c[2](m.mid[c[1]]), actual(m, c) || '–'); });
      return cells;
    });
    var tbl = table(['Měsíc', 'Stažení: čekáme', 'skutečnost', 'Platící: čekáme', 'skutečnost', 'Výnos: čekáme', 'skutečnost'], rows);
    tbl.classList.add('wide');   // obal tabulky: na úzkém displeji ho nahradí seznam
    tbl.querySelectorAll('tbody tr').forEach(function (tr, i) { if (f.months[i].state === 'running') tr.className = 'now'; });
    var list = h('ul', 'states narrow', f.months.map(function (m) {
      return h('li', 'mrow', [h('p', null, m.to || m.from ? monthName(m) : m.n + '. měsíc')].concat(cols.map(function (c) {
        var a = actual(m, c);
        return h('p', 'sub', c[0] + ' ' + (a ? a + ' z ' : 'čekáme ') + c[2](m.mid[c[1]]));
      })));
    }));
    return [tbl, list, note('„Čekáme“ je střední odhad. Skutečnost běžícího měsíce je průběžná.')];
  }

  function sourceBody(f) {
    var t = f.totals || {};
    var rows = SCENARIOS.filter(function (x) { return t[x[0]]; }).map(function (x) {
      return [x[1], int(t[x[0]].downloads), int(t[x[0]].paying_end), kc(t[x[0]].net_czk)];
    });
    return [
      note('Česko, jen iPhone. Zmrazeno ' + dayText(f.frozen) + ' ' + String(f.frozen).slice(0, 4) + '.'),
      rows.length ? table(['Odhad', 'Stažení za rok', 'Platící na konci', 'Čistý příjem za rok'], rows) : null,
      note('Čistý příjem je po provizi a DPH a se skutečností se neporovnává: server zná jen výnos před provizí a DPH. Měsíční výnos v předpovědi je proto dopočítaný ze stejných počtů: měsíční předplatné × 69 Kč + roční × 499 Kč / 12.')
    ];
  }

  /* ---------- Služby ---------- */

  var SERVICE_NAMES = {
    auth: 'Přihlášení', revenuecat_webhook: 'Příjem plateb', card_share: 'Sdílení zdravotní karty', storage_purge: 'Úklid smazaných souborů',
    video_cleanup: 'Úklid sdílených videí', apple_revoke: 'Odpojení přihlášení přes Apple', web: 'Web'
  };
  function serviceByKey(data) {
    var by = {};
    (Array.isArray(data.services) ? data.services : []).forEach(function (s) { by[s.key] = s; });
    return by;
  }
  /* Řádky služeb: level ok | warn | bad | off. Neznámý nebo nenačtený stav je off a nepočítá se jako fungující. */
  function serviceRows(data, ms) {
    var s = data.stats || {}, st = s.state, cap = s.capacity, ext = data.external || {}, by = serviceByKey(data), rows = [];
    var why = data.services === undefined ? 'čeká na nasazení serveru' : data.services === null ? 'nepodařilo se načíst' : 'neznámý stav';
    function row(level, name, detail) { rows.push({ level: level, name: name, detail: detail }); }
    function probe(key) {
      var x = by[key], state = x ? x.state : null;
      if (state === 'ok') return { level: 'ok', detail: 'odpovídá' };
      if (state === 'missing') return { level: 'bad', detail: 'není nasazené' };
      if (state === 'down') return { level: 'bad', detail: 'neodpovídá' };
      return { level: 'off', detail: why };
    }
    function plain(key) { var p = probe(key); row(p.level, SERVICE_NAMES[key], p.detail); }

    if (st) row('ok', 'Databáze a server', ms === null ? 'odpovídá' : 'odpovídá za ' + int(ms) + ' ms');
    else row('off', 'Databáze a server', 'neznámý stav');
    plain('auth');
    var db = cap && cap.database, sto = cap && cap.storage;
    if (db && sto && has(db.percent) && has(sto.percent)) row(db.warn || sto.warn ? 'warn' : 'ok', 'Databáze a soubory: místo', 'zaplněno ' + nf.format(Math.round(db.percent)) + ' % databáze, ' + nf.format(Math.round(sto.percent)) + ' % úložiště');
    else row('off', 'Databáze a soubory: místo', 'neznámý stav');

    var cron = st && st.cron;
    if (!cron) row('off', 'Noční úlohy', 'neznámý stav');
    else {
      var server = new Date(st.server_time), bad = cron.filter(function (j) { return j.status && j.status !== 'succeeded'; });
      var idle = cron.filter(function (j) { return !j.status || (!isNaN(server) && server - new Date(j.last_run) > 36 * HOURS); });
      if (bad.length) row('bad', 'Noční úlohy', 'selhalo: ' + bad.map(function (j) { return j.job; }).join(', '));
      else if (!cron.length) row('warn', 'Noční úlohy', 'žádný záznam o běhu');
      else if (idle.length) row('warn', 'Noční úlohy', 'neběžely včas: ' + idle.map(function (j) { return j.job; }).join(', '));
      else row('ok', 'Noční úlohy', 'všechny poslední běhy v pořádku');
    }

    var pay = probe('revenuecat_webhook'), py = data.payments;
    if (pay.level === 'ok' && py) {
      var last = py.last_event_at || py.last_update_at;
      if (!last) pay.detail = 'odpovídá, ostrá platba ještě nepřišla';
      else {
        pay.detail = 'poslední zpráva ' + ageText(last);
        if (Date.now() - new Date(last).getTime() > 7 * DAY && py.paying > 0) pay.level = 'warn';
      }
    }
    row(pay.level, SERVICE_NAMES.revenuecat_webhook, pay.detail);

    plain('card_share');
    var purge = probe('storage_purge'), queue = st ? num(st.storage_purge_queue) : null;
    if (purge.level === 'ok' && queue !== null) { purge.detail += queue ? ', čeká souborů: ' + int(queue) : ', nic nečeká'; if (queue > 100) purge.level = 'warn'; }
    row(purge.level, SERVICE_NAMES.storage_purge, purge.detail);
    plain('video_cleanup');
    var apple = probe('apple_revoke'), noKey = data.readiness && data.readiness.apple_revoke === false;
    if (noKey) { if (apple.level === 'ok') apple.level = 'warn'; apple.detail += ' · chybí klíč z Apple Developer'; }
    if (by.apple_revoke && by.apple_revoke.state === 'missing') apple.detail = 'není nasazené · nutné před vydáním' + (noKey ? ' · chybí klíč z Apple Developer' : '');
    row(apple.level, SERVICE_NAMES.apple_revoke, apple.detail);
    plain('web');

    [['apple', 'Čísla z App Store'], ['revenuecat', 'Čísla o předplatných (RevenueCat)'], ['supabase', 'Měření serveru (Supabase)']].forEach(function (d) {
      var x = ext[d[0]];
      if (x && x.status === 'ok') row('ok', d[1], d[0] === 'apple' && has(x.downloads) ? 'stažení za 7 dní: ' + int(x.downloads) : 'odpovídá');
      else if (x && x.status === 'unconfigured') row('off', d[1], 'nenastaveno · chybí klíč' + (d[0] === 'apple' ? ', bez něj nepůjde porovnat stažení' : ''));
      else if (x && x.status === 'unavailable') row('bad', d[1], 'nedostupné');
      else row('off', d[1], data.external === undefined ? 'čeká na nasazení serveru' : data.external === null ? 'nepodařilo se načíst' : 'neznámý stav');
    });
    var rank = { bad: 0, off: 1, warn: 2, ok: 3 };
    return rows.sort(function (a, b) { return rank[a.level] - rank[b.level]; });
  }
  function byLevel(rows, level) { return rows.filter(function (r) { return r.level === level; }); }
  function servicesPill(rows) {
    var bad = byLevel(rows, 'bad').length, off = byLevel(rows, 'off').length, warn = byLevel(rows, 'warn').length;
    if (bad) return pill('bad', bad + ' ' + plural(bad, 'nefunguje', 'nefungují', 'nefunguje'));
    if (off) return pill('off', off + ' bez údaje');
    if (warn) return pill('w', warn + ' k hlídání');
    return pill('ok', 'Všechny fungují');
  }
  function dotRow(level, name, detail, extra) {
    var words = { ok: 'v pořádku', warn: 'pozor', bad: 'chyba', off: 'bez údaje' };
    var i = h('i', 'sdot ' + (level === 'off' ? '' : level));
    return h('li', 'row', [i, h('div', null, [h('p', null, [h('span', 'sr-only', words[level] + ': '), name]), detail]), extra || null]);
  }
  function servicesCard(data, ms) {
    var rows = serviceRows(data, ms);
    return card({ cls: 'sum', icon: 'pulse', title: 'Služby', extra: servicesPill(rows) }, [
      h('ul', 'states', rows.map(function (r) { return dotRow(r.level, r.name, h('p', 'sub', r.detail)); })),
      data.services ? null : partFallback(data.services),
      data.external ? null : partFallback(data.external),
      note('Tečka říká, že služba odpovídá, ne že proběhl celý postup. Neměříme: doručení e-mailů, oznámení v iPhonu a statistiky TelemetryDeck. Ty ověříte jen v jejich vlastní správě.')
    ]);
  }
  function servicesSummaryCard(data, ms) {
    var rows = serviceRows(data, ms);
    var names = function (level) { return byLevel(rows, level).map(function (r) { return r.name; }).join(', '); };
    var working = byLevel(rows, 'ok').length + byLevel(rows, 'warn').length;
    var text = (working === rows.length ? 'Funguje všech ' + rows.length + '. ' : 'Funguje ' + working + ' z ' + rows.length + '. ') +
      (names('bad') ? 'Nefunguje: ' + names('bad') + '. ' : '') + (names('off') ? 'Bez údaje: ' + names('off') + '. ' : '') + (names('warn') ? 'K hlídání: ' + names('warn') + '. ' : '');
    return card({ cls: 'sum', icon: 'pulse', title: 'Fungují služby?', extra: servicesPill(rows) }, [h('p', 'sub', [text, pageLink('#provoz', 'Zobrazit všechny')])]);
  }

  /* ---------- Dlaždice a předplatná ---------- */

  function tile(label, value, lines) {
    return h('li', 'kt', [h('span', 'tl', label), h('b', null, value)].concat(lines.filter(Boolean).map(function (l) { return h('span', 'tc', l); })));
  }
  function weekText(series, field, fmt) {
    var d = change(pts(series, field), 7);
    return d === null ? null : signed(d, fmt) + ' za 7 dní';
  }
  function overviewTiles(data) {
    var s = data.stats || {}, series = data.series || [], u = s.users || {}, r = s.revenue || {}, sn = data.since, subs = sn && sn.subs;
    var before = data.forecast && data.forecast.phase === 'before';
    var since = subs ? ' od ' + dayShort(subs.base_day) : '';
    return h('ul', 'tiles', [
      tile('Uživatelé', int(u.total), [[before ? 'testeři' : null, weekText(series, 'users', int)].filter(Boolean).join(', '), sn ? '+' + int(sn.new_users_24h) + ' za 24 h (průměr ' + nf1.format(sn.new_users_avg7) + ')' : null]),
      tile('Aktivní za 7 dní', int(u.active_7d), [pctText(u.active_7d, u.total) + ' ze všech', sn ? 'dnes ' + int(sn.active_today) : null]),
      tile('Platící domácnosti', int(r.paying), [before ? 'před vydáním' : weekText(series, 'paying', int), subs ? signed(subs.paying_delta) + since : null]),
      tile('Měsíční výnos', kc(r.mrr_czk), ['před provizí a DPH', subs ? signed(subs.mrr_delta_czk, kc) + since : null])
    ]);
  }
  function userTiles(data) {
    var s = data.stats || {}, u = s.users || {}, hh = s.households || {}, p = s.pets || {};
    return h('ul', 'tiles', [
      tile('Uživatelé celkem', int(u.total), [weekText(data.series || [], 'users', int)]),
      tile('Aktivní za 7 dní', int(u.active_7d), [pctText(u.active_7d, u.total) + ' ze všech']),
      tile('Domácnosti', int(hh.total), [num(hh.avg_members) === null ? null : nf1.format(hh.avg_members) + ' člověka na domácnost']),
      tile('Mazlíčci', int(p.total), ['psi ' + int(p.dogs) + ' · kočky ' + int(p.cats)])
    ]);
  }
  function subscriptionsCard(data) {
    var s = data.stats || {}, t = s.trial || {}, r = s.revenue || {}, py = data.payments;
    var sum = function (period) { return (r.by_product || []).filter(function (p) { return p.period === period; }).reduce(function (a, p) { return a + (p.active || 0); }, 0); };
    function row(level, name, detail, value) { return dotRow(level, name, detail ? h('p', 'sub', detail) : null, h('b', null, int(value))); }
    var rows = [
      row(num(r.paying) === null ? 'off' : 'ok', 'Platí', r.by_product ? 'měsíčně ' + int(sum('monthly')) + ' · ročně ' + int(sum('yearly')) : null, r.paying),
      row('off', 'Ve zkušební době', int(t.trial_days || 30) + ' dní zdarma', t.in_trial),
      row('off', 'Zkouška končí do 3 dní', null, t.ending_3d)
    ];
    if (py) rows.push(
      row(py.billing_retry ? 'warn' : 'ok', 'Platba neprošla', 'App Store ji zkouší strhnout znovu', py.billing_retry),
      row(py.ending_7d ? 'warn' : 'ok', 'Končí do 7 dní a neobnoví se', null, py.ending_7d),
      row(py.refunded_30d + py.revoked_30d ? 'warn' : 'ok', 'Vrácené peníze za 30 dní', 'vráceno ' + int(py.refunded_30d) + ' · odvoláno ' + int(py.revoked_30d), py.refunded_30d + py.revoked_30d));
    return card({ cls: 'sum', icon: 'money', title: 'Předplatná teď' }, [h('ul', 'states', rows), py ? null : partFallback(py)]);
  }

  /* ---------- Stránky, nabídka, odznaky ---------- */

  var PAGES = [['prehled', 'Přehled'], ['uzivatele', 'Uživatelé'], ['penize', 'Peníze'], ['provoz', 'Provoz']];
  var PAGE_TITLE = {};
  PAGES.forEach(function (p) { PAGE_TITLE[p[0]] = p[1]; });
  var NO_HASH = { hlavni: true };   // odkaz „Přeskočit na obsah“ stránku nemění
  var currentPage = 'prehled', pendingSection = null, pages = null, needFocus = true, visitSent = false;

  /* Adresa → stránka. Stará adresa se přepíše na novou a zapamatuje se sekce, kterou je potřeba rozbalit (i když data ještě nedorazila). */
  function readHash() {
    var name = location.hash.replace(/^#/, ''), r = route(name) || route('prehled');
    currentPage = r.page;
    if (r.section) pendingSection = r.section;
    if (name && name !== r.page) history.replaceState(null, '', '#' + r.page);
  }

  /* Odznak = otevřené položky (jen bad a watch) a tečky z existujících dat podle stránky, u Přehledu všechny; červený = aspoň jedna bad. */
  function badgeFor(page) {
    var n = 0, bad = false;
    function hit(level) { n++; if (level === 'bad') bad = true; }
    var att = lastData && lastData.attention;
    if (att && Array.isArray(att.items)) {
      att.items.forEach(function (it) {
        var r = route(it.page);
        if (it.state !== 'open' || (it.severity !== 'bad' && it.severity !== 'watch')) return;
        if (page === 'prehled' || (r && r.page === page)) hit(it.severity);
      });
    }
    if (page === 'prehled' || page === 'provoz') brokenServices().forEach(function () { hit('bad'); });
    if (page !== 'prehled') DOTS.forEach(function (k) { if (DOT_PAGE[k] === page && dotLevels[k]) hit(dotLevels[k]); });
    return { n: n, bad: bad };
  }
  function refreshBadges() {
    PAGES.forEach(function (p) {
      var el = $('nb-' + p[0]), txt = $('nb-' + p[0] + '-t');
      if (!el || !txt) return;
      var b = lastData ? badgeFor(p[0]) : { n: 0, bad: false };
      el.hidden = !b.n;
      el.className = 'nb ' + (b.bad ? 'bad' : 'watch');
      el.textContent = b.n ? String(b.n) : '';
      txt.textContent = b.n ? ' (' + b.n + ' ' + plural(b.n, 'otevřená položka', 'otevřené položky', 'otevřených položek') + (b.bad ? ', něco je špatně' : ', k hlídání') + ')' : '';
    });
  }

  /* Rozbalovací sekce; obsah jsou dnešní karty beze změny. */
  function fold(id, title, sub, body, badge) {
    var d = h('details', 'fold', [h('summary', null, [title + ' ', h('span', 'sub', sub || ''), badge || null]), h('div', 'in', body)]);
    d.id = id;
    return d;
  }
  /* Po přepnutí na starou adresu: rozbalit sekci, odrolovat k ní a dát na ni fokus. */
  function openPending() {
    if (!pendingSection || !pages) return false;
    var el = $(pendingSection);
    pendingSection = null;
    if (!el) return false;
    var target = el.tagName === 'DETAILS' ? el.querySelector('summary') : el.querySelector('h2');
    if (el.tagName === 'DETAILS') el.open = true;
    else target.tabIndex = -1;
    el.scrollIntoView();
    target.focus({ preventScroll: true });
    return true;
  }

  function showPage(focus) {
    $('page-title').textContent = PAGE_TITLE[currentPage];
    document.title = PAGE_TITLE[currentPage] + ' · Správce · Moji chlupáči';
    [].forEach.call(document.querySelectorAll('.sb-nav a'), function (a) {
      if (a.dataset.page === currentPage) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    var box = $('panels');
    box.textContent = '';
    ((pages && pages[currentPage]) || []).forEach(function (el) { box.appendChild(el); });
    if (!pages) { var ld = h('p', 'loading', 'Načítám…'); ld.setAttribute('role', 'status'); box.appendChild(ld); }
    if (!openPending() && focus) { window.scrollTo(0, 0); $('page-title').focus({ preventScroll: true }); }
    maybeVisit();
  }
  window.addEventListener('hashchange', function () {
    if (NO_HASH[location.hash.replace(/^#/, '')]) return;
    readHash();
    showPage(!$('dash').hidden);
  });
  readHash();

  /* Část odpovědi, která chybí úplně (stará funkce na serveru), a část, která je null (chyba nebo časový limit), se hlásí jinou větou. */
  function reload() { if (demo) render(demoData(), null); else load(); }
  function partFallback(v) {
    if (v === undefined) return h('p', 'sub', 'Tato část čeká na nasazení serveru.');
    var b = h('button', 'btn-dark sm', h('span', null, 'Zkusit znovu'));
    b.type = 'button';
    b.addEventListener('click', function () { b.disabled = true; reload(); });
    return h('div', 'part-err', [h('p', 'sub', 'Tuto část se teď nepodařilo načíst. Zkuste to znovu.'), b]);
  }

  /* ---------- Co vyřešit (část odpovědi `attention`) ---------- */

  var SEVERITY = { bad: ['bad', 'Špatné, řešit dnes', 0], watch: ['warn', 'Hlídat tento týden', 1], improve: ['off', 'Dá se zlepšit', 2] };
  var attFilter = 'all', attRoot = null;

  /* Služby, které nejsou nasazené nebo neodpovídají: řádky bez tlačítek, zmizí samy. */
  function brokenServices() {
    var list = lastData && Array.isArray(lastData.services) ? lastData.services : [];
    return list.filter(function (s) { return (s.state === 'missing' || s.state === 'down') && SERVICE_NAMES[s.key]; });
  }
  function serviceItem(s) {
    var apple = s.key === 'apple_revoke';
    var title = apple ? 'Smazání účtu neodpojí přihlášení přes Apple' : SERVICE_NAMES[s.key] + ': nefunguje';
    var detail = (s.state === 'missing' ? 'Funkce na serveru není nasazená' + (apple ? ', Apple ji chce před vydáním.' : '.') : 'Služba neodpovídá.') + ' Zmizí samo, až bude fungovat.';
    var li = dotRow('bad', title, h('p', 'sub', detail), pageLink('#provoz', 'Služby'));
    li.className = 'row it';
    return li;
  }

  function itemAction(it, action, btns) {
    btns.forEach(function (b) { b.disabled = true; });
    var p = demo ? Promise.resolve({ ok: true }) : api('POST', '', { op: 'item', key: it.key, fingerprint: it.fingerprint, action: action });
    p.then(function (r) {
      if (r && r.ok === false) throw new Error('Server změnu nepřijal.');
      if (action === 'snooze_day' || action === 'snooze_week') { it.state = 'snoozed'; it.until = new Date(Date.now() + (action === 'snooze_day' ? 1 : 7) * DAY).toISOString(); }
      else { it.state = action === 'resolve' ? 'resolved' : action === 'ignore' ? 'ignored' : 'open'; it.until = null; }
      drawAttention();
      refreshBadges();
    }).catch(function (e) {
      btns.forEach(function (b) { b.disabled = false; });
      if (e !== null) { $('dash-error').textContent = (e && e.message) || 'Požadavek se nepodařil.'; $('dash-error').hidden = false; }
    });
  }

  function attItem(it) {
    var sev = SEVERITY[it.severity] || SEVERITY.improve, target = route(itemTarget(it));
    var btns = [];
    function button(text, action, label) {
      var b = h('button', 'btn-soft sm', text);
      b.type = 'button';
      b.setAttribute('aria-label', label + ': ' + it.title);
      b.addEventListener('click', function () { itemAction(it, action, btns); });
      btns.push(b);
      return b;
    }
    var body = [
      it.detail ? h('p', 'sub', it.detail) : null,
      h('p', 'sub ev', ['Podle: ', h('b', null, target ? PAGE_TITLE[target.page] : it.page), it.evidence ? ' · ' + it.evidence : '']),
      typeof it.action === 'string' && it.action.trim() ? h('p', 'sub it-a', actionText(it.action)) : null,
      it.state !== 'open' ? h('p', 'snz', it.state === 'snoozed' ? 'odloženo do ' + (it.until ? dateTime(it.until) : '–') : it.state === 'resolved' ? 'vyřešeno' : 'nezajímá mě') : null
    ];
    var acts = h('div', 'acts');
    if (target) {
      var open = h('a', 'btn-soft sm', 'Otevřít');
      open.href = '#' + itemTarget(it);
      open.setAttribute('aria-label', 'Otevřít ' + PAGE_TITLE[target.page] + ': ' + it.title);
      acts.appendChild(open);
    }
    if (it.state === 'open') {
      var opts = h('span', 'snz-opts', [button('o den', 'snooze_day', 'Odložit o den'), button('o týden', 'snooze_week', 'Odložit o týden')]);
      opts.hidden = true;
      var tog = h('button', 'btn-soft sm', 'Odložit');
      tog.type = 'button';
      tog.setAttribute('aria-expanded', 'false');
      tog.setAttribute('aria-label', 'Odložit: ' + it.title);
      tog.addEventListener('click', function () { opts.hidden = !opts.hidden; tog.setAttribute('aria-expanded', String(!opts.hidden)); });
      acts.appendChild(tog);
      acts.appendChild(button('Vyřešeno', 'resolve', 'Označit jako vyřešené'));
      if (it.severity === 'improve') acts.appendChild(button('Nezajímá mě', 'ignore', 'Už se nezobrazovat'));
      acts.appendChild(opts);
    } else {
      acts.appendChild(button('Vrátit', 'reopen', 'Vrátit mezi otevřené'));
    }
    var li = dotRow(sev[0], it.title, body, acts);
    li.className = 'row it';
    li.querySelector('.sr-only').textContent = sev[1] + ': ';
    return li;
  }

  function changesPanel(att) {
    var v = att.visit || {}, list = Array.isArray(att.changes) ? att.changes : [];
    var right = h('span', 'note', v.first ? 'První návštěva, není s čím srovnat' : (v.last ? dateTime(v.last) : '–') + ' → teď');
    var body = list.length ? h('ul', 'log', list.map(function (c) {
      return h('li', c.bad ? 'bad' : null, [h('time', null, dateTime(c.at)), c.bad ? h('span', 'pill r', 'pozor') : null, h('span', 'ch-t', c.text)]);
    })) : h('p', 'sub', 'Nic nového.');
    return card({ icon: 'calendar', title: 'Co se změnilo od poslední návštěvy', extra: right }, [body]);
  }
  function releasePanel(att) {
    var checks = att.release && Array.isArray(att.release.checks) ? att.release.checks : [];
    var words = { ok: 'v pořádku', watch: 'pozor', bad: 'chyba' };
    var body = checks.length ? h('ul', 'rel', checks.map(function (c) {
      return h('li', null, [h('span', null, c.label), h('span', 'pill ' + (c.status === 'ok' ? 'g' : c.status === 'bad' ? 'r' : 'a'), [h('span', 'sr-only', (words[c.status] || c.status) + ': '), c.value])]);
    })) : h('p', 'sub', 'Žádné kontroly.');
    return card({ icon: 'list', title: 'Lze vydat další build?' }, [body]);
  }

  function drawAttention() {
    if (!attRoot) return;
    var att = lastData && lastData.attention, ready = !!(att && Array.isArray(att.items));
    attRoot.textContent = '';
    var items = ready ? att.items : [];
    var open = items.filter(function (i) { return i.state === 'open'; });
    var hidden = items.filter(function (i) { return i.state !== 'open'; });
    var shown = attFilter === 'hidden' ? hidden : attFilter === 'new' ? open.filter(function (i) { return i.is_new; }) : open;
    var rank = function (i) { return (SEVERITY[i.severity] || SEVERITY.improve)[2]; };
    var rows = shown.slice().sort(function (a, b) { return rank(a) - rank(b); }).map(attItem);
    if (attFilter === 'all') rows = brokenServices().map(serviceItem).concat(rows);

    var filters = null;
    if (ready) {
      filters = h('div', 'filters', [['new', 'Jen nové'], ['hidden', 'Skryté (' + hidden.length + ')']].map(function (f) {
        var b = h('button', null, f[1]);
        b.type = 'button';
        b.setAttribute('aria-pressed', String(attFilter === f[0]));
        b.addEventListener('click', function () { attFilter = attFilter === f[0] ? 'all' : f[0]; drawAttention(); });
        return b;
      }));
      filters.setAttribute('role', 'group');
      filters.setAttribute('aria-label', 'Které položky ukázat');
    }
    var body = [];
    var failed = ready && Array.isArray(att.rules_failed) ? att.rules_failed : [];
    if (failed.length) {
      var rf = h('p', 'rules-fail', 'Některá pravidla se nepodařilo vyhodnotit (' + failed.length + ').');
      rf.setAttribute('role', 'status');
      rf.title = failed.join(', ');
      body.push(rf);
    }
    if (rows.length) body.push(h('ul', 'states', rows));
    else if (ready) body.push(note(attFilter === 'hidden' ? 'Nic skrytého.' : attFilter === 'new' ? 'Nic nového.' : 'Nic nečeká.'));
    if (!ready) body.push(partFallback(att));
    attRoot.appendChild(card({ cls: 'sum', icon: 'list', title: 'Co vyřešit', extra: filters }, body));
  }

  /* ---------- Kvalita aplikace: tabulky ze zdraví aplikace ---------- */

  function healthCols(hl) {
    var cols = hl.builds.map(function (b) { return { label: 'build ' + b.build, active: b.active, kinds: b.kinds }; });
    if (hl.older && hl.older.active > 0) cols.push({ label: 'starší buildy', active: hl.older.active, kinds: hl.older.kinds });
    return cols;
  }
  function failuresByBuildCard(hl) {
    var head = { icon: 'pulse', title: 'Selhání podle buildu', note: 'nejčastější druh' };
    if (!hl || !hl.builds.length) return card(head, [empty('Zatím bez dat.', 'pulse')]);
    var rows = healthCols(hl).map(function (c) {
      var top = null;
      HEALTH_COLS.forEach(function (k) { var n = kindInstalls(c.kinds, k[0]); if (n > 0 && (!top || n > top.n)) top = { n: n, name: k[1], key: k[0] }; });
      var cell = top ? healthCell(top.n, c.active) : { text: '–', cls: '' };
      return [c.label, { text: int(c.active), cls: 'few' }, top ? top.name : 'nic', { text: cell.text, cls: cell.cls }];
    });
    return card(head, [table(['Build', 'Aktivních', 'Nejčastější druh', 'Podíl'], rows, 'htab'),
      note('Podíl aktivních instalací buildu, na kterých se nejčastější druh selhání stal; do 20 aktivních instalací jen počet.')]);
  }
  function failureKindsCard(hl) {
    var head = { icon: 'chart', title: 'Co selhává' };
    if (!hl || !hl.builds.length) return card(head, [empty('Zatím bez dat.', 'chart')]);
    head.note = 'posledních ' + hl.days + ' dní';
    var cols = healthCols(hl);
    var list = HEALTH_COLS.map(function (k) {
      var ev = 0, inst = 0;
      cols.forEach(function (c) { (c.kinds || []).forEach(function (x) { if (x.kind === k[0]) { ev += x.events || 0; inst += x.installs || 0; } }); });
      return [k[1], ev, inst];
    }).filter(function (r) { return r[1] > 0 || r[2] > 0; }).sort(function (a, b) { return b[1] - a[1]; });
    if (!list.length) return card(head, [empty('Za posledních ' + hl.days + ' dní se nic nehlásilo.', 'chart')]);
    return card(head, [hbars(list.map(function (r) { return [r[0], r[1], int(r[1]) + ' · ' + int(r[2]) + ' zař.']; }), list[0][1]),
      note('Počet hlášených selhání a zařízení, na kterých nastala, součet přes buildy. Vývoj po dnech server zatím nevrací.')]);
  }

  /* ---------- Nouzová brzda (jen čtení; nastavuje se příkazem, ne tlačítkem) ---------- */

  function code(text) { return h('pre', 'code', h('code', null, text)); }

  function brakeStatusCard(st) {
    var head = { id: 'sec-brzda', icon: 'shield', title: 'Co je nastaveno teď' };
    if (st === undefined || st === null || typeof st !== 'object') return card(head, [partFallback(st)]);
    var min = num(st.min_build), block = num(st.block_build), msg = typeof st.message === 'string' && st.message ? st.message : null, maint = st.maintenance === true;
    var rows = [];
    if (min !== null) rows.push(trow('warn', 'Měkký stupeň: build nižší než ' + min, 'Aplikace funguje dál, ale nic se neukládá na server a ukazuje se pruh „Aktualizujte aplikaci“.', 'build < ' + min));
    if (block !== null) rows.push(trow('bad', 'Tvrdý stupeň: build nižší než ' + block, 'Aplikace ukáže jen obrazovku „Aktualizujte aplikaci“; naplánované připomínky dál chodí.', 'build < ' + block));
    if (msg) rows.push(trow('warn', 'Servisní zpráva', '„' + msg + '“ (jantarový pruh v aplikaci)', 'zapnuta'));
    if (maint) rows.push(trow('warn', 'Údržba', 'Ukládání na server stojí (nejdéle 3 dny od poslední odpovědi serveru); aplikace ukazuje pruh „Probíhá údržba“.', 'zapnuta'));
    if (!rows.length) return card(head, [h('span', 'verdict ok', 'Vše běží bez omezení'), note('Není nastavený žádný stupeň, žádná servisní zpráva ani údržba.')]);
    return card(head, [h('span', 'verdict warn', 'Brzda je nastavená'), h('ul', 'states', rows)]);
  }
  function brakeBuildsCard(st, hl) {
    var head = { icon: 'phone', title: 'Koho by nastavení zasáhlo' };
    if (!hl || !hl.builds.length) return card(head, [empty('Zatím bez dat o buildech: přibude s buildem 41.', 'phone')]);
    var min = st ? num(st.min_build) : null, block = st ? num(st.block_build) : null;
    var minListed = Math.min.apply(null, hl.builds.map(function (b) { return Number(b.build); }).filter(isFinite).concat([Infinity]));
    var total = 0, hit = 0;
    function level(b) { return block !== null && b < block ? 'tvrdý stupeň' : min !== null && b < min ? 'měkký stupeň' : 'bez omezení'; }
    var rows = hl.builds.map(function (b) {
      var n = Number(b.build), lv = isFinite(n) ? level(n) : 'neznámý build';
      total += b.active;
      if (lv === 'tvrdý stupeň' || lv === 'měkký stupeň') hit += b.active;
      return ['build ' + b.build, { text: int(b.active), cls: 'few' }, { text: lv, cls: lv === 'bez omezení' ? 'few' : lv === 'tvrdý stupeň' ? 'bad' : 'warn' }];
    });
    if (hl.older && hl.older.active > 0) {
      total += hl.older.active;
      var lvO = block !== null && block > minListed ? 'tvrdý stupeň' : min !== null && min > minListed ? 'měkký stupeň' : 'bez omezení';
      if (lvO !== 'bez omezení') hit += hl.older.active;
      rows.push(['starší buildy (odhad)', { text: int(hl.older.active), cls: 'few' }, { text: lvO + ' (odhad)', cls: 'few' }]);
    }
    var set = min !== null || block !== null;
    return card(head, [
      table(['Build', 'Aktivních', 'Stav'], rows, 'htab'),
      note(set
        ? 'Podle hlášení za posledních ' + hl.days + ' dní by nastavení zasáhlo asi ' + int(hit) + ' z ' + int(total) + ' aktivních instalací. Skupina „starší“ je jen odhad (nevíme přesná čísla jejich buildů); přesné počty za 30 dní vrátí server hned po nastavení.'
        : 'Tolik aktivních instalací je teď na kterém buildu (posledních ' + hl.days + ' dní, celkem ' + int(total) + '). Stupně nejsou nastavené, takže se nic nezasahuje; skupina „starší“ je jen odhad.')
    ]);
  }
  function brakeHowtoCard() {
    var steps = h('ol', 'how-steps', [
      h('li', null, [h('b', null, 'Nejdřív ověřte, že je nová verze v App Storu schválená a dostupná. '), 'Brzdu nezvedejte dřív: lidé by dostali výzvu k aktualizaci, kterou nemají kam stáhnout. Brzda funguje až v buildu 41 (starší buildy ji neumí), proto je použitelné jen ', h('b', null, 'min_build 42 a víc'), ' (zasáhne i build 41).']),
      h('li', null, ['Na svém počítači otevřete terminál a načtěte klíče (ze složky mimo repozitář):', code('cd app && set -a && . ~/.config/chlupaci/supabase.env && set +a')]),
      h('li', null, ['Vyberte jednu variantu. Každé volání ', h('b', null, 'nahradí všechny čtyři hodnoty'), ' (null = nenastaveno). Poslední číslo je dvojí zadání: musí se rovnat min_build, číslo tedy napište dvakrát.',
        h('p', 'cmd-l', 'Měkký stupeň (build 41 a nižší) se zprávou:'), code('supabase db query --linked "select public.admin_app_status_set(42, null, \'Doporučujeme aktualizovat aplikaci.\', false, 42)"'),
        h('p', 'cmd-l', 'Tvrdý stupeň (build 41 a nižší blokovat):'), code('supabase db query --linked "select public.admin_app_status_set(42, 42, null, false, 42)"'),
        h('p', 'cmd-l', 'Jen servisní zpráva, bez omezení:'), code('supabase db query --linked "select public.admin_app_status_set(null, null, \'Ve čtvrtek 8:00 až 9:00 se bude vylepšovat server.\', false, null)"'),
        h('p', 'cmd-l', 'Údržba (ukládání na server stojí):'), code('supabase db query --linked "select public.admin_app_status_set(null, null, \'Probíhá krátká údržba.\', true, null)"')]),
      h('li', null, ['Funkce vrátí počty zasažených: ', h('b', null, 'active_total'), ' (instalace aktivní za 30 dní), ', h('b', null, 'affected_min'), ' (pod min_build) a ', h('b', null, 'affected_block'), ' (pod block_build). Hned zkontrolujte, koho nastavení zasáhlo.']),
      h('li', null, ['Ověřte, co server teď říká:', code('supabase db query --linked "select public.app_status()"')]),
      h('li', null, [h('b', null, 'VRÁTIT VŠE'), ' (žádný stupeň, žádná zpráva, žádná údržba):', code('supabase db query --linked "select public.admin_app_status_set(null, null, null, false, null)"'), 'Zpráva a údržba zmizí z telefonů nejpozději za 6 hodin (do dalšího dotazu aplikace).'])
    ]);
    return card({ icon: 'list', title: 'Jak brzdu zapnout, krok za krokem', note: 'jen postup, tady se nic nenastavuje' }, [
      steps,
      h('h3', null, 'Pojistky'),
      h('ul', 'bul', [
        h('li', null, 'block_build potřebuje min_build a nesmí být větší než on.'),
        h('li', null, 'Číslo buildu (dvojí zadání) musí souhlasit, jinak funkce odmítne.'),
        h('li', null, 'Číslo buildu nesmí být větší než nejvyšší build, který se za 30 dní někdy ohlásil. Do prvních hlášení buildu 41 jde brzdu nastavit jen s šestým parametrem p_force => true, například select public.admin_app_status_set(42, null, null, false, 42, true).'),
        h('li', null, 'Nastavení, které by zasáhlo všechny aktivní instalace, také vyžaduje p_force.'),
        h('li', null, 'Počty a strop jdou anonymně zaplevelit (hlášení instalací volá kdokoli s veřejným klíčem), proto jsou jen pomoc; hlavní pojistkou je dvojí zadání.'),
        h('li', null, 'Tabulku server_config nikdy neměňte přímo, obejde pojistky.')
      ]),
      h('h3', null, 'Kdy co'),
      h('ul', 'bul', [
        h('li', null, 'Servisní zpráva: informace bez omezení (výpadek, novinka).'),
        h('li', null, 'Údržba: server se mění a starší i nové buildy by si mohly ublížit; krátce, vrátit hned po skončení.'),
        h('li', null, 'Měkký stupeň (min_build): vadný build nebo změna serveru, kterou starší build neumí, ale data neničí.'),
        h('li', null, 'Tvrdý stupeň (block_build): starší build by mohl poškodit data nebo bezpečnost; jen na krátko.')
      ])
    ]);
  }

  /* ---------- Vykreslení ---------- */

  var lastData = null, lastMs = null;

  /* Volání serveru po načtení stránky: GET se zúženým dotazem nebo POST s malým tělem (dva zápisy přehledu). 401 a 403 odhlásí, jiná chyba se ukáže nad panely. */
  function api(method, query, body) {
    return fresh().then(function () {
      var opt = { method: method, headers: { Authorization: 'Bearer ' + session.access }, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' };
      if (body) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
      return fetch(API + (query ? '?' + query : ''), opt);
    }).then(function (res) {
      if (res.status === 401) { logout('Přihlášení vypršelo. Přihlaste se znovu.'); throw null; }
      if (res.status === 403) { logout('Přístup zamítnut.'); throw null; }
      if (res.status === 429) throw new Error('Příliš mnoho pokusů. Zkuste to za minutu.');
      if (!res.ok) throw new Error('Server odpověděl chybou ' + res.status + '.');
      return res.json();
    });
  }
  var ctx = { demo: demo, api: api };

  /* Zkontrolovat teď: živý výpočet správnosti dat, jen tato část se nahradí. */
  function checkNow(btn) {
    if (!lastData) return;
    btn.disabled = true;
    var p = demo ? Promise.resolve({ integrity: Object.assign({}, lastData.integrity, { source: 'live', taken_at: new Date().toISOString() }) }) : api('GET', 'integrity=live');
    p.then(function (r) {
      if (!r || !r.integrity) throw new Error('Živá kontrola se nepodařila (server ji nestihl). Zkuste to za chvíli.');
      lastData.integrity = r.integrity;
      render(lastData, lastMs);
    }).catch(function (e) {
      btn.disabled = false;
      if (e !== null) { $('dash-error').textContent = (e && e.message) || 'Živá kontrola se nepodařila.'; $('dash-error').hidden = false; }
    });
  }

  function render(data, ms) {
    lastData = data; lastMs = ms;
    var s = data.stats || {}, series = data.series || [], f = data.forecast, att = data.attention;
    DOTS.forEach(function (k) { dotLevels[k] = null; });
    var hl = data.health;
    var opened = [];   // sekce, které správce rozbalil, po překreslení zůstanou rozbalené
    Object.keys(pages || {}).forEach(function (k) { pages[k].forEach(function (el) { if (el.open) opened.push(el.id); }); });

    attRoot = h('div', 's-resit');
    attRoot.id = 's-resit';
    drawAttention();
    var changes = att && Array.isArray(att.changes) ? att.changes.length : null;

    var reportsSub = h('span', 'st w', '');
    var reports = reportsCard(data.reports, ctx, function (openCount) {
      reportsSub.textContent = openCount + ' ' + plural(openCount, 'nevyřízené', 'nevyřízená', 'nevyřízených');
      reportsSub.hidden = !openCount;
    });
    var dev = s.devices;
    var failures = hl && hl.builds ? hl.builds.concat(hl.older ? [hl.older] : []).reduce(function (a, b) {
      return a + (b.kinds || []).reduce(function (x, k) { return x + (k.events || 0); }, 0);
    }, 0) : null;
    var ig = data.integrity && Array.isArray(data.integrity.checks) && data.integrity.checks.length ? igSummary(data.integrity.checks) : null;
    var rd = data.readiness, done = rd ? rd.checklist.filter(function (c) { return c.done_at; }).length : 0;
    var brake = data.app_status;
    var braked = brake && (num(brake.min_build) !== null || num(brake.block_build) !== null || brake.message || brake.maintenance === true);
    var ready = f && Array.isArray(f.months) && f.months.length;

    pages = {
      prehled: [
        verdictCard(f),
        overviewTiles(data),
        attRoot,
        att && Array.isArray(att.changes) ? fold('s-zmeny', 'Co se změnilo od poslední návštěvy', changes + ' ' + plural(changes, 'událost', 'události', 'událostí'), [changesPanel(att)]) : null,
        servicesSummaryCard(data, ms)
      ],
      uzivatele: [
        userTiles(data),
        funnelCard(data.funnel),
        growthCard(s, series),
        fold('s-tydny', 'Týdenní skupiny registrací', 'po týdnech za 30 dní', [cohortsCard(data.funnel)]),
        fold('s-hlaseni', 'Hlášení od lidí', 'chyby a nápady z aplikace', [reports], reportsSub),
        fold('s-zarizeni', 'Zařízení a verze aplikace', dev && dev.total ? 'instalací celkem ' + int(dev.total) : 'zatím bez dat', [devicesCard(s)]),
        fold('s-podpora', 'Podpora', 'e-mail podpory', [supportCard()])
      ],
      penize: [
        forecastCard(f),
        ready ? forecastChart(f) : null,
        ready ? fold('s-mesice', 'Čísla po měsících', 'stažení, platící, výnos', monthsBody(f)) : null,
        subscriptionsCard(data),
        fold('s-zkouska', 'Zkušební doba a konverze', 'kolik lidí po zkoušce zaplatí', [trialCard(s)]),
        fold('s-platby', 'Výnos a platby', 'podle předplatného, zprávy, sandbox', [revenueCard(s, series), paymentsCard(data.payments)]),
        ready ? fold('s-zdroj', 'Z čeho předpověď vychází', 'zmrazeno ' + dayText(f.frozen) + ' ' + String(f.frozen).slice(0, 4), sourceBody(f)) : null
      ],
      provoz: [
        servicesCard(data, ms),
        fold('s-obsah', 'Obsah aplikace', 'záznamy, plemena, čipy', [householdsCard(s), recordsCard(s), petsCard(s), breedsCard(s)]),
        fold('s-selhani', 'Selhání aplikace', failures === null ? '' : int(failures) + ' za ' + hl.days + ' dní', [healthCard(hl), failuresByBuildCard(hl), failureKindsCard(hl)]),
        fold('s-spravnost', 'Správnost dat', ig ? ig.ok + ' z ' + ig.total + ' v pořádku' : '', integrityCards(data.integrity), ig && ig.bad + ig.warn ? h('span', 'st ' + (ig.bad ? 'bad' : 'w'), String(ig.bad + ig.warn)) : null),
        fold('s-bezpecnost', 'Bezpečnost a kapacita', 'počítadla, místo, úlohy, externí služby', [securityCard(data.security), capacityCard(s, series), stateCard(s, ms), externalCard(data.external)]),
        fold('s-vydani', 'Před vydáním verze', rd ? done + ' z ' + rd.checklist.length + ' hotovo' : '', [att && att.release ? releasePanel(att) : null, readinessCard(rd, data, ctx)]),
        fold('s-brzda', 'Nouzová brzda', brake ? (braked ? 'nastavená' : 'vypnutá') : '', [brakeStatusCard(brake), brakeBuildsCard(brake, hl), brakeHowtoCard()], braked ? pill('w', 'zapnutá') : null)
      ]
    };
    Object.keys(pages).forEach(function (k) {
      pages[k] = pages[k].filter(Boolean);
      pages[k].forEach(function (el) { if (opened.indexOf(el.id) >= 0) el.open = true; });
    });
    var hw = healthWorst(hl);
    setDot('zdravi', hw.level === 'ok' ? null : hw.level);
    igNav(data.integrity);
    refreshBadges();
    $('updated').textContent = 'Stav dat k ' + dateTime(s.generated_at) + '.';
    $('loaded').textContent = 'Načteno v ' + new Date().toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit' }) + '.';
    showPage(needFocus);
    needFocus = false;
  }
  /* Návštěva se hlásí serveru jen při zobrazeném Přehledu (tam je Co vyřešit), jednou za přihlášení; nečeká se na odpověď a chyba se ignoruje. */
  function maybeVisit() {
    if (visitSent || demo || !session || currentPage !== 'prehled' || !lastData || !lastData.attention || !Array.isArray(lastData.attention.items)) return;
    visitSent = true;
    api('POST', '', { op: 'visit' }).catch(function () { /* ignoruje se */ });
  }

  /* ---------- Ukázková data (?demo=1) ---------- */

  /* Ukázka správnosti dat: jedna chyba (domácnost bez členů od včerejška) a jedno varování (staré zálohy), jako v maketě. */
  function demoIntegrity() {
    var C = function (id, group, level, value, expected) { return { id: id, group: group, level: level, value: value, expected: expected, ok: level === 'informace' ? value === 0 : value === expected }; };
    var checks = [
      C('hh_bez_clenu', 'domacnosti', 'chyba', 1, 0), C('hh_bez_vlastnika', 'domacnosti', 'chyba', 0, 0), C('uziv_vice_hh', 'domacnosti', 'chyba', 0, 0),
      C('hh_nad_5', 'domacnosti', 'chyba', 0, 0), C('ucty_bez_clenstvi', 'domacnosti', 'informace', 2, 0),
      C('bkp_soubory', 'soubory', 'varovani', 4, 0), C('hh_sirotci', 'soubory', 'chyba', 0, 0), C('radek_bez_souboru', 'soubory', 'varovani', 0, 0),
      C('soubor_bez_radku', 'soubory', 'varovani', 0, 0), C('fronta_stara', 'soubory', 'varovani', 0, 0), C('nad_kvotou', 'soubory', 'varovani', 0, 0), C('nazvy_mimo_vzor', 'soubory', 'chyba', 0, 0),
      C('cizi_rodic', 'vazby', 'chyba', 0, 0), C('zivy_pod_smazanym', 'vazby', 'varovani', 0, 0), C('kos_stary', 'vazby', 'chyba', 0, 0),
      C('pozvanky_prosle', 'vazby', 'informace', 0, 0), C('karty_prosle', 'vazby', 'varovani', 0, 0), C('pes_nad_50_dok', 'vazby', 'varovani', 0, 0),
      C('predplatne_bez_uctu', 'pristup', 'chyba', 0, 0), C('predplatne_prosle', 'pristup', 'varovani', 0, 0), C('tabulky_bez_rls', 'pristup', 'chyba', 0, 0),
      C('anon_funkce', 'pristup', 'chyba', 0, 0), C('verejny_bucket', 'pristup', 'chyba', 0, 0), C('siroka_politika', 'pristup', 'chyba', 0, 0),
      C('cron_ulohy', 'pristup', 'chyba', '7 z 7', '7 z 7')
    ];
    var days = [], now = new Date(), i;
    for (i = 29; i >= 0; i--) {
      var d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      days.push({ day: isoDay(d), failed: i <= 1 ? 1 : 0, warned: i === 18 || i <= 1 ? 1 : 0 });
    }
    var y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2);
    var from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    return { checks: checks, history: { days: days, last_all_ok: isoDay(y), failing: [
      { id: 'hh_bez_clenu', since: isoDay(from), last_ok: isoDay(y) }, { id: 'bkp_soubory', since: isoDay(from), last_ok: isoDay(y) }] } };
  }

  /* Ukázka rozšíření: čísla jako v maketě (docs/navrhy/admin-rozsireni-navrh.png), jen vymyšlená. */
  /* Ukázková data se odvozují od aktuálního času, aby nikdy nebyla v budoucnosti. */
  function demoDay(daysAgo) { return isoDay(new Date(Date.now() - daysAgo * DAY)); }
  function demoMonday(weeksAgo) { var d = new Date(); d.setDate(d.getDate() - ((d.getDay() + 6) % 7) - weeksAgo * 7); return isoDay(d); }
  var demoOverview = (function () {
    var now = Date.now(), ago = function (ms) { return new Date(now - ms).toISOString(); };
    var R = function (id, kind, body, device, os, build, shot, age, resolved) {
      return { id: id, kind: kind, body: body, device: device, os_major: os, app_version: '1.0.0', build: String(build), has_screenshot: shot, created_at: ago(age), resolved_at: resolved ? ago(age / 2) : null };
    };
    var kinds = function (m) { return Object.keys(m).map(function (k) { return { kind: k, installs: m[k][0], events: m[k][1] }; }); };
    return {
      since: { users_total: 174, new_users_24h: 8, new_users_avg7: 2.3, active_today: 106, reports_open: 2, reports_total: 14, subs: { paying_delta: 3, mrr_delta_czk: 207, base_day: demoDay(1) } },
      reports: { open: 2, total: 14, has_more: true, items: [
        R('11111111-aaaa-4aaa-8aaa-000000000001', 'bug', 'Po uložení léku se neukázal na Dnes, musel jsem aplikaci zavřít a otevřít znovu. A tady je dlouhý text bez mezer: ' + 'dlouhedlouhedlouhe'.repeat(8), 'iPhone', 26, 41, true, 15 * HOURS, false),
        R('11111111-aaaa-4aaa-8aaa-000000000002', 'idea', 'Chtěla bych připomínku na stříhání drápků.', 'iPhone', 18, 41, false, 19 * HOURS, false),
        R('11111111-aaaa-4aaa-8aaa-000000000003', 'bug', 'Váha se ukázala v librách.', 'iPad', 26, 40, false, 3 * DAY, true)
      ] },
      health: { days: 7, builds: [
        { build: '41', version: '1.0.0', active: 74, kinds: kinds({ sync_auth: [3, 6], sync_server: [1, 1], signin: [1, 1], upload: [1, 2], crash: [0, 0] }) },
        { build: '40', version: '1.0.0', active: 38, kinds: kinds({ sync_server: [1, 2], signin: [0, 0], upload: [2, 3], crash: [1, 1] }) },
        { build: '39', version: '1.0.0', active: 12, kinds: kinds({ sync_auth: [1, 1], crash: [1, 1] }) }
      ], older: { active: 9, kinds: kinds({ sync_server: [1, 1] }) } },
      funnel: { total: { installs: 412, signups: 318, verified: 301, invited: 27, pet: 274, done: 198, ret_base: 150, returned: 91 }, weeks: [
        { week: demoMonday(4), installs: 70, signups: 52, verified: 50, invited: 4, pet: 46, done: 35, ret_base: 35, returned: 22 },
        { week: demoMonday(3), installs: 91, signups: 74, verified: 70, invited: 6, pet: 64, done: 49, ret_base: 49, returned: 30 },
        { week: demoMonday(2), installs: 100, signups: 78, verified: 74, invited: 7, pet: 66, done: 46, ret_base: 46, returned: 28 },
        { week: demoMonday(1), installs: 96, signups: 71, verified: 66, invited: 6, pet: 60, done: 40, ret_base: 20, returned: 11 },
        { week: demoMonday(0), installs: 55, signups: 43, verified: 41, invited: 4, pet: 38, done: 28, ret_base: 0, returned: 0 }
      ] },
      payments: { last_event_at: ago(3 * HOURS), last_update_at: ago(3 * HOURS), sandbox_last_event_at: ago(2 * DAY), sandbox_last_update_at: ago(2 * DAY), paying: 31, production_rows: 44, billing_retry: 2, grace: 1, refunded_30d: 0, revoked_30d: 0, ending_7d: 4, sandbox: 6 },
      security: { invite_exhausted: 0, card_miss: 3, cards_active: 9, admin_logins_7d: 5, repeat_trials_30d: 1 },
      readiness: { migration: { server: '20270108090000', expected: '20270108090000', ok: true }, cron: { total: 8, ok: 7, failed: 0, never: 1 }, apple_revoke: false, sandbox_mode: 'all', secrets: { set: 8, total: 9 }, max_build: 40,
        checklist: CHECKLIST.map(function (c, i) { return { key: c[0], done_at: i === 7 || i === 4 ? ago(2 * DAY) : null }; }) }
    };
  })();
  function demoMoreReports() {
    var mk = function (n, kind, body, age) { return { id: '22222222-bbbb-4bbb-8bbb-00000000000' + n, kind: kind, body: body, device: 'iPhone', os_major: 18, app_version: '1.0.0', build: '39', has_screenshot: false, created_at: new Date(Date.now() - age).toISOString(), resolved_at: new Date(Date.now() - age / 2).toISOString() }; };
    return { items: [mk(1, 'idea', 'Dalo by se přidat druhé krmení v poledne?', 5 * DAY), mk(2, 'bug', 'Upozornění přišlo o hodinu později.', 6 * DAY)], has_more: false, open: 2, total: 14 };
  }

  /* Ukázka K řešení a Nouzové brzdy: jen počty a vymyšlené věty, žádné e-maily, jména ani id lidí.
     ?demo=1&empty=1 = nic k řešení; ?demo=1&brake=1 = nouzová brzda nastavená. */
  function demoAttention() {
    var now = Date.now(), ago = function (ms) { return new Date(now - ms).toISOString(); }, ahead = function (ms) { return new Date(now + ms).toISOString(); };
    var T = function (key, value, total, prev, prevTotal, prevDay) { return { key: key, value: value, total: total, prev: prev, prev_total: prevTotal, prev_day: prevDay }; };
    var prevDay = demoDay(7);
    var failed = demoFailed ? ['cron', 'storage'] : [];
    var rules = { key: 'rules', label: 'Pravidla běží', status: failed.length ? 'bad' : 'ok', value: failed.length ? failed.length + ' selhalo' : 'ano' };
    if (demoEmpty) {
      return {
        generated_at: new Date(now).toISOString(), visit: { last: ago(20 * HOURS), first: false }, items: [], rules_failed: failed,
        tiles: [T('active_7d', 96, null, null, null, null), T('new_7d', 14, null, 14, null, prevDay), T('paying', 31, null, null, null, null), T('mrr', 1783, null, 1783, null, prevDay), T('failures', 0, null, null, null, null), T('integrity', 25, 25, null, null, null)],
        changes: [],
        release: { checks: [{ key: 'integrity', label: 'Kontroly serveru', status: 'ok', value: 'v pořádku' }, { key: 'migration', label: 'Nasazené migrace = očekávané', status: 'ok', value: 'v pořádku' },
          { key: 'reports', label: 'Otevřená hlášení o chybě', status: 'ok', value: '0' }, { key: 'checklist', label: 'Kontrolní seznam před vydáním', status: 'ok', value: '12 z 12' }, rules] }
      };
    }
    var I = function (key, severity, title, detail, evidence, action, page, isNew, state, until) {
      return { key: key, severity: severity, title: title, detail: detail, evidence: evidence, action: action, page: page, fingerprint: 'demo-' + key, state: state || 'open', until: until || null, is_new: !!isNew };
    };
    return {
      generated_at: new Date(now).toISOString(), visit: { last: ago(20 * HOURS), first: false }, rules_failed: failed,
      items: [
        I('health_build', 'bad', 'Build 41 selhává při synchronizaci častěji než starší buildy', 'Za sedm dní hlásí chybu serveru při synchronizaci 4 ze 74 aktivních instalací, starší buildy je mají třikrát méně.', '4 z 74 instalací · posledních 7 dní', 'Porovnejte build 41 s předchozím a zvažte nouzovou brzdu.', 'kvalita', true),
        I('cron', 'bad', 'Noční úklid úložiště dvakrát po sobě neproběhl', 'Smazané soubory zůstávají na serveru. Uživatelů se to zatím netýká.', 'poslední úspěch před 2 dny', 'Zkontrolujte poslední běh úlohy úklidu a opravte příčinu.', 'provoz', false),
        I('reports_old', 'watch', 'Pět hlášení od lidí čeká déle než 2 dny', 'Dvě z nich popisují totéž: připomínka léku nepřišla po aktualizaci.', 'nejstarší před 4 dny', 'Projděte hlášení a označte vyřízená.', 'hlaseni', true),
        I('trial_ending', 'watch', 'Zkušební doba končí 9 domácnostem do 7 dnů', 'Zatím žádná z nich nemá předplatné. Tři používají aplikaci denně.', 'minulý měsíc přešlo na Premium 22 %', 'Podívejte se, kdo z nich aplikaci používá, a zvažte připomenutí.', 'penize', false),
        I('storage', 'watch', 'Jedna domácnost je na 91 % úložiště', 'Při zaplnění přestanou chodit fotky a dokumenty všem jejím členům.', '91 ze 100 MB', 'Domácnosti pomůžete uklidit soubory nebo limit zvednout.', 'data', false),
        I('purge_queue', 'watch', 'Fronta mazání souborů roste', 'Ve frontě čeká 214 souborů, noční úloha je nestíhá.', '214 souborů', 'Počkejte na další noční běh, potom fronta musí klesnout.', 'provoz', false, 'snoozed', ahead(20 * HOURS)),
        I('refunds', 'watch', 'Za 30 dní byly vráceny dvě platby', 'Obchod vrátil dvě platby, předplatné u nich skončilo.', '2 platby', 'Zkontrolujte, zda vrácení nesouvisí s jednou chybou v aplikaci.', 'penize', false, 'resolved'),
        I('checklist', 'improve', 'Kontrolní seznam před vydáním je hotový jen z 2 dvanáctin', 'Další build nemá smysl vydávat, dokud zbývá deset bodů.', '2 z 12 bodů', 'Projděte seznam a odškrtněte, co už máte hotové.', 'vydani', true),
        I('annual_share', 'improve', 'Roční předplatné si vybere 1 z 10', 'Na obrazovce Předplatné je měsíční volba předvybraná.', '3 roční, 28 měsíčních', 'Zvažte, zda roční volbu předvybrat nebo zvýraznit.', 'penize', false)
      ],
      tiles: [T('active_7d', 96, null, 89, null, prevDay), T('new_7d', 14, null, 16, null, prevDay), T('paying', 31, null, 29, null, prevDay), T('mrr', 1783, null, 1620, null, prevDay), T('failures', 4, null, 1, null, prevDay), T('integrity', 24, 25, null, null, null)],
      changes: [
        { at: ago(2 * HOURS), kind: 'report', text: 'nové hlášení: „po aktualizaci nepřišla připomínka“ (build 41)', bad: false },
        { at: ago(5 * HOURS), kind: 'account', text: 'nové předplatné, měsíční', bad: false },
        { at: ago(8 * HOURS), kind: 'cron', text: 'úlohy: 8 běhů v pořádku', bad: false },
        { at: ago(11 * HOURS), kind: 'integrity', text: 'noční kontrola dat: 24 z 25, beze změny', bad: false },
        { at: ago(13 * HOURS), kind: 'cron', text: 'úklid úložiště selhal, podruhé', bad: true },
        { at: ago(17 * HOURS), kind: 'account', text: '3 nové účty, 2 dokončily úvod', bad: false }
      ],
      release: { checks: [{ key: 'integrity', label: 'Kontroly serveru', status: 'watch', value: '24 z 25' }, { key: 'migration', label: 'Nasazené migrace = očekávané', status: 'ok', value: 'v pořádku' },
        { key: 'reports', label: 'Otevřená hlášení o chybě', status: 'bad', value: '2' }, { key: 'checklist', label: 'Kontrolní seznam před vydáním', status: 'watch', value: '2 z 12' }, rules] }
    };
  }
  function demoStatus() {
    if (demoBrake) return { min_build: 41, block_build: null, message: 'Doporučujeme aktualizovat aplikaci.', maintenance: false };
    return { min_build: null, block_build: null, message: null, maintenance: null };
  }

  /* Ukázková předpověď a služby: vymyšlená kulatá čísla. ?stav=pred (výchozí) | bezi | slabe | chyba | stara (stará funkce na serveru). */
  function demoForecast(state) {
    var SC = { low: [300, 200, 5, 30, 2], mid: [600, 400, 20, 60, 3], high: [900, 600, 40, 90, 4] };   // stažení 1. měsíc, další; přírůstek platících; výnos na platícího; konverze
    var live = state === 'bezi' || state === 'slabe' || state === 'stara';
    var now = new Date(), first = new Date(now.getFullYear(), now.getMonth() - 2, 1);
    var actual = state === 'slabe' ? [[250, 0, 0], [150, 3, 150]] : [[650, 0, 0], [410, 24, 1500]];
    var months = [], i;
    var expect = function (k, m) { var c = SC[k]; return { downloads: m ? c[1] : c[0], paying: m * c[2], mrr: m * c[2] * c[3] }; };
    for (i = 0; i < 12; i++) {
      var from = new Date(first.getFullYear(), first.getMonth() + i, 1), to = new Date(first.getFullYear(), first.getMonth() + i + 1, 0);
      var st = !live ? 'future' : i < 2 ? 'closed' : i === 2 ? 'running' : 'future';
      var a = st === 'closed' ? actual[i] : st === 'running' ? [null, actual[1][1] + 6, actual[1][2] + 300] : [null, null, null];
      months.push({ n: i + 1, from: live ? isoDay(from) : null, to: live ? isoDay(to) : null, state: st,
        low: expect('low', i), mid: expect('mid', i), high: expect('high', i), actual: { downloads: a[0], paying: a[1], mrr: a[2] } });
    }
    var total = function (k) { var c = SC[k]; return { downloads: c[0] + 11 * c[1], paying_end: 11 * c[2], net_czk: 11 * c[2] * c[3] * 5 }; };
    return {
      frozen: '2026-11-20', launch: live ? isoDay(first) : null, phase: live ? 'running' : 'before', downloads_status: live ? 'ok' : 'unconfigured', last_closed: live ? 2 : null, months: months,
      conversion: { low: SC.low[4], mid: SC.mid[4], high: SC.high[4], actual: !live ? null : state === 'slabe' ? 2.2 : 3.2 },
      totals: { low: total('low'), mid: total('mid'), high: total('high') }
    };
  }
  function demoServices(state) {
    return ['auth', 'revenuecat_webhook', 'card_share', 'storage_purge', 'video_cleanup', 'apple_revoke', 'web'].map(function (k) {
      return { key: k, state: k === 'apple_revoke' && state === 'pred' && !demoEmpty ? 'missing' : 'ok', ms: 120 };
    });
  }
  function demoScenario(data) {
    var state = ['bezi', 'slabe', 'chyba', 'stara'].indexOf(qs.get('stav')) >= 0 ? qs.get('stav') : 'pred';
    var r = data.stats.revenue;
    data.series.forEach(function (p, i) { p.paying = Math.round(i * r.paying / Math.max(1, data.series.length - 1)); });
    if (state === 'chyba') { data.forecast = null; data.services = null; data.external = null; return data; }
    if (state !== 'stara') { data.forecast = demoForecast(state); data.services = demoServices(state); }
    else data.series.forEach(function (p) { delete p.paying; });
    if (state === 'pred') {
      data.external.apple = { status: 'unconfigured' };
      data.stats.revenue = Object.assign({}, r, { paying: 0, mrr_czk: 0, arr_czk: 0, mrr_prev_czk: 0, by_product: r.by_product.map(function (p) { return Object.assign({}, p, { active: 0, monthly_czk: 0 }); }) });
      data.payments = Object.assign({}, data.payments, { paying: 0, billing_retry: 0, grace: 0, ending_7d: 0, last_event_at: null, last_update_at: null });
      data.since = Object.assign({}, data.since, { subs: null });
      data.series.forEach(function (p) { p.paying = 0; p.mrr_czk = 0; });
    } else data.readiness = Object.assign({}, data.readiness, { apple_revoke: true });
    return data;
  }

  function demoData() {
    var series = [], now = new Date();
    for (var i = 89; i >= 0; i--) {
      var d = new Date(now); d.setDate(d.getDate() - i);
      var k = 89 - i;
      var users = Math.round(8 + k * 1.9 + Math.sin(k / 5) * 4);
      series.push({
        day: d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'),
        users: users, active_7d: Math.round(users * 0.55), active_30d: Math.round(users * 0.75),
        households: Math.round(users * 0.8), pets: Math.round(users * 1.35),
        mrr_czk: Math.round(k * 5.6 + Math.sin(k / 7) * 20),
        db_bytes: Math.round((38 + k * 0.62) * 1048576), storage_bytes: Math.round((90 + k * 3.1) * 1048576)
      });
    }
    var last = series[series.length - 1];
    var data = {
      integrity: demoIntegrity(), attention: demoAttention(), app_status: demoStatus(),
      since: demoOverview.since, reports: demoOverview.reports, health: demoOverview.health, funnel: demoOverview.funnel, payments: demoOverview.payments, security: demoOverview.security, readiness: demoOverview.readiness,
      external: { apple: { status: 'ok', downloads: 41, units: 52, missing: 1, days: [] }, revenuecat: { status: 'ok', currency: 'CZK', metrics: [{ id: 'active_trials', name: 'Zkušební doby', value: 9, unit: '' }, { id: 'active_subscriptions', name: 'Předplatná', value: 31, unit: '' }, { id: 'mrr', name: 'MRR', value: 1480, unit: 'Kč' }] }, supabase: { status: 'ok', interval: '7day', rest: 18420, auth: 1310, storage: 940, realtime: 0 } },
      series: series,
      stats: {
        generated_at: new Date(Date.now() - 25 * 60000).toISOString(),
        users: { total: last.users, new_7d: 14, new_30d: 52, active_7d: last.active_7d, active_30d: last.active_30d, with_premium: 31, in_trial: 9 },
        trial: { trial_days: 30, in_trial: 9, in_trial_paying: 2, ending_3d: 3, ended: 147, converted: 38, paying_now: 31, read_only: 116, conversion_pct: 25.9,
          cohorts: [{ week: demoMonday(6), signups: 12, converted: 3, in_trial: 0 }, { week: demoMonday(5), signups: 15, converted: 4, in_trial: 0 }, { week: demoMonday(4), signups: 11, converted: 2, in_trial: 0 }, { week: demoMonday(1), signups: 9, converted: 1, in_trial: 7 }] },
        devices: {
          total: 168, active_30d: 121,
          platform: [{ key: 'ios', active: 121, total: 168 }],
          os: [{ key: 'ios:26', active: 58, total: 71 }, { key: 'ios:18', active: 41, total: 62 }, { key: 'ios:17', active: 14, total: 22 }, { key: 'ios:16', active: 5, total: 9 }, { key: 'other', active: 3, total: 4 }],
          device_class: [{ key: 'bezny', active: 72, total: 98 }, { key: 'velky', active: 33, total: 44 }, { key: 'maly', active: 13, total: 21 }, { key: 'tablet', active: 3, total: 5 }],
          app_version: [{ key: '1.0.0 (16)', active: 70, total: 74 }, { key: '1.0.0 (15)', active: 31, total: 52 }, { key: '1.0.0 (14)', active: 14, total: 29 }, { key: '1.0.0 (12)', active: 3, total: 9 }, { key: 'other', active: 3, total: 4 }]
        },
        households: { total: last.households, avg_members: 1.4, active_7d: 70, active_30d: 98 },
        pets: {
          total: last.pets, dogs: 118, cats: 84, archived: 7, households_with_pets: 131, avg_per_household: 1.54,
          breeds_top: [{ breed: 'Evropská kočka', count: 41 }, { breed: 'Labradorský retrívr', count: 17 }, { breed: 'Border kolie', count: 12 }, { breed: 'Britská krátkosrstá', count: 9 }, { breed: 'Německý ovčák', count: 6 }, { breed: 'Jack Russell teriér', count: 4 }],
          breeds_other: 52, breed_unknown: 37, with_chip: 118, with_vet: 126, rabies_valid: 104
        },
        records: { medications: 214, preventions: 388, weights: 1260, expenses: 742, health_issues: 96, documents: 58, diary_notes: 530, vaccinations: 301 },
        revenue: {
          estimate: true, paying: 31, trial: 9, not_renewing: 4, mrr_czk: 1783, arr_czk: 21391, mrr_prev_czk: 1085, mrr_prev_day: demoDay(30),
          by_product: [
            { plan: 'individual', period: 'monthly', price_czk: 69, active: 18, trial: 5, monthly_czk: 1242 },
            { plan: 'individual', period: 'yearly', price_czk: 499, active: 13, trial: 4, monthly_czk: 540.58 },
            { plan: 'family', period: 'monthly', price_czk: 79, active: 0, trial: 0, monthly_czk: 0 },
            { plan: 'family', period: 'yearly', price_czk: 799, active: 0, trial: 0, monthly_czk: 0 }
          ]
        },
        capacity: {
          database: { bytes: Math.round(98 * 1048576), limit_bytes: 524288000, percent: 19.6, warn: false },
          storage: {
            bytes: Math.round(861 * 1048576), files: 1423, limit_bytes: 1073741824, percent: 84.1, warn: true,
            buckets: [{ bucket: 'pet-photos', bytes: Math.round(512 * 1048576), files: 904 }, { bucket: 'documents', bytes: Math.round(301 * 1048576), files: 211 }, { bucket: 'backups', bytes: Math.round(48 * 1048576), files: 308 }]
          }
        },
        state: {
          server_time: new Date(Date.now() - 25 * 60000).toISOString(), trash_rows: 63, storage_purge_queue: 2,
          cron: [{ job: 'admin-snapshot', last_run: new Date(Date.now() - 9 * HOURS).toISOString(), status: 'succeeded' }, { job: 'purge-trash', last_run: new Date(Date.now() - 9.5 * HOURS).toISOString(), status: 'succeeded' }]
        }
      }
    };
    if (demoPart === 'error') { data.attention = null; data.app_status = null; }
    if (demoPart === 'missing') { delete data.attention; delete data.app_status; }
    return demoScenario(data);
  }

  /* ---------- Přihlášení (Supabase Auth, heslo + TOTP) a načtení ---------- */

  var IDLE_MS = 15 * 60 * 1000;
  var LOGIN_FAIL = 'Přihlášení se nepovedlo. Zkontrolujte e-mail a heslo, nebo to zkuste za chvíli.';
  var session = null;   // { access, refresh, expiresAt } – jen v paměti
  var factorId = null;  // ověřený TOTP faktor, nebo právě zapisovaný
  var lastActive = Date.now();

  // dřívější verze držely token v úložišti prohlížeče: smazat, nepřebírat
  try { localStorage.removeItem('chlupaci-admin-token'); sessionStorage.removeItem('chlupaci-admin-token'); } catch (e) { /* soukromé okno */ }

  /* Volání /auth/v1: odpověď JSON, při chybě jen stav (text chyby ze serveru se nikde neukazuje). */
  function auth(method, path, body, token) {
    return fetch(SUPABASE + '/auth/v1' + path, {
      method: method,
      headers: { apikey: ANON_KEY, Authorization: 'Bearer ' + (token || ANON_KEY), 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', keepalive: true
    }).then(function (res) {
      return res.text().then(function (t) {
        if (!res.ok) { var err = new Error('auth'); err.status = res.status; throw err; }
        try { return t ? JSON.parse(t) : null; } catch (e) { return null; }
      });
    });
  }
  function setSession(r) {
    if (!r || typeof r.access_token !== 'string' || typeof r.refresh_token !== 'string') throw new Error('auth');
    session = { access: r.access_token, refresh: r.refresh_token, expiresAt: Date.now() + 1000 * (Number(r.expires_in) || 3600) };
  }
  /* aal jen pro volbu dalšího kroku v UI; o přístupu k datům rozhoduje server. */
  function aal(token) {
    try {
      var p = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      return JSON.parse(atob(p + '==='.slice((p.length + 3) % 4))).aal;
    } catch (e) { return null; }
  }
  function fresh() {
    if (session && session.expiresAt - Date.now() > 60000) return Promise.resolve();
    return auth('POST', '/token?grant_type=refresh_token', { refresh_token: session.refresh }).then(setSession);
  }

  function show(view) {
    $('login').hidden = view !== 'login' && view !== 'mfa';
    $('login-form').hidden = view !== 'login';
    $('login-lead').hidden = view !== 'login';
    $('mfa-form').hidden = view !== 'mfa';
    $('dash').hidden = view !== 'dash';
    $('logout').hidden = view !== 'dash' || demo;
    if (view !== 'mfa') clearEnroll();
  }
  function fail(el, msg) { el.textContent = msg; el.hidden = !msg; }
  function busy(form, on) { Array.prototype.forEach.call(form.querySelectorAll('button, input'), function (b) { b.disabled = on; }); }
  function clearEnroll() {
    $('enroll').hidden = true;
    $('enroll-qr').removeAttribute('src');
    $('enroll-secret').textContent = '';
  }

  /* Odhlášení: zrušit relaci na serveru (nejlépe jak to jde), zahodit tokeny a vykreslená data. */
  function logout(msg) {
    var s = session;
    session = null;
    lastData = null;
    factorId = null;
    if (s) auth('POST', '/logout?scope=local', null, s.access).catch(function () { /* stejně je zahozená */ });
    $('panels').textContent = '';
    pages = null;
    attRoot = null;
    needFocus = true;
    visitSent = false;
    refreshBadges();
    $('updated').textContent = '';
    $('loaded').textContent = '';
    fail($('dash-error'), '');
    $('password').value = '';
    $('otp').value = '';
    show('login');
    fail($('login-error'), msg || '');
    $('email').focus();
  }

  /* Po hesle: je-li relace aal2, rovnou data; jinak TOTP (ověřený faktor), nebo jednorázový zápis faktoru. */
  function nextStep() {
    if (aal(session.access) === 'aal2') { show('dash'); return load(); }
    return auth('GET', '/user', null, session.access).then(function (user) {
      var totp = (user && Array.isArray(user.factors) ? user.factors : []).filter(function (f) { return f && f.factor_type === 'totp'; });
      var verified = totp.filter(function (f) { return f.status === 'verified'; })[0];
      show('mfa');
      if (verified) { factorId = verified.id; $('otp').focus(); return; }
      // nedokončené zápisy zahodit, jinak Supabase nový nepovolí
      return Promise.all(totp.map(function (f) { return auth('DELETE', '/factors/' + encodeURIComponent(f.id), null, session.access).catch(function () { return null; }); }))
        .then(function () { return auth('POST', '/factors', { factor_type: 'totp', issuer: 'Moji chlupáči', friendly_name: 'Správce' }, session.access); })
        .then(function (r) {
          var t = r && r.totp;
          if (!r || typeof r.id !== 'string' || !t || typeof t.secret !== 'string') throw new Error('auth');
          factorId = r.id;
          // QR kód se kreslí tady z adresy otpauth (qr.js, bez sítě); QR od Supabase se neukázal, proto jen záloha
          var qr = qrDataUri(typeof t.uri === 'string' ? t.uri : '');
          if (qr) $('enroll-qr').src = qr;
          else if (typeof t.qr_code === 'string' && /^data:image\/svg\+xml[;,]/.test(t.qr_code)) {
            var svg = t.qr_code.slice(t.qr_code.indexOf(',') + 1);
            $('enroll-qr').src = 'data:image/svg+xml;charset=utf-8,' + (/^</.test(svg) ? encodeURIComponent(svg) : svg);
          }
          $('enroll-secret').textContent = t.secret;
          $('enroll').hidden = false;
          $('otp').focus();
        });
    });
  }

  /* QR kód z textu (otpauth://totp/...) jako data URI s SVG: bílé pozadí, tichá zóna 4 moduly, jedna cesta pro všechny tmavé moduly */
  function qrDataUri(text) {
    if (!/^otpauth:\/\/totp\//.test(text) || !window.QR) return '';
    try {
      var m = window.QR.create(text, { errorCorrectionLevel: 'M' }).modules, n = m.size, q = 4, d = '';
      for (var y = 0; y < n; y++) for (var x = 0; x < n; x++) if (m.get(y, x)) d += 'M' + (x + q) + ' ' + (y + q) + 'h1v1h-1z';
      var svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + (n + 2 * q) + ' ' + (n + 2 * q) + '" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="' + d + '" fill="#000"/></svg>';
      return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    } catch (e) { return ''; }
  }

  function load() {
    if (!session) return logout();
    fail($('dash-error'), '');
    if (!pages) showPage(false);
    $('refresh').disabled = true;
    var t0 = performance.now();
    return fresh()
      .then(function () { return fetch(API, { headers: { Authorization: 'Bearer ' + session.access }, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' }); })
      .then(function (res) {
        if (res.status === 401) { logout('Přihlášení vypršelo. Přihlaste se znovu.'); throw null; }
        if (res.status === 403) { logout('Přístup zamítnut.'); throw null; }
        if (res.status === 429) throw new Error('Příliš mnoho pokusů. Zkuste to za minutu.');
        if (!res.ok) throw new Error('Server odpověděl chybou ' + res.status + '.');
        return res.json();
      })
      .then(function (data) { if (session) render(data, Math.round(performance.now() - t0)); })
      .catch(function (e) {
        if (e === null) return;
        if (e && e.status) return logout('Přihlášení vypršelo. Přihlaste se znovu.');
        fail($('dash-error'), e instanceof TypeError ? 'Server se nepodařilo zavolat (síť nebo CORS).' : e.message);
      })
      .then(function () { $('refresh').disabled = false; if (!pages) $('panels').textContent = ''; });
  }

  $('login-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var form = this, email = $('email').value.trim(), password = $('password').value;
    $('password').value = '';
    if (!email || !password) return;
    fail($('login-error'), '');
    busy(form, true);
    auth('POST', '/token?grant_type=password', { email: email, password: password })
      .then(function (r) { setSession(r); return nextStep(); })
      .catch(function () { session = null; logout(LOGIN_FAIL); })
      .then(function () { busy(form, false); });
  });

  $('mfa-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var form = this, code = $('otp').value.trim();
    $('otp').value = '';
    if (!/^\d{6}$/.test(code) || !session || !factorId) return fail($('login-error'), 'Zadejte šestimístný kód.');
    fail($('login-error'), '');
    busy(form, true);
    var id = encodeURIComponent(factorId);
    auth('POST', '/factors/' + id + '/challenge', {}, session.access)
      .then(function (ch) {
        if (!ch || typeof ch.id !== 'string') throw new Error('auth');
        return auth('POST', '/factors/' + id + '/verify', { challenge_id: ch.id, code: code }, session.access);
      })
      .then(function (r) {
        setSession(r);
        if (aal(session.access) !== 'aal2') throw new Error('auth');
        factorId = null;
        show('dash');
        return load();
      })
      .catch(function (err) {
        if (err && err.status === 401) return logout('Přihlášení vypršelo. Přihlaste se znovu.');
        fail($('login-error'), 'Kód nesedí nebo vypršel. Zkuste nový.');
        $('otp').focus();
      })
      .then(function () { busy(form, false); });
  });

  $('mfa-cancel').addEventListener('click', function () { logout(); });
  $('logout').addEventListener('click', function () { logout(); });
  $('refresh').addEventListener('click', load);

  /* Odhlášení po 15 minutách bez kliknutí, klávesy nebo posunu (i když je karta na pozadí). */
  ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach(function (ev) {
    document.addEventListener(ev, function () { lastActive = Date.now(); }, { passive: true, capture: true });
  });
  function idleCheck() {
    if (session && Date.now() - lastActive > IDLE_MS) logout('Odhlášeno po 15 minutách nečinnosti.');
  }
  setInterval(idleCheck, 15000);
  document.addEventListener('visibilitychange', idleCheck);
  window.addEventListener('pagehide', function () { if (session) logout(); });

  if (demo) {
    $('demo-note').hidden = false;
    $('refresh').hidden = true;
    show('dash');
    render(demoData(), null);
  } else {
    show('login');
  }
})();
