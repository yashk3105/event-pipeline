const SETTINGS = {"window": 60000, "batch": 25, "hold": 1400, "retry": 50, "replayBatch": 50, "replayPause": 250, "waits": [30000, 120000, 300000], "defaults": {"duplicates": 1, "late": 1, "order": 1, "broken": 1, "events": 1, "wait": 0}, "first": 7};
/* The pipeline's rules in the browser, for the copy of the live page that has
   no server. pipeline/demo.py puts SETTINGS, with the numbers of the Python
   code, above this comment. tests/test_browser_demo.py checks that both reach
   the same tables.

   Tables stand for the PostgreSQL tables, and a batch for a transaction: what
   it would save is kept apart, and is added in one step or thrown away.
   Workers are not processes here, only functions that take turns. */

/* pipeline/events.py. The saved streams come from json.dumps, so a 1.0, which
   JavaScript can't tell from a 1, is not among them. */
function readEvent(line) {
  let event;
  try { event = JSON.parse(line); } catch { return { reason: 'not valid JSON' }; }
  const reason = problem(event);
  return reason ? { reason } : { event };
}
function problem(event) {
  const fields = ['version', 'id', 'key', 'time'];
  if (typeof event !== 'object' || event === null || Array.isArray(event)) return 'not a JSON object';
  const missing = fields.filter((name) => !Object.hasOwn(event, name));
  if (missing.length) return `missing field: ${missing.join(', ')}`;
  if (Object.keys(event).length !== fields.length) return 'unknown field';
  if (event.version !== 1) return 'unknown version';
  for (const name of ['id', 'key']) {
    const value = event[name];
    if (typeof value !== 'string' || !value || /(?! )[\p{C}\p{Z}]/u.test(value)) return `${name} is not a printable, non-empty string`;
    if ([...value].length > 200) return `${name} is longer than 200 characters`;
  }
  if (!Number.isSafeInteger(event.time) || event.time < 0) return 'time is not a whole number of milliseconds in range';
  return null;
}

const cellOf = (key, start) => JSON.stringify([key, start]);
const startOf = (time) => time - time % SETTINGS.window;
const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

class Tables {
  positions = [0, 1, 2].map(() => ({ position: 0, maxTime: 0 }));
  seen = new Set();
  counts = new Map();
  late = [];
  refused = [];

  add(cell, n) { this.counts.set(cell, (this.counts.get(cell) ?? 0) + n); }

  /* _count in pipeline/counter.py: reads the next records and works out what
     they change. Nothing is saved yet. */
  read(log, partition, limit, wait) {
    const { position, maxTime } = this.positions[partition], from = log[partition].findIndex((r) => r.offset >= position);
    const records = from < 0 ? [] : log[partition].slice(from, from + limit);
    const batch = { partition, records: records.length, end: position, maxTime, seen: [], counts: new Map(), late: [], refused: [] };
    const mine = new Set();
    for (const { offset, line } of records) {
      batch.end = offset + 1;
      const { event, reason } = readEvent(line);
      if (reason) { batch.refused.push({ partition, position: offset, reason }); continue; }
      batch.maxTime = Math.max(batch.maxTime, event.time);
      if (this.seen.has(event.id) || mine.has(event.id)) continue; // sent twice: the first one counts
      mine.add(event.id);
      const window = startOf(event.time), cell = cellOf(event.key, window);
      if (window + SETTINGS.window + wait <= batch.maxTime) {
        batch.late.push({ partition, position: offset, id: event.id, key: event.key, time: event.time, window, corrected: false });
      } else batch.counts.set(cell, (batch.counts.get(cell) ?? 0) + 1);
    }
    batch.seen = [...mine];
    return batch;
  }

  /* The commit: everything of a batch in one step. */
  save(batch) {
    for (const id of batch.seen) this.seen.add(id);
    for (const [cell, n] of batch.counts) this.add(cell, n);
    this.late.push(...batch.late);
    this.refused.push(...batch.refused);
    this.positions[batch.partition] = { position: batch.end, maxTime: batch.maxTime };
  }

  /* pipeline/correct.py */
  correct() {
    const waiting = this.late.filter((e) => !e.corrected);
    for (const e of waiting) { e.corrected = true; this.add(cellOf(e.key, e.window), 1); }
    return waiting.length;
  }
}

/* One saved stream: its three logs, and the true counts from the generator. */
class Round {
  constructor(number, { lines, counts }, wait) {
    this.number = number;
    this.wait = wait;
    this.log = lines.map((part) => {
      let offset = 0;
      return part.map((line) => { const record = { offset, line }; offset += line.length + 1; return record; });
    });
    this.total = lines.flat().length;
    this.truth = new Map(Object.entries(counts).flatMap(([key, starts]) => Object.entries(starts).map(([start, n]) => [cellOf(key, Number(start)), n])));
    this.tables = new Tables();
    this.workers = [0, 1, 2].map((index) => new Worker(index));
    this.open = []; // batches that are not saved yet, the oldest first
    this.saves = new Map(); // which worker saved a batch
    this.replay = { running: false, outcome: null, tables: null };
    this.name();
  }

