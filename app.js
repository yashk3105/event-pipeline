/* Draws what the simulation in simulation.js says: every mark, number and
   sentence comes from its tables, its workers and its log. Only the motion
   between two answers is made here. */
const $ = (id) => document.getElementById(id);
const cv = $('disc'), g = cv.getContext('2d');
const still = matchMedia('(prefers-reduced-motion:reduce)');
const TAU = Math.PI * 2, SHOWN = 30, QUEUE = 52, EXTRA = 40;
const GLIDE_S = 2.3, SAVED_S = 5, SWAPPED_S = 4, RED_S = 3.2;
const fmt = (n) => n.toLocaleString('en-US');
const clock = (ms, secs) => new Date(ms).toISOString().slice(11, secs ? 19 : 16);
const count = (n, one, many = `${one}s`) => `${fmt(n)} ${n === 1 ? one : many}`;
const at = (key, minute) => `${key}|${minute}`;
const ease = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : 1 - (1 - t) ** 3.2);
const make = (tag, props = {}, ...kids) => {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...kids);
  return el;
};
const put = (el, text) => { if (el.textContent !== text) el.textContent = text; };
const tell = (text) => { $('say').textContent = text; };

let T = 0, drift = 0; // seconds of the drawing, and of the late marks' slow turn
let link = 'loading'; // or ok, lost (503: no database) or down (no answer)
let S = null, facts = null; // the last state, and the round it belongs to
let acting = null, failed = null; // the action under way, and one that was not done
let wanted = null, refused = ''; // the worker to end, and the batch that was too late for it
let falls = [], unsure = []; // batches of ended workers; when an unknown one was first seen
let glideAt = -99, swapAt = -99, doneAt = -99, replayAsked = false, ended = null;
let hover = null, small = new Map(), L, C = {};

/* The place of each event */

/* A partition is a sector, as wide as its share of the events. Time runs outwards. */
function seat(evs) {
  const parts = [0, 1, 2].map((p) => evs.filter((e) => e.p === p).sort((a, b) => a.time - b.time));
  const N = evs.length, turn = -2.75, edge = [0], seats = [[], [], []];
  parts.forEach((part, p) => edge.push(p === 2 ? 1 : edge[p] + part.length / N));
  const mid = parts.map((_, p) => turn + (edge[p] + edge[p + 1]) / 2 * TAU);
  for (let i = 0; i < 4 * N && parts.some((part, p) => seats[p].length < part.length); i++) {
    const a = (i * 2.399963) % TAU, p = parts.findIndex((_, j) => a / TAU < edge[j + 1]);
    if (seats[p].length < parts[p].length) seats[p].push([a + turn, Math.sqrt(i + 0.5) / Math.sqrt(N)]);
  }
  parts.forEach((part, p) => part.forEach((e, i) => { [e.a, e.r] = seats[p][i] ?? [mid[p], 1]; }));
  return mid;
}

function build({ round, events, lines }) {
  const evs = events.map((e) => ({ ...e, p: e.partition, line: Infinity }));
  const cells = new Map();
  for (const e of [...evs].sort((a, b) => a.time - b.time)) {
    const id = at(e.key, e.window);
    if (!cells.has(id)) cells.set(id, []);
    cells.get(id).push(e);
  }
  const recs = lines.flatMap((part, p) => part.map((index, i) => {
    const e = index < 0 ? null : evs[index], first = !!e && e.line === Infinity;
    const rec = { p, i, e, first, st: '', j: (i * 0.618034) % 1, k: (i * 0.414214) % 1, go: -99, wait: 0, savedAt: -99, redUntil: -99, slot: 0 };
    if (first) { e.line = i; e.rec = rec; } // all copies are in one partition
    return rec;
  }));
  return { round, evs, recs, cells, lens: lines.map((part) => part.length), mid: seat(evs) };
}
/* Before a stream was read: places, and no claim about any event. */
const blank = build({ round: null, lines: [[], [], []], events: Array.from({ length: 1200 }, (_, i) => ({ key: '', window: 0, time: i, partition: i % 3 })) });
let heads = [0, 0, 0], headTo = [0, 0, 0], extras = [], slots = 0;
const team = [0, 1, 2].map((i) => ({ i, alive: true, p: i, a: blank.mid[i], place: 0, diedAt: -99, x: null, y: null }));

/* Reading */

let timer, asked = 0;
async function poll() {
  clearTimeout(timer);
  const mine = ++asked;
  try {
    const answer = await simulated('/state');
    if (!answer.ok && answer.status !== 503) throw new Error(answer.status);
    const now = await answer.json();
    if (mine !== asked) return;
    if (answer.ok) {
      // A server that was away may be another one, with other rounds.
      let next = link === 'down' ? null : facts;
      if (now.round === null) next = null;
      else if (next?.round !== now.round) {
        const more = await simulated('/round');
        if (!more.ok) throw new Error(more.status);
        const round = await more.json();
        if (mine !== asked) return;
        if (round.round !== now.round) { timer = setTimeout(poll, 50); return; } // a newer one began
        next = build(round);
      }
      link = 'ok';
      take(now, next);
    } else link = 'lost';
  } catch {
    if (mine !== asked) return;
    link = 'down';
  }
  if ($('counts').open) counts();
  const busy = link === 'ok' && (S.replay.running || S.sorters.some((w) => w.pid));
  timer = setTimeout(poll, link !== 'ok' ? 2000 : busy ? 300 : 1000);
}

