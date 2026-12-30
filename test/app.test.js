// -----------------------------------------------------------------------------
// src/app.js: the wiring of the SDK events, run against a fake Gladys:
// getConfig() failing in `connected` then the
// recovery, `disconnected` cancelling the pending try, the pauses read at
// start and saved at shutdown, no read before the configuration, and no read
// out of its interval for a configuration saved again unchanged or a device
// renamed.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import {
  ARCHIVE,
  archiveAnswer,
  FEED,
  gtfsZip,
  LIST,
  listPage,
  tripFeed,
  useTimetable,
  world,
} from './helpers/fixtures.js';
import { refreshCreatedDevices, stopRefreshLoop } from '../src/devices/refreshLoop.js';
import { normalizeConfig } from '../src/config.js';
import { clearPollSchedule } from '../src/devices/pollSchedule.js';
import { clearStateCache } from '../src/devices/stateCache.js';
import { clearReadings } from '../src/devices/readings.js';
import { clearOutages, setOutageListener } from '../src/devices/outage.js';
import { clearSceneMemory } from '../src/scenes/triggers.js';
import { clearRealtimeCache } from '../src/api/realtime.js';
import { clearSuggestions } from '../src/devices/suggestions.js';
import { stopListDate } from '../src/api/stops.js';
import {
  LIST_CHECK_MS,
  refreshTimetable,
  resetTimetable,
  setTimetableClock,
  setTimetableDir,
  setTimetableListener,
  startTimetable,
} from '../src/api/timetable.js';

const STOP_ID = 'transit-stop:RKAP71';
const RAW_CONFIG = { stops: 'RKAP71', nearby_stops: 0, language: 'fr' };
const silent = { info() {}, warn() {}, error() {}, debug() {} };

/** A timetable that starts nothing (src/api/timetable.js is tested on its own). */
function idleTimetable() {
  const table = { starts: 0, stops: 0 };
  table.start = () => {
    table.starts += 1;
  };
  table.stop = async () => {
    table.stops += 1;
  };
  return table;
}

/** A fake Gladys that keeps the handlers the app registers. */
function wiredGladys({ getConfig } = {}) {
  const gladys = createFakeGladys();
  const handlers = { events: {}, actions: {}, sceneActions: {}, widgets: {} };
  Object.assign(gladys, {
    handlers,
    discovered: [],
    connects: 0,
    getConfigCalls: 0,
    onScanRequest: (fn) => (handlers.scan = fn),
    onPoll: (fn) => (handlers.poll = fn),
    onDeviceCreated: (fn) => (handlers.created = fn),
    onDeviceUpdated: (fn) => (handlers.updated = fn),
    onAction: (key, fn) => (handlers.actions[key] = fn),
    onSceneAction: (key, fn) => (handlers.sceneActions[key] = fn),
    onWidgetGet: (key, fn) => (handlers.widgets[key] = fn),
    onConfigUpdated: (fn) => (handlers.configUpdated = fn),
    on: (event, fn) => (handlers.events[event] = fn),
    handleShutdown: (fn) => (handlers.shutdown = fn),
    async connect() {
      gladys.connects += 1;
    },
    async getConfig() {
      gladys.getConfigCalls += 1;
      return getConfig ? getConfig(gladys.getConfigCalls) : RAW_CONFIG;
    },
    async publishDiscoveredDevices(devices) {
      gladys.discovered.push(devices);
    },
  });
  gladys.devices = [
    {
      external_id: STOP_ID,
      name: 'Tram stop',
      params: [
        { name: 'stop_code', value: 'RKAP71' },
        { name: 'routes', value: '' },
      ],
    },
  ];
  return gladys;
}

/** Timers that only fire when told. */
function manualTimers() {
  const pending = new Map();
  let next = 1;
  return {
    pending,
    setTimeout(fn, ms) {
      const id = next++;
      pending.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      pending.delete(id);
    },
    async fireAll() {
      const due = [...pending.values()];
      pending.clear();
      for (const { fn } of due) await fn();
    },
  };
}

/** The sources, and the reads of the feed they get. */
function feeds() {
  const calls = stubFetch(world(Date.now(), [{ minutes: 5 }]));
  return { reads: () => calls.filter((call) => call.url.includes(FEED)).length, calls };
}