  /* Which event each line is, or -1 for a line that is refused. */
  name() {
    const known = new Map();
    this.events = [];
    this.lines = this.log.map((part, partition) => part.map(({ line }) => {
      const { event } = readEvent(line);
      if (!event) return -1;
      if (!known.has(event.id)) {
        known.set(event.id, this.events.length);
        this.events.push({ id: event.id, key: event.key, time: event.time, window: startOf(event.time), partition });
      }
      return known.get(event.id);
    }));
  }

  before(partition, position) { return this.log[partition].filter((r) => r.offset < position).length; }
  left(tables) { return this.log.map((part, p) => part.length - this.before(p, tables.positions[p].position)); }
}

class Worker {
  constructor(index) { Object.assign(this, { index, state: 'resting', batch: null, heldAt: 0, lost: null }); }
  get working() { return this.state === 'waiting' || this.state === 'holding'; }
}

class Refusal extends Error {
  constructor(status, words) { super(words); this.status = status; }
}

/* What pipeline/live.py answers. `load` gives a saved stream by its name, and
   `clock` has now() and sleep(ms). */
class Office {
  constructor(load, clock) { Object.assign(this, { load, clock, round: null, number: 0, opening: null }); }

  async start(choices, prepared = 0) {
    const { duplicates, late, order: mixed, broken, wait } = choices;
    // Loaded first: if that fails, the old round is left alone.
    const stream = await this.load(`${duplicates}${late}${mixed}${broken}`)
      .catch(() => { throw new Refusal(404, 'Its saved events could not be loaded. Check your connection.'); });
    const round = new Round(this.number + 1, stream, SETTINGS.waits[wait]);
    for (const p of [0, 1, 2]) for (let i = 0; i < prepared; i++) round.tables.save(round.tables.read(round.log, p, SETTINGS.batch, round.wait));
    this.number = round.number;
    this.round = round; // the workers of the old one see that, and stop
    if (!prepared) for (const i of [0, 1, 2]) this.hire(i);
  }
  ready() {
    this.opening ??= this.start(SETTINGS.defaults, SETTINGS.first).catch((error) => { this.opening = null; throw error; });
    return this.opening;
  }

  hire(index) {
    const worker = this.round.workers[index] = new Worker(index);
    worker.state = 'waiting';
    this.work(this.round, worker);
  }

  /* count in pipeline/live_worker.py */
  async work(round, worker) {
    const gone = () => this.round !== round || worker.state === 'dead';
    let partitions = [0, 1, 2];
    for (;;) {
      let held = false, batch = null;
      for (const [i, p] of partitions.entries()) {
        // The lock of the partition's row: others skip it.
        if (round.open.some((other) => other.partition === p)) { held = true; continue; }
        batch = round.tables.read(round.log, p, SETTINGS.batch, round.wait);
        if (batch.records) { partitions = [...partitions.slice(i + 1), ...partitions.slice(0, i + 1)]; break; }
      }
      if (!batch?.records) {
        if (!held) { worker.state = 'resting'; return; }
        await this.clock.sleep(SETTINGS.retry); // its holder may be killed
        if (gone()) return;
        continue;
      }
      round.open.push(batch);
      // The locks of the counts: PostgreSQL lets one open batch at a time add to a count.
      const blocked = () => round.open.slice(0, round.open.indexOf(batch)).some((other) => [...batch.counts.keys()].some((cell) => other.counts.has(cell)));
      while (blocked()) {
        await this.clock.sleep(SETTINGS.retry);
        if (gone()) return;
      }
      Object.assign(worker, { batch, state: 'holding', heldAt: this.clock.now() });
      await this.clock.sleep(SETTINGS.hold);
      if (gone()) return;
      round.tables.save(batch);
      round.open = round.open.filter((other) => other !== batch);
      worker.state = 'waiting';
      const id = `${batch.partition}/${batch.end}`;
      round.saves.set(id, worker.index);
      for (const { lost } of round.workers) if (lost?.id === id) lost.saved_by = worker.index;
    }
  }

  act(path, values) {
    const { round } = this;
    if (round.replay.running) throw new Refusal(409, 'A replay is running.');
    const worker = round.workers[values.sorter];
    if (path === '/kill') {
      if (worker.state !== 'holding') throw new Refusal(409, 'That worker holds no batch now.');
      // The rollback: the batch is thrown away, and its locks are gone.
      const { batch } = worker, id = `${batch.partition}/${batch.end}`;
      round.open = round.open.filter((other) => other !== batch);
      worker.state = 'dead';
      worker.lost = { id, records: batch.records, partition: batch.partition, to: round.before(batch.partition, batch.end), status: 'aborted', saved_by: round.saves.get(id) ?? null };
      return {};
    }
    if (path === '/start') {
      if (worker.working) throw new Refusal(409, 'That worker is still working.');
      this.hire(values.sorter);
      return {};
    }
    if (path === '/deliver') return { added: round.tables.correct() };
    if (path === '/replay') {
      if (round.workers.some((one) => one.working)) throw new Refusal(409, 'The workers are still busy.');
      if (round.left(round.tables).some(Boolean)) throw new Refusal(409, 'Some events are not read yet.');
      this.countAgain(round);
      return {};
    }
    throw new Refusal(404, 'There is no such action.');
  }

