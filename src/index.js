const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'"
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...SECURITY_HEADERS
    }
  });
}

function buildCdf(p50, p95, p99) {
  const pts = [
    { t: 0, p: 0 },
    { t: p50, p: 0.5 },
    { t: p95, p: 0.95 },
    { t: p99, p: 0.99 }
  ];
  const tailRate = Math.log(0.05 / 0.01) / Math.max(1e-6, p99 - p95);

  function cdf(t) {
    if (t <= 0) return 0;
    if (t <= p99) {
      for (let i = 1; i < pts.length; i++) {
        if (t <= pts[i].t) {
          const prev = pts[i - 1];
          const next = pts[i];
          const frac = (t - prev.t) / Math.max(1e-6, next.t - prev.t);
          return prev.p + frac * (next.p - prev.p);
        }
      }
    }
    return 1 - 0.01 * Math.exp(-tailRate * (t - p99));
  }

  function quantile(q) {
    if (q <= 0) return 0;
    if (q <= 0.99) {
      for (let i = 1; i < pts.length; i++) {
        if (q <= pts[i].p) {
          const prev = pts[i - 1];
          const next = pts[i];
          const frac = (q - prev.p) / Math.max(1e-9, next.p - prev.p);
          return prev.t + frac * (next.t - prev.t);
        }
      }
    }
    return p99 + Math.log(0.01 / Math.max(1e-9, 1 - q)) / tailRate;
  }

  return { cdf, quantile };
}

function evaluateHedge(model, delayMs, maxHedges) {
  const { cdf, quantile } = model;
  const surv = (t) => 1 - cdf(t);

  function hedgedCdf(t) {
    if (t <= 0) return 0;
    let s = surv(t);
    for (let i = 1; i <= maxHedges; i++) {
      const shifted = t - i * delayMs;
      if (shifted > 0) {
        s *= surv(shifted);
      }
    }
    return 1 - s;
  }

  function hedgedQuantile(target) {
    let lo = 0;
    let hi = quantile(0.999);
    for (let iter = 0; iter < 48; iter++) {
      const mid = (lo + hi) / 2;
      if (hedgedCdf(mid) < target) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    return hi;
  }

  let extraLoad = 0;
  for (let i = 1; i <= maxHedges; i++) {
    extraLoad += surv(i * delayMs);
  }

  return {
    delayMs: Number(delayMs.toFixed(1)),
    hedgedP50: Number(hedgedQuantile(0.5).toFixed(1)),
    hedgedP95: Number(hedgedQuantile(0.95).toFixed(1)),
    hedgedP99: Number(hedgedQuantile(0.99).toFixed(1)),
    extraLoadPct: Number((extraLoad * 100).toFixed(2)),
    amplification: Number((1 + extraLoad).toFixed(4))
  };
}

function computeAnalysis(input) {
  const p50 = Number(input.p50Ms);
  const p95 = Number(input.p95Ms);
  const p99 = Number(input.p99Ms);
  const qps = Number(input.qps);
  const costPer1k = Number(input.costPer1k);
  const hedgeDelayMs = Number(input.hedgeDelayMs);
  const maxHedges = Math.max(1, Math.min(3, Math.round(Number(input.maxHedges || 1))));
  const errorRatePct = Math.max(0, Math.min(50, Number(input.errorRatePct || 0)));

  if (!Number.isFinite(p50) || !Number.isFinite(p95) || !Number.isFinite(p99) || p50 <= 0 || p95 <= p50 || p99 <= p95) {
    return { error: 'Latency percentiles must satisfy 0 < p50 < p95 < p99.' };
  }
  if (!Number.isFinite(qps) || qps <= 0) {
    return { error: 'QPS must be a positive number.' };
  }
  if (!Number.isFinite(costPer1k) || costPer1k < 0) {
    return { error: 'Cost per 1,000 requests must be >= 0.' };
  }
  if (!Number.isFinite(hedgeDelayMs) || hedgeDelayMs <= 0) {
    return { error: 'Hedge delay must be a positive number (ms).' };
  }

  const model = buildCdf(p50, p95, p99);
  const current = evaluateHedge(model, hedgeDelayMs, maxHedges);

  const monthlyReqs = qps * 2592000;
  const baseMonthlyCost = (monthlyReqs / 1000) * costPer1k;
  const hedgedMonthlyCost = baseMonthlyCost * current.amplification;
  const extraMonthlyCost = hedgedMonthlyCost - baseMonthlyCost;
  const effectiveQps = qps * current.amplification;

  const p95SavedMs = Math.max(0, p95 - current.hedgedP95);
  const p99SavedMs = Math.max(0, p99 - current.hedgedP99);
  const p95SavedPct = (p95SavedMs / p95) * 100;
  const p99SavedPct = (p99SavedMs / p99) * 100;

  const errProb = errorRatePct / 100;
  const hedgeTriggerProb = 1 - model.cdf(hedgeDelayMs);
  const hedgedErrProb = errProb * (1 - hedgeTriggerProb) + Math.pow(errProb, maxHedges + 1) * hedgeTriggerProb;

  const sweepTargets = [0.5, 0.75, 0.85, 0.9, 0.95, 0.97, 0.99];
  let bestScore = -Infinity;
  let bestIdx = 0;
  const sweep = sweepTargets.map((q, idx) => {
    const d = model.quantile(q);
    const res = evaluateHedge(model, d, maxHedges);
    const savedPct = ((p99 - res.hedgedP99) / p99) * 100;
    const score = savedPct - res.extraLoadPct * 1.5;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = idx;
    }
    return {
      label: 'p' + Math.round(q * 100),
      delayMs: res.delayMs,
      hedgedP95: res.hedgedP95,
      hedgedP99: res.hedgedP99,
      p99SavedPct: Number(savedPct.toFixed(1)),
      extraLoadPct: res.extraLoadPct,
      extraMonthlyCost: Number((baseMonthlyCost * (res.amplification - 1)).toFixed(2)),
      recommended: false
    };
  });
  sweep[bestIdx].recommended = true;

  return {
    input: { p50Ms: p50, p95Ms: p95, p99Ms: p99, qps, costPer1k, hedgeDelayMs, maxHedges, errorRatePct },
    summary: {
      hedgedP50: current.hedgedP50,
      hedgedP95: current.hedgedP95,
      hedgedP99: current.hedgedP99,
      p95SavedMs: Number(p95SavedMs.toFixed(1)),
      p95SavedPct: Number(p95SavedPct.toFixed(1)),
      p99SavedMs: Number(p99SavedMs.toFixed(1)),
      p99SavedPct: Number(p99SavedPct.toFixed(1)),
      extraLoadPct: current.extraLoadPct,
      effectiveQps: Number(effectiveQps.toFixed(1)),
      baseMonthlyCost: Number(baseMonthlyCost.toFixed(2)),
      hedgedMonthlyCost: Number(hedgedMonthlyCost.toFixed(2)),
      extraMonthlyCost: Number(extraMonthlyCost.toFixed(2)),
      hedgedErrorRatePct: Number((hedgedErrProb * 100).toFixed(3))
    },
    sweep
  };
}

