// Offscreen document: captures the YouTube tab, runs the analyzer and owns the session
// (history, event log, CSV rows, alerts). The side panel and dashboard are views that
// talk to it over a BroadcastChannel; the service worker gets status changes and alerts
// via runtime messages (for the badge and notifications).

import { AudioEngine } from './src/audio/engine.js';
import { streamSampleRate } from './src/audio/sources.js';
import { AlertMonitor, ALERT_LABELS, humOptionsFrom } from './src/dsp/alerts.js';
import { summaryJson } from './src/dsp/report.js';
import { EventLog, insertByTime } from './src/ui/log.js';
import { SessionRecorder } from './src/ui/session.js';
import { loadAlertConfig } from './src/ui/settings.js';
import { fmtClock, fmtStamp, fileStamp } from './src/ui/format.js';
import { readFine } from './src/ui/spectrum.js';
import { SpectrumSecond, thirdOctaveLevels } from './src/dsp/bands.js';
import { PanGrid } from './src/dsp/pan.js';
import { eventCapture, rangeCapture, captureJson } from './src/dsp/waveform.js';
import { CHANNEL } from './client.js';

const HISTORY_MAX = 3600;
const LOG_MAX = 1000;
// Waveform captures kept (as in the web app): the last 50 clipping starts and 5 freezes.
const WAVE_KEEP = { event: 50, freeze: 5 };

const channel = new BroadcastChannel(CHANNEL);
const recorder = new SessionRecorder();
const s = {
  running: false,
  tab: null,
  startWall: 0,
  sampleRate: null,
  endedReason: '',
  history: [],
  log: [],
  lastFrame: null,
  lastRow: null,
  status: 'IDLE',
  summary: null,
  hum: null, // latest mains hum measurement
  alerts: new AlertMonitor(loadAlertConfig()),
  waves: new Map(), // waveform captures by key, oldest first
  wavesDropped: { event: 0, freeze: 0 },
};
let testAudio = null;
const spectrumWanted = new Map(); // view id -> Date.now() until which it wants spectrum data
let spectrumBufs = null; // reused: the BroadcastChannel copies them anyway
const spectrumSecond = new SpectrumSecond(); // each second's 1/3-octave spectrum, for the CSV
const panGrid = new PanGrid(); // the pan map's data: sent to dashboards, and each second's in the CSV
let panOut = null; // the grid as sent to dashboards

const engine = new AudioEngine({
  onFrame,
  onSecond,
  onEvent,
  onHum: (h) => {
    if (!s.running) return;
    s.hum = h;
    broadcast({ type: 'hum', hum: h });
  },
  onWave: onWaveSnap, // turns on the worklet's waveform captures
  onEnded: () => stop('The tab stopped sharing audio (closed or reloaded)'),
});

const broadcast = (msg) => channel.postMessage(msg);
const toBackground = (msg) => chrome.runtime.sendMessage({ target: 'background', ...msg }).catch(() => {});

function session() {
  return { running: s.running, tab: s.tab, startWall: s.startWall, sampleRate: s.sampleRate, endedReason: s.endedReason };
}

// ---------------------------------------------------------------------------
// Analyzer output

function onFrame(f) {
  if (!s.running) return; // frames still in flight while stopping would undo the IDLE state
  s.lastFrame = f;
  broadcast({ type: 'frame', frame: f });
  sendSpectrum(f);
  if (f.status !== s.status) {
    s.status = f.status;
    toBackground({ type: 'status', status: f.status });
  }
}

function onSecond(row) {
  const wall = new Date(s.startWall + row.t * 1000);
  row.wallClock = fmtStamp(wall);
  row.clock = fmtClock(wall);
  row.spectrumDb = spectrumSecond.take();
  recorder.addLive(row, panGrid.takeSecond()); // into the CSV once its pan map is compressed
  // The views draw charts and meters from rows, never the per-band and spectrum data (only
  // the CSV has it): keep it out of the history, the snapshot and the messages.
  const { bands, spectrumDb, ...view } = row;
  row = view;
  s.lastRow = row;
  s.history.push(row);
  if (s.history.length > HISTORY_MAX) s.history.shift();
  broadcast({ type: 'row', row });

  const { raised, cleared } = s.alerts.update(row);
  for (const a of raised) {
    addLog({ clock: row.clock, t: row.t, kind: 'alert', title: `Alert: ${ALERT_LABELS[a.id]}`, detail: a.message });
    toBackground({ type: 'alert', title: `${ALERT_LABELS[a.id]} on the stream`, message: a.message });
    if (s.alerts.config.sound) engine.beep();
  }
  if (raised.length || cleared.length || Object.keys(s.alerts.active).length) broadcast({ type: 'alerts', active: s.alerts.active });
}

function onEvent(e) {
  const entry = EventLog.fromEvent(e, fmtClock(new Date(s.startWall + e.t * 1000)));
  if (e.wave) entry.wave = `w${e.wave}`; // its capture follows (onWaveSnap)
  addLog(entry);
}

