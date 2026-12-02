// Your stamps, trends and targets as one HTML page built on this machine from the local records
// (November 28, 2026: the site keeps nothing per stamp, so this replaced the site's private view
// and its stamp pages). No scripts, no web fonts, nothing fetched: the only links are the marks.

const LEVEL_NAMES = ['Not shown', 'Asked', 'Engaged', 'Demonstrated'];

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const n = (v) => (v === null || v === undefined ? 'n/a' : String(v));
const day = (iso) => String(iso || '').slice(0, 10);
const doing = (kind) => (kind === 'commit' ? 'Building' : 'Writing');
const statusWord = (s) => ({ sketch: 'Sketch', draft: 'Draft', final: 'Final' })[s] || 'Not signed';
const kindName = (k) => k || 'untagged';

function scoresOf(r) {
  return r.server_scores?.thinking !== undefined ? r.server_scores : r.local_scores || {};
}

function dots(score) {
  if (score === null || score === undefined) return '<span class="na">n/a</span>';
  let s = '';
  for (let i = 1; i <= 5; i++) s += `<span class="dot${i <= score ? ' on' : ''}"></span>`;
  return `<span class="dots" role="img" aria-label="${score} out of 5">${s}</span>`;
}

// One stamp per point, oldest first. Gaps where a stamp has no number for a series.
export function computeTrends(records, targets) {
  // Null-prototype maps: a kind of work is free text (a kind named __proto__ must not break them).
  const trends = Object.create(null);
  const hit_rates = Object.create(null);
  const below_target = [];
  targets = Object.assign(Object.create(null), targets || {});
  for (const r of records) {
    const s = scoresOf(r);
    const kind = r.payload?.work_kind || '';
    const point = { id: r.id, date: r.stamped_at || r.created, thinking: s.thinking, doing: s.doing };
    if (s.understanding !== undefined) point.understanding = s.understanding;
    (trends[kind] ||= []).push(point);
    const t = (targets && targets[kind]) || {};
    for (const metric of ['thinking', 'doing']) {
      if (t[metric] === undefined || s[metric] === null || s[metric] === undefined) continue;
      const rate = ((hit_rates[kind] ||= {})[metric] ||= { target: t[metric], hit: 0, total: 0 });
      rate.total++;
      if (s[metric] >= t[metric]) rate.hit++;
    }
    if (t.thinking !== undefined && s.thinking !== null && s.thinking !== undefined && s.thinking < t.thinking) {
      below_target.push({ id: r.id, label: r.payload?.label, kind, date: point.date, thinking: s.thinking, target: t.thinking });
    }
  }
  return { trends, hit_rates, below_target: below_target.reverse() };
}

function chart(points, target) {
  const W = 560, H = 170, L = 28, R = 12, T = 12, B = 26;
  const x = (i) => (points.length === 1 ? (L + W - R) / 2 : L + ((W - L - R) * i) / (points.length - 1));
  const y = (v) => T + (H - T - B) * (1 - v / 5);
  let g = '';
  for (let v = 0; v <= 5; v++) g += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="#d9d1c0" stroke-width="1"/><text x="${L - 8}" y="${y(v) + 4}" text-anchor="end" font-size="11" fill="#6d675b" font-family="monospace">${v}</text>`;
  const series = (key, color, { gaps = false, ring = false } = {}) => {
    let out = '';
    if (target && target[key] !== undefined) out += `<line x1="${L}" x2="${W - R}" y1="${y(target[key])}" y2="${y(target[key])}" stroke="${color}" stroke-width="1.5" stroke-dasharray="4 4" opacity="0.6"/>`;
    const has = (v) => v !== null && v !== undefined;
    const runs = [];
    let run = [];
    points.forEach((p, i) => {
      if (has(p[key])) run.push({ v: p[key], i });
      else if (gaps && run.length) {
        runs.push(run);
        run = [];
      }
    });
    if (run.length) runs.push(run);
    for (const r of runs) if (r.length > 1) out += `<polyline fill="none" stroke="${color}" stroke-width="2" points="${r.map((p) => `${x(p.i).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ')}"/>`;
    for (const p of runs.flat()) {
      out += ring
        ? `<circle cx="${x(p.i).toFixed(1)}" cy="${y(p.v).toFixed(1)}" r="4.5" fill="#fffdf8" stroke="${color}" stroke-width="2"/>`
        : `<circle cx="${x(p.i).toFixed(1)}" cy="${y(p.v).toFixed(1)}" r="4" fill="${color}"/>`;
    }
    return out;
  };
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Thinking, doing and understanding over time">${g}${series('doing', '#b4442a')}${series('thinking', '#2e7d5b')}${series('understanding', '#1d2b4f', { gaps: true, ring: true })}<text x="${L}" y="${H - 6}" font-size="11" fill="#6d675b" font-family="monospace">${esc(day(points[0].date))}</text><text x="${W - R}" y="${H - 6}" text-anchor="end" font-size="11" fill="#6d675b" font-family="monospace">${esc(day(points[points.length - 1].date))}</text></svg>`;
}

