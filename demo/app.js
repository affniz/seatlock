// seatlock live demo: polls /api/state while a run is going and paints the seat map.
// Plain browser JS on purpose: no build step, same as the rest of the project.

const $ = (sel) => document.querySelector(sel);
const ACTIVE = ['preparing', 'running', 'auditing'];
const USER_OPTIONS = [1000, 2000, 5000, 10000];
// Defaults: seat-map at 10,000 answers everyone in a few seconds for every strategy. naive's
// flash sale can deadlock against itself for minutes; that's real, but not a good first look.
const DEFAULT_SCENARIO = 'seat-map';
const DEFAULT_USERS = 10000;
const SEAT_STATE = {
  F: 'Free',
  H: 'Held (in checkout)',
  S: 'Sold',
  D: 'Promised to 2+ people right now',
  X: 'Sold more than once',
};

let meta = null;
let state = null; // latest /api/state
let viewing = null; // a past run being inspected, or null for live
let results = null;
let lastRate = null; // { t, requests, rate } for requests/s

// ── tiny DOM helper (text always goes through textContent) ───────────────────

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'style') node.style.cssText = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) node.append(c instanceof Node ? c : String(c));
  return node;
}

const fmt = (n) => Math.round(n ?? 0).toLocaleString('en-US');
const secs = (ms) => (ms == null ? '—' : ms < 10_000 ? `${(ms / 1000).toFixed(2)}s` : `${(ms / 1000).toFixed(1)}s`);
const dur = (ms) => (ms == null ? '—' : ms < 1000 ? `${Math.round(ms)}ms` : secs(ms));
const isActive = (run) => !!run && ACTIVE.includes(run.phase);
const rowLabel = (r) => (r < 26 ? String.fromCharCode(65 + r) : `R${r + 1}`);

// ── controls ─────────────────────────────────────────────────────────────────

function setupControls() {
  const scenario = $('#scenario');
  for (const s of meta.scenarios) scenario.append(el('option', { value: s.name, text: s.name }));
  scenario.value = DEFAULT_SCENARIO;

  const strategy = $('#strategy');
  const groups = [
    ['Broken on purpose', meta.strategies.filter((s) => !s.safe)],
    ['Correct', meta.strategies.filter((s) => s.safe)],
  ];
  for (const [label, list] of groups) {
    strategy.append(el('optgroup', { label }, list.map((s) => el('option', { value: s.name, text: s.name }))));
  }
  strategy.value = 'naive';

  const users = $('#users');
  for (const n of USER_OPTIONS) {
    users.append(
      el('label', {}, el('input', { type: 'radio', name: 'users', value: n, checked: n === DEFAULT_USERS }), el('span', { text: fmt(n) })),
    );
  }

  scenario.addEventListener('change', () => { describe(); render(); });
  strategy.addEventListener('change', describe);
  $('#controls').addEventListener('submit', startRun);
  $('#stop').addEventListener('click', async () => {
    const run = state?.run;
    if (run) await fetch(`/api/runs/${run.id}/stop`, { method: 'POST' });
    poll(true);
  });
  describe();
}

/** On first load, show the settings of the run on screen rather than the defaults. */
function syncControls(run) {
  synced = true;
  if (!run) return;
  $('#scenario').value = run.scenario;
  $('#strategy').value = run.strategy;
  const radio = document.querySelector(`input[name=users][value="${run.users}"]`);
  if (radio) radio.checked = true;
  $('#guardrails').checked = run.guardrails;
  describe();
}

function describe() {
  const sc = meta.scenarios.find((s) => s.name === $('#scenario').value);
  const st = meta.strategies.find((s) => s.name === $('#strategy').value);
  $('#scenario-desc').textContent = sc.description;
  $('#strategy-desc').textContent = `${st.name}: ${st.summary}`;
}