/* What the last state says, whatever the page is showing. */
function base() {
  if (!S) return 'loading';
  if (S.round === null) return 'empty';
  if (S.replay.running) return 'replay';
  if (S.read < S.total || S.sorters.some((w) => w.pid) || !S.checked) return 'run';
  return S.late.length ? 'late' : S.wrong ? 'wrong' : 'done';
}
const kind = () => (link === 'ok' ? base() : link);
const gliding = () => !still.matches && T - glideAt < GLIDE_S;
const batchOf = (w) => `${w.partition}/${w.to}`;

/* Take over a new state, and note what happened since the one before. */
function take(now, next) {
  const same = S !== null && next !== null && next === facts, old = same ? S : null;
  S = now; facts = next;
  if (!same) {
    falls = []; unsure = []; wanted = null; refused = ''; ended = null; replayAsked = false; hover = null;
    glideAt = swapAt = -99; slots = 0; small = new Map();
    for (const w of team) w.diedAt = -99;
  }
  if (facts) {
    const saved = now.left.map((n, p) => facts.lens[p] - n);
    follow(now, saved, !same);
    mark(now, saved, !same);
    cv.setAttribute('aria-valuemax', now.windows.length);
  }
  station(now, !same);
  if ((old?.replay.running || replayAsked) && !now.replay.running) {
    replayAsked = false;
    if (now.replay.outcome === 'switched') {
      swapAt = T;
      tell('The new counts replaced the old ones in one step.');
    } else ended = now.replay.outcome;
  }
  if (now.replay.cells) small = new Map(now.replay.cells.map((c) => [at(c.key, c.window), c.count]));
  else if (!now.replay.running) small = new Map();
  if (wanted !== null && (base() !== 'run' || now.sorters[wanted].state === 'dead')) wanted = null;
  if (!acting && !failed && base() === 'run' && now.read < now.total
      && now.sorters.every((w) => w.state === 'resting' && !w.lost)) begin();
  pump();
}

/* What became of the batches of ended workers. It is kept here, because the
   server forgets a worker's loss when it is started again. */
function follow(now, saved, first) {
  now.sorters.forEach((w, i) => {
    if (w.state !== 'dead' || !w.lost) {
      unsure[i] = undefined;
      falls.forEach((f) => { if (f.i === i) f.live = false; });
      return;
    }
    const { records: n, partition: p, to, status } = w.lost;
    unsure[i] ??= T;
    if (status === 'unknown' && T - unsure[i] < 6) return; // still being looked up
    let f = falls.find((one) => one.live && one.i === i && one.p === p && one.to === to);
    const isNew = !f;
    if (isNew) falls.push(f = { i, p, to, n, live: true, at: first ? -99 : T, savedAt: null, by: null, seen: null });
    Object.assign(f, { status, error: w.error, by: w.lost.saved_by ?? f.by });
    if (isNew && !first) tell(`Worker ${i + 1} is gone. ${status === 'aborted' ? `${count(n, 'event was', 'events were')} not saved and will be read again.` : outcome(f)}`);
  });
  for (const f of falls) {
    if (f.status !== 'aborted' || f.savedAt !== null) continue;
    f.holder = now.sorters.findIndex((w) => w.state === 'holding' && w.partition === f.p && w.to === f.to);
    if (f.holder >= 0) f.seen = f.holder;
    if (saved[f.p] < f.to) continue;
    f.by ??= f.seen;
    f.savedAt = first ? -99 : T;
    if (!first) tell(`${f.by === null ? `All ${fmt(f.n)} are saved` : `Worker ${f.by + 1} saved all ${fmt(f.n)}`}. Each is counted once.`);
  }
}
const outcome = (f) => (f.error ? 'It stopped with an error. ' : '') + {
  committed: 'Its last batch was already saved.',
  none: 'It held no batch.',
  unknown: 'It is not known whether its batch was saved.',
}[f.status];

