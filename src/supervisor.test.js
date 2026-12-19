import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Supervisor } from './supervisor.js';
import { parseInstrumentId } from './instruments.js';
import { sheetTabName } from './columns.js';

function silentLog() {
  return { info() {}, warn() {}, error() {} };
}

function mockAuth() {
  return {
    tokens: { idToken: 'id', refreshToken: 'r' },
    email: 'a@b.c',
    password: 'pw',
    getSecrets: () => ['pw'],
    async ensure() { return { changed: false, tokens: this.tokens }; },
  };
}

function inst(raw, intervals, slot = 1) {
  return { ...parseInstrumentId(raw), intervals, slot };
}

function baseCfg() {
  return {
    sampleMs: 15_000,
    configPollMs: 5_000,
    closeGraceMs: 2000,
    afterCloseBufferMs: 60_000,
    wsHost: 'wss://example',
    wsTag: 't',
    statusPath: '',
  };
}

describe('Supervisor instrument hot-swap', () => {
  it('overwrites the same slot tabs and does not delete sheets', async () => {
    const created = [];
    const dropped = [];
    const deletedSheets = [];
    const sink = {
      async ensureStaticTabs() {},
      async ensureInstrument(instrument) {
        created.push({
          slot: instrument.slot,
          symbol: instrument.symbol,
          intervals: [...instrument.intervals],
        });
      },
      dropInstrument(instrument) {
        dropped.push({ slot: instrument.slot, symbol: instrument.symbol });
      },
      async retainSession() { return 0; },
      async writeRows() { return 0; },
    };
    const client = {
      isOpen: () => false,
      dropSymbol() {},
      async disconnect() {},
      async connect() {},
    };
    const supervisor = new Supervisor({
      cfg: baseCfg(),
      log: silentLog(),
      configSheet: { read: async () => ({}) },
      sink,
      auth: mockAuth(),
      client,
      now: () => Date.parse('2026-08-17T10:00:00+05:30'),
    });

    const x = inst('NSE:FUTURE:NIFTY-I', ['2m', '3m', '5m'], 1);
    const y = inst('NSE:OPTIONS:NIFTY2681824300CE', ['2m', '3m', '5m'], 1);
    await supervisor.reconcile([x]);
    await supervisor.reconcile([y]);

    assert.deepEqual(created.map((c) => c.symbol), ['NIFTY-I', 'NIFTY2681824300CE']);
    assert.deepEqual(created.map((c) => c.slot), [1, 1]);
    assert.deepEqual(created[0].intervals, ['2m', '3m', '5m']);
    assert.deepEqual(dropped.map((d) => d.symbol), ['NIFTY-I']);
    assert.deepEqual(deletedSheets, []);
    assert.deepEqual(supervisor.liveInstruments.map((i) => i.id), [y.id]);
    assert.equal(supervisor.instrumentState.has(x.slot), true);
    assert.equal(supervisor.instrumentState.get(y.slot).backfilledSessionDate, null);
    assert.equal(sheetTabName(y.slot, 0), '1A');
    assert.equal(sheetTabName(y.slot, 2), '1C');
  });

  it('backfills a newly added instrument immediately', async () => {
    const requested = [];
    const sink = {
      async ensureStaticTabs() {},
      async ensureInstrument() {},
      dropInstrument() {},
      async retainSession() { return 0; },
      async writeRows(rows) { return rows.length; },
    };
    const client = {
      isOpen: () => true,
      ws: { readyState: 1 },
      dropSymbol() {},
      async disconnect() {},
      async connect() {},
      ohlcCollector: { getBars() { return []; } },
      async requestInterval(instrument, interval) {
        requested.push(`${instrument.id}:${interval}`);
        return {
          ok: true,
          candles: [{
            date: '2026-08-17T09:15:00+05:30',
            totals: { buy: { volume: 2 }, sell: { volume: 1 } },
            max: { buy: { volume: 2 }, sell: { volume: 1 } },
            footprint: [{ level: 1, buy: { volume: 2 }, sell: { volume: 1 } }],
          }],
        };
      },
      async requestOhlc() {
        return { ok: true, bars: [{ time: '2026-08-17T09:15:00+05:30', open: 1, high: 1, low: 1, close: 1, volume: 1, oi: 1 }] };
      },
    };
    const supervisor = new Supervisor({
      cfg: baseCfg(),
      log: silentLog(),
      configSheet: { read: async () => ({}) },
      sink,
      auth: mockAuth(),
      client,
      now: () => Date.parse('2026-08-17T10:00:00+05:30'),
    });
    supervisor.liveConfig = { email: 'a@b.c', password: 'pw' };
    const y = inst('MCX:FUTURE:CRUDEOIL-I', ['2m'], 2);
    await supervisor.reconcile([y]);
    const wrote = await supervisor.sampleDue(true);
    assert.ok(requested.includes('MCX:FUTURE:CRUDEOIL-I:2m'));
    assert.equal(wrote > 0, true);
    assert.equal(supervisor.instrumentState.get(y.slot).backfilledSessionDate, '2026-08-17');
  });

  it('requests only the timeframes listed on each instrument', async () => {
    const requested = [];
    const created = [];
    const supervisor = new Supervisor({
      cfg: baseCfg(),
      log: silentLog(),
      configSheet: { read: async () => ({}) },
      sink: {
        async ensureStaticTabs() {},
        async ensureInstrument(instrument) {
          created.push({ slot: instrument.slot, symbol: instrument.symbol, intervals: [...instrument.intervals] });
        },
        dropInstrument() {},
        async retainSession() { return 0; },
        async writeRows() { return 0; },
      },
      auth: mockAuth(),
      client: {
        isOpen: () => true,
        ws: { readyState: 1 },
        dropSymbol() {},
        async disconnect() {},
        async connect() {},
        ohlcCollector: { getBars() { return []; } },
        async requestInterval(instrument, interval) {
          requested.push(`${instrument.id}:${interval}`);
          return { ok: true, candles: [] };
        },
        async requestOhlc() { return { ok: true, bars: [] }; },
      },
      now: () => Date.parse('2026-08-17T10:00:00+05:30'),
    });
    supervisor.liveConfig = { email: 'a@b.c', password: 'pw' };
    const nifty = inst('NSE:FUTURE:NIFTY-I', ['5m', '10m'], 1);
    const crude = inst('MCX:FUTURE:CRUDEOIL-I', ['15m'], 2);
    await supervisor.reconcile([nifty, crude]);
    await supervisor.sampleDue(true);
    assert.deepEqual(created, [
      { slot: 1, symbol: 'NIFTY-I', intervals: ['5m', '10m'] },
      { slot: 2, symbol: 'CRUDEOIL-I', intervals: ['15m'] },
    ]);
    assert.deepEqual(requested.sort(), [
      'MCX:FUTURE:CRUDEOIL-I:15m',
      'NSE:FUTURE:NIFTY-I:10m',
      'NSE:FUTURE:NIFTY-I:5m',
    ]);
  });

  it('does not request data when an instrument has no timeframes', async () => {
    const requested = [];
    const created = [];
    const supervisor = new Supervisor({
      cfg: baseCfg(),
      log: silentLog(),
      configSheet: { read: async () => ({}) },
      sink: {
        async ensureStaticTabs() {},
        async ensureInstrument(instrument) {
          created.push({ slot: instrument.slot, symbol: instrument.symbol, intervals: [...instrument.intervals] });
        },
        dropInstrument() {},
        async retainSession() { return 0; },
        async writeRows() { return 0; },
      },
      auth: mockAuth(),
      client: {
        isOpen: () => true,
        ws: { readyState: 1 },
        dropSymbol() {},
        async disconnect() {},
        async connect() {},
        ohlcCollector: { getBars() { return []; } },
        async requestInterval(instrument, interval) {
          requested.push(`${instrument.id}:${interval}`);
          return { ok: true, candles: [] };
        },
        async requestOhlc() { return { ok: true, bars: [] }; },
      },
      now: () => Date.parse('2026-08-17T10:00:00+05:30'),
    });
    supervisor.liveConfig = { email: 'a@b.c', password: 'pw' };
    await supervisor.reconcile([inst('NSE:FUTURE:NIFTY-I', [], 1)]);
    const wrote = await supervisor.sampleDue(true);
    assert.deepEqual(created, [{ slot: 1, symbol: 'NIFTY-I', intervals: [] }]);
    assert.deepEqual(requested, []);
    assert.equal(wrote, 0);
  });

  it('hot-swaps timeframes on a slot and overwrites those tabs', async () => {
    const created = [];
    const dropped = [];
    const supervisor = new Supervisor({
      cfg: baseCfg(),
      log: silentLog(),
      configSheet: { read: async () => ({}) },
      sink: {
        async ensureStaticTabs() {},
        async ensureInstrument(instrument) {
          created.push({ slot: instrument.slot, symbol: instrument.symbol, intervals: [...instrument.intervals] });
        },
        dropInstrument(instrument) {
          dropped.push({ slot: instrument.slot, symbol: instrument.symbol, intervals: [...instrument.intervals] });
        },
        async retainSession() { return 0; },
        async writeRows() { return 0; },
      },
      auth: mockAuth(),
      client: { isOpen: () => false, dropSymbol() {}, async disconnect() {}, async connect() {} },
      now: () => Date.parse('2026-08-17T10:00:00+05:30'),
    });

    const first = inst('NSE:FUTURE:NIFTY-I', ['2m', '3m', '5m'], 1);
    const next = inst('NSE:FUTURE:NIFTY-I', ['5m', '10m'], 1);
    await supervisor.reconcile([first]);
    await supervisor.reconcile([next]);

    assert.deepEqual(created, [
      { slot: 1, symbol: 'NIFTY-I', intervals: ['2m', '3m', '5m'] },
      { slot: 1, symbol: 'NIFTY-I', intervals: ['5m', '10m'] },
    ]);
    assert.deepEqual(dropped, [{ slot: 1, symbol: 'NIFTY-I', intervals: ['5m', '10m'] }]);
    assert.equal(supervisor.instrumentState.get(first.slot).backfilledSessionDate, null);
    assert.deepEqual(supervisor.liveInstruments[0].intervals, ['5m', '10m']);
  });

  it('retains rows overnight and clears once at 09:14 IST', async () => {
    const retained = [];
    const x = inst('NSE:FUTURE:NIFTY-I', ['2m', '3m', '5m'], 1);
    let nowMs = Date.parse('2026-08-17T10:00:00+05:30');
    const supervisor = new Supervisor({
      cfg: baseCfg(),
      log: silentLog(),
      configSheet: { read: async () => ({}) },
      sink: {
        async ensureStaticTabs() {},
        async ensureInstrument() {},
        dropInstrument() {},
        async retainSession(instrument, dateStr) {
          retained.push({ slot: instrument.slot, symbol: instrument.symbol, dateStr, intervals: [...instrument.intervals] });
          return dateStr === '2026-08-18' ? 4 : 0;
        },
        async writeRows() { return 0; },
      },
      auth: mockAuth(),
      client: { isOpen: () => false, dropSymbol() {}, async disconnect() {}, async connect() {} },
      now: () => nowMs,
    });

    await supervisor.reconcile([x]);
    assert.equal(retained.at(-1).dateStr, '2026-08-17');
    assert.deepEqual(retained.at(-1).intervals, ['2m', '3m', '5m']);
    assert.equal(supervisor.instrumentState.get(x.slot).retainedDate, '2026-08-17');

    nowMs = Date.parse('2026-08-18T08:00:00+05:30');
    assert.equal(await supervisor.retainCurrentDay(), 0);
    assert.equal(retained.length, 1);
    nowMs = Date.parse('2026-08-18T09:14:00+05:30');
    assert.equal(await supervisor.retainCurrentDay(), 4);
    assert.equal(await supervisor.retainCurrentDay(), 0);
    assert.equal(retained.length, 2);
    assert.equal(retained.at(-1).dateStr, '2026-08-18');
    assert.equal(supervisor.instrumentState.get(x.slot).retainedDate, '2026-08-18');
  });

  it('keeps and backfills the last working day after midnight when the flag is set', async () => {
    const retained = [];
    const requested = [];
    const wroteTimes = [];
    const x = inst('NSE:FUTURE:NIFTY-I', ['5m'], 1);
    const twoAm = Date.parse('2026-08-18T02:00:00+05:30');
    const sink = {
      async ensureStaticTabs() {},
      async ensureInstrument() {},
      dropInstrument() {},
      async retainSession(instrument, dateStr) {
        retained.push(dateStr);
        return 0;
      },
      async writeRows(rows) {
        wroteTimes.push(...rows.map((r) => r.candle_time));
        return rows.length;
      },
    };
    const client = {
      isOpen: () => true,
      ws: { readyState: 1 },
      dropSymbol() {},
      async disconnect() {},
      async connect() {},
      ohlcCollector: { getBars() { return []; } },
      async requestInterval(instrument, interval, dates) {
        requested.push({ interval, dates: [...(dates || [])] });
        return {
          ok: true,
          candles: [{
            date: '2026-08-17T09:15:00+05:30',
            totals: { buy: { volume: 2 }, sell: { volume: 1 } },
            max: { buy: { volume: 2 }, sell: { volume: 1 } },
            footprint: [{ level: 1, buy: { volume: 2 }, sell: { volume: 1 } }],
          }],
        };
      },
      async requestOhlc() {
        return {
          ok: true,
          bars: [{ time: '2026-08-17T09:15:00+05:30', open: 1, high: 1, low: 1, close: 1, volume: 1, oi: 1 }],
        };
      },
    };

    const off = new Supervisor({
      cfg: baseCfg(),
      log: silentLog(),
      configSheet: { read: async () => ({}) },
      sink,
      auth: mockAuth(),
      client,
      now: () => twoAm,
    });
    off.liveConfig = { email: 'a@b.c', password: 'pw' };
    await off.reconcile([x]);
    const wroteOff = await off.sampleDue(true);
    assert.equal(retained.at(-1), '2026-08-17');
    assert.equal(wroteOff, 0);
    assert.deepEqual(requested, []);

    retained.length = 0;
    requested.length = 0;
    wroteTimes.length = 0;
    const on = new Supervisor({
      cfg: { ...baseCfg(), lastWorkingDay: true },
      log: silentLog(),
      configSheet: { read: async () => ({}) },
      sink,
      auth: mockAuth(),
      client,
      now: () => twoAm,
    });
    on.liveConfig = { email: 'a@b.c', password: 'pw' };
    await on.reconcile([x]);
    const wroteOn = await on.sampleDue(true);
    assert.equal(retained.at(-1), '2026-08-17');
    assert.equal(on.instrumentState.get(x.slot).retainedDate, '2026-08-17');
    assert.equal(wroteOn > 0, true);
    assert.equal(wroteTimes[0], '2026-08-17T09:15:00+05:30');
    assert.equal(requested.length > 0, true);
    assert.equal(requested[0].dates.includes('2026-08-17'), true);
  });

  it('requests only intervals whose current candle can have closed', async () => {
    let nowMs = Date.parse('2026-08-17T10:00:03+05:30');
    const requested = [];
    const x = inst('NSE:FUTURE:NIFTY-I', ['2m', '5m'], 1);
    const sink = {
      async ensureStaticTabs() {},
      async ensureInstrument() {},
      dropInstrument() {},
      async retainSession() { return 0; },
      async writeRows() { return 0; },
    };
    const client = {
      isOpen: () => true,
      ws: { readyState: 1 },
      dropSymbol() {},
      async disconnect() {},
      async connect() {},
      ohlcCollector: { getBars() { return []; } },
      async requestInterval(instrument, interval) {
        requested.push(interval);
        const rolled = interval === '2m' && nowMs >= Date.parse('2026-08-17T10:02:02+05:30');
        return {
          ok: true,
          candles: [{
            date: rolled
              ? '2026-08-17T10:02:00+05:30'
              : '2026-08-17T10:00:00+05:30',
          }],
        };
      },
      async requestOhlc() { return { ok: true, bars: [] }; },
    };
    const cfg = { ...baseCfg(), sampleMs: 5_000 };
    const supervisor = new Supervisor({
      cfg,
      log: silentLog(),
      configSheet: { read: async () => ({}) },
      sink,
      auth: mockAuth(),
      client,
      now: () => nowMs,
    });
    supervisor.liveConfig = { email: 'a@b.c', password: 'pw' };
    await supervisor.reconcile([x]);

    await supervisor.sampleDue(true);
    assert.deepEqual(requested.sort(), ['2m', '5m']);

    requested.length = 0;
    nowMs = Date.parse('2026-08-17T10:00:08+05:30');
    await supervisor.sampleDue(false);
    assert.deepEqual(requested, []);

    nowMs = Date.parse('2026-08-17T10:02:02+05:30');
    await supervisor.sampleDue(false);
    assert.deepEqual(requested, ['2m']);
  });

  it('keeps SAMPLE_MS on a start-to-start cadence when a sample overruns', async () => {
    const startedAt = Date.parse('2026-08-17T10:00:00+05:30');
    let nowMs = startedAt;
    const x = inst('NSE:FUTURE:NIFTY-I', ['2m'], 1);
    const supervisor = new Supervisor({
      cfg: { ...baseCfg(), sampleMs: 5_000 },
      log: silentLog(),
      configSheet: { read: async () => ({}) },
      sink: {
        async ensureStaticTabs() {},
        async ensureInstrument() {},
        dropInstrument() {},
        async retainSession() { return 0; },
        async writeRows() { return 0; },
      },
      auth: mockAuth(),
      client: {
        isOpen: () => true,
        ws: { readyState: 1 },
        dropSymbol() {},
        async disconnect() {},
        async connect() {},
        ohlcCollector: { getBars() { return []; } },
        async requestInterval() {
          nowMs += 6_200;
          return { ok: true, candles: [{ date: '2026-08-17T10:00:00+05:30' }] };
        },
        async requestOhlc() { return { ok: true, bars: [] }; },
      },
      now: () => nowMs,
    });
    supervisor.liveConfig = { email: 'a@b.c', password: 'pw' };
    await supervisor.reconcile([x]);

    await supervisor.sampleDue(true);

    assert.equal(supervisor.nextSampleAt, startedAt + 10_000);
  });
});