async function startRun(e) {
  e.preventDefault();
  const err = $('#form-error');
  err.hidden = true;
  const body = {
    scenario: $('#scenario').value,
    strategy: $('#strategy').value,
    users: Number(document.querySelector('input[name=users]:checked').value),
    guardrails: $('#guardrails').checked,
  };
  const res = await fetch('/api/runs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) {
    err.textContent = (await res.json().catch(() => ({}))).error ?? `Could not start the run (${res.status}).`;
    err.hidden = false;
    return;
  }
  viewing = null;
  lastRate = null;
  poll(true);
}

// ── polling ──────────────────────────────────────────────────────────────────

let timer = null;
let synced = false;
async function poll(now = false) {
  clearTimeout(timer);
  if (!now) {
    try {
      state = await (await fetch('/api/state', { cache: 'no-store' })).json();
      if (!synced) syncControls(state.run);
      render();
    } catch {
      // server restarting; keep trying
    }
  }
  timer = setTimeout(() => poll(), now ? 0 : isActive(state?.run) ? 250 : 1500);
}

// ── seat map ─────────────────────────────────────────────────────────────────

let mapKey = '';
let cells = [];
let mapRows = [];
let perRow = 0;
let scars = { runId: null, set: new Set() };

function buildMap(rows, cols) {
  const key = `${rows.join(',')}|${cols}`;
  if (key === mapKey) return;
  mapKey = key;
  mapRows = rows;
  perRow = cols;
  const map = $('#map');
  map.style.setProperty('--cols', cols);
  map.replaceChildren();
  cells = [];
  rows.forEach((label, r) => {
    map.append(el('div', { class: 'row-label', text: label }));
    for (let c = 0; c < cols; c++) {
      const seat = el('div', { class: 'seat s-F', 'data-i': r * cols + c });
      map.append(seat);
      cells.push(seat);
    }
  });
}

function scarsFor(run) {
  if (run.doubleSeats) return new Set(run.doubleSeats); // audited ground truth once the run is over
  if (scars.runId !== run.id) scars = { runId: run.id, set: new Set() };
  const codes = run.seats?.codes ?? '';
  for (let i = 0; i < codes.length; i++) if (codes[i] === 'D' || codes[i] === 'X') scars.set.add(i);
  return scars.set;
}

function paintMap(codes, scarSet) {
  for (let i = 0; i < cells.length; i++) {
    const cls = `seat s-${codes[i] ?? 'F'}${scarSet.has(i) ? ' scar' : ''}`;
    if (cells[i].className !== cls) cells[i].className = cls;
  }
}

function setupMapTooltip() {
  const map = $('#map');
  const tip = $('#tooltip');
  map.addEventListener('pointermove', (e) => {
    const seat = e.target.closest('.seat');
    if (!seat) return (tip.hidden = true);
    const i = Number(seat.dataset.i);
    const code = (seat.className.match(/s-([A-Z])/) ?? [])[1] ?? 'F';
    const label = `${mapRows[Math.floor(i / perRow)]}-${(i % perRow) + 1}`;
    tip.replaceChildren(
      el('strong', { text: SEAT_STATE[code] }),
      el('span', { text: `Seat ${label}${seat.classList.contains('scar') && code !== 'D' && code !== 'X' ? ' · was double-booked during this run' : ''}` }),
    );
    placeTip(e);
  });
  map.addEventListener('pointerleave', () => (tip.hidden = true));
}

function placeTip(e) {
  const tip = $('#tooltip');
  tip.hidden = false;
  const { width, height } = tip.getBoundingClientRect();
  const x = Math.min(e.clientX + 14, window.innerWidth - width - 8);
  const y = e.clientY + 16 + height > window.innerHeight ? e.clientY - height - 12 : e.clientY + 16;
  tip.style.left = `${x}px`;
  tip.style.top = `${y}px`;
}

// ── tiles ────────────────────────────────────────────────────────────────────

const TILE_DEFS = [
  ['answered', 'Users answered', 'wide'],
  ['granted', 'Holds granted'],
  ['rate', 'Hold answers / s'],
  ['sold', 'Seats sold'],
  ['tickets', 'Tickets issued'],
  ['double', 'Double-booked now'],
  ['failed', 'Failed checkouts'],
  ['errors', 'Errors'],
  ['retries', 'Server retries'],
  ['latency', 'First click p50 / p99', 'wide'],
];
const tiles = {};