function stampDetails(r) {
  const s = scoresOf(r);
  const c = r.payload?.counts || {};
  const u = r.understanding;
  const claims = r.key_claims || [];
  const rows = [
    ['Direction', s.direction], ['Insights', s.insights], ['Questions', s.questions],
    ['Research', s.research], ['Drafting', s.drafting], ['Editing', s.editing],
  ].map(([k, v]) => `<tr><td>${k}</td><td>${dots(v)} ${n(v)}</td></tr>`).join('');
  const claimList = claims.length
    ? `<p class="lbl">Key claims</p><ul>${claims.map((cl, i) => `<li>${esc(cl)} <span class="pill">${esc(LEVEL_NAMES[u?.levels?.[i] || 0])}</span>${u?.summary?.[i] ? ' <span class="pill">from your summary</span>' : ''}${(r.claims || []).includes(cl) ? ' <span class="pill on">signed</span>' : ''}</li>`).join('')}</ul>`
    : '';
  const signed = r.status ? `${statusWord(r.status)}${r.quick_approval ? ', quick approval' : ''}, signed ${esc(day(r.signed_at))}` : `Not signed. To sign: <code>dtw sign ${esc(r.id)}</code>`;
  return `<details><summary>Details</summary>
<table class="mini">${rows}</table>
<p class="note">${Number.isInteger(c.rounds) ? `${c.rounds} rounds, ${c.key_rounds || 0} key · ` : ''}${c.sessions ? `${c.sessions} session(s) · ` : ''}${r.trust?.level === 'live' ? 'Recorded Live' : 'Self-scored'}${r.trust?.reason ? ` (${esc(r.trust.reason)})` : ''}${r.restamp > 1 ? ` · stamp ${r.restamp} of this exact text` : ''}</p>
<p class="note">${signed}</p>
${claimList}
${r.superseded_by ? `<p class="note">Replaced by ${esc(r.superseded_by)}.</p>` : ''}
${r.mark?.proof ? `<p class="note"><a href="${esc(r.mark.proof)}">Check the mark</a> · <code>dtw mark ${esc(r.id)}</code></p>` : '<p class="note">This stamp was made before plugin 0.11.0, so run <code>dtw migrate</code> to bring its mark here.</p>'}
</details>`;
}