/* Where each mark belongs now. A cell gets as many solid marks as its count. */
function mark(now, saved, first) {
  const all = now.read === now.total, late = new Set(now.late.map((e) => e.id));
  const rank = (e) => (e.line >= saved[e.p] ? 2 : late.has(e.id) ? 1 : 0);
  let room = EXTRA;
  extras = [];
  now.cells.forEach((c, index) => {
    const evs = facts.cells.get(at(c.key, c.window)) ?? [], solid = Math.min(c.count, c.truth);
    [...evs].sort((a, b) => rank(a) - rank(b)).forEach((e, i) => {
      e.solid = i < solid;
      e.gap = !e.solid && late.has(e.id);
      e.missing = !e.solid && !e.gap && all;
    });
    if (c.count > c.truth) {
      const n = Math.min(c.count - c.truth, Math.max(1, room));
      room -= n;
      extras.push({ n, a: evs.at(-1)?.a ?? -Math.PI / 2 + (index % 9 - 4) * 0.25, window: c.window });
    }
  });
  const held = now.sorters.filter((w) => w.state === 'holding' && w.to > saved[w.partition])
    .map((w) => ({ p: w.partition, from: w.to - w.records, to: w.to }));
  const fell = falls.filter((f) => f.status === 'aborted' && f.to > saved[f.p])
    .map((f) => ({ p: f.p, from: f.to - f.n, to: f.to }));
  const inside = (list, r) => list.find((b) => b.p === r.p && r.i >= b.from && r.i < b.to);
  headTo = saved.map((n, p) => Math.max(n, ...[...held, ...fell].filter((b) => b.p === p).map((b) => b.to)));
  if (first) heads = [...headTo];
  const home = [];
  for (const r of facts.recs) {
    const holding = inside(held, r), falling = inside(fell, r), was = r.st;
    const st = r.first && r.e.solid ? 'saved'
      : r.i < saved[r.p] ? (!r.first ? 'gone' : r.e.gap ? 'late' : 'none')
        : holding ? 'held' : falling ? 'fallen' : 'queue';
    if (r.fell && !falling && st === 'saved' && !first) r.redUntil = T + RED_S;
    r.fell = !!falling;
    if (st === was) continue;
    Object.assign(r, { st, sx: r.x, sy: r.y, go: first ? -99 : T, home: false });
    r.wait = holding || falling ? (r.i - (holding ?? falling).from) * 0.013 : 0;
    if (st === 'late') r.slot = slots++;
    if (st === 'saved' && !first) {
      r.savedAt = T;
      if (was === 'late') { r.home = true; home.push(r); }
    }
  }
  home.forEach((r, i) => { r.wait = i / home.length * 1.1; });
  if (home.length) glideAt = T;
}

/* Where the workers stand: at the partition they hold, or held last. */
function station(now, first) {
  now.sorters.forEach((w, i) => {
    const one = team[i], alive = w.state !== 'dead';
    if (one.alive && !alive) one.diedAt = first ? -99 : T;
    one.alive = alive;
    if (first) one.p = i;
    one.p = w.partition ?? (alive ? one.p : w.lost?.partition ?? one.p);
    one.holds = w.partition !== null;
  });
  for (const p of [0, 1, 2]) {
    let place = team.some((one) => one.p === p && one.holds) ? 1 : 0;
    for (const one of team.filter((w) => w.p === p)) {
      if (!one.alive) place = Math.max(1, place);
      one.place = one.holds ? 0 : place++;
    }
  }
}

/* Actions: one at a time, in the order they were asked for */

let line = Promise.resolve();
function inLine(name, work) {
  const mine = line.then(async () => {
    acting = name; failed = null; ended = null;
    const done = await work();
    await poll();
    acting = null;
    pump();
    return done;
  });
  line = mine.catch(() => {});
  return mine;
}
async function post(path, body) {
  try {
    const answer = await simulated(path, { body: JSON.stringify(body) });
    const said = await answer.json();
    return answer.ok ? { ok: true, status: 200 } : { status: answer.status, words: `${said.error}${answer.status < 500 ? ' Nothing changed.' : ''}` };
  } catch {
    return { status: 0, words: "The simulation did not answer." };
  }
}
function fail(head, answer) {
  wanted = null;
  failed = { head, sub: answer.words, during: kind() };
}
const act = (path, body, head) => inLine(path, async () => {
  const answer = await post(path, body);
  if (!answer.ok) fail(head, answer);
  else if (path === '/replay') replayAsked = true;
});

/* The prepared stream waits for the page: its workers start now. */
function begin() {
  acting = '/start';
  inLine('/start', async () => {
    for (const i of [0, 1, 2]) {
      const answer = await post('/start', { sorter: i });
      if (!answer.ok && answer.status !== 409) { fail('The workers\ndid not\nstart.', answer); return; }
    }
  });
}
const wake = (list) => inLine('/start', async () => {
  for (const i of list) {
    const answer = await post('/start', { sorter: i });
    if (!answer.ok) { fail(`Worker ${i + 1}\ndid not\ncome back.`, answer); return; }
  }
});
function press(i) {
  if (kind() !== 'run') return;
  if (S.sorters[i].state === 'dead') { if (!acting) wake([i]); return; }
  wanted = i; refused = ''; failed = null;
  pump();
}
/* A kill counts only in the middle of a batch, so it waits for one. */
function pump() {
  if (wanted === null || acting || kind() !== 'run') return;
  const i = wanted, w = S.sorters[i];
  if (w.state !== 'holding' || batchOf(w) === refused) return;
  acting = '/kill';
  inLine('/kill', async () => {
    if (wanted !== i) return; // a new stream was asked for since
    const answer = await post('/kill', { sorter: i });
    if (answer.status === 409) refused = batchOf(w); // saved just before: the next one
    else if (!answer.ok) fail(`Worker ${i + 1}\nwas not\nstopped.`, answer);
  });
}
const deliver = () => act('/deliver', {}, 'The late\nevents were\nnot added.');
const replay = () => act('/replay', {}, 'The replay\ndid not\nstart.');
function send() {
  wanted = null; // the old round ends here
  const picked = [...document.querySelectorAll('#stream input')].map((i) => [i.name, Number(i.value)]);
  act('/send', { ...Object.fromEntries(picked), events: 1, wait: 0 }, 'The stream\nwas not\nsent.');
}
const askAgain = () => { failed = null; poll(); };
const openStream = () => $('stream').showModal();

