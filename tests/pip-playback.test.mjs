import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../assets/game-pip.js', import.meta.url), 'utf8');
const turn = () => new Promise(resolve => setImmediate(resolve));

for (const playing of [true, false]) {
  test(`PiP waits for the transferred frame and commits without another seek when ${playing ? 'playing' : 'paused'}`, async () => {
    const actions = [];
    const reports = [];
    let position = 90;
    let frameCallback;
    const video = {
      requestVideoFrameCallback(callback) { frameCallback = callback; return 1; },
      cancelVideoFrameCallback() {},
      duration: 600, readyState: 4, paused: true, seeking: false,
      seekable: { length: 1, start: () => 0, end: () => 600 },
      load() {}, removeAttribute() {},
      get currentTime() { return position; },
      set currentTime(value) {
        position = value;
        this.seeking = true;
        actions.push(['seek', value]);
      },
      set muted(value) { actions.push(['muted', value]); },
      async play() { this.paused = false; actions.push(['play', position]); },
      pause() { this.paused = true; actions.push(['pause', position]); },
    };
    let poll;
    let command = { active: false };
    runInNewContext(script, {
      document: { querySelector: () => video },
      window: {
        setTimeout: (callback, delay) => { if (delay === 350) poll = callback; },
        clearTimeout() {},
      },
      fetch: async (route, options) => {
        if (options) reports.push(JSON.parse(options.body));
        return { ok: true, json: async () => route === 'config'
          ? { position: 100, streams: [{ kind: 'direct', url: '/video', name: 'direct' }] }
          : command };
      },
    });
    await turn();
    video.oncanplay();
    assert.deepEqual(actions.at(-1), ['seek', 100]);
    await poll();
    assert.equal(reports.at(-1).status, 'waiting');
    assert.equal(reports.at(-1).applied_sequence, undefined);
    video.seeking = false;
    frameCallback(0, { mediaTime: 90 });
    video.onseeked();
    await poll();
    assert.equal(reports.at(-1).status, 'waiting', 'the displayed frame is still before the transfer point');
    frameCallback(0, { mediaTime: 100 });
    command = { active: true, sequence: 1, seek_sequence: 0, action: 'activate',
      playing: false, audible: false, muted: false, volume: 0.5 };
    await poll();
    assert.equal(reports.at(-1).status, 'ready');
    assert.equal(video.paused, true);
    actions.length = 0;
    command = { ...command, sequence: 2, action: 'commit', playing, audible: true };
    await poll();
    assert.equal(reports.at(-1).applied_sequence, 1);
    assert.deepEqual(actions, [['muted', false], [playing ? 'play' : 'pause', 100]]);
    assert.equal(video.currentTime, 100);
    assert.equal(video.paused, !playing);
  });
}

test('PiP discards a truncated HLS timeline and keeps the original target on fallback', async () => {
  const events = { MANIFEST_PARSED: 'manifest', LEVEL_LOADED: 'level', BUFFER_APPENDED: 'buffer', ERROR: 'error' };
  const players = [];
  class Hls {
    static Events = events;
    static isSupported() { return true; }
    constructor(options) {
      this.position = options.startPosition;
      this.listeners = {};
      players.push(this);
    }
    on(event, listener) { this.listeners[event] = listener; }
    loadSource(url) { this.url = url; }
    attachMedia() {}
    destroy() { this.destroyed = true; }
  }

  const video = { duration: 60, currentTime: 15, readyState: 4, paused: true, pause() {}, load() {}, removeAttribute() {} };
  let poll;
  let report;
  runInNewContext(script, {
    document: { querySelector: () => video },
    window: {
      Hls,
      setTimeout: (callback, delay) => { if (delay === 350) poll = callback; },
      clearTimeout() {},
    },
    fetch: async (route, options) => {
      if (options) report = JSON.parse(options.body);
      return { ok: true, json: async () => route === 'config' ? {
        position: 15, duration: 60, streams: [
          { kind: 'hls', url: 'trimmed', name: 'hls-copy' },
          { kind: 'hls', url: 'full', name: 'hls' },
        ],
      } : { active: false } };
    },
  });
  await turn();
  players[0].listeners.level(null, { details: { live: false, startSN: 1, totalduration: 50 } });
  assert.equal(players[0].destroyed, true);
  assert.equal(players[1].url, 'full');
  assert.equal(players[1].position, 15);
  video.oncanplay();
  await poll();
  assert.equal(report.status, 'ready');
  assert.equal(report.stream_path, 'full');
  assert.equal(report.code, 'hls-copy:trimmed-playlist');
  assert.equal(report.position, 15);
});