  /* pipeline/replay.py: new tables beside the old ones, and then one step. */
  async countAgain(round) {
    const tables = new Tables();
    round.replay = { running: true, outcome: null, tables };
    for (const p of [0, 1, 2]) {
      for (;;) {
        const batch = tables.read(round.log, p, SETTINGS.replayBatch, round.wait);
        if (!batch.records) break;
        await this.clock.sleep(SETTINGS.replayPause);
        if (this.round !== round) return;
        tables.save(batch);
      }
    }
    tables.correct();
    round.tables = tables;
    round.replay = { running: false, outcome: 'switched', tables: null };
  }

  facts() { return { round: this.round.number, events: this.round.events, lines: this.round.lines }; }

  state() {
    const { round } = this, { tables, replay } = round;
    const cellsOf = (counts) => [...counts].map(([cell, count]) => { const [key, window] = JSON.parse(cell); return { key, window, count }; });
    const left = round.left(tables), read = round.total - left.reduce((a, b) => a + b), all = read === round.total;
    const late = tables.late.filter((e) => !e.corrected).map(({ key, time, window, id }) => ({ key, time, window, id }))
      .sort((a, b) => a.time - b.time || order(a.id, b.id));
    const refused = [...tables.refused].sort((a, b) => a.position - b.position || a.partition - b.partition)
      .map(({ partition, position, reason }) => ({ reason, line: round.log[partition].find((r) => r.offset === position).line }));
    const known = [...round.truth.keys(), ...tables.counts.keys()].map((cell) => JSON.parse(cell));
    const keys = [...new Set(known.map(([key]) => key))].sort(order), windows = [...new Set(known.map(([, window]) => window))].sort(order);
    const cells = keys.flatMap((key) => windows.map((window) => {
      const count = tables.counts.get(cellOf(key, window)) ?? 0, truth = round.truth.get(cellOf(key, window)) ?? 0;
      return { key, window, count, truth, late: late.filter((e) => e.key === key && e.window === window).length, wrong: count > truth || (all && count !== truth) };
    }));
    return {
      round: round.number, read, total: round.total, checked: all && !replay.running, left, keys, windows, cells,
      wrong: cells.filter((c) => c.wrong).length, late, refused, resends: read - tables.seen.size - refused.length,
      wait_ms: round.wait, full: false, hold_ms: SETTINGS.hold,
      sorters: round.workers.map((w) => {
        const holding = w.state === 'holding';
        return {
          state: w.state, pid: w.working ? w.index + 1 : null, // no process: only a sign that it works
          partition: holding ? w.batch.partition : null, records: holding ? w.batch.records : null,
          held_ms: holding ? Math.floor(this.clock.now() - w.heldAt) : null, error: false,
          lost: w.lost && { records: w.lost.records, partition: w.lost.partition, to: w.lost.to, status: w.lost.status, saved_by: w.lost.saved_by },
          to: holding ? round.before(w.batch.partition, w.batch.end) : null,
        };
      }),
      replay: {
        running: replay.running, outcome: replay.outcome, switched: false,
        read: replay.running ? round.total - round.left(replay.tables).reduce((a, b) => a + b) : null,
        cells: replay.running ? cellsOf(replay.tables.counts) : null,
      },
    };
  }

  /* In place of fetch in app.js. It fails, as fetch would, if the first stream can't be loaded. */
  async answer(path, { body } = {}) {
    const give = (status, data) => ({ ok: status === 200, status, json: async () => data });
    await this.ready();
    if (path === '/state') return give(200, this.state());
    if (path === '/round') return give(200, this.facts());
    try {
      const values = JSON.parse(body);
      if (path !== '/send') return give(200, this.act(path, values));
      if (this.round.replay.running) throw new Refusal(409, 'A replay is running.');
      await this.start(values);
      return give(200, {});
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return give(error.status, { error: error.message });
    }
  }
}

/* The simulation, with the saved streams of this site and the browser's clock. */
const office = new Office(async (name) => {
  const answer = await fetch(`streams/${name}.json`);
  if (!answer.ok) throw new Error(answer.status);
  return answer.json();
}, { now: () => performance.now(), sleep: (ms) => new Promise((done) => { setTimeout(done, ms); }) });
const simulated = (path, options) => office.answer(path, options);

/* On a phone the disc may be below the button: show what the button does. */
function showDisc() {
  const low = document.querySelector('.note').getBoundingClientRect().bottom + 16 - innerHeight;
  const top = Math.min(low, document.querySelector('.now').getBoundingClientRect().top - 16);
  if (L.m && top > 0) scrollBy({ top, behavior: still.matches ? 'auto' : 'smooth' });
}
