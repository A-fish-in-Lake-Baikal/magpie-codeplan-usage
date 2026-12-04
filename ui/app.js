// 「用量分析」看板：数据全部由本机服务（server.mjs）转发 console API 得到。
// 页面本身同源，只带本次启动的 x-cp-key；token 从不出现在这里。
(() => {
  const KEY = String(window.__CP_KEY__ || '');
  const $ = (sel) => document.querySelector(sel);

  const state = {
    hasToken: false,
    loading: false,
    payload: null,
    error: '',
  };

  // ---------- helpers ----------
  const get = (o, path) => path.split('.').reduce((x, k) => (x == null ? undefined : x[k]), o);
  const num = (v) => (typeof v === 'number' && isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && isFinite(Number(v)) ? Number(v) : null);
  const unwrap = (x) => {
    // 兼容 {code,data} 信封与直接对象
    if (x && typeof x === 'object' && typeof x.code === 'number' && 'data' in x) return x.data;
    return x;
  };
  const pick = (o, paths) => {
    for (const p of paths) {
      const v = num(get(o, p));
      if (v != null) return v;
    }
    return null;
  };
  const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ESC_MAP[c]);

  const fmtInt = (n) => (n == null ? '—' : Math.round(n).toLocaleString('zh-CN'));
  const fmtTokens = (n) => {
    if (n == null) return '—';
    const a = Math.abs(n);
    if (a >= 1e8) return (n / 1e8).toFixed(2).replace(/\.?0+$/, '') + ' 亿';
    if (a >= 1e4) return (n / 1e4).toFixed(1).replace(/\.0$/, '') + ' 万';
    return fmtInt(n);
  };
  const fmtMoney = (n) => (n == null ? '—' : '¥' + n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const fmtPct = (n, digits = 1) => (n == null ? '—' : (n * 100).toFixed(digits).replace(/\.0$/, '') + '%');
  const fmtDur = (sec) => {
    if (sec == null) return '—';
    const h = sec / 3600;
    return h >= 1 ? h.toFixed(1).replace(/\.0$/, '') + ' 小时' : Math.round(sec / 60) + ' 分钟';
  };
  const prettyDate = (iso) => {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d)) return '—';
    const p = (x) => String(x).padStart(2, '0');
    return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };

  async function api(path, opts = {}) {
    let r;
    try {
      r = await fetch(path, {
        ...opts,
        headers: { 'x-cp-key': KEY, ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...(opts.headers || {}) },
      });
    } catch (e) {
      return { error: `连不上本机看板服务（${e?.message || e}）` };
    }
    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { error: text.slice(0, 200) }; }
    if (!r.ok && !data.error) data.error = `HTTP ${r.status}`;
    if (r.status === 403 && /not this page/.test(data.error || '')) {
      // 服务重启过（换了一枚 page key），当前页面还是旧的：重载一次拿新页面。
      // 插件页是不透明 origin，storage 可能直接抛 SecurityError，所以不用 sessionStorage。
      if (!api.reloaded) {
        api.reloaded = true;
        setBanner('看板服务已重启，正在重新加载页面…', 'warn');
        setTimeout(() => location.reload(), 800);
        return { error: '看板服务已重启，正在重新加载页面…' };
      }
      data.error = '看板服务与页面不同步：请关闭这个页面再重新打开「用量分析」。';
    }
    return data;
  }

  // ---------- banner / empty ----------
  function setBanner(msg, kind = 'warn', canFix = false) {
    const b = $('#banner');
    if (!msg) { b.hidden = true; b.replaceChildren(); return; }
    b.hidden = false;
    b.className = 'banner' + (kind === 'bad' ? ' bad' : '');
    b.replaceChildren();
    const span = document.createElement('span');
    span.textContent = msg;
    b.append(span);
    if (canFix) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ghost bBtn';
      btn.textContent = '更新 token';
      btn.onclick = openSettings;
      b.append(btn);
    }
  }

  function showEmpty(on) {
    $('#empty').hidden = !on;
    $('#main').querySelectorAll('.kpis, .charts, .grid2, .quotaCard, .card').forEach((e) => { e.style.display = on ? 'none' : ''; });
  }

  // 页面里任何脚本错误 / 请求失败都要看得见，而不是点了没反应。
  window.addEventListener('error', (e) => setBanner(`脚本错误：${e.message}`, 'bad'));
  window.addEventListener('unhandledrejection', (e) => {
    const why = e.reason && (e.reason.message || e.reason);
    setBanner(`请求失败：${why}`, 'bad');
  });

  // ---------- KPI ----------
  function kpi(label, value, hint) {
    const d = document.createElement('div');
    d.className = 'kpi';
    d.innerHTML = `<div class="k">${esc(label)}</div><div class="v">${esc(value)}</div><div class="h">${esc(hint || '')}</div>`;
    return d;
  }

  function renderKpis(sections) {
    const box = $('#kpis');
    box.replaceChildren();
    const s = unwrap(sections.summary && sections.summary.ok ? sections.summary.data : null);
    if (!s) {
      box.append(kpi('数据', '—', sections.summary?.error || 'summary 读取失败'));
      return;
    }
    const cost = pick(s, ['cost.total_cny', 'cost.total', 'cost_amount']);
    const tokens = pick(s, ['token.total', 'token_usage']);
    const requests = pick(s, ['request_count.total', 'request_count']);
    const sessions = pick(s, ['sessions.total', 'session_count']);
    const dau = pick(s, ['dau.avg', 'dau.value', 'dau']);
    const wau = pick(s, ['wau.value', 'wau']);
    const mau = pick(s, ['mau.value', 'mau']);
    const perCost = pick(s, ['per_capita.cost', 'per_capita_cost']);
    const perReq = pick(s, ['per_capita.daily_requests', 'per_capita_daily_requests']);
    const perTok = pick(s, ['per_capita.daily_tokens', 'per_capita_daily_tokens']);
    const lines = pick(s, ['code_lines.total', 'code_line_breakdown.total']);
    const added = pick(s, ['code_lines.added', 'code_line_breakdown.added']);
    const removed = pick(s, ['code_lines.removed', 'code_line_breakdown.removed']);
    const commits = pick(s, ['commit_count.total', 'commit_count']);
    const acc = pick(s, ['edit_decisions.accept', 'edit_decision_breakdown.accepted']);
    const rej = pick(s, ['edit_decisions.reject', 'edit_decision_breakdown.rejected']);
    const active = pick(s, ['active_time.total_seconds', 'active_time_seconds']);
    const p90 = pick(s, ['request_count.p90', 'request_count_p90']);

    box.append(kpi('费用', fmtMoney(cost), '所选区间合计'));
    box.append(kpi('Token', fmtTokens(tokens), '输入 + 输出 + 缓存'));
    box.append(kpi('请求', fmtInt(requests), p90 != null ? `P90 ${fmtInt(p90)}` : ''));
    box.append(kpi('会话', fmtInt(sessions), active != null ? `活跃 ${fmtDur(active)}` : ''));
    box.append(kpi('活跃用户', dau != null ? fmtInt(dau) : '—', `DAU 均值 · WAU ${fmtInt(wau)} · MAU ${fmtInt(mau)}`));
    box.append(kpi('人均成本', fmtMoney(perCost), perReq != null ? `日人均 ${fmtInt(perReq)} 请求` : ''));
    box.append(kpi('人均日 Token', fmtTokens(perTok), ''));
    const rate = acc != null && rej != null && acc + rej > 0 ? acc / (acc + rej) : null;
    box.append(kpi('编辑接受率', rate != null ? fmtPct(rate, 1) : '—', `接受 ${fmtInt(acc)} · 拒绝 ${fmtInt(rej)}`));
    box.append(kpi('代码行', fmtTokens(lines), added != null || removed != null ? `+${fmtInt(added)} / −${fmtInt(removed)}` : ''));
    box.append(kpi('提交', fmtInt(commits), '所选区间'));
  }

  // ---------- quota ----------
  function renderQuota(sections) {
    const card = $('#quotaCard');
    const m = unwrap(sections.monthlyQuota && sections.monthlyQuota.ok ? sections.monthlyQuota.data : null);
    if (!m) { card.hidden = true; return; }
    const used = pick(m, ['monthly_cost_cny', 'monthlyCostCny']);
    const quota = pick(m, ['monthly_quota_cny', 'monthlyQuotaCny']);
    const rawRate = pick(m, ['utilization_rate', 'utilizationRate']);
    if (used == null && quota == null) { card.hidden = true; return; }
    const rate = rawRate != null ? (rawRate > 2 ? rawRate / 100 : rawRate) : (quota ? used / quota : 0);
    card.hidden = false;
    $('#quotaMonth').textContent = m.month || m.monthLabel || '本月';
    const fill = $('#quotaFill');
    fill.style.width = `${Math.min(100, Math.max(0, rate * 100))}%`;
    fill.className = rate >= 0.9 ? 'bad' : rate >= 0.7 ? 'warn' : '';
    $('#quotaUsed').textContent = `已用 ${fmtMoney(used)}（${fmtPct(rate, 1)}）`;
    $('#quotaLeft').textContent = quota != null ? `额度 ${fmtMoney(quota)} · 剩 ${fmtMoney(Math.max(0, quota - (used || 0)))}` : '';
    card.title = '所有数据均按当前自然月累计。';
  }

  // ---------- charts ----------
  function yGrid(max, height, pad, W = 600) {
    let out = '';
    for (let i = 0; i <= 4; i++) {
      const y = pad.top + (height - pad.top - pad.bottom) * (i / 4);
      out += `<line x1="${pad.left}" y1="${y}" x2="${W - pad.right}" y2="${y}" stroke="currentColor" stroke-opacity=".08" stroke-width="1"/>`;
    }
    return out;
  }

  function drawTokenChart(points) {
    const el = $('#tokenChart');
    const pad = { left: 8, right: 8, top: 14, bottom: 26 };
    const H = 168, W = 600;
    if (!points.length) { el.innerHTML = '<p class="muted">没有趋势数据</p>'; return; }
    const series = [ ['input', 'var(--in)'], ['output', 'var(--out)'], ['cache_read', 'var(--cr)'], ['cache_creation', 'var(--cw)'] ];
    const totals = points.map((p) => series.reduce((n, [k]) => n + (num(p[k]) || 0), 0));
    const max = Math.max(1, ...totals);
    const bw = (W - pad.left - pad.right) / points.length;
    const barW = Math.max(2, bw * 0.62);
    let bars = '';
    points.forEach((p, i) => {
      let y = H - pad.bottom;
      const x = pad.left + bw * i + (bw - barW) / 2;
      for (const [k, color] of series) {
        const v = num(p[k]) || 0;
        if (!v) continue;
        const h = (v / max) * (H - pad.top - pad.bottom);
        y -= h;
        bars += `<rect x="${x}" y="${y}" width="${barW}" height="${h}" style="fill:${color}" rx="1"><title>${esc(p.date)} ${k}: ${fmtInt(v)}</title></rect>`;
      }
    });
    const step = Math.ceil(points.length / 8);
    const labels = points.filter((_, i) => i % step === 0 || i === points.length - 1)
      .map((p) => {
        const i = points.indexOf(p);
        const x = pad.left + bw * i + bw / 2;
        return `<text x="${x}" y="${H - 8}" text-anchor="middle" font-size="10" fill="currentColor" opacity=".55">${esc(String(p.date || '').slice(5))}</text>`;
      }).join('');
    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${yGrid(max, H, pad)}${bars}${labels}</svg>`;
  }

  function drawCostChart(points) {
    const el = $('#costChart');
    const pad = { left: 8, right: 8, top: 14, bottom: 26 };
    const H = 168, W = 600;
    if (!points.length) { el.innerHTML = '<p class="muted">没有趋势数据</p>'; return; }
    const vals = points.map((p) => num(p.value) ?? 0);
    const max = Math.max(1, ...vals);
    const n = vals.length;
    const px = (i) => pad.left + (W - pad.left - pad.right) * (n === 1 ? 0.5 : i / (n - 1));
    const py = (v) => H - pad.bottom - (v / max) * (H - pad.top - pad.bottom);
    const line = vals.map((v, i) => `${i ? 'L' : 'M'}${px(i)},${py(v)}`).join(' ');
    const area = `${line} L${px(n - 1)},${H - pad.bottom} L${px(0)},${H - pad.bottom} Z`;
    const step = Math.ceil(n / 8);
    const labels = points.filter((_, i) => i % step === 0 || i === n - 1).map((p) => {
      const i = points.indexOf(p);
      return `<text x="${px(i)}" y="${H - 8}" text-anchor="middle" font-size="10" fill="currentColor" opacity=".55">${esc(String(p.date || '').slice(5))}</text>`;
    }).join('');
    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
      <defs><linearGradient id="cg" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" style="stop-color:var(--cost)" stop-opacity=".28"/><stop offset="1" style="stop-color:var(--cost)" stop-opacity="0"/>
      </linearGradient></defs>
      ${yGrid(max, H, pad, W)}
      <path d="${area}" fill="url(#cg)"/>
      <path d="${line}" fill="none" style="stroke:var(--cost)" stroke-width="2" stroke-linejoin="round"/>
      ${points.map((p, i) => `<circle cx="${px(i)}" cy="${py(vals[i])}" r="2.5" style="fill:var(--cost)"><title>${esc(p.date)} ¥${vals[i].toFixed(2)}</title></circle>`).join('')}
      ${labels}
    </svg>`;
  }

  // ---------- tables ----------
  const LABELS = {
    model: '模型', user_name: '用户', user_id: '用户 ID', nickname: '用户', version: '版本', source: '来源',
    client_type: '客户端', value: '数值', total: '合计', ratio: '占比', count: '数量', cost: '费用',
    input: '输入', output: '输出', cache_read: '缓存读', cache_creation: '缓存写', date: '日期',
    month: '月份', name: '名称', requests: '请求', tokens: 'Token',
    display_name: '显示名', model_key: '模型 key', status: '状态', enabled: '启用',
  };
  const labelOf = (k) => LABELS[k] || k;

  function tableFromRows(rows, columns, opts = {}) {
    const t = document.createElement('table');
    const thead = document.createElement('thead');
    const tr = document.createElement('tr');
    for (const c of columns) {
      const th = document.createElement('th');
      th.textContent = c.label || labelOf(c.key);
      if (c.num) th.className = 'num';
      tr.append(th);
    }
    thead.append(tr);
    const tbody = document.createElement('tbody');
    for (const row of rows) {
      const tr2 = document.createElement('tr');
      for (const c of columns) {
        const td = document.createElement('td');
        const v = c.get ? c.get(row) : row[c.key];
        td.textContent = c.fmt ? c.fmt(v, row) : (v == null || v === '' ? '—' : String(v));
        if (c.num) td.className = 'num';
        if (c.key === 'model') td.className = 'model';
        tr2.append(td);
      }
      tbody.append(tr2);
    }
    t.append(thead, tbody);
    return t;
  }

  function renderTable(target, table, emptyText) {
    const el = $(target);
    if (!table) { el.innerHTML = `<p class="muted">${esc(emptyText || '没有数据')}</p>`; return; }
    el.replaceChildren(table);
  }

  function usageRows(section) {
    const d = unwrap(section && section.ok ? section.data : null);
    if (!d) return { rows: [], total: null };
    const list = Array.isArray(d.list) ? d.list : Array.isArray(d.items) ? d.items : Array.isArray(d) ? d : [];
    return { rows: list, total: num(d.total) };
  }

  // 把 usage 明细行按某个键聚合（token / 费用 / 输入 / 输出 / 缓存读），token 降序。
  function aggUsage(rows, keyOf) {
    const map = new Map();
    for (const r of rows) {
      if (!r) continue;
      const name = String(keyOf(r) || '—');
      const cur = map.get(name) || { name, tokens: 0, cost: 0, input: 0, output: 0, cache_read: 0 };
      cur.tokens += num(r.value) || 0;
      cur.cost += num(r.details?.cost) || 0;
      cur.input += num(r.details?.input) || 0;
      cur.output += num(r.details?.output) || 0;
      cur.cache_read += num(r.details?.cache_read) || 0;
      map.set(name, cur);
    }
    return [...map.values()].sort((a, b) => b.tokens - a.tokens);
  }

  function renderTables(sections) {
    // 模型构成
    const comp = unwrap(sections.composition && sections.composition.ok ? sections.composition.data : null);
    const items = comp && Array.isArray(comp.items) ? comp.items : [];
    const grand = pick(comp, ['grand_total']) ?? items.reduce((n, x) => n + (num(x.total) || 0), 0);
    $('#compTotal').textContent = grand ? `合计 ${fmtTokens(grand)} Token` : '';
    const compTable = items.length ? tableFromRows(items.slice(0, 15), [
      { key: 'model', label: '模型' },
      { key: 'total', label: 'Token', num: true, fmt: (v) => fmtTokens(num(v)) },
      { key: 'share', label: '占比', num: true, get: (r) => (grand && num(r.total) != null ? num(r.total) / grand : null), fmt: (v) => fmtPct(v, 1) },
      { key: 'input', label: '输入', num: true, fmt: (v) => fmtTokens(num(v)) },
      { key: 'output', label: '输出', num: true, fmt: (v) => fmtTokens(num(v)) },
      { key: 'cache_read', label: '缓存读', num: true, fmt: (v) => fmtTokens(num(v)) },
    ]) : null;
    renderTable('#composition', compTable, sections.composition?.error || '没有模型构成数据');

    // usage 返回的是「按天 × 用户 × 模型」的明细行，这里按模型聚合
    const um = usageRows(sections.usageModels);
    const modelAgg = aggUsage(um.rows, (r) => r.model);
    const modelSum = modelAgg.reduce((n, r) => n + r.tokens, 0);
    $('#modelsTotal').textContent = modelSum ? `合计 ${fmtTokens(modelSum)}` : '';
    const umTable = modelAgg.length ? tableFromRows(modelAgg.slice(0, 15), [
      { key: 'name', label: '模型' },
      { key: 'tokens', label: 'Token', num: true, fmt: (v) => fmtTokens(v) },
      { key: 'cost', label: '费用', num: true, fmt: (v) => fmtMoney(v) },
      { key: 'input', label: '输入', num: true, fmt: (v) => fmtTokens(v) },
      { key: 'output', label: '输出', num: true, fmt: (v) => fmtTokens(v) },
      { key: 'cache_read', label: '缓存读', num: true, fmt: (v) => fmtTokens(v) },
    ]) : null;
    renderTable('#usageModels', umTable, sections.usageModels?.error || '没有模型用量');

    // 用户 Top：同一批明细行按用户聚合
    const uu = usageRows(sections.usageUsers);
    const userAgg = aggUsage(uu.rows, (r) => r.user_name || r.nickname || r.user_id);
    const userSum = userAgg.reduce((n, r) => n + r.tokens, 0);
    $('#usersTotal').textContent = userSum ? `合计 ${fmtTokens(userSum)}` : '';
    const uuTable = userAgg.length ? tableFromRows(userAgg.slice(0, 12), [
      { key: 'name', label: '用户' },
      { key: 'tokens', label: 'Token', num: true, fmt: (v) => fmtTokens(v) },
      { key: 'cost', label: '费用', num: true, fmt: (v) => fmtMoney(v) },
      { key: 'input', label: '输入', num: true, fmt: (v) => fmtTokens(v) },
      { key: 'output', label: '输出', num: true, fmt: (v) => fmtTokens(v) },
    ]) : null;
    renderTable('#usageUsers', uuTable, sections.usageUsers?.error || '没有用户用量');

    // 版本
    const vd = unwrap(sections.versions && sections.versions.ok ? sections.versions.data : null);
    const vitems = vd && Array.isArray(vd.items) ? vd.items : [];
    const vtotal = pick(vd, ['total']) ?? vitems.reduce((n, x) => n + (num(x.count) || 0), 0);
    const vTable = vitems.length ? tableFromRows(vitems, [
      { key: 'version', label: '版本' },
      { key: 'count', label: '数量', num: true, fmt: (v) => fmtInt(num(v)) },
      { key: 'ratio', label: '占比', num: true, fmt: (v) => { const r = num(v); return r == null ? '—' : r > 2 ? r.toFixed(1) + '%' : fmtPct(r, 1); } },
      { key: 'bar', label: '', get: (r) => (vtotal && num(r.count) != null ? num(r.count) / vtotal : 0) },
    ]) : null;
    if (vTable) {
      // 末列换成进度条
      vTable.querySelectorAll('tbody tr').forEach((tr, i) => {
        const td = tr.lastElementChild;
        const ratio = vtotal ? (num(vitems[i].count) || 0) / vtotal : 0;
        td.className = 'barCell';
        td.innerHTML = `<div class="b"><i style="width:${Math.max(1, ratio * 100)}%"></i></div>`;
      });
      $('#versions').replaceChildren(vTable);
      $('#miscNote').textContent = vtotal ? `共 ${fmtInt(vtotal)} 次` : '';
    } else {
      renderTable('#versions', null, sections.versions?.error || '没有版本数据');
    }

    // 客户端 chips
    const cl = unwrap(sections.clients && sections.clients.ok ? sections.clients.data : null);
    const list = (cl && (Array.isArray(cl.list) ? cl.list : Array.isArray(cl) ? cl : [])) || [];
    const chips = $('#clients');
    chips.replaceChildren();
    for (const c of list.slice(0, 24)) {
      const text = typeof c === 'string' ? c : (c.name || c.client || c.type || c.label || c.id || JSON.stringify(c));
      const b = document.createElement('span');
      b.className = 'chip';
      b.textContent = text;
      chips.append(b);
    }

    // 模型分组（形状未知：扁平对象表格，复杂的留给原始数据）
    const mg = unwrap(sections.modelGroups && sections.modelGroups.ok ? sections.modelGroups.data : null);
    const groups = (mg && (Array.isArray(mg.model_groups) ? mg.model_groups : Array.isArray(mg) ? mg : [])) || [];
    $('#groupsNote').textContent = groups.length ? `${groups.length} 个分组` : '';
    if (groups.length && groups.every((g) => g && typeof g === 'object' && Object.values(g).every((v) => v == null || typeof v === 'string' || typeof v === 'number'))) {
      const keys = [...new Set(groups.flatMap((g) => Object.keys(g)))].filter((k) => k !== '').slice(0, 6);
      renderTable('#modelGroups', tableFromRows(groups.slice(0, 30), keys.map((k) => ({
        key: k, num: groups.some((g) => typeof g[k] === 'number'),
        fmt: (v) => (typeof v === 'number' ? fmtInt(v) : v),
      }))), '');
    } else {
      renderTable('#modelGroups', null, groups.length ? '分组结构较复杂，见「原始数据」' : (sections.modelGroups?.error || '没有分组数据'));
    }
  }

  // ---------- raw ----------
  function renderRaw(sections) {
    const box = $('#raw');
    box.replaceChildren();
    for (const [name, sec] of Object.entries(sections || {})) {
      const det = document.createElement('details');
      const sum = document.createElement('summary');
      sum.textContent = `${name} · ${sec.ok ? 'ok' : '失败'}`;
      det.append(sum);
      const pre = document.createElement('pre');
      pre.textContent = sec.ok ? JSON.stringify(sec.data, null, 2) : String(sec.error || '');
      det.append(pre);
      box.append(det);
    }
  }

  // ---------- load ----------
  async function load() {
    if (state.loading) return;
    state.loading = true;
    $('#reload').disabled = true;
    $('#updatedAt').textContent = '加载中…';
    try {
      const res = await api('/api/overview');
      if (res.error && !res.sections) {
        setBanner(res.error, 'bad', true);
        state.error = res.error;
        $('#updatedAt').textContent = '读取失败';
        return;
      }
      state.payload = res;
      state.error = res.error || '';
      const sections = res.sections || {};
      renderKpis(sections);
      renderQuota(sections);
      const trendT = unwrap(sections.trendTokens?.ok ? sections.trendTokens.data : null);
      drawTokenChart(unwrapArrayPoints(trendT));
      const trendC = unwrap(sections.trendCost?.ok ? sections.trendCost.data : null);
      drawCostChart(unwrapArrayPoints(trendC));
      renderTables(sections);
      renderRaw(sections);
      showEmpty(false);
      const failed = Object.entries(sections).filter(([, s]) => !s.ok).length;
      if (state.error) setBanner(state.error, 'bad', true);
      else if (failed) setBanner(`${failed} 个接口读取失败，其余已显示（详见「原始数据」）。`, 'warn');
      else setBanner('');
      const label = res.range?.startDate && res.range?.endDate
        ? `${res.range.startDate.slice(0, 7)} 自然月 · ${res.range.startDate} ~ ${res.range.endDate}`
        : '本月累计';
      $('#monthRange').textContent = label;
      $('#updatedAt').textContent = `更新于 ${prettyDate(res.fetchedAt)} · ${label}`;
    } catch (e) {
      console.error('[dashboard] load failed', e);
      setBanner(`请求失败：${e?.message || e}`, 'bad');
      $('#updatedAt').textContent = '读取失败';
    } finally {
      state.loading = false;
      $('#reload').disabled = false;
    }
  }

  function unwrapArrayPoints(d) {
    if (!d) return [];
    if (Array.isArray(d.points)) return d.points;
    if (Array.isArray(d)) return d;
    return [];
  }

  // ---------- settings ----------
  function openSettings() {
    $('#settings').showModal();
    $('#settingsErr').hidden = true;
    $('#tokenInput').value = '';
    $('#cookieInput').value = '';
    const diag = $('#diag');
    if (diag) diag.textContent = `${location.href} · 页面 key ${KEY ? '已注入' : '缺失'} · ${state.hasToken ? '已有 token' : '无 token'}`;
    $('#tokenInput').focus();
  }

  async function saveSettings() {
    const token = $('#tokenInput').value.trim();
    const cookie = $('#cookieInput').value.trim();
    const err = $('#settingsErr');
    err.hidden = true;
    if (!token && !state.hasToken) { err.textContent = '请粘贴 wps_console_token。'; err.hidden = false; return; }
    const btn = $('#saveToken');
    btn.disabled = true;
    btn.textContent = '验证中…';
    try {
      const body = {};
      if (token) body.token = token;
      if (cookie) body.cookie = cookie;
      const r = await api('/api/config', { method: 'POST', body: JSON.stringify(body) });
      if (!r.ok) {
        err.textContent = r.error || '验证失败（服务没有说原因）';
        err.hidden = false;
        return;
      }
      state.hasToken = !!r.hasToken;
      $('#settings').close();
      await refreshState();
      await load();
    } catch (e) {
      err.textContent = `保存失败：${e?.message || e}`;
      err.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = '保存并验证';
    }
  }

  async function clearSettings() {
    await api('/api/config', { method: 'DELETE' });
    state.hasToken = false;
    $('#settings').close();
    showEmpty(true);
    setBanner('已清除本机保存的 token。', 'warn');
  }

  async function refreshState() {
    const st = await api('/api/state');
    state.hasToken = !!st.hasToken;
    if (st.configFile) $('#configPath').textContent = st.configFile;
    const host = (() => { try { return new URL(st.base).host; } catch { return 'codeplan'; } })();
    $('#baseHost').textContent = host;
    return st;
  }

  // ---------- wire ----------
  $('#reload').onclick = () => { if (state.hasToken) load(); else openSettings(); };
  $('#openSettings').onclick = openSettings;
  $('#emptySettings').onclick = openSettings;
  $('#saveToken').onclick = saveSettings;
  $('#clearToken').onclick = clearSettings;
  $('#cancelSettings').onclick = () => $('#settings').close();
  $('#settings').addEventListener('close', () => {});

  (async () => {
    const st = await refreshState().catch(() => null);
    // 页面版本与服务端 ui 版本不一致（插件代码更新过）：自动重载一次，别让旧代码一直跑。
    if (st && st.ui && String(window.__CP_UI__ || '') !== String(st.ui) && !api.uiReloaded) {
      api.uiReloaded = true;
      setBanner('看板已更新，正在重新加载…', 'warn');
      setTimeout(() => location.reload(), 600);
      return;
    }
    if (!st || !st.hasToken) {
      showEmpty(true);
      renderKpis({});
      return;
    }
    showEmpty(false);
    await load();
  })();
})();