test('PiP applies the latest seek even when play is buffering and a volume change follows it', async () => {
  const reports = [];
  let pauseVideo;
  let finishPlay;
  let playCalls = 0;
  const video = {
    duration: 120, currentTime: 100, readyState: 4, paused: true, seeking: false,
    load() {}, removeAttribute() {},
    pause() { this.paused = true; },
    play() {
      this.paused = false;
      playCalls++;
      return new Promise((resolve, reject) => {
        pauseVideo = reject;
        finishPlay = resolve;
      });
    },
  };
  let poll;
  let command = { active: false, seek_sequence: 0 };
  runInNewContext(script, {
    document: { querySelector: () => video },
    window: {
      setTimeout: (callback, delay) => { if (delay === 350) poll = callback; },
      clearTimeout() {},
    },
    fetch: async (route, options) => {
      if (options) reports.push(JSON.parse(options.body));
      return { ok: true, json: async () => route === 'config'
        ? { position: 100, streams: [{ kind: 'direct', url: '/video', name: 'direct' }] }
        : command };
    },
  });
  await turn();
  video.oncanplay();
  command = { ...command, active: true, sequence: 1, playing: false, action: 'activate' };
  await poll();
  command = { ...command, sequence: 2, playing: true, audible: true, action: 'commit' };
  await poll();
  assert.equal(playCalls, 1);
  command = { ...command, sequence: 4, seek_sequence: 1, position: 95, volume: 0.5, action: 'volume' };
  video.seeking = true;
  await poll();
  assert.equal(video.currentTime, 95);
  assert.equal(video.paused, true);
  assert.equal(reports.at(-1).applied_sequence, undefined);
  pauseVideo(new Error('superseded play'));
  video.seeking = false;
  await poll();
  assert.equal(reports.at(-1).applied_sequence, undefined);
  assert.equal(playCalls, 2);
  finishPlay();
  await turn();
  await poll();
  assert.equal(reports.at(-1).applied_sequence, 4);
  assert.equal(reports.at(-1).position, 95);
  assert.equal(reports.at(-1).status, 'playing');
});

test('PiP keeps the seek target when it needs a different stream to recover from buffering', async () => {
  let now = 0;
  let position = 100;
  let poll;
  let command = { active: false, seek_sequence: 0 };
  let report;
  const video = {
    duration: 600, readyState: 4, paused: true, seeking: false,
    seekable: { length: 1, start: () => 0, end: () => 600 },
    load() {}, removeAttribute() {},
    get currentTime() { return position; },
    set currentTime(value) { position = value; this.seeking = true; },
    async play() { this.paused = false; },
    pause() { this.paused = true; },
  };
  runInNewContext(script, {
    Date: { now: () => now },
    document: { querySelector: () => video },
    window: {
      setTimeout: (callback, delay) => { if (delay === 350) poll = callback; },
      clearTimeout() {},
    },
    fetch: async (route, options) => {
      if (options) report = JSON.parse(options.body);
      return { ok: true, json: async () => route === 'config' ? { position: 100, streams: [
        { kind: 'direct', url: '/direct', name: 'direct' },
        { kind: 'http', url: '/converted', name: 'http' },
      ] } : command };
    },
  });
  await turn();
  video.oncanplay();
  command = { ...command, active: true, sequence: 1, playing: false };
  await poll();
  command = { ...command, sequence: 2, seek_sequence: 1, position: 95, playing: true, audible: true };
  await poll();
  assert.equal(video.currentTime, 95);
  now = 8000;
  await poll();
  await poll();
  assert.equal(report.status, 'waiting');
  assert.equal(report.stream_path, '/converted');
  assert.equal(report.code, 'direct:seek-timeout');

  video.onloadedmetadata();
  video.seeking = false;
  video.onseeked();
  await poll();
  await poll();
  assert.equal(report.applied_sequence, 2);
  assert.equal(report.position, 95);
  assert.equal(report.status, 'playing');
});