// ---------------------------------------------------------------------------
// Waveform captures. Views get each new one as it is made ('wave'); the snapshot only lists
// them (waveInfo), and a view asks for an older one by key ('get-wave').

const waveInfo = (c) => ({ key: c.key, kind: c.kind, label: c.label });

function addWave(c, by = null) {
  s.waves.set(c.key, c);
  const same = [...s.waves.values()].filter((w) => w.kind === c.kind);
  if (same.length > WAVE_KEEP[c.kind]) {
    s.waves.delete(same[0].key);
    s.wavesDropped[c.kind]++;
  }
  broadcast({ type: 'wave', capture: c, list: [...s.waves.values()].map(waveInfo), by });
}

// Clipping started: its capture, WAVE.afterSec after the event.
function onWaveSnap(snap) {
  if (!s.running || !snap) return;
  const clock = fmtClock(new Date(s.startWall + snap.eventT * 1000));
  addWave(eventCapture(snap, { key: `w${snap.id}`, label: `${clock} Clipping started`, status: snap.status }));
}

// Freeze (from a view): the last WAVE.ringSec of samples.
async function freezeWave(by) {
  if (!s.running) return null;
  const snap = await engine.freeze();
  if (!snap || !s.running || !snap.left.length) return null;
  const clock = fmtClock(new Date(s.startWall + snap.t * 1000));
  const secs = snap.left.length / snap.sampleRate;
  const c = rangeCapture(snap, { kind: 'freeze', key: `w${snap.id}`, label: `${clock} Frozen (${secs.toFixed(0)} s)` });
  addWave(c, by);
  addLog({ clock, t: snap.t, kind: 'info', title: 'Waveform frozen', detail: `the ${secs.toFixed(0)} s before this`, wave: c.key });
  return c;
}

function addLog(entry) {
  insertByTime(s.log, entry); // in time order, for the JSON export
  if (s.log.length > LOG_MAX) s.log.shift();
  broadcast({ type: 'log', entry });
}

// ---------------------------------------------------------------------------
// Capture

async function start({ streamId, testUrl, tab }) {
  if (s.running) await stop('Switched to another tab');
  let stream;
  if (streamId) {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
      video: false,
    });
  } else {
    testAudio = new Audio();
    testAudio.crossOrigin = 'anonymous';
    testAudio.src = testUrl;
    testAudio.loop = true;
    await testAudio.play();
    stream = testAudio.captureStream();
  }
  Object.assign(s, { running: true, tab, endedReason: '', status: 'IDLE' });
  clearSession();
  engine.setHumOptions(humOptionsFrom(s.alerts.config));
  // Tab capture mutes the tab, so play the captured audio back to the user.
  try {
    await engine.startStream(stream, streamSampleRate(stream), { monitor: !!streamId });
  } catch (e) {
    // The engine has stopped the capture; don't stay "running" with nothing behind it.
    s.running = false;
    if (testAudio) {
      testAudio.pause();
      testAudio = null;
    }
    throw e;
  }
  s.sampleRate = engine.ctx.sampleRate;
  broadcast({ type: 'session', session: session() });
}

// Fresh session data (start, and Reset). Views clear when they see the new startWall.
function clearSession() {
  Object.assign(s, {
    startWall: Date.now(),
    history: [],
    log: [],
    lastFrame: null,
    lastRow: null,
    summary: null,
    hum: null,
    alerts: new AlertMonitor(loadAlertConfig()),
    waves: new Map(),
    wavesDropped: { event: 0, freeze: 0 },
  });
  recorder.clear();
  spectrumSecond.reset();
  panGrid.reset();
}

// Clears the board (e.g. for a new song) without stopping the capture.
let resetting = false;
async function resetAll() {
  if (resetting) return; // a double click, or two views pressing Reset at once
  resetting = true;
  try {
    await engine.reset();
  } finally {
    resetting = false;
  }
  if (!s.running) return;
  clearSession();
  broadcast({ type: 'session', session: session() });
  addLog({ clock: fmtClock(new Date()), t: 0, kind: 'info', title: 'Reset', detail: 'everything cleared; measuring afresh from here' });
}

async function stop(reason = 'Stopped') {
  if (!s.running) return;
  s.running = false;
  s.endedReason = reason;
  s.summary = await engine.finish();
  await engine.close();
  if (testAudio) {
    testAudio.pause();
    testAudio = null;
  }
  s.status = 'IDLE';
  toBackground({ type: 'stopped' });
  broadcast({ type: 'session', session: session() });
}

// Spectrum data is only sent while a dashboard is open and asking for it. A hidden
// dashboard's timers can be throttled to once a minute, so one request lasts 75 s; a
// closing dashboard says so ('no-spectrum').
const SPECTRUM_KEEP_MS = 75000;