describe('Supervisor closed trading days', () => {
  function fixture({ lastWorkingDay = false } = {}) {
    let nowMs = Date.parse('2026-10-02T10:00:00+05:30');
    let open = true;
    const calls = { auth: 0, connect: 0, disconnect: 0, footprint: [], ohlc: [], rows: [] };
    const auth = mockAuth();
    auth.ensure = async () => { calls.auth += 1; return { changed: false }; };
    const supervisor = new Supervisor({
      cfg: { ...baseCfg(), lastWorkingDay }, log: silentLog(), auth,
      configSheet: { read: async () => ({}) },
      sink: {
        async ensureStaticTabs() {}, async ensureInstrument() {}, dropInstrument() {},
        async retainSession() { return 0; },
        async writeRows(rows) { calls.rows.push(...rows); return rows.length; },
      },
      client: {
        isOpen: () => open, dropSymbol() {},
        async disconnect() { calls.disconnect += 1; open = false; },
        async connect() { calls.connect += 1; open = true; },
        ohlcCollector: { getBars: () => [] },
        async requestInterval(instrument, interval, dates) {
          calls.footprint.push({ id: instrument.id, dates });
          return { ok: true, candles: [{ date: `${dates[0]}T09:15:00+05:30` }] };
        },
        async requestOhlc(instrument) { calls.ohlc.push(instrument.id); return { ok: true, bars: [] }; },
      },
      now: () => nowMs,
    });
    supervisor.liveConfig = { email: 'a@b.c', password: 'pw' };
    return { supervisor, calls, setNow: (time) => { nowMs = Date.parse(time); } };
  }

  it('makes no data requests on a holiday/weekend, then reconnects automatically on Monday', async () => {
    const { supervisor, calls, setNow } = fixture();
    await supervisor.reconcile([inst('NSE:FUTURE:NIFTY-I', ['5m'])]);
    for (const time of [
      '2026-10-02T10:00:00+05:30', '2026-10-02T15:40:30+05:30',
      '2026-10-02T17:00:00+05:30', '2026-10-03T10:00:00+05:30',
      '2026-10-04T10:00:00+05:30', '2026-10-05T09:14:59+05:30',
    ]) {
      setNow(time);
      assert.equal(await supervisor.sampleDue(true), 0);
    }
    assert.equal(calls.disconnect, 1);
    assert.equal(calls.connect, 0);
    assert.equal(calls.auth, 0);
    assert.deepEqual(calls.footprint, []);
    assert.deepEqual(calls.ohlc, []);
    assert.deepEqual(calls.rows, []);
    assert.equal(supervisor.lastSampleAt, null);

    setNow('2026-10-05T09:20:02+05:30');
    assert.equal(await supervisor.sampleDue(false), 1);
    assert.equal(calls.connect, 1);
    assert.equal(calls.rows[0].candle_time, '2026-10-05T09:15:00+05:30');
    assert.deepEqual(calls.footprint[0].dates, ['2026-10-05']);
  });

  it('uses the previous trading session for an explicit holiday backfill', async () => {
    const { supervisor, calls } = fixture({ lastWorkingDay: true });
    await supervisor.reconcile([inst('NSE:FUTURE:NIFTY-I', ['5m'])]);
    assert.equal(supervisor.instrumentState.get(1).retainedDate, '2026-10-01');
    assert.equal(await supervisor.sampleDue(true), 1);
    assert.equal(calls.rows[0].candle_time, '2026-10-01T09:15:00+05:30');
    assert.equal(calls.footprint[0].dates.includes('2026-10-02'), false);
  });

  it('samples only MCX when mixed instruments run on an NSE holiday', async () => {
    const { supervisor, calls } = fixture({ lastWorkingDay: true });
    const nse = inst('NSE:FUTURE:NIFTY-I', ['5m'], 1);
    const mcx = inst('MCX:FUTURE:CRUDEOIL-I', ['5m'], 2);
    await supervisor.reconcile([nse, mcx]);
    // Mark the optional debug backfill done; NSE remains closed while MCX is live.
    supervisor.instrumentState.get(1).backfilledSessionDate = '2026-10-01';
    assert.equal(supervisor.instrumentState.get(2).retainedDate, '2026-10-02');
    assert.equal(await supervisor.sampleDue(true), 1);
    assert.deepEqual(calls.ohlc, [mcx.id]);
    assert.deepEqual(calls.footprint.map((call) => call.id), [mcx.id]);
    assert.equal(calls.footprint[0].dates[0], '2026-10-02');
    assert.equal(calls.rows[0].candle_time, '2026-10-02T09:15:00+05:30');
  });
});