const HTML = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>HedgeCalc — Tail-Latency & Cost Hedging Calculator</title>
<style>
  :root {
    --bg: #0b1020;
    --surface: #121931;
    --surface-2: #192242;
    --border: #27335c;
    --text: #e8eefc;
    --muted: #9aa7cc;
    --accent: #38bdf8;
    --accent-2: #34d399;
    --warn: #fbbf24;
    --danger: #f87171;
  }
  [data-theme="light"] {
    --bg: #f4f7fb;
    --surface: #ffffff;
    --surface-2: #eef2f9;
    --border: #d5dfef;
    --text: #111827;
    --muted: #4b5563;
    --accent: #0284c7;
    --accent-2: #059669;
    --warn: #d97706;
    --danger: #dc2626;
  }
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    max-width: 100%;
    overflow-x: hidden;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
    line-height: 1.5;
  }
  .wrap {
    max-width: 1040px;
    margin: 0 auto;
    padding: 20px 16px 48px;
  }
  header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
    margin-bottom: 20px;
  }
  h1 {
    margin: 0;
    font-size: 1.45rem;
    letter-spacing: -0.02em;
  }
  .sub {
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 0.92rem;
  }
  .btn {
    background: var(--surface-2);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 8px 14px;
    font-size: 0.88rem;
    font-weight: 600;
    cursor: pointer;
  }
  .btn-primary {
    background: var(--accent);
    color: #06121f;
    border-color: transparent;
  }
  .presets {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-bottom: 16px;
  }
  .grid {
    display: grid;
    grid-template-columns: 1fr;
    gap: 16px;
  }
  @media (min-width: 820px) {
    .grid { grid-template-columns: 340px 1fr; }
  }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 16px;
    min-width: 0;
  }
  .card h2 {
    margin: 0 0 12px;
    font-size: 1rem;
  }
  .field {
    margin-bottom: 12px;
  }
  .field label {
    display: block;
    font-size: 0.82rem;
    color: var(--muted);
    margin-bottom: 4px;
  }
  .field input, .field select {
    width: 100%;
    padding: 9px 10px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--text);
    font-size: 0.94rem;
  }
  .row-2 {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px;
  }
  .kpis {
    display: grid;
    grid-template-columns: repeat(2, 1fr);
    gap: 10px;
    margin-bottom: 16px;
  }
  @media (min-width: 600px) {
    .kpis { grid-template-columns: repeat(4, 1fr); }
  }
  .kpi {
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 10px 12px;
  }
  .kpi .k-label {
    font-size: 0.76rem;
    color: var(--muted);
  }
  .kpi .k-val {
    font-size: 1.15rem;
    font-weight: 700;
    margin-top: 2px;
  }
  .kpi .k-sub {
    font-size: 0.75rem;
    color: var(--accent-2);
  }
  .table-wrap {
    width: 100%;
    overflow-x: auto;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.84rem;
  }
  th, td {
    text-align: left;
    padding: 8px 6px;
    border-bottom: 1px solid var(--border);
    white-space: nowrap;
  }
  th { color: var(--muted); font-weight: 600; }
  .badge {
    display: inline-block;
    padding: 2px 7px;
    border-radius: 999px;
    font-size: 0.72rem;
    font-weight: 700;
    background: rgba(52, 211, 153, 0.16);
    color: var(--accent-2);
  }
  .err {
    color: var(--danger);
    font-size: 0.86rem;
    margin-top: 8px;
    display: none;
  }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>HedgeCalc</h1>
      <p class="sub">Model hedged request p95/p99 latency drops, QPS amplification &amp; monthly API cost.</p>
    </div>
    <button class="btn" id="themeBtn" type="button">Toggle Theme</button>
  </header>

  <div class="presets">
    <button class="btn" type="button" data-preset="api">Enrichment API (p99 1.1s)</button>
    <button class="btn" type="button" data-preset="whois">WHOIS Telemetry (p99 28s)</button>
    <button class="btn" type="button" data-preset="edge">Edge LLM Shard (p99 4.5s)</button>
  </div>

  <div class="grid">
    <form class="card" id="calcForm">
      <h2>Workload &amp; Hedge Policy</h2>
      <div class="row-2">
        <div class="field"><label for="p50Ms">p50 Latency (ms)</label><input id="p50Ms" type="number" step="any" value="120" required></div>
        <div class="field"><label for="p95Ms">p95 Latency (ms)</label><input id="p95Ms" type="number" step="any" value="420" required></div>
      </div>
      <div class="row-2">
        <div class="field"><label for="p99Ms">p99 Latency (ms)</label><input id="p99Ms" type="number" step="any" value="1100" required></div>
        <div class="field"><label for="hedgeDelayMs">Hedge Delay (ms)</label><input id="hedgeDelayMs" type="number" step="any" value="360" required></div>
      </div>
      <div class="row-2">
        <div class="field"><label for="qps">Traffic (QPS)</label><input id="qps" type="number" step="any" value="250" required></div>
        <div class="field"><label for="costPer1k">Cost / 1k req ($)</label><input id="costPer1k" type="number" step="any" value="0.40" required></div>
      </div>
      <div class="row-2">
        <div class="field"><label for="maxHedges">Max Hedges</label><select id="maxHedges"><option value="1" selected>1 backup</option><option value="2">2 backups</option><option value="3">3 backups</option></select></div>
        <div class="field"><label for="errorRatePct">Error Rate (%)</label><input id="errorRatePct" type="number" step="any" value="0.5" required></div>
      </div>
      <button class="btn btn-primary" type="submit" style="width:100%">Calculate Hedge Impact</button>
      <div class="err" id="errBox"></div>
    </form>

    <div class="card">
      <h2>Computed Tail &amp; Cost Impact</h2>
      <div class="kpis">
        <div class="kpi"><div class="k-label">Hedged p99</div><div class="k-val" id="kP99">—</div><div class="k-sub" id="kP99Sub">—</div></div>
        <div class="kpi"><div class="k-label">Hedged p95</div><div class="k-val" id="kP95">—</div><div class="k-sub" id="kP95Sub">—</div></div>
        <div class="kpi"><div class="k-label">Extra QPS</div><div class="k-val" id="kQps">—</div><div class="k-sub" id="kQpsSub">—</div></div>
        <div class="kpi"><div class="k-label">Extra $/mo</div><div class="k-val" id="kCost">—</div><div class="k-sub" id="kCostSub">—</div></div>
      </div>
      <h2 style="margin-top:8px">Hedge Delay Sweep (Pareto Frontier)</h2>
      <div class="table-wrap">
        <table>
          <thead>
            <tr><th>Delay</th><th>ms</th><th>p95</th><th>p99</th><th>p99 Cut</th><th>+Load</th><th>+$/mo</th></tr>
          </thead>
          <tbody id="sweepBody"></tbody>
        </table>
      </div>
    </div>
  </div>