function setupTiles() {
  const root = $('#tiles');
  for (const [key, label, extra] of TILE_DEFS) {
    const value = el('div', { class: 'value', text: '—' });
    const sub = el('div', { class: 'sub' });
    const node = el('div', { class: `tile ${extra ?? ''}` }, el('div', { class: 'label', text: label }), value, sub);
    root.append(node);
    tiles[key] = { node, value, sub, extra: extra ?? '' };
  }
}

function setTile(key, value, sub = '', tone = '') {
  const t = tiles[key];
  t.value.textContent = value;
  t.sub.textContent = sub;
  const cls = `tile ${t.extra} ${tone}`.trim();
  if (t.node.className !== cls) t.node.className = cls;
}

function renderTiles(run) {
  if (!run) {
    for (const key of Object.keys(tiles)) setTile(key, '—');
    return;
  }
  const l = run.live;
  const seats = run.seats;
  const capacity = run.venue?.capacity ?? 0;
  const codes = seats?.codes ?? '';
  let doubleNow = 0;
  for (const c of codes) if (c === 'D' || c === 'X') doubleNow++;

  // requests per second, from the change since the last poll (live runs only)
  let rate = '—';
  if (!viewing && run.phase === 'running') {
    const t = performance.now();
    if (lastRate && t > lastRate.t) {
      const instant = ((l.holdResponses - lastRate.requests) * 1000) / (t - lastRate.t);
      lastRate.rate = lastRate.rate == null ? instant : lastRate.rate * 0.6 + instant * 0.4;
    }
    lastRate = { t, requests: l.holdResponses, rate: lastRate?.rate ?? null };
    if (lastRate.rate != null) rate = fmt(lastRate.rate);
  } else if (run.elapsedMs > 0) {
    rate = fmt((l.holdResponses * 1000) / run.elapsedMs);
  }

  const pct = run.users ? Math.round((l.answered / run.users) * 100) : 0;
  setTile('answered', `${fmt(l.answered)} / ${fmt(run.users)}`, l.drainMs != null ? `everyone had an answer after ${secs(l.drainMs)}` : `${pct}% have heard back on their first click`);
  setTile('granted', fmt(l.holdsGranted), `“it's yours, pay within ${(run.venue?.ttlMs ?? 0) / 1000}s”`);
  setTile('rate', rate, run.phase === 'running' && !viewing ? 'right now' : 'average over the run');
  setTile('sold', seats ? fmt(seats.sold) : '—', seats ? `of ${fmt(capacity)} · ${fmt(seats.held)} held right now` : '');
  const oversold = seats && seats.tickets > seats.sold;
  const phantom = seats && seats.tickets < seats.sold;
  setTile(
    'tickets',
    seats ? fmt(seats.tickets) : '—',
    oversold ? `for ${fmt(seats.sold)} sold seats: oversold` : phantom ? `${fmt(seats.sold - seats.tickets)} seats marked sold have no ticket` : 'one per sold seat',
    oversold || phantom ? 'bad' : '',
  );
  setTile('double', fmt(doubleNow), 'seats promised to 2+ people', doubleNow > 0 ? 'bad' : '');
  setTile('failed', fmt(l.failedCheckouts), 'paid, then told it was sold', l.failedCheckouts > 0 ? 'bad' : '');
  const kinds = Object.entries(l.errorKinds).map(([k, n]) => `${fmt(n)} ${k}`).join(', ');
  setTile('errors', fmt(l.errors), kinds || 'deadlocks, 5xx, timeouts', l.errors > 0 ? 'warn' : '');
  setTile('retries', fmt(l.retries), 'optimistic / serializable conflicts');
  setTile('latency', `${dur(l.p50)} / ${dur(l.p99)}`, 'from the instant everyone clicked, including queueing');
}

// ── verdict ──────────────────────────────────────────────────────────────────