describe('Supervisor failure recovery', () => {
  function fixture({ afterClose = false } = {}) {
    let nowMs = Date.parse(afterClose ? '2026-08-17T16:00:00+05:30' : '2026-08-17T10:00:00+05:30');
    let failed = true;
    let requests = 0;
    const x = inst('NSE:FUTURE:NIFTY-I', ['2m']);
    const supervisor = new Supervisor({
      cfg: baseCfg(), log: silentLog(), auth: mockAuth(),
      configSheet: { read: async () => ({}) },
      sink: {
        async ensureStaticTabs() {}, async ensureInstrument() {},
        dropInstrument() {}, async retainSession() { return 0; },
        async writeRows(rows) { return rows.length; },
      },
      client: {
        isOpen: () => true, ws: { readyState: 1 }, dropSymbol() {},
        async connect() {}, async disconnect() {},
        ohlcCollector: { getBars: () => [] },
        async requestInterval() {
          requests += 1;
          return failed ? { ok: false, candles: [], error: 'network timeout' }
            : { ok: true, candles: [{ date: '2026-08-17T09:15:00+05:30' }] };
        },
        async requestOhlc() {
          return { ok: true, bars: [{ time: '2026-08-17T09:15:00+05:30', open: 1, close: 1 }] };
        },
      }, now: () => nowMs,
    });
    supervisor.liveConfig = { email: 'a@b.c', password: 'pw' };
    return {
      supervisor, x, get requests() { return requests; },
      advance(ms) { nowMs += ms; }, recover() { failed = false; },
    };
  }

  it('backs off failed data responses without claiming success, then recovers an after-hours backfill', async () => {
    const f = fixture({ afterClose: true });
    await f.supervisor.reconcile([f.x]);
    await assert.rejects(f.supervisor.sampleDue(false), /network timeout/);
    assert.equal(f.supervisor.lastSampleAt, null);
    assert.ok(f.supervisor.lastAttemptAt);
    assert.equal(f.supervisor.instrumentState.get(1).backfilledSessionDate, null);
    assert.equal(await f.supervisor.sampleDue(false), 0);
    assert.equal(f.requests, 1);
    f.advance(1000);
    await assert.rejects(f.supervisor.sampleDue(false), /network timeout/);
    f.advance(1999);
    assert.equal(await f.supervisor.sampleDue(false), 0);
    assert.equal(f.requests, 2);
    f.advance(1);
    f.recover();
    assert.ok(await f.supervisor.sampleDue(false) > 0);
    assert.equal(f.supervisor.lastError, null);
    assert.equal(f.supervisor.sampleRetryAt, 0);
    assert.equal(f.supervisor.instrumentState.get(1).backfilledSessionDate, '2026-08-17');
  });

  it('keeps a previously backfilled session eligible after a later write fails', async () => {
    const f = fixture();
    f.recover();
    await f.supervisor.reconcile([f.x]);
    await f.supervisor.sampleDue(true);
    const lastGood = f.supervisor.lastSampleAt;
    f.supervisor.sink.writeRows = async () => { throw new Error('Sheet write failed'); };
    f.advance(60_000);
    await assert.rejects(f.supervisor.sampleDue(true), /Sheet write failed/);
    assert.equal(f.supervisor.lastSampleAt, lastGood);
    assert.equal(f.supervisor.instrumentState.get(1).backfilledSessionDate, null);
  });

  it('removes completed sleep callbacks during prolonged idling and wakes promptly on stop', async () => {
    const f = fixture();
    f.supervisor.cfg.configPollMs = 1;
    // No live instruments, so this exercises the actual config/sleep loop only.
    f.supervisor.refreshConfig = async () => {};
    const running = f.supervisor.run();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(f.supervisor.wakeConfig.size <= 1);
    assert.ok(f.supervisor.wakeSample.size <= 1);
    f.supervisor.stop();
    await running;
    assert.equal(f.supervisor.wakeConfig.size, 0);
    assert.equal(f.supervisor.wakeSample.size, 0);
  });
});