</div>
<script>
  const presets = {
    api: { p50Ms: 120, p95Ms: 420, p99Ms: 1100, hedgeDelayMs: 360, qps: 250, costPer1k: 0.4, maxHedges: 1, errorRatePct: 0.5 },
    whois: { p50Ms: 14300, p95Ms: 27180, p99Ms: 42000, hedgeDelayMs: 24000, qps: 12, costPer1k: 120, maxHedges: 1, errorRatePct: 1.2 },
    edge: { p50Ms: 480, p95Ms: 1900, p99Ms: 4500, hedgeDelayMs: 1500, qps: 80, costPer1k: 1.5, maxHedges: 2, errorRatePct: 0.8 }
  };

  document.getElementById('themeBtn').addEventListener('click', () => {
    const root = document.documentElement;
    root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
  });

  document.querySelectorAll('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = presets[btn.dataset.preset];
      Object.keys(p).forEach((k) => { document.getElementById(k).value = p[k]; });
      runCalc();
    });
  });

  async function runCalc(e) {
    if (e) e.preventDefault();
    const errBox = document.getElementById('errBox');
    errBox.style.display = 'none';
    const payload = {
      p50Ms: Number(document.getElementById('p50Ms').value),
      p95Ms: Number(document.getElementById('p95Ms').value),
      p99Ms: Number(document.getElementById('p99Ms').value),
      hedgeDelayMs: Number(document.getElementById('hedgeDelayMs').value),
      qps: Number(document.getElementById('qps').value),
      costPer1k: Number(document.getElementById('costPer1k').value),
      maxHedges: Number(document.getElementById('maxHedges').value),
      errorRatePct: Number(document.getElementById('errorRatePct').value)
    };
    try {
      const res = await fetch('/api/calculate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        errBox.textContent = data.error || 'Calculation failed.';
        errBox.style.display = 'block';
        return;
      }
      const s = data.summary;
      document.getElementById('kP99').textContent = s.hedgedP99 + ' ms';
      document.getElementById('kP99Sub').textContent = '-' + s.p99SavedPct + '% (' + s.p99SavedMs + ' ms)';
      document.getElementById('kP95').textContent = s.hedgedP95 + ' ms';
      document.getElementById('kP95Sub').textContent = '-' + s.p95SavedPct + '% (' + s.p95SavedMs + ' ms)';
      document.getElementById('kQps').textContent = '+' + s.extraLoadPct + '%';
      document.getElementById('kQpsSub').textContent = s.effectiveQps + ' eff. QPS';
      document.getElementById('kCost').textContent = '+$' + s.extraMonthlyCost.toLocaleString();
      document.getElementById('kCostSub').textContent = 'Total $' + s.hedgedMonthlyCost.toLocaleString() + '/mo';

      const tbody = document.getElementById('sweepBody');
      tbody.innerHTML = '';
      data.sweep.forEach((row) => {
        const tr = document.createElement('tr');
        tr.innerHTML = '<td>' + row.label + (row.recommended ? ' <span class="badge">Sweet Spot</span>' : '') + '</td>' +
          '<td>' + row.delayMs + '</td>' +
          '<td>' + row.hedgedP95 + ' ms</td>' +
          '<td>' + row.hedgedP99 + ' ms</td>' +
          '<td>-' + row.p99SavedPct + '%</td>' +
          '<td>+' + row.extraLoadPct + '%</td>' +
          '<td>+$' + row.extraMonthlyCost.toLocaleString() + '</td>';
        tbody.appendChild(tr);
      });
    } catch (err) {
      errBox.textContent = 'Network error: ' + err.message;
      errBox.style.display = 'block';
    }
  }

  document.getElementById('calcForm').addEventListener('submit', runCalc);
  runCalc();
</script>
</body>
</html>`;

export default {
  async fetch(request) {
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/health') {
      return jsonResponse({ ok: true }, 200);
    }

    if (request.method === 'POST' && url.pathname === '/api/calculate') {
      try {
        const body = await request.json();
        const result = computeAnalysis(body || {});
        if (result.error) {
          return jsonResponse({ error: result.error }, 400);
        }
        return jsonResponse(result, 200);
      } catch {
        return jsonResponse({ error: 'Invalid JSON payload.' }, 400);
      }
    }

    if (request.method === 'GET' && url.pathname === '/') {
      return new Response(HTML, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          ...SECURITY_HEADERS
        }
      });
    }

    return jsonResponse({ error: 'Not found' }, 404);
  }
};