function renderVerdict(run) {
  const box = $('#verdict');
  box.replaceChildren();
  if (!run) {
    box.className = 'verdict';
    box.append(
      el('div', { class: 'title', text: 'Pick a strategy and press Run' }),
      el('p', { text: 'Try naive first, then pessimistic on the same crowd: same users, same clicks, same timing.' }),
    );
    return;
  }
  if (run.phase === 'failed') {
    box.className = 'verdict bad';
    box.append(el('div', { class: 'title', text: 'Run failed' }), el('p', { text: run.error ?? 'unknown error' }));
    return;
  }
  if (run.phase !== 'done') {
    box.className = 'verdict';
    const title = { preparing: 'Setting up the venue…', running: `${fmt(run.users)} fans are booking…`, auditing: 'Auditing Postgres…' }[run.phase];
    const pct = run.users ? (run.live.finished / run.users) * 100 : 0;
    box.append(
      el('div', { class: 'title', text: title }),
      el('p', { text: run.phase === 'auditing' ? 'Checking every hold and ticket against every other one.' : `${fmt(run.live.finished)} of ${fmt(run.users)} have finished (paid, cancelled, or gave up).` }),
      el('div', { class: 'progress' }, el('div', { style: `width:${run.phase === 'auditing' ? 100 : pct}%` })),
    );
    return;
  }
  const a = run.audit;
  const lines = [];
  let title;
  if (run.verdict.includes('OVERSOLD')) {
    title = '✗ Oversold';
    lines.push(`${fmt(a.tickets)} tickets for ${fmt(a.seatsSold)} seats: ${fmt(a.doubleSoldSeats)} seats were sold more than once.`);
  } else if (run.verdict.includes('DOUBLE-BOOKED')) {
    title = '✗ Double-booked';
    lines.push(`${fmt(a.doubleGrants)} times, someone was promised a seat another person still held (${fmt(a.doubleHeldSeats)} seats).`);
  } else if (run.verdict.includes('INCONSISTENT')) {
    title = '✗ Inconsistent';
  } else {
    title = '✓ Correct';
    lines.push(`No seat was ever promised to two people. ${fmt(a.tickets)} of ${fmt(a.capacity)} seats sold.`);
  }
  if (run.live.failedCheckouts) lines.push(`${fmt(run.live.failedCheckouts)} people paid and were then told the seat was sold.`);
  if (a.phantomSold) lines.push(`${fmt(a.phantomSold)} seats are marked sold with no ticket behind them.`);
  if (a.claimAllMs != null) lines.push(`Every seat had been claimed ${secs(a.claimAllMs)} after the first hold.`);
  if (run.stopped) lines.push(`Stopped after ${secs(run.elapsedMs)}, with ${fmt(run.users - run.live.finished)} fans still waiting. This covers what happened until then.`);
  box.className = `verdict ${title.startsWith('✓') ? 'ok' : 'bad'}`;
  box.append(
    el('div', { class: 'title', text: title }),
    ...lines.map((t) => el('p', { text: t })),
    el('div', { class: 'foot', text: `Measured by auditing Postgres after run #${run.id}, not from what the API said.` }),
  );
}

// ── history ──────────────────────────────────────────────────────────────────