/* Drawing */

let lowest = 0; // of the words above the disc, so that it does not move with each sentence
function layout() {
  const W = cv.clientWidth, H = cv.clientHeight, m = innerWidth <= 900, d = Math.min(devicePixelRatio || 1, 2);
  cv.width = W * d; cv.height = H * d;
  g.setTransform(d, 0, 0, d, 0, 0);
  const css = getComputedStyle(document.documentElement);
  for (const k of ['ground', 'ink', 'soft', 'signal']) C[k] = css.getPropertyValue(`--${k}`).trim();
  if (m) {
    const top = Math.max(290, lowest), end = H - 132;
    const R = Math.max(40, Math.min(W * 0.37, ((end - top) / 2 - 24) / 1.17));
    const mini = R * 0.27;
    L = { W, H, m, R, cx: W / 2, cy: (top + end) / 2, bead: 19, mini, mx: W - 20 - mini, my: top + 6 + mini };
    return;
  }
  const f = Math.max(56, Math.min(W * 0.064, H * 0.11, 92)), bead = 34, foot = H - 238;
  // [right edge, top, bottom] of the words on the left, with a gap.
  const words = [[500, 0, 74], [64 + 4.95 * f, foot - 2.9 * f, H - 186], [438, H - 186, H - 108], [342, H - 108, H - 52]];
  const wide = [[64 + 5.4 * f, foot - 1.95 * f, H - 186], [538, H - 108, H - 52]]; // when all is read: no queues then
  const cy = H * 0.505, right = (R) => W - R - Math.max(90, W * 0.073);
  const clear = (R, cx) => {
    const out = Math.max(1.12 * R + bead + 6, 1.2 * R);
    const away = (left, right, top, bottom) => Math.hypot(Math.max(left - cx, 0, cx - right), Math.max(top - cy, 0, cy - bottom));
    return out <= H - cy && words.every(([x, a, b]) => away(0, x, a, b) >= out)
      && wide.every(([x, a, b]) => away(0, x, a, b) >= R + 8) && away(W - 210, W, H - 116, H - 52) >= out;
  };
  // As large as fits, and then as far to the right as fits.
  let R = Math.min(H * 0.41, W * 0.265), cx = right(R);
  while (R > 80 && !clear(R, cx)) {
    cx -= 4;
    if (cx < W * 0.4) { R -= 2; cx = right(R); }
  }
  const from = H < 760 ? 84 : 120, mini = Math.min(R * 0.3, (foot - 1.95 * f - from - 12) / 2);
  L = { W, H, m, R, cx, cy, bead, mini, mx: 56 + mini, my: from + mini };
}
const pt = (a, r) => [L.cx + r * L.R * Math.cos(a), L.cy + r * L.R * Math.sin(a)];
function target(r) {
  const mid = facts.mid[r.p];
  if (r.st === 'saved' || (r.st === 'held' && r.first)) return pt(r.e.a, r.e.r);
  if (r.st === 'held' || r.st === 'gone') return pt(mid, 1.13);
  // By the golden angle: how many more will be late is not known.
  if (r.st === 'late') return pt(r.slot * 2.399963 - Math.PI / 2 + drift * 0.012, 1.1 + r.j * 0.06);
  if (r.st === 'fallen') {
    return r.e ? pt(r.e.a + (r.j - 0.5) * 0.25, Math.min(1.02, r.e.r + 0.1 + r.k * 0.17)) : pt(mid + (r.j - 0.5) * 0.5, 0.92 + r.k * 0.1);
  }
  const q = r.i - heads[r.p];
  return pt(mid - (L.m ? 0.2 : 0.15) - Math.max(q, 0) * 0.027, 1.075 + (r.i % 3) * 0.045);
}
function dot(x, y, r, colour, alpha, ring) {
  if (alpha <= 0.01) return;
  g.globalAlpha = alpha;
  g.beginPath(); g.arc(x, y, Math.max(r, 0.4), 0, TAU);
  if (ring) { g.strokeStyle = colour; g.lineWidth = ring; g.stroke(); } else { g.fillStyle = colour; g.fill(); }
}
function draw(view) {
  g.clearRect(0, 0, L.W, L.H);
  const disc = facts ?? blank, N = disc.evs.length, size = L.R / Math.sqrt(N) * 0.8, quick = !still.matches;
  const now = base(), loud = !['run', 'loading', 'empty'].includes(now);
  const faint = (window, to) => (hover !== null && window !== hover ? to : 1);
  const grow = view === 'swapped' && quick ? 0.25 * (1 - ease((T - swapAt) / 0.6)) : 0;
  // The check runs outwards once, through the minutes.
  const swell = (e) => (view === 'done' && quick && T - doneAt < 2 ? 1 + 0.4 * Math.max(0, 1 - Math.abs((T - doneAt) / 1.2 - e.r) / 0.13) : 1);

  for (const e of disc.evs) {
    const r = e.rec, arriving = r?.home && quick && T - r.go - r.wait < 1;
    if (e.missing || (e.solid && !arriving)) continue;
    const [x, y] = pt(e.a, e.r), dim = faint(e.window, 0.3);
    if ((e.gap || arriving) && loud) {
      dot(x, y, size * 1.12, C.ground, 1);
      dot(x, y, size * 0.9, C.signal, dim, size * 0.42);
    } else if (e.gap) dot(x, y, size * 0.7, C.soft, dim, 1.5);
    else dot(x, y, size * 0.26, C.ink, 0.42 * dim);
  }
  for (const p of [0, 1, 2]) heads[p] += (headTo[p] - heads[p]) * (quick ? 0.12 : 1);
  for (const r of disc.recs) {
    const q = r.i - heads[r.p];
    if (r.st === 'none' || (r.st === 'queue' && (q > QUEUE || q < -1))) { r.x = null; continue; }
    const last = r.st === 'fallen' ? 0.9 : r.home ? 1 : 0.55, f = quick ? ease((T - r.go - r.wait) / last) : 1;
    if (r.st === 'gone' && f >= 1) { r.x = null; continue; }
    const [tx, ty] = target(r);
    if (r.st === 'queue' || r.sx == null) { r.x = tx; r.y = ty; } else { r.x = r.sx + (tx - r.sx) * f; r.y = r.sy + (ty - r.sy) * f; }
    const dim = faint(r.e?.window, 0.22);
    if (r.st === 'held' && f >= 1) {
      if (r.first) dot(r.x, r.y, size * 0.8, r.fell ? C.signal : C.ink, dim, L.m ? 1.2 : 2.2);
      continue;
    }
    const alpha = r.st === 'gone' ? 1 - f : r.st === 'queue' ? Math.min(1, Math.max(0, 1 - q / 50)) : 1;
    const pulse = r.st === 'saved' && quick ? 1 + 0.35 * Math.max(0, 1 - Math.abs((T - r.savedAt) / 0.16 - 1)) : 1;
    const red = r.fell || (r.st === 'late' && loud) || (r.home && f < 1) || (r.st === 'saved' && T < r.redUntil);
    dot(r.x, r.y, size * pulse * (1 + grow) * (r.st === 'late' && !loud ? 0.6 : 1) * (r.st === 'saved' ? swell(r.e) : 1),
      red ? C.signal : r.st === 'late' ? C.soft : C.ink, alpha * dim);
  }
  // Larger than a seat, so they come after the marks around them, and all rings after all gaps.
  const missing = disc.evs.filter((e) => e.missing);
  for (const e of missing) dot(...pt(e.a, e.r), size * 2.24, C.ground, 1);
  for (const e of missing) dot(...pt(e.a, e.r), size * 1.8, C.signal, faint(e.window, 0.3), size * 0.84);
  if (facts) {
    for (const { n, a, window } of extras) {
      for (let i = 0; i < n; i++) {
        const row = Math.floor(i / 8), wide = Math.min(8, n - row * 8);
        dot(...pt(a + (i % 8 - (wide - 1) / 2) * 0.05, 1.06 + row * 0.035), size, C.signal, faint(window, 0.3));
      }
    }
  }
  if (now === 'replay') {
    const part = L.mini / L.R;
    for (const [id, evs] of facts.cells) {
      const n = small.get(id) ?? 0;
      evs.forEach((e, i) => dot(L.mx + e.r * L.mini * Math.cos(e.a), L.my + e.r * L.mini * Math.sin(e.a), size * part * (i < n ? 1.05 : 0.4), C.ink, i < n ? 1 : 0.4));
    }
  }
  for (const w of team) w.x = null;
  if (now === 'run' || now === 'empty') for (const w of team) worker(w, disc.mid, quick);
  g.globalAlpha = 1;
}
function worker(w, mid, quick) {
  const step = Math.max(0.24, (2 * L.bead + 12) / (1.12 * L.R)); // so that neighbours never touch
  const want = mid[w.p] + w.place * step;
  w.a += Math.atan2(Math.sin(want - w.a), Math.cos(want - w.a)) * (quick ? 0.11 : 1);
  const gone = w.alive ? 0 : quick ? ease(T - w.diedAt) : 1, [x, y] = pt(w.a, 1.12), size = L.bead * (1 - gone * 0.3);
  w.x = x; w.y = y;
  dot(x, y, L.bead + 5, C.ground, 1);
  if (!w.alive) g.setLineDash([4, 5]);
  dot(x, y, size, w.alive ? (link === 'ok' ? C.ink : C.soft) : C.signal, 1, w.alive ? 0 : 3);
  g.setLineDash([]);
  g.fillStyle = w.alive ? C.ground : C.signal;
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.font = `650 ${Math.round((L.m ? 18 : 28) * (1 - gone * 0.25))}px -apple-system,"SF Pro Display",system-ui`;
  g.fillText(w.i + 1, x, y + 1);
}