export function trendsPage({ records, targets = {}, name = '' }) {
  const current = records.filter((r) => !r.superseded_by);
  const { trends, hit_rates, below_target } = computeTrends(current, targets);
  const kinds = Object.keys(trends).sort();
  const rate = (r) => (r ? `${r.hit} of ${r.total} at or above ${r.target}` : 'no target set');
  const unsigned = current.filter((r) => !r.status);
  const trendBlocks = kinds.length
    ? kinds.map((k) => `<div class="card"><h3>${esc(kindName(k))}</h3>${chart(trends[k], targets[k])}
<p class="note"><span style="color:#2e7d5b">Thinking</span> (green), <span style="color:#b4442a">doing</span> (red)${trends[k].some((p) => p.understanding !== undefined) ? ' and <span style="color:#1d2b4f">understanding</span> (navy rings; the line breaks where a stamp shows none)' : ''} per stamp, oldest to newest. Dashed lines mark your targets.</p>
<p class="mono">Thinking: ${esc(rate(hit_rates[k]?.thinking))}<br>Doing: ${esc(rate(hit_rates[k]?.doing))}</p></div>`).join('')
    : '<p>No stamps yet.</p>';
  const targetKinds = Object.keys(targets).sort();
  const rowsAll = [...records].reverse().map((r) => {
    const s = scoresOf(r);
    const kind = r.payload?.kind;
    return `<tr><td class="mono">${esc(day(r.stamped_at || r.created))}</td><td>${esc(r.payload?.label || 'Untitled')}<br><span class="note">${kind === 'commit' ? 'Commit' : 'Document'} · ${esc(kindName(r.payload?.work_kind))} · ${statusWord(r.status)}${r.superseded_by ? ' · replaced' : ''}</span>${stampDetails(r)}</td><td>${dots(s.thinking)}</td><td>${dots(s.doing)}<br><span class="note">${doing(kind)}</span></td><td>${s.understanding === undefined ? '' : dots(s.understanding)}</td></tr>`;
  }).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<title>Your stamps · didthework</title>
<style>
body{margin:0;background:#f4efe4;color:#1b1a17;font-family:Georgia,serif;font-size:16px;line-height:1.5}
.wrap{max-width:920px;margin:0 auto;padding:32px 24px 64px}
h1{font-size:30px;margin:0 0 4px}h2{margin:36px 0 10px;font-size:21px}h3{margin:0 0 8px}
.note{color:#6d675b;font-size:14px;margin:4px 0}.mono,code{font-family:ui-monospace,Menlo,monospace;font-size:13px}
.card{background:#fffdf8;border:1px solid #d9d1c0;border-radius:10px;padding:16px;margin-bottom:16px}
.chart{width:100%;height:auto}
table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #d9d1c0;padding:8px 6px;text-align:left;vertical-align:top}
.mini td{border:0;padding:2px 8px 2px 0}
.dots{display:inline-flex;gap:3px;vertical-align:middle}.dot{width:9px;height:9px;border-radius:50%;border:1.3px solid #c9c1ae;display:inline-block}.dot.on{background:#2e7d5b;border-color:#2e7d5b}
.na{color:#6d675b;font-family:ui-monospace,Menlo,monospace;font-size:12px}
.pill{font-family:ui-monospace,Menlo,monospace;font-size:11px;border:1px solid #d9d1c0;border-radius:10px;padding:0 6px}.pill.on{border-color:#2e7d5b;color:#2e7d5b}
.privacy{background:#fffdf8;border:1px solid #d9d1c0;border-radius:10px;padding:12px 16px;margin:0 0 24px;font-size:15px;color:#4a453c}.privacy b{color:#1b1a17}
.lbl{font-weight:700;margin:8px 0 0}details summary{cursor:pointer;color:#4a453c;font-size:14px}
a{color:inherit}
</style></head><body><div class="wrap">
<p class="privacy" role="note"><b>Privacy.</b> This page is a file on your computer, built from your own records. It loads nothing from didthework and sends nothing.</p>
<h1>${esc(name || 'Your stamps')}</h1>
<p class="note">This page is built on this computer from your local records. didthework keeps no stamps, so readers see a stamp's scores only through the mark in the work.</p>

<h2>Waiting for your signature</h2>
${unsigned.length ? `<ul>${unsigned.map((r) => `<li>${esc(r.payload?.label || 'Untitled')} · <span class="note">${esc(day(r.stamped_at || r.created))}</span> · <code>dtw sign ${esc(r.id)}</code></li>`).join('')}</ul>` : '<p>Nothing to sign.</p>'}

<h2>Trends by kind of work</h2>
${trendBlocks}

<h2>Targets</h2>
${targetKinds.length ? `<table><tr><th>Kind of work</th><th>Thinking</th><th>Doing</th></tr>${targetKinds.map((k) => `<tr><td>${esc(kindName(k))}</td><td>${esc(targets[k].thinking ?? 'none')}</td><td>${esc(targets[k].doing ?? 'none')}</td></tr>`).join('')}</table>` : '<p>No targets are set yet. To set one, run a command like <code>dtw targets set plan 4 2</code>.</p>'}

<h2>Stamps with thinking below target</h2>
${below_target.length ? `<ul>${below_target.map((b) => `<li>${esc(b.label || 'Untitled')} · <span class="note">${esc(day(b.date))} · ${esc(kindName(b.kind))} · Thinking ${b.thinking}, target ${b.target}</span></li>`).join('')}</ul>` : '<p>No stamps are below target. A stamp appears here only when its kind of work has a thinking target.</p>'}

<h2>All stamps</h2>
${records.length ? `<table><tr><th>Date</th><th>Stamp</th><th>Thinking</th><th>Doing</th><th>Understanding</th></tr>${rowsAll}</table>` : '<p>No stamps yet.</p>'}
</div></body></html>
`;
}