// One spectrum message per analyzer frame (100 ms of audio), stamped with the frame's
// audio-clock time so the dashboard's spectrogram rows are evenly spaced. The spectra are
// read every frame whether or not a dashboard is open: the CSV gets the mix's 1/3-octave
// levels and the pan map. Dashboards get the finished pan grid (1189 values), not the two
// channel spectra (8192), and draw it as it is.
function sendSpectrum(f) {
  if (!engine.analyser) return;
  const n = engine.analyser.frequencyBinCount;
  if (!spectrumBufs || spectrumBufs[0].length !== n) spectrumBufs = [0, 1, 2].map(() => new Float32Array(n));
  const [data, left, right] = spectrumBufs;
  engine.analyser.getFloatFrequencyData(data);
  const fine = readFine(engine.analyserFine, engine.ctx.sampleRate); // a few hundred bins below FINE_MAX_HZ
  spectrumSecond.add(thirdOctaveLevels(data, engine.ctx.sampleRate, fine));
  engine.analyserL.getFloatFrequencyData(left);
  engine.analyserR.getFloatFrequencyData(right);
  panGrid.update(left, right, engine.ctx.sampleRate, f.t);
  const now = Date.now();
  for (const [view, until] of spectrumWanted) if (until < now) spectrumWanted.delete(view);
  if (!spectrumWanted.size) return;
  panOut = panOut && panOut.length === panGrid.grid.length ? panOut : new Float32Array(panGrid.grid.length);
  panOut.set(panGrid.grid); // reused: the BroadcastChannel copies it anyway
  broadcast({ type: 'spectrum', data, fine, pan: panOut, sampleRate: engine.ctx.sampleRate, t: f.t });
}

function exportBase() {
  return `stream-${fileStamp(new Date(s.startWall || Date.now()))}`;
}

// ---------------------------------------------------------------------------
// Messages

channel.onmessage = async (e) => {
  const m = e.data;
  if (m.type === 'hello') {
    broadcast({ type: 'snapshot', session: session(), history: s.history, log: s.log, lastFrame: s.lastFrame, lastRow: s.lastRow, alerts: s.alerts.active, hum: s.hum, waves: [...s.waves.values()].map(waveInfo) });
  } else if (m.type === 'stop') {
    stop();
  } else if (m.type === 'reset' && s.running && m.what === 'all') {
    resetAll();
  } else if (m.type === 'reset' && s.running) {
    if (m.what === 'peaks') engine.resetPeaks();
    else engine.resetIntegrated();
    const title = m.what === 'peaks' ? 'True peak max reset' : 'Integrated loudness reset';
    addLog({ clock: fmtClock(new Date()), t: s.lastRow ? s.lastRow.t : 0, kind: 'info', title, detail: 'measuring again from here' });
  } else if (m.type === 'want-spectrum') {
    spectrumWanted.set(m.view || 'view', Date.now() + SPECTRUM_KEEP_MS);
  } else if (m.type === 'no-spectrum') {
    spectrumWanted.delete(m.view || 'view');
  } else if (m.type === 'freeze') {
    const c = await freezeWave(m.view || null);
    broadcast({ type: 'reply', id: m.id, key: c ? c.key : null });
  } else if (m.type === 'get-wave') {
    broadcast({ type: 'reply', id: m.id, capture: s.waves.get(m.key) || null });
  } else if (m.type === 'get-csv') {
    // After the rows still being finished (their pan maps are compressed asynchronously).
    recorder.later.then(() => broadcast({ type: 'reply', id: m.id, name: `${exportBase()}.csv`, text: recorder.csv() }));
  } else if (m.type === 'get-json') {
    const summary = s.running ? await engine.summary() : s.summary;
    const meta = {
      tool: 'Stream Audio Monitor (Chrome extension)',
      exportedAt: new Date().toISOString(),
      source: { type: 'youtube-tab', title: s.tab && s.tab.title, url: s.tab && s.tab.url, startedAt: new Date(s.startWall).toISOString() },
      alertConfig: s.alerts.config,
    };
    const dropped = s.wavesDropped.event + s.wavesDropped.freeze;
    const tail = {
      waveforms: [...s.waves.values()].map(captureJson),
      waveformsNote: `Up to ${WAVE_KEEP.event} captures of clipping starts (the last ones) and ${WAVE_KEEP.freeze} freezes; log entries link to them by "wave" = key.`
        + (dropped ? ` ${dropped} older captures were dropped.` : ''),
    };
    broadcast({ type: 'reply', id: m.id, name: `${exportBase()}.json`, text: summaryJson(summary, s.log, meta, tail) });
  }
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.target !== 'offscreen') return false;
  if (msg.type === 'state') {
    sendResponse(session());
    return false;
  }
  if (msg.type === 'start') {
    start(msg).then(
      () => sendResponse({ ok: true }),
      (e) => {
        broadcast({ type: 'session', session: { ...session(), endedReason: `Could not capture the tab: ${e.message}` } });
        sendResponse({ ok: false, error: e.message });
      },
    );
    return true;
  }
  return false;
});

// Alert settings are edited in the dashboard; pick up changes without losing state.
window.addEventListener('storage', () => {
  const before = JSON.stringify(humOptionsFrom(s.alerts.config));
  s.alerts.config = loadAlertConfig();
  // Re-applying hum settings restarts the hum measurement, so only when they changed.
  const hum = humOptionsFrom(s.alerts.config);
  if (JSON.stringify(hum) !== before) engine.setHumOptions(hum);
});