/* Words */

/* What the page shows: the state, or the step that is under way. */
function viewNow() {
  if (acting === '/send') return 'sending';
  if (link !== 'ok') return link;
  const now = base();
  if (now === 'run' || now === 'empty' || now === 'replay') return now;
  if (acting === '/replay') return 'replay';
  if (acting === '/deliver' || gliding()) return 'adding';
  if (T - swapAt < SWAPPED_S) return 'swapped';
  return ended ? 'ended' : now;
}
const total = () => S.cells.reduce((n, c) => n + c.count, 0);
/* [headline, its red part, sentence, main button, what it does] */
function words(view) {
  const cells = S?.cells.length ?? 0, wait = null;
  switch (view) {
    case 'loading': return ['Finding\nthe counts.', '', 'Reading what the workers have saved so far.', 'One moment', wait];
    case 'sending': return ['Sending\nthe stream.', '', 'The old counts are cleared, then three workers start.', 'One moment', wait];
    case 'down': return ["The events\ncould not\nbe loaded.", '', 'Check your connection. The page tries again every 2 seconds.', 'Ask again now', askAgain];
    case 'lost': return ['', 'Database\nlost.', `${facts ? `These ${fmt(total())} were saved before it went.` : 'No counts were read yet.'} The page keeps asking. If its tables are gone, send a new stream.`, 'Ask again now', askAgain];
    case 'empty': return ['Nothing\ncounted yet.', '', '1,200 events have a place here. None has been sent.', 'Send 1,200 events', send];
    case 'run': return running();
    case 'late': {
      const n = S.late.length, short = S.cells.filter((c) => c.count < c.truth).length, over = S.cells.filter((c) => c.count > c.truth).length;
      return ['', `${fmt(n)} came\ntoo late.`, `${n === 1 ? 'Its minute' : 'Their minutes'} had closed, so ${short} of ${cells} counts ${short === 1 ? 'is' : 'are'} short. Each red ring is a gap.${over ? ` ${count(over, 'count')} too high.` : ''}`,
        n === 1 ? 'Add the late event' : `Add the ${fmt(n)} late events`, deliver];
    }
    case 'adding': return ['Closing\nthe gaps.', '', 'Every late event goes to the minute it belongs to.', 'Adding them', wait];
    case 'replay': return ['Counting it\nall again.', '', 'The old counts stay until the new ones are complete.', 'Counting again', wait];
    case 'swapped': return ['Swapped in\none step.', '', 'Nobody ever saw half a result.', 'Send a messier stream', openStream];
    case 'ended': return ended === 'unchanged' ? ['The new\ncount\nstopped.', '', 'The old counts are unchanged.', 'Count it all again', replay]
      : ['The new\ncount\nended.', '', 'It is not known whether the counts changed.', 'Count it all again', replay];
    case 'wrong': {
      const short = S.cells.some((c) => c.count < c.truth), over = S.cells.some((c) => c.count > c.truth);
      return ['', S.wrong === 1 ? '1 count\nis wrong.' : `${S.wrong} counts\nare wrong.`,
        `${[short && 'Red rings are events that no worker counted.', over && 'Red marks outside the disc were counted too often.'].filter(Boolean).join(' ')} The pipeline cannot say why.`, 'Count it all again', replay];
    }
    default: return [`All ${cells} counts\nare right.`, '', `${fmt(facts.evs.length)} events, each counted once. Checked against the true answer.`, 'Send a messier stream', openStream];
  }
}
function running() {
  const dead = S.sorters.flatMap((w, i) => (w.state === 'dead' ? [i] : [])), alive = 3 - dead.length;
  const open = falls.filter((f) => f.status === 'aborted' && f.savedAt === null).at(-1);
  const saved = falls.filter((f) => f.savedAt !== null && T - f.savedAt < SAVED_S).at(-1);
  const other = falls.filter((f) => f.status !== 'aborted' && T - f.at < SAVED_S).at(-1);
  let head = `${fmt(total())}\ncounted.\nBreak it.`, red = '';
  let sub = alive === 3 ? 'Each dot is one event. Three workers count them. Stop one. Is any lost?'
    : `${alive === 1 ? 'One worker carries' : 'Two workers carry'} on. It is slower, but nothing is lost.`;
  if (!alive) {
    head = 'Nobody is\ncounting.'; sub = 'Nothing is lost. Every event waits where it was.';
  } else if (open) {
    head = `Worker ${open.i + 1}\nis gone.\n`; red = `${fmt(open.n)} fell out.`;
    sub = (open.error ? 'It stopped with an error. ' : '') + (open.holder >= 0 ? `Worker ${open.holder + 1} is reading the same ${fmt(open.n)} again.`
      : 'They were read but not saved, so they are still in the log.');
  } else if (saved) {
    head = saved.by === null ? `All ${fmt(saved.n)}\nare saved.` : `Worker ${saved.by + 1}\nsaved all ${fmt(saved.n)}.`;
    sub = 'The same events, read again. Each one is counted once.';
  } else if (other) {
    head = `Worker ${other.i + 1}\nis gone.`; sub = outcome(other);
  }
  if (dead.length) return [head, red, sub, dead.length === 1 ? `Bring worker ${dead[0] + 1} back` : 'Bring them back', acting === '/start' ? null : () => wake(dead)];
  if (wanted !== null) return [head, red, sub, 'Waiting for its next batch', null];
  return [head, red, sub, 'Kill worker 2', () => press(1)];
}