function renderHistory() {
  const body = $('#history tbody');
  body.replaceChildren();
  const runs = state?.history ?? [];
  if (!runs.length) {
    body.append(el('tr', { class: 'empty' }, el('td', { colspan: 12, text: 'No runs yet.' })));
    return;
  }
  for (const r of runs) {
    const a = r.audit;
    const ok = r.verdict?.startsWith('✓');
    body.append(
      el(
        'tr',
        { class: `clickable${viewing?.id === r.id ? ' selected' : ''}`, onclick: () => view(r.id) },
        el('td', { class: 'num', text: r.id }),
        el('td', { text: r.scenario }),
        el('td', { text: r.strategy }),
        el('td', { class: 'num', text: fmt(r.users) }),
        el('td', { text: r.guardrails ? 'on' : 'off' }),
        el('td', { class: r.phase === 'failed' ? 'bad' : ok ? 'ok' : 'bad', text: r.phase === 'failed' ? 'failed' : `${r.verdict}${r.stopped ? ' (stopped)' : ''}` }),
        el('td', { class: 'num', text: a ? fmt(a.doubleGrants) : '—' }),
        el('td', { class: 'num', text: a ? fmt(a.oversold) : '—' }),
        el('td', { class: 'num', text: fmt(r.live.failedCheckouts) }),
        el('td', { class: 'num', text: a ? `${fmt(a.tickets)} / ${fmt(a.capacity)}` : '—' }),
        el('td', { class: 'num', text: dur(r.live.p99) }),
        el('td', { class: 'num', text: secs(r.live.drainMs) }),
      ),
    );
  }
}

async function view(id) {
  const res = await fetch(`/api/runs/${id}`);
  if (!res.ok) return;
  viewing = await res.json();
  render();
}

// ── render ───────────────────────────────────────────────────────────────────

function render() {
  if (!meta) return;
  const live = state?.run ?? null;
  const run = viewing ?? live;
  const busy = isActive(live);

  $('#run').disabled = busy;
  $('#run').textContent = busy ? 'Running…' : 'Run';
  $('#stop').hidden = live?.phase !== 'running';

  const viewingBar = $('#viewing');
  viewingBar.hidden = !viewing;
  if (viewing) {
    viewingBar.replaceChildren(
      el('span', { text: `Viewing run #${viewing.id}: ${viewing.scenario} · ${viewing.strategy} · ${fmt(viewing.users)} users` }),
      el('button', { type: 'button', text: busy ? 'Back to the live run' : 'Back to live', onclick: () => { viewing = null; render(); } }),
    );
  }

  if (run?.venue) {
    buildMap(run.venue.rows, run.venue.perRow);
    paintMap(run.seats?.codes ?? '', scarsFor(run));
    $('#map-title').textContent = `${run.scenario} · ${run.strategy}`;
    $('#map-meta').textContent =
      `${fmt(run.users)} fans · ${fmt(run.venue.capacity)} seats · ${run.workers} app servers · hold TTL ${run.venue.ttlMs / 1000}s · guardrail ${run.guardrails ? 'on' : 'off'}` +
      (run.elapsedMs ? ` · ${secs(run.elapsedMs)}` : '');
  } else {
    const sc = meta.scenarios.find((s) => s.name === $('#scenario').value);
    buildMap(Array.from({ length: sc.rows }, (_, r) => rowLabel(r)), sc.perRow);
    paintMap('', new Set());
    $('#map-title').textContent = 'Seat map';
    $('#map-meta').textContent = `${fmt(sc.rows * sc.perRow)} seats · ${meta.workers} app servers`;
  }

  renderVerdict(run);
  renderTiles(run);
  renderHistory();
}

// ── results tab ──────────────────────────────────────────────────────────────

const CHARTS = {
  'hot-seat': { metric: 'drainMs', title: (u) => `Time until all ${fmt(u)} fans had an answer`, sub: 'Median of 3 runs. Shorter is better.' },
  'flash-sale': { metric: 'claimAllMs', title: (_, cap) => `Time to claim all ${fmt(cap)} seats`, sub: 'First hold → every seat held at least once, by the database clock. Median of 3 runs.' },
  'seat-map': { metric: 'p99', title: () => '99th-percentile wait for a first click', sub: 'Includes queueing behind everyone else. Median of 3 runs.' },
};