/** Wait (bounded) for the background refresh the app starts. */
async function until(predicate, what) {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${what}`);
}

const pauses = () => {
  const calls = { load: 0, stop: 0 };
  const stopped = Promise.resolve('saved');
  return {
    calls,
    stopped,
    load: async () => {
      calls.load += 1;
    },
    stop: () => {
      calls.stop += 1;
      return stopped;
    },
  };
};

beforeEach(() => {
  clearPollSchedule();
  clearStateCache();
  clearReadings();
  clearSceneMemory();
  clearRealtimeCache();
  clearOutages();
  clearSuggestions();
});
afterEach(() => {
  stopRefreshLoop();
  restoreFetch();
  setOutageListener(null);
  setTimetableListener(null);
});

test('start reads the pauses of the previous run, then connects', async () => {
  const gladys = wiredGladys();
  const store = pauses();
  createApp({
    gladys,
    logger: silent,
    pauses: store,
    timers: manualTimers(),
    timetable: idleTimetable(),
  }).start();
  assert.equal(store.calls.load, 1);
  assert.equal(gladys.connects, 1);
});

test('the shutdown handler hands back the pauses and timetable saves', async () => {
  const gladys = wiredGladys();
  const store = pauses();
  const timetable = idleTimetable();
  let saved;
  timetable.stop = () => {
    timetable.stops += 1;
    return new Promise((resolve) => {
      saved = resolve;
    });
  };
  createApp({ gladys, logger: silent, pauses: store, timers: manualTimers(), timetable });
  const result = gladys.handlers.shutdown('SIGTERM');
  assert.equal(store.calls.stop, 1);
  assert.equal(timetable.stops, 1);
  assert.ok(result instanceof Promise);
  let done = false;
  result.then(() => (done = true));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(done, false, 'the timetable save is waited for');
  saved();
  await result;
});

test('the start reads the timetable in the background, once', () => {
  const gladys = wiredGladys();
  const timetable = idleTimetable();
  createApp({
    gladys,
    logger: silent,
    pauses: pauses(),
    timers: manualTimers(),
    timetable,
  }).start();
  assert.equal(timetable.starts, 1);
  assert.equal(gladys.connects, 1);
});

test('getConfig failing on `connected` is tried again, then the app starts', async (t) => {
  await useTimetable(t);
  const gladys = wiredGladys({
    getConfig: (call) => {
      if (call === 1) throw new Error('busy');
      return RAW_CONFIG;
    },
  });
  const timers = manualTimers();
  const { reads, calls } = feeds();
  createApp({
    gladys,
    logger: silent,
    pauses: pauses(),
    timers,
    timetable: idleTimetable(),
  });
  await gladys.handlers.events.connected();
  assert.equal(gladys.discovered.length, 0);
  assert.match(gladys.connectionStatuses.at(-1).message.en, /Waiting for the configuration/);
  assert.equal(gladys.connectionStatuses.at(-1).connected, false);
  assert.equal(timers.pending.size, 1);

  // Nothing read with the default configuration in the meantime.
  await gladys.handlers.poll({ external_id: STOP_ID });
  assert.equal(calls.length, 0);

  await timers.fireAll();
  assert.equal(gladys.getConfigCalls, 2);
  assert.equal(gladys.discovered.length, 1);
  await until(() => reads() > 0, 'the first read');
  assert.equal(gladys.connectionStatuses.at(-1).connected, true);
  assert.match(gladys.connectionStatuses.at(-1).message.fr, /^Connecté\. Surveille 1 arrêt/);
});

test('`disconnected` cancels the pending getConfig try', async () => {
  const gladys = wiredGladys({
    getConfig: () => {
      throw new Error('busy');
    },
  });
  const timers = manualTimers();
  createApp({
    gladys,
    logger: silent,
    pauses: pauses(),
    timers,
    timetable: idleTimetable(),
  });
  await gladys.handlers.events.connected();
  assert.equal(timers.pending.size, 1);
  gladys.handlers.events.disconnected();
  assert.equal(timers.pending.size, 0);
  assert.equal(gladys.getConfigCalls, 1);
});

test('the configuration saved again unchanged reads nothing out of its interval', async (t) => {
  await useTimetable(t);
  const gladys = wiredGladys();
  const { reads } = feeds();
  createApp({
    gladys,
    logger: silent,
    pauses: pauses(),
    timers: manualTimers(),
    timetable: idleTimetable(),
  });
  await gladys.handlers.configUpdated(RAW_CONFIG);
  await until(() => gladys.published.length > 0, 'the first read published');
  const afterFirst = reads();
  assert.equal(afterFirst, 1);
  await gladys.handlers.configUpdated(RAW_CONFIG);
  await gladys.handlers.configUpdated({ ...RAW_CONFIG });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(reads(), afterFirst);
  assert.equal(gladys.discovered.length, 3, 'still published, for the status line');

  // A real change reads again.
  await gladys.handlers.configUpdated({ ...RAW_CONFIG, max_departures: 2 });
  await until(() => reads() > afterFirst, 'the read after a change');
});

test('a renamed device is not read out of its interval; a created one is', async (t) => {
  await useTimetable(t);
  const gladys = wiredGladys();
  const { reads } = feeds();
  createApp({
    gladys,
    logger: silent,
    pauses: pauses(),
    timers: manualTimers(),
    timetable: idleTimetable(),
  });
  await gladys.handlers.events.connected();
  await until(() => gladys.published.length > 0, 'the first read published');
  const before = reads();
  // Without the feed cache, only the interval can hold the read.
  clearRealtimeCache();
  await gladys.handlers.updated({ external_id: STOP_ID });
  assert.equal(reads(), before);
  await gladys.handlers.created({ external_id: STOP_ID });
  assert.equal(reads(), before + 1);
});

test('a refresh tick finding the previous one still running reads nothing', async (t) => {
  await useTimetable(t);
  const gladys = wiredGladys();
  const realFetch = globalThis.fetch;
  let sent = 0;
  let answer;
  globalThis.fetch = async (url) => {
    if (!String(url).includes(FEED)) return new Response('down', { status: 503 });
    sent += 1;
    return new Promise((resolve) => {
      answer = resolve;
    });
  };
  try {
    const config = normalizeConfig(RAW_CONFIG);
    const first = refreshCreatedDevices(gladys, config);
    await until(() => sent === 1, 'the slow read');
    // The second tick, while the first read hangs (its interval forgotten:
    // only the overlap guard can hold it).
    clearPollSchedule();
    await refreshCreatedDevices(gladys, config);
    assert.equal(sent, 1);
    answer(new Response(tripFeed([]), { status: 200 }));
    await first;
  } finally {
    globalThis.fetch = realFetch;
  }
});

// --- The source, the date and the processing of the data, in every state ------

const STOP_LIST_CREDIT = `Source: ZTM Poznań, stop list published on ${stopListDate()}, processed by this integration.`;
const credit = (date) =>
  `Source: ZTM Poznań, timetable published on ${date}, times computed by this integration.`;
const lastStatus = (gladys) => gladys.connectionStatuses.at(-1).message.en;
const NAME = '20261220_20270110.zip';
// Wednesday 23 December 2026, 14:00 in Poznań.
const NOON = Date.UTC(2026, 11, 23, 13);

/** An app on a timetable of its own, on a clock the test moves. */
async function creditedApp(t, { config = RAW_CONFIG, created = true } = {}) {
  const dir = await useTimetable(t);
  const time = { now: NOON, mono: 1_000_000 };
  const setClock = () => setTimetableClock({ now: () => time.now, monotonic: () => time.mono });
  setClock();
  let rows = [{ name: NAME, date: '20.12.2026, 08:00:00' }];
  stubFetch({
    [FEED]: () => tripFeed([]),
    [LIST]: () => listPage(rows),
    [ARCHIVE]: (url) => {
      const { name } = rows.find((row) => url.includes(row.name));
      const [first, last] = name.replace('.zip', '').split('_');
      const trips = [{ id: 'a', service: 'S', calls: [{ time: 43_200 }] }];
      return archiveAnswer(name, gtfsZip({ calendar: [['S', first, last]], trips }));
    },
  });
  const gladys = wiredGladys({ getConfig: () => config });
  if (!created) gladys.devices = [];
  createApp({
    gladys,
    logger: silent,
    pauses: pauses(),
    timers: manualTimers(),
    timetable: idleTimetable(),
  });
  return {
    gladys,
    /** What a tick of the refresh loop does, its interval elapsed. */
    tick: () => refreshCreatedDevices(gladys, normalizeConfig(config)),
    advance(ms) {
      time.now += ms;
      time.mono += ms;
    },
    list: (next) => (rows = next),
    /** Another run on the same /data. */
    async restart() {
      await resetTimetable();
      setTimetableDir(dir);
      setClock();
    },
  };
}

test('the date of the timetable shows once it is read, and is said once', async (t) => {
  const { gladys, tick, advance, list } = await creditedApp(t);
  await gladys.handlers.events.connected();
  await until(() => lastStatus(gladys).endsWith(credit('2026-12-20')), 'the date');
  assert.equal(lastStatus(gladys), `Connected. Watching 1 stop. ${credit('2026-12-20')}`);
  const said = gladys.connectionStatuses.length;
  await tick();
  await tick();
  assert.equal(gladys.connectionStatuses.length, said, 'nothing changed, nothing sent');
  // The first refresh over, its save to /data included.
  await refreshTimetable();
  // The archive published again: its new date, once.
  list([{ name: NAME, date: '23.12.2026, 07:48:20' }]);
  advance(LIST_CHECK_MS);
  await refreshTimetable();
  await tick();
  assert.equal(gladys.connectionStatuses.length, said + 1);
  assert.ok(lastStatus(gladys).endsWith(credit('2026-12-23')), lastStatus(gladys));
});

test('after a restart, the date comes from /data without any read', async (t) => {
  const { gladys, restart } = await creditedApp(t);
  await gladys.handlers.events.connected();
  await until(() => lastStatus(gladys).endsWith(credit('2026-12-20')), 'the date');
  stopRefreshLoop();
  await restart();
  // Gladys answers first: the list of stops is all there is…
  await gladys.handlers.scan();
  assert.ok(lastStatus(gladys).endsWith(STOP_LIST_CREDIT), lastStatus(gladys));
  // … then /data does, before any read of a stop.
  assert.equal(await startTimetable(), 'read');
  assert.ok(lastStatus(gladys).endsWith(credit('2026-12-20')), lastStatus(gladys));
});

test('a stop still to add: the source and the date are there all the same', async (t) => {
  const { gladys } = await creditedApp(t, { config: { ...RAW_CONFIG, stops: 'RKAP71, POGL42' } });
  await gladys.handlers.events.connected();
  await until(() => lastStatus(gladys).endsWith(credit('2026-12-20')), 'the date');
  assert.match(lastStatus(gladys), /^Ready: 1 stop to add\./);
});

test('no stop chosen: the date of the stop list, then the one of the archive in /data', async (t) => {
  const { gladys, tick, advance, list } = await creditedApp(t, {
    config: { nearby_stops: 0 },
    created: false,
  });
  await gladys.handlers.events.connected();
  assert.match(lastStatus(gladys), /^Nothing to watch yet/);
  assert.ok(lastStatus(gladys).endsWith(STOP_LIST_CREDIT), lastStatus(gladys));
  const { fr } = gladys.connectionStatuses.at(-1).message;
  assert.match(fr, /Source : ZTM Poznań, liste des arrêts publiée le \d\d\/\d\d\/\d{4}, traitée/);
  // Archives of a stop removed since: today's, and the one of tomorrow.
  list([
    { name: '20261220_20261223.zip', date: '20.12.2026, 08:00:00' },
    { name: '20261224_20270110.zip', date: '22.12.2026, 08:00:00' },
  ]);
  await refreshTimetable();
  assert.ok(lastStatus(gladys).endsWith(credit('2026-12-20')), lastStatus(gladys));
  // Midnight: another archive, seen by the next tick though nothing is read.
  advance(11 * 3_600_000);
  await tick();
  assert.ok(lastStatus(gladys).endsWith(credit('2026-12-22')), lastStatus(gladys));
});

test('a date Gladys did not take is sent again at the next tick', async (t) => {
  const { gladys, tick } = await creditedApp(t, { config: { nearby_stops: 0 }, created: false });
  await gladys.handlers.events.connected();
  const { setConnectionStatus } = gladys;
  gladys.setConnectionStatus = async () => {
    throw new Error('not connected');
  };
  await refreshTimetable();
  assert.ok(lastStatus(gladys).endsWith(STOP_LIST_CREDIT));
  gladys.setConnectionStatus = setConnectionStatus;
  await tick();
  assert.ok(lastStatus(gladys).endsWith(credit('2026-12-20')), lastStatus(gladys));
});

test('waiting for the configuration, or failing to start: the source is said too', async (t) => {
  await useTimetable(t);
  const gladys = wiredGladys({
    getConfig: (call) => {
      if (call === 1) throw new Error('busy');
      return RAW_CONFIG;
    },
  });
  const timers = manualTimers();
  feeds();
  createApp({ gladys, logger: silent, pauses: pauses(), timers, timetable: idleTimetable() });
  await gladys.handlers.events.connected();
  assert.match(lastStatus(gladys), /^Waiting for the configuration/);
  assert.ok(lastStatus(gladys).endsWith(STOP_LIST_CREDIT));
  gladys.publishDiscoveredDevices = async () => {
    throw new Error('refused');
  };
  stopRefreshLoop();
  gladys.devices = [];
  await timers.fireAll();
  assert.match(lastStatus(gladys), /^Initialization failed/);
  assert.ok(lastStatus(gladys).endsWith(STOP_LIST_CREDIT));
});

test('a timetable read while the configuration is awaited does not hide the wait', async (t) => {
  const { gladys } = await creditedApp(t);
  gladys.getConfig = async () => {
    throw new Error('busy');
  };
  await gladys.handlers.events.connected();
  await refreshTimetable();
  assert.match(lastStatus(gladys), /^Waiting for the configuration/);
});
