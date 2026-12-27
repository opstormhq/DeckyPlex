import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../assets/game-pip.js', import.meta.url), 'utf8');
const turn = () => new Promise(resolve => setImmediate(resolve));

for (const playing of [true, false]) {
  test(`PiP uses the handoff position before enabling audio when ${playing ? 'playing' : 'paused'}`, async () => {
    const actions = [];
    let position = 100;
    const video = {
      duration: 600, readyState: 4, paused: true,
      load() {}, removeAttribute() {},
      get currentTime() { return position; },
      set currentTime(value) { position = value; actions.push(['seek', value]); },
      set muted(value) { actions.push(['muted', value]); },
      async play() { this.paused = false; actions.push(['play', position]); },
      pause() { this.paused = true; actions.push(['pause', position]); },
    };
    let poll;
    let command = { active: true, sequence: 1, seek_sequence: 1, action: 'activate',
      position: 100, playing: false, audible: false, muted: false, volume: 0.5 };
    runInNewContext(script, {
      document: { querySelector: () => video },
      window: {
        setTimeout: (callback, delay) => { if (delay === 350) poll = callback; },
        clearTimeout() {},
      },
      fetch: async route => ({ ok: true, json: async () => route === 'config'
        ? { position: 100, streams: [{ kind: 'direct', url: '/video' }] }
        : command }),
    });
    await turn();
    assert.equal(video.paused, true);
    position = 100.4;
    actions.length = 0;
    command = { ...command, sequence: 2, seek_sequence: 2, action: 'commit', position: 101.6, playing, audible: true };
    await poll();
    assert.deepEqual(actions.slice(0, 3), [['pause', 100.4], ['seek', 101.6], ['muted', false]]);
    assert.equal(video.currentTime, 101.6);
    assert.equal(video.paused, !playing);
    if (playing) assert.deepEqual(actions.at(-1), ['play', 101.6]);
  });
}