async function renderResults() {
  const root = $('#results');
  if (!results) {
    root.replaceChildren(el('p', { class: 'muted', text: 'Loading…' }));
    results = await (await fetch('/api/results')).json();
  }
  root.replaceChildren();
  const safe = new Set(meta.strategies.filter((s) => s.safe).map((s) => s.name));
  const main = ['hot-seat', 'flash-sale', 'seat-map'].filter((n) => results[n]);
  if (!main.length) {
    root.append(el('p', { class: 'muted', text: 'No benchmark results found. Run `npm run bench -- --scenario all --repeat 3` to generate them.' }));
    return;
  }
  const first = results[main[0]].params;
  root.append(
    el(
      'p',
      { class: 'intro' },
      'From ',
      el('code', { text: `npm run bench -- --scenario all --repeat ${first.repeat}` }),
      `: ${fmt(first.users)} simultaneous users per run, ${first.workers} app-server processes, ${first.repeat} runs per strategy. Correctness columns are the worst run; timings are the median.`,
    ),
  );

  // headline callouts
  let safeRuns = 0;
  let safeUsers = 0;
  let worstSafe = 0;
  for (const n of main) {
    for (const r of results[n].results) {
      if (!safe.has(r.strategy)) continue;
      safeRuns += r.runs;
      safeUsers += r.runs * results[n].params.users;
      worstSafe = Math.max(worstSafe, r.doubleBooked, r.oversold);
    }
  }
  const find = (file, strategy) => results[file]?.results.find((r) => r.strategy === strategy);
  const callouts = [
    [fmt(worstSafe), `double-bookings or oversells across ${fmt(safeRuns)} runs of the ${safe.size} correct strategies (${fmt(safeUsers)} simulated fans).`],
  ];
  const flashOff = find('flash-sale-no-guardrails', 'naive');
  if (flashOff) callouts.push([fmt(flashOff.sold), `tickets sold for ${fmt(flashOff.capacity)} seats by naive in the flash sale, with the UNIQUE(seat_id) guardrail off.`]);
  const hotOff = find('hot-seat-no-guardrails', 'naive');
  if (hotOff) callouts.push([fmt(hotOff.sold), 'tickets sold for one front-row seat by naive, guardrail off.']);
  const mutex4 = find('hot-seat', 'app-mutex');
  const mutex1 = find('hot-seat-1w', 'app-mutex');
  if (mutex4 && mutex1) callouts.push([`${mutex4.doubleBooked + 1} → ${mutex1.doubleBooked + 1}`, `people promised the same seat by an in-memory lock: one per app server, on ${results['hot-seat'].params.workers} servers vs 1.`]);
  root.append(el('div', { class: 'callouts' }, callouts.map(([hero, text]) => el('div', { class: 'callout' }, el('div', { class: 'hero', text: hero }), el('p', { text })))));

  for (const name of main) {
    const data = results[name];
    const sc = meta.scenarios.find((s) => s.name === name);
    const cfg = CHARTS[name];
    const capacity = data.results[0]?.capacity ?? 0;
    root.append(
      el(
        'section',
        { class: 'scenario' },
        el(
          'div',
          { class: 'card' },
          el('h2', { text: name }),
          el('p', { text: sc?.description ?? '' }),
          barChart({
            title: cfg.title(data.params.users, capacity),
            sub: cfg.sub,
            rows: data.results.map((r) => ({
              label: r.strategy,
              value: r[cfg.metric],
              broken: r.verdict !== '✓ correct',
              detail: r,
            })),
          }),
          resultsTable(data.results),
        ),
      ),
    );
  }
}

/** A round tick step giving ~3-5 intervals, and the axis maximum it implies. */
function niceScale(v) {
  const rough = Math.max(v, 1e-9) / 4;
  const p = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= rough);
  const ticks = Math.max(1, Math.ceil(v / step));
  return { step, ticks, max: step * ticks };
}