let shown = '', spoken = '', doing = null;
function write(view) {
  let [head, red, sub, button, action] = words(view);
  if (failed && failed.during !== kind()) failed = null;
  const bad = failed && !acting;
  if (bad) { head = failed.head; red = ''; sub = failed.sub; }
  doing = action;
  const news = bad ? `failed ${head}` : view;
  if (news !== spoken) {
    // The others say it themselves, when it happens.
    if (bad || ['late', 'wrong', 'done', 'lost', 'down', 'ended'].includes(view)) tell(`${head}${red} ${sub}`.replace(/\s+/g, ' ').trim());
    if (view === 'done' && !bad) doneAt = T;
    spoken = news;
  }
  const key = [head, red, sub, button, !action, view].join('|');
  if (key === shown) return;
  shown = key;
  $('head').replaceChildren(head, ...(red ? [make('b', { textContent: red })] : []));
  put($('sub'), sub);
  put($('go'), button);
  $('go').setAttribute('aria-disabled', String(!action)); // not disabled: that would drop the focus
  $('again').hidden = view !== 'done';
  $('openCounts').hidden = !facts;
  if (L.m) {
    const end = $('sub').getBoundingClientRect().bottom - cv.getBoundingClientRect().top + 6;
    if (end > Math.max(290, lowest)) { lowest = end; layout(); }
  }
}

