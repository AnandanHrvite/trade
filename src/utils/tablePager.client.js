/* Shared table pager — runs in the BROWSER, not in Node.
 *
 * Served inline by sharedNav.tableEnhancerJS(), which app.js injects into every
 * HTML page. Gives every data table the same controls:
 *   - pages of 5 / 10 / 25 / 100 / All (default 5)
 *   - click-a-header sort (asc → desc → off), numbers/dates sorted as numbers
 *   - row filter, optionally scoped to one column; ">100", "<=-50", "=0" do
 *     numeric compares, anything else is a "contains" text match
 *
 * Which tables:
 *   - explicit: window.enhanceTable(tbl, opts) (pnlHistory etc.) or the
 *     classes `enh-table-full` / `enh-table-sort-filter`
 *   - automatic: any other <table> with a header row and more than 5 rows,
 *     unless it (or an ancestor) has `data-own-pager` / `data-no-pager`, or the
 *     page already pages it with its own "rows per page" select.
 *
 * Rows outside the current page are hidden with a class, never removed, so
 * page code that updates a row by id keeps working. A MutationObserver re-reads
 * a table when page code replaces / appends its rows (live tables) and keeps
 * the reader's page size, sort and filter across those refreshes.
 */
(function () {
  if (window.__enhLoaded) return;
  window.__enhLoaded = true;

  var SIZES = [5, 10, 25, 100, 0];   // 0 = All
  var DEFAULT_SIZE = 5;
  var AUTO_MIN_ROWS = 5;             // auto mode only pages tables bigger than one page
  var STATE = {};                    // pager key → { pageSize, sortIdx, sortDir, filter, col, page }

  // ── value parsing ────────────────────────────────────────────────────────
  function parseVal(raw) {
    if (raw == null) return { kind: 'empty' };
    var s = String(raw).trim();
    if (s === '' || s === '—' || s === '-' || s === '–') return { kind: 'empty' };
    var num = s.replace(/[₹,$£€%\s]/g, '').replace(/^\+/, '');
    if (/^[-]?\d+(?:\.\d+)?$/.test(num)) return { kind: 'num', val: parseFloat(num) };
    // leading number with a unit/suffix, e.g. "12.5 pts", "45m", "3 trades"
    var m = num.match(/^([-]?\d+(?:\.\d+)?)[a-zA-Z]{1,6}$/);
    if (m) return { kind: 'num', val: parseFloat(m[1]) };
    if (/[\-\/:]/.test(s) && /\d/.test(s)) {
      var d = Date.parse(s);
      if (!isNaN(d)) return { kind: 'num', val: d };
    }
    return { kind: 'text', val: s.toLowerCase() };
  }
  function cmp(a, b, dir) {
    var ka = parseVal(a), kb = parseVal(b);
    if (ka.kind === 'empty' && kb.kind === 'empty') return 0;
    if (ka.kind === 'empty') return 1;     // blanks always last
    if (kb.kind === 'empty') return -1;
    var c = (ka.kind === 'num' && kb.kind === 'num')
      ? ka.val - kb.val
      : String(ka.val).localeCompare(String(kb.val), undefined, { numeric: true });
    return dir === 'desc' ? -c : c;
  }
  function cellText(td) {
    if (!td) return '';
    if (td.dataset && td.dataset.sort != null) return td.dataset.sort;
    return (td.textContent || '').trim();
  }

  // ── row grouping ─────────────────────────────────────────────────────────
  // A lone full-width cell straight after a data row is that row's detail /
  // expand row: it pages, sorts and filters together with its parent.
  function isWideRow(r) {
    return r.cells.length === 1 && (r.cells[0].colSpan || 1) > 1;
  }
  function buildGroups(rows) {
    var groups = [], cur = null;
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      if (isWideRow(r)) {
        if (cur) cur.rows.push(r);
        else groups.push({ rows: [r], placeholder: true });
      } else {
        cur = { rows: [r], main: r };
        groups.push(cur);
      }
    }
    // placeholder rows ("Loading…", "No trades") are never paged; a table of
    // only those counts as empty
    return groups.filter(function (g) { return !g.placeholder; });
  }

  function keyFor(tbl) {
    if (tbl.dataset && tbl.dataset.pagerKey) return tbl.dataset.pagerKey;
    if (tbl.id) return 'id:' + tbl.id;
    var tb = tbl.tBodies && tbl.tBodies[0];
    if (tb && tb.id) return 'tb:' + tb.id;
    // no id: key on the header text (+ position among same-header tables) so a
    // re-rendered table gets its own state back, never another table's
    var sig = function (t) { return t.tHead ? (t.tHead.textContent || '').replace(/\s+/g, ' ').trim() : ''; };
    var mine = sig(tbl), n = 0;
    var all = document.getElementsByTagName('table');
    for (var i = 0; i < all.length; i++) {
      if (all[i] === tbl) return 'h:' + mine + '#' + n;
      if (sig(all[i]) === mine) n++;
    }
    return null;
  }

  // ── the enhancer ─────────────────────────────────────────────────────────
  window.enhanceTable = function (tbl, opts) {
    if (!tbl) return;
    opts = opts || {};
    var thead = tbl.tHead, tbody = tbl.tBodies && tbl.tBodies[0];
    if (!thead || !tbody || !thead.rows[0]) return;
    var headerCells = thead.rows[thead.rows.length - 1].cells;
    var rows = Array.prototype.slice.call(tbody.rows);
    var groups = buildGroups(rows);
    if (!groups.length) {
      tbl.__enhPending = opts;
      var was = tbl.__enh;
      if (was) {  // emptied to a "No data" row: hide the now-stale controls
        was.tbody = tbody; was.rowCount = rows.length; was.groups = []; was.filtered = [];
        rows.forEach(function (r) { r.__enhInst = was; });
        if (was.bar) was.bar.style.display = 'none';
        if (was.pager) was.pager.style.display = 'none';
      }
      return;
    }
    delete tbl.__enhPending;

    var first = !tbl.__enh;
    var inst = tbl.__enh || (tbl.__enh = {});
    var key = inst.key || (inst.key = keyFor(tbl));
    var saved = (key && STATE[key]) || null;
    inst.opts = opts;
    inst.tbody = tbody;
    inst.groups = groups;
    inst.rowCount = rows.length;
    rows.forEach(function (r) { r.__enhInst = inst; });

    if (first) {
      var sizes = opts.pageSizes || SIZES;
      inst.sizes = sizes;
      inst.pageSize = opts.paginate === false ? 0 : (opts.pageSize != null ? opts.pageSize : DEFAULT_SIZE);
      inst.sortIdx = -1; inst.sortDir = null; inst.page = 1; inst.filter = ''; inst.col = -1;
      if (saved) {
        if (opts.paginate !== false && sizes.indexOf(saved.pageSize) >= 0) inst.pageSize = saved.pageSize;
        inst.sortIdx = saved.sortIdx; inst.sortDir = saved.sortDir;
        inst.filter = saved.filter || ''; inst.col = saved.col == null ? -1 : saved.col;
        inst.page = saved.page || 1;
      }
      buildControls(tbl, inst, headerCells, opts);
    } else if (inst.sortIdx >= 0 && inst.sortDir) {
      markSorted(headerCells, inst);
    }
    apply(inst);
  };

  function remember(inst) {
    if (!inst.key) return;
    STATE[inst.key] = { pageSize: inst.pageSize, sortIdx: inst.sortIdx, sortDir: inst.sortDir,
                        filter: inst.filter, col: inst.col, page: inst.page };
  }

  function markSorted(headerCells, inst) {
    for (var j = 0; j < headerCells.length; j++) {
      if (j === inst.sortIdx && inst.sortDir) headerCells[j].setAttribute('data-dir', inst.sortDir);
      else headerCells[j].removeAttribute('data-dir');
    }
  }

  function buildControls(tbl, inst, headerCells, opts) {
    var anchor = tbl;
    // keep controls outside a horizontal-scroll wrapper that only holds the table
    var p = tbl.parentNode;
    if (p && p !== document.body && p.children.length === 1 && p.tagName === 'DIV') {
      var ox = (window.getComputedStyle ? getComputedStyle(p).overflowX : '') || '';
      if (ox === 'auto' || ox === 'scroll' || ox === 'hidden') anchor = p;
    }
    inst.anchor = anchor;
    // page code re-rendered the table in place: drop the old table's controls
    [anchor.previousElementSibling, anchor.nextElementSibling].forEach(function (el) {
      if (el && el.__enhTable && el.__enhTable !== tbl && !el.__enhTable.isConnected) el.remove();
    });

    if (opts.filter !== false || opts.paginate !== false) {
      var bar = document.createElement('div');
      bar.className = 'enh-bar';
      var html = '';
      if (opts.filter !== false) {
        html += '<select class="enh-col" aria-label="Filter column"><option value="-1">All columns</option>';
        for (var i = 0; i < headerCells.length; i++) {
          var name = (headerCells[i].textContent || '').trim();
          if (name) html += '<option value="' + i + '">' + name.replace(/[<>&"]/g, '') + '</option>';
        }
        html += '</select><input type="search" class="enh-filter" placeholder="Filter… (e.g. CE, >500)" aria-label="Filter rows"/>';
      }
      if (opts.paginate !== false) {
        html += '<span class="enh-label">Rows</span><select class="enh-pagesize" aria-label="Rows per page">'
          + inst.sizes.map(function (n) { return '<option value="' + n + '">' + (n === 0 ? 'All' : n) + '</option>'; }).join('')
          + '</select>';
      }
      html += '<span class="enh-info"></span>';
      bar.innerHTML = html;
      anchor.parentNode.insertBefore(bar, anchor);
      bar.__enhTable = tbl;
      inst.bar = bar;
      var fi = bar.querySelector('.enh-filter');
      if (fi) {
        fi.value = inst.filter;
        fi.addEventListener('input', function () { inst.filter = fi.value; inst.page = 1; apply(inst); });
      }
      var fc = bar.querySelector('.enh-col');
      if (fc) {
        fc.value = String(inst.col);
        fc.addEventListener('change', function () { inst.col = parseInt(fc.value, 10); inst.page = 1; apply(inst); });
      }
      var ps = bar.querySelector('.enh-pagesize');
      if (ps) {
        ps.value = String(inst.pageSize);
        ps.addEventListener('change', function () { inst.pageSize = parseInt(ps.value, 10) || 0; inst.page = 1; apply(inst); });
      }
    }
    if (opts.paginate !== false) {
      var pager = document.createElement('div');
      pager.className = 'enh-pager';
      pager.innerHTML = '<button type="button" class="enh-btn" data-act="first" title="First" aria-label="First page">«</button>'
        + '<button type="button" class="enh-btn" data-act="prev" title="Previous" aria-label="Previous page">‹</button>'
        + '<span class="enh-pager-info"></span>'
        + '<button type="button" class="enh-btn" data-act="next" title="Next" aria-label="Next page">›</button>'
        + '<button type="button" class="enh-btn" data-act="last" title="Last" aria-label="Last page">»</button>';
      anchor.parentNode.insertBefore(pager, anchor.nextSibling);
      pager.__enhTable = tbl;
      inst.pager = pager;
      pager.addEventListener('click', function (e) {
        var b = e.target && e.target.closest && e.target.closest('[data-act]');
        if (!b || b.disabled) return;
        var act = b.getAttribute('data-act');
        var pgs = pageCount(inst);
        if (act === 'first') inst.page = 1;
        else if (act === 'prev') inst.page = Math.max(1, inst.page - 1);
        else if (act === 'next') inst.page = Math.min(pgs, inst.page + 1);
        else if (act === 'last') inst.page = pgs;
        render(inst);
      });
    }
    if (opts.sort !== false) {
      for (var k = 0; k < headerCells.length; k++) {
        (function (idx, th) {
          if (th.dataset && (th.dataset.noSort === '1' || th.dataset.noSort === 'true')) return;
          if ((th.colSpan || 1) > 1) return;
          th.classList.add('enh-sort');
          th.addEventListener('click', function (e) {
            // a header that holds its own control (checkbox, button) keeps it
            if (e.target !== th && e.target.closest && e.target.closest('input,button,select,a')) return;
            if (inst.sortIdx === idx) {
              inst.sortDir = inst.sortDir === 'asc' ? 'desc' : (inst.sortDir === 'desc' ? null : 'asc');
              if (!inst.sortDir) inst.sortIdx = -1;
            } else { inst.sortIdx = idx; inst.sortDir = 'asc'; }
            markSorted(headerCells, inst);
            inst.page = 1;
            apply(inst);
          });
        })(k, headerCells[k]);
      }
      if (inst.sortIdx >= 0 && inst.sortDir) markSorted(headerCells, inst);
    }
  }

  function matches(group, q, col) {
    var m = q.match(/^(>=|<=|>|<|=)\s*(-?[\d.,]+)$/);
    var cells = group.main.cells;
    var list = col >= 0 ? [cells[col]] : Array.prototype.slice.call(cells);
    if (m) {
      var n = parseFloat(m[2].replace(/,/g, ''));
      return list.some(function (td) {
        var v = parseVal(cellText(td));
        if (v.kind !== 'num') return false;
        switch (m[1]) {
          case '>': return v.val > n; case '<': return v.val < n;
          case '>=': return v.val >= n; case '<=': return v.val <= n;
          default: return v.val === n;
        }
      });
    }
    if (col >= 0) return ((list[0] && list[0].textContent) || '').toLowerCase().indexOf(q) >= 0;
    // all columns: detail rows are searchable too
    return group.rows.some(function (r) { return (r.textContent || '').toLowerCase().indexOf(q) >= 0; });
  }

  function apply(inst) {
    var q = (inst.filter || '').toLowerCase().trim();
    var list = q ? inst.groups.filter(function (g) { return matches(g, q, inst.col); }) : inst.groups.slice();
    if (inst.sortIdx >= 0 && inst.sortDir) {
      var idx = inst.sortIdx, dir = inst.sortDir;
      list.sort(function (a, b) { return cmp(cellText(a.main.cells[idx]), cellText(b.main.cells[idx]), dir); });
      // re-order the DOM once so the visible order matches the sort
      var frag = document.createDocumentFragment();
      list.forEach(function (g) { g.rows.forEach(function (r) { frag.appendChild(r); }); });
      var kept = new Set(list);
      inst.groups.forEach(function (g) {
        if (!kept.has(g)) g.rows.forEach(function (r) { frag.appendChild(r); });
      });
      inst.tbody.appendChild(frag);
      inst.reordered = true;
    } else if (inst.reordered) {
      // sort switched off: put rows back in the page's own order
      var back = document.createDocumentFragment();
      inst.groups.forEach(function (g) { g.rows.forEach(function (r) { back.appendChild(r); }); });
      inst.tbody.appendChild(back);
      inst.reordered = false;
    }
    inst.filtered = list;
    render(inst);
  }

  function pageCount(inst) {
    var ps = inst.pageSize, total = (inst.filtered || []).length;
    return ps === 0 ? 1 : Math.max(1, Math.ceil(total / ps));
  }

  function render(inst) {
    var list = inst.filtered || [];
    var total = list.length, ps = inst.pageSize, pages = pageCount(inst);
    if (inst.page > pages) inst.page = pages;
    if (inst.page < 1) inst.page = 1;
    var from = ps === 0 ? 0 : (inst.page - 1) * ps;
    var to = ps === 0 ? total : Math.min(total, from + ps);
    var show = new Set();
    for (var i = from; i < to; i++) show.add(list[i]);
    inst.groups.forEach(function (g) {
      var on = show.has(g);
      g.rows.forEach(function (r) { r.classList.toggle('enh-hide', !on); });
    });
    if (inst.bar) {
      inst.bar.style.display = '';
      var info = inst.bar.querySelector('.enh-info');
      if (info) {
        var all = inst.groups.length;
        var txt = total === all ? (total + ' row' + (total === 1 ? '' : 's')) : (total + ' of ' + all + ' rows');
        if (ps !== 0 && total > ps) txt = (from + 1) + '–' + to + ' of ' + txt;
        info.textContent = txt;
      }
    }
    if (inst.pager) {
      var pi = inst.pager.querySelector('.enh-pager-info');
      if (pi) pi.textContent = 'Page ' + inst.page + ' / ' + pages;
      var f = inst.page <= 1, l = inst.page >= pages;
      inst.pager.querySelector('[data-act="first"]').disabled = f;
      inst.pager.querySelector('[data-act="prev"]').disabled = f;
      inst.pager.querySelector('[data-act="next"]').disabled = l;
      inst.pager.querySelector('[data-act="last"]').disabled = l;
      inst.pager.style.display = pages <= 1 ? 'none' : '';
    }
    remember(inst);
  }

  // ── automatic mode ───────────────────────────────────────────────────────
  function hasOwnPager(tbl) {
    if (tbl.closest('[data-own-pager],[data-no-pager],template,.enh-skip')) return true;
    // a page-level "rows per page" select near the table means the page pages it itself
    var box = tbl.parentNode;
    for (var up = 0; up < 3 && box && box !== document.body; up++, box = box.parentNode) {
      var sels = box.querySelectorAll('select');
      for (var i = 0; i < sels.length; i++) {
        var s = sels[i];
        if (s.closest('.enh-bar')) continue;
        var o = s.options, nums = 0, all = false;
        for (var j = 0; j < o.length; j++) {
          var t = (o[j].text || '').trim();
          if (/^\d+\s*(\/\s*page)?$/i.test(t)) nums++;
          else if (/^all$/i.test(t)) all = true;
        }
        if (nums >= 2 && (all || /page|pp|size|rows/i.test((s.id || '') + ' ' + (s.className || '') + ' ' + (s.title || '') + ' ' + (s.getAttribute('aria-label') || '')))) return true;
      }
      if (box.querySelector('[id$="Pag"],[id$="pager"],[id$="Pager"],.pager,.pag')) {
        var pg = box.querySelector('[id$="Pag"],[id$="pager"],[id$="Pager"],.pager,.pag');
        if (!pg.closest('.enh-pager')) return true;
      }
    }
    return false;
  }

  // A plain <table><tr><th>… gets an implicit tbody only; lift an all-<th>
  // first row into a <thead> so it can be sorted on.
  function ensureHead(tbl) {
    if (tbl.tHead) return true;
    var tb = tbl.tBodies && tbl.tBodies[0];
    if (!tb || !tb.rows.length) return false;
    var r = tb.rows[0];
    if (!r.cells.length) return false;
    for (var i = 0; i < r.cells.length; i++) if (r.cells[i].tagName !== 'TH') return false;
    if (tb.rows.length < 2 || !tb.rows[1].querySelector('td')) return false;
    var th = tbl.createTHead();
    th.appendChild(r);
    return true;
  }

  function autoCandidate(tbl) {
    if (tbl.__enh || tbl.__enhSkip) return false;
    if (tbl.parentNode && tbl.parentNode.closest && tbl.parentNode.closest('table')) return false; // nested
    if (!tbl.tBodies || tbl.tBodies.length !== 1) return false;
    if (hasOwnPager(tbl)) { tbl.__enhSkip = true; return false; }
    // forms laid out as tables (Settings etc.) are not data tables
    if (tbl.tBodies[0].querySelector('select,textarea,input:not([type=checkbox]):not([type=radio]):not([type=hidden]):not([type=button]):not([type=submit])')) return false;
    if (tbl.querySelector('td[rowspan]:not([rowspan="1"]),th[rowspan]:not([rowspan="1"])')) return false;
    var rows = tbl.tBodies[0].rows;
    if (rows.length && isWideRow(rows[0]) && rows.length > 1) return false; // grouped by header rows
    var real = 0;
    for (var i = 0; i < rows.length; i++) if (!isWideRow(rows[i])) real++;
    if (real <= AUTO_MIN_ROWS) return false;
    return ensureHead(tbl);
  }

  function enhanceAuto(tbl) {
    if (autoCandidate(tbl)) window.enhanceTable(tbl, { sort: true, filter: true, paginate: true });
  }

  function scan(root) {
    root = root || document;
    root.querySelectorAll('table.enh-table-full').forEach(function (t) {
      if (!t.__enh) window.enhanceTable(t, { sort: true, filter: true, paginate: true,
        pageSize: parseInt(t.dataset.pageSize || String(DEFAULT_SIZE), 10) });
    });
    root.querySelectorAll('table.enh-table-sort-filter').forEach(function (t) {
      if (!t.__enh) window.enhanceTable(t, { sort: true, filter: true, paginate: false });
    });
    root.querySelectorAll('table').forEach(enhanceAuto);
  }
  window.autoEnhanceTables = scan;

  // Rows of an enhanced table changed under us (page code re-filled or appended)?
  function stale(tbl) {
    var inst = tbl.__enh, tb = tbl.tBodies && tbl.tBodies[0];
    if (!inst || !tb) return false;
    if (tb !== inst.tbody || tb.rows.length !== inst.rowCount) return true;
    for (var i = 0; i < tb.rows.length; i++) if (tb.rows[i].__enhInst !== inst) return true;
    return false;
  }

  function onMutations(records) {
    var touched = new Set();
    for (var i = 0; i < records.length; i++) {
      var rec = records[i], t = rec.target;
      var host = t.nodeType === 1 ? t : t.parentNode;
      var tbl = host && host.closest && host.closest('table');
      if (tbl) touched.add(tbl);
      for (var j = 0; j < rec.addedNodes.length; j++) {
        var n = rec.addedNodes[j];
        if (n.nodeType !== 1) continue;
        if (n.tagName === 'TABLE') touched.add(n);
        else if (n.querySelectorAll) n.querySelectorAll('table').forEach(function (x) { touched.add(x); });
      }
    }
    touched.forEach(function (tbl) {
      if (!tbl.isConnected) return;
      if (tbl.__enh) { if (stale(tbl)) window.enhanceTable(tbl, tbl.__enh.opts); }
      else if (tbl.__enhPending) window.enhanceTable(tbl, tbl.__enhPending);
      else if (tbl.classList.contains('enh-table-full') || tbl.classList.contains('enh-table-sort-filter')) scan(tbl.parentNode);
      else enhanceAuto(tbl);
    });
  }

  function start() {
    scan(document);
    if (window.MutationObserver && document.body) {
      new MutationObserver(onMutations).observe(document.body, { childList: true, subtree: true });
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