function barChart({ title, sub, rows }) {
  const { step, ticks, max } = niceScale(Math.max(...rows.map((r) => r.value ?? 0)));
  const grid = `background-size:${100 / ticks}% 100%`;
  const tip = $('#tooltip');
  const show = (r) => (e) => {
    const d = r.detail;
    tip.replaceChildren(
      el('strong', { text: r.value == null ? 'never' : dur(r.value) }),
      el('span', { text: `${r.label} · ${d.verdict} · double-booked ${fmt(d.doubleBooked)} · oversold ${fmt(d.oversold)}` }),
    );
    if (e.type === 'focus') {
      const b = e.currentTarget.getBoundingClientRect();
      placeTip({ clientX: b.left + 170, clientY: b.bottom });
    } else placeTip(e);
  };
  const hide = () => (tip.hidden = true);
  return el(
    'figure',
    { class: 'chart' },
    el('figcaption', {}, el('strong', { text: title }), el('span', { text: sub })),
    el(
      'div',
      { class: 'bars' },
      rows.map((r) => {
        const w = r.value == null ? 0 : (r.value / max) * 100;
        const note = r.value == null ? 'never: it double-booked instead' : r.broken ? 'wrong answer' : '';
        return el(
          'div',
          { class: 'bar-row', tabindex: 0, onpointermove: show(r), onpointerleave: hide, onfocus: show(r), onblur: hide },
          el('span', { class: 'bar-label', text: r.label }),
          el(
            'div',
            { class: 'bar-track', style: grid },
            r.value == null ? null : el('div', { class: `bar${r.broken ? ' broken' : ''}`, style: `width:${w}%` }),
            el(
              'span',
              { class: 'bar-value', style: `left:${w}%` },
              r.value == null ? null : dur(r.value),
              note ? el('span', { class: 'note', text: `${r.value == null ? '' : ' · '}${r.broken && r.value != null ? '✗ ' : ''}${note}` }) : null,
            ),
          ),
        );
      }),
    ),
    el(
      'div',
      { class: 'axis' },
      el('span'),
      el('div', { class: 'axis-track' }, Array.from({ length: ticks + 1 }, (_, i) => el('span', { style: `left:${(i / ticks) * 100}%`, text: i === 0 ? '0' : dur(step * i) }))),
    ),
  );
}

function resultsTable(rows) {
  const head = ['Strategy', 'Verdict', 'Double-booked', 'Oversold', 'Failed checkouts', 'Sold / cap', 'Errors', 'Retries', 'p50 click', 'p99 click', 'All seats claimed', 'All answered'];
  return el(
    'div',
    { class: 'table-wrap' },
    el(
      'table',
      { class: 'data' },
      el('thead', {}, el('tr', {}, head.map((h, i) => el('th', { class: i > 1 ? 'num' : null, text: h })))),
      el(
        'tbody',
        {},
        rows.map((r) =>
          el(
            'tr',
            {},
            el('td', { text: r.strategy }),
            el('td', { class: r.verdict.startsWith('✓') ? 'ok' : 'bad', text: r.verdict }),
            el('td', { class: 'num', text: fmt(r.doubleBooked) }),
            el('td', { class: 'num', text: fmt(r.oversold) }),
            el('td', { class: 'num', text: fmt(r.failedCheckouts) }),
            el('td', { class: 'num', text: `${fmt(r.sold)} / ${fmt(r.capacity)}` }),
            el('td', { class: 'num', text: r.errors ? `${fmt(r.errors)} (${r.errorKinds.join(', ')})` : '0' }),
            el('td', { class: 'num', text: fmt(r.retries) }),
            el('td', { class: 'num', text: dur(r.p50) }),
            el('td', { class: 'num', text: dur(r.p99) }),
            el('td', { class: 'num', text: secs(r.claimAllMs) }),
            el('td', { class: 'num', text: secs(r.drainMs) }),
          ),
        ),
      ),
    ),
  );
}

// ── tabs ─────────────────────────────────────────────────────────────────────

function showTab() {
  const tab = location.hash === '#results' ? 'results' : 'live';
  $('#tab-live').hidden = tab !== 'live';
  $('#tab-results').hidden = tab !== 'results';
  for (const a of document.querySelectorAll('.tabs a')) {
    if (a.dataset.tab === tab) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  if (tab === 'results') renderResults();
}

// ── boot ─────────────────────────────────────────────────────────────────────

meta = await (await fetch('/api/meta')).json();
setupControls();
setupTiles();
setupMapTooltip();
window.addEventListener('hashchange', showTab);
showTab();
render();
poll();