/* One minute */

function tip() {
  $('tip').hidden = hover === null;
  if (hover === null) { cv.setAttribute('aria-valuetext', 'No minute chosen'); return; }
  const cells = S.cells.filter((c) => c.window === hover), sum = (k) => cells.reduce((n, c) => n + c[k], 0);
  const wrong = cells.filter((c) => c.wrong).length, more = wrong ? `, ${count(wrong, 'count')} wrong` : '';
  put($('tip'), `${clock(hover)}   ${sum('count')} of ${sum('truth')}${more}`);
  cv.setAttribute('aria-valuenow', S.windows.indexOf(hover) + 1);
  cv.setAttribute('aria-valuetext', `${clock(hover)}, ${sum('count')} of ${sum('truth')} counted${more}`);
  const far = Math.max(0, ...facts.evs.filter((e) => e.window === hover).map((e) => e.r));
  const [x, y] = tip.at || pt(-0.9, far), w = $('tip').offsetWidth;
  $('tip').style.transform = `translate(${Math.min(L.W - w - 12, Math.max(12, x - w / 2))}px,${Math.max(8, y - 62)}px)`;
}
const workerAt = (ev, room) => team.find((w) => w.x !== null && Math.hypot(w.x - ev.offsetX, w.y - ev.offsetY) < L.bead + room);
cv.onpointermove = cv.onpointerdown = (ev) => {
  const near = workerAt(ev, 8);
  cv.style.cursor = near && kind() === 'run' ? 'pointer' : '';
  let best = null, d = 20;
  for (const e of near || !facts ? [] : facts.evs) {
    const [a, b] = pt(e.a, e.r), q = Math.hypot(a - ev.offsetX, b - ev.offsetY);
    if (q < d) { d = q; best = e.window; }
  }
  hover = best; tip.at = [ev.offsetX, ev.offsetY];
};
cv.onpointerleave = (ev) => { if (ev.pointerType !== 'touch') hover = null; }; // a tapped minute stays
cv.onclick = (ev) => { const w = workerAt(ev, 10); if (w) press(w.i); };
cv.onblur = () => { hover = null; };
cv.onkeydown = (ev) => {
  const d = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[ev.key];
  if (ev.key === 'Escape') hover = null;
  if (!d || !facts) return;
  ev.preventDefault();
  const all = S.windows, i = all.indexOf(hover);
  hover = all[i < 0 ? (d > 0 ? 0 : all.length - 1) : (i + d + all.length) % all.length];
  tip.at = null;
};
addEventListener('keydown', (ev) => {
  if (!['1', '2', '3'].includes(ev.key) || ev.repeat || ev.metaKey || ev.ctrlKey || ev.altKey) return;
  if (!document.querySelector('dialog[open]')) press(Number(ev.key) - 1);
});

/* Every count, and every event that was not counted */

const lists = ['late', 'refused', 'repeated'].map(() => {
  const list = { rows: SHOWN, title: make('h4'), why: make('p'), items: make('ul', { tabIndex: -1 }), more: make('button', { className: 'quiet', type: 'button', textContent: 'Show more' }) };
  list.more.onclick = () => {
    list.rows += SHOWN;
    counts();
    if (list.more.hidden) list.items.focus();
  };
  $('left').append(make('section', {}, list.title, list.why, list.items, list.more));
  return list;
});
function fill(list, title, why, rows, item) {
  put(list.title, title);
  put(list.why, why);
  const some = rows.slice(0, list.rows), key = JSON.stringify(some);
  list.more.hidden = rows.length <= list.rows;
  if (list.key === key) return;
  list.key = key;
  list.items.replaceChildren(...some.map(item));
}
const cut = (key) => (key.length > 12 ? `${key.slice(0, 11)}…` : key);
let table = '';
function counts() {
  if (!facts) return;
  // A count is spread over all partitions: while they are read, most of a gap is only unread.
  const red = (c) => c.wrong || (c.late > 0 && c.truth - c.count <= c.late);
  const key = JSON.stringify([S.cells, S.keys, S.windows]);
  if (key !== table) {
    table = key;
    const cells = new Map(S.cells.map((c) => [at(c.key, c.window), c]));
    const head = (scope, text, title = '') => { const el = make('th', { textContent: text, title }); el.setAttribute('scope', scope); return el; };
    const cell = (c) => {
      if (c.count === c.truth) return make('td', { textContent: fmt(c.count) });
      if (red(c)) return make('td', { className: 'x', textContent: `${fmt(c.count)}/${fmt(c.truth)}` });
      return make('td', { className: 'o', textContent: c.count ? fmt(c.count) : '–' });
    };
    $('table').replaceChildren(make('table', {}, make('caption', { textContent: 'Events counted for each minute and key' }),
      make('thead', {}, make('tr', {}, head('col', 'Minute'), ...S.keys.map((k) => head('col', cut(k), k)))),
      make('tbody', {}, ...S.windows.map((w) => make('tr', {}, head('row', clock(w)), ...S.keys.map((k) => cell(cells.get(at(k, w)))))))));
  }
  const all = S.cells.length, ok = S.cells.filter((c) => c.count === c.truth).length;
  const short = S.cells.some((c) => c.count < c.truth && red(c)), over = S.cells.some((c) => c.count > c.truth);
  put($('ctSum'), [link === 'ok' ? '' : 'These are the last counts that were read.',
    S.checked && ok === all ? `All ${all} match the true answer.` : `${ok} of ${all} match the true answer.`,
    short ? 'Red and short: 21/22 means one is missing.' : '', over ? 'Red and above: 23/22 means one too many.' : '',
    S.read < S.total ? 'Pale ones are still filling.' : ''].filter(Boolean).join(' '));

  const seconds = S.wait_ms / 1000;
  fill(lists[0], `${fmt(S.late.length)} late`, 'Read after their minute had closed.', [...S.late].reverse(),
    (e) => make('li', { title: e.key }, `${cut(e.key)}, ${clock(e.time, true)}`, make('span', { textContent: `Minute ${clock(e.window)} had closed, ${seconds} s wait` })));
  fill(lists[1], `${fmt(S.refused.length)} refused`, 'Broken lines. They are never counted.', [...S.refused].reverse(),
    (e) => make('li', {}, e.reason, make('span', {}, make('code', { textContent: e.line ?? 'The line was not found in the log.' }))));
  const again = facts.recs.filter((r) => r.e && !r.first && r.i < facts.lens[r.p] - S.left[r.p]).sort((a, b) => b.i - a.i)
    .map(({ e }) => ({ id: e.id, key: e.key, time: e.time }));
  fill(lists[2], S.resends === null ? 'Sent twice: not known' : `${fmt(S.resends)} sent twice`, 'Same id as an event that came earlier, so not counted again.', again,
    (e) => make('li', { title: e.key }, `${cut(e.key)}, ${clock(e.time, true)}`, make('span', {}, make('code', { textContent: e.id }))));
}

/* The controls */

$('go').onclick = () => { if (doing) doing(); };
$('again').onclick = () => { if (!acting) replay(); };
$('openStream').onclick = openStream;
$('openCounts').onclick = () => {
  for (const list of lists) list.rows = SHOWN;
  counts();
  $('counts').showModal();
  $('counts').scrollTop = 0;
};
$('stream').onclose = () => {
  if ($('stream').returnValue === 'send') send();
  $('stream').returnValue = ''; // Escape keeps the last value
};
/* The three stops are the choices that the server offers. */
const STOPS = { duplicates: [0, 5, 20], late: [0, 4, 12], order: [0, 20, 50], broken: [0, 1, 5] };
for (const input of document.querySelectorAll('#stream input')) {
  const say = () => {
    const n = STOPS[input.name][input.value], text = n ? `${n} in 100` : 'none';
    input.previousElementSibling.textContent = text;
    input.setAttribute('aria-valuetext', text);
  };
  input.oninput = say;
  say();
}

let before = 0;
function frame(now) {
  const dt = Math.min((now - before) / 1000, 0.05);
  before = now; T += dt;
  if (link === 'ok' && !still.matches) drift += dt;
  $('slow').hidden = !!S?.full;
  const view = viewNow();
  write(view); draw(view); tip();
  requestAnimationFrame(frame);
}
const again = () => { lowest = 0; shown = ''; layout(); };
addEventListener('resize', again);
matchMedia('(prefers-color-scheme:dark)').addEventListener('change', layout);
layout();
requestAnimationFrame(frame);
poll();
