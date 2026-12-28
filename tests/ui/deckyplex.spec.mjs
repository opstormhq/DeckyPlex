import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { build } from 'esbuild';

const fixtureHtml = new URL('./fixture.html', import.meta.url);
const host = fileURLToPath(new URL('./decky-host.jsx', import.meta.url));
const captureScreenshots = process.env.DECKYPLEX_CAPTURE_SCREENSHOTS === '1';
let javascript;

function silentWav() {
  const sampleRate = 8000;
  const samples = sampleRate * 30;
  const wave = Buffer.alloc(44 + samples * 2);
  wave.write('RIFF', 0);
  wave.writeUInt32LE(wave.length - 8, 4);
  wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20); // PCM
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(sampleRate, 24);
  wave.writeUInt32LE(sampleRate * 2, 28);
  wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34);
  wave.write('data', 36);
  wave.writeUInt32LE(samples * 2, 40);
  return wave;
}

test.beforeAll(async () => {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('./app.jsx', import.meta.url))],
    bundle: true, write: false, jsx: 'automatic', format: 'iife',
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{
      name: 'decky-test-host',
      setup(builder) {
        builder.onResolve({ filter: /^(@decky\/(api|ui)|\.\.\/context\/PlayerContext)$/ }, () => ({ path: host }));
        builder.onResolve({ filter: /^hls\.js$/ }, () => ({ path: fileURLToPath(new URL('./hls-host.mjs', import.meta.url)) }));
      },
    }],
  });
  javascript = bundle.outputFiles[0].text;
});

async function openFixture(page, screen, options = {}) {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('https://deckyplex.test/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/app.js') {
      await route.fulfill({ contentType: 'application/javascript', body: javascript });
    } else if (path === '/test-playback.wav') {
      const wave = silentWav();
      const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range || '');
      if (range) {
        const start = Number(range[1]);
        const end = range[2] ? Math.min(Number(range[2]), wave.length - 1) : wave.length - 1;
        await route.fulfill({ status: 206, contentType: 'audio/wav', body: wave.subarray(start, end + 1),
          headers: { 'Content-Range': `bytes ${start}-${end}/${wave.length}`, 'Accept-Ranges': 'bytes' } });
      } else {
        await route.fulfill({ contentType: 'audio/wav', body: wave });
      }
    } else if (path === '/') {
      await route.fulfill({ contentType: 'text/html', body: await readFile(fixtureHtml) });
    } else {
      await route.abort();
    }
  });
  const query = new URLSearchParams({ screen, ...options });
  await page.goto(`https://deckyplex.test/?${query}`);
  return errors;
}

const actions = page => page.evaluate(() => window.fixture.actions);
const press = (page, button, repeat = false) =>
  page.evaluate(([key, repeating]) => window.fixture.press(key, repeating), [button, repeat]);

for (const composition of ['export', 'store']) {
  test(`PiP opens and releases composition using the ${composition}`, async ({ page }) => {
    const errors = await openFixture(page, 'pip', { composition });
    await page.evaluate(() => window.fixture.startPip());
    expect(await actions(page)).toEqual(expect.arrayContaining([
      ['add composition', 1, 'DeckyPlex PiP'],
      ['control_game_pip', 'pip-fixture', 'activate', 100, false],
      ['control_game_pip', 'pip-fixture', 'commit', 100, true],
    ]));
    await page.evaluate(() => window.fixture.stopPip());
    await expect.poll(() => actions(page)).toEqual(expect.arrayContaining([
      ['destroy PiP view'],
      ['remove composition', 1, 'DeckyPlex PiP'],
    ]));
    expect(errors).toEqual([]);
  });
}

for (const opens of [true, false]) {
  test(`fullscreen holds its timestamp while PiP opens and ${opens ? 'transfers' : 'restores'} playback`, async ({ page }) => {
    const errors = await openFixture(page, 'pip-viewer', { composition: 'store' });
    const video = page.locator('video');
    const popOut = page.getByRole('button', { name: 'Pop out', exact: true });
    await expect(popOut).toBeEnabled();
    if (await video.evaluate(element => element.paused)) {
      await page.getByRole('button', { name: 'Play', exact: true }).click();
    }
    await expect.poll(() => video.evaluate(element => element.paused)).toBe(false);
    await popOut.click();
    const setup = (await actions(page)).find(([event]) => event === 'fullscreen at PiP request');
    expect(setup[1]).toBeGreaterThanOrEqual(10);
    expect(setup[2]).toBe(true);
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 600)));
    expect(await video.evaluate(element => element.currentTime)).toBe(setup[1]);
    await page.evaluate(open => window.fixture.finishPipSetup(open), opens);
    if (opens) {
      await expect.poll(() => actions(page)).toEqual(expect.arrayContaining([
        ['control_game_pip', 'pip-fixture', 'activate', setup[1], false],
        ['control_game_pip', 'pip-fixture', 'commit', setup[1], true],
        ['close viewer'],
        ['return to game after PiP'],
      ]));
      const events = (await actions(page)).map(([name]) => name);
      expect(events.indexOf('return to game after PiP')).toBeGreaterThan(events.indexOf('close viewer'));
    } else {
      await expect(page.getByText('PiP setup failed')).toBeVisible();
      expect(await actions(page)).not.toContainEqual(['return to game after PiP']);
      await expect.poll(() => video.evaluate(element => element.currentTime)).toBeGreaterThan(setup[1]);
    }
    expect(errors).toEqual([]);
  });
}

test('PiP startup failure after releasing fullscreen restores its position', async ({ page }) => {
  const errors = await openFixture(page, 'pip-viewer', { composition: 'store', pipFailure: 'load' });
  const video = page.locator('video');
  const popOut = page.getByRole('button', { name: 'Pop out', exact: true });
  await expect(popOut).toBeEnabled();
  await video.evaluate(element => element.pause());
  await popOut.click();
  const setup = (await actions(page)).find(([event]) => event === 'fullscreen at PiP request');
  await page.evaluate(() => window.fixture.finishPipSetup(true));
  await expect(page.getByText('The over-game view did not start playing.')).toBeVisible();
  await expect(popOut).toBeEnabled();
  expect(await actions(page)).toContainEqual(['load PiP view', '/pip-view', null]);
  expect(await video.evaluate(element => element.paused)).toBe(true);
  expect(await video.evaluate(element => element.currentTime)).toBeCloseTo(setup[1], 1);
  expect(errors).toEqual([]);
});

test('returning from PiP waits for the paused timestamp and rejects a ten-second-early HLS start', async ({ page }) => {
  const errors = await openFixture(page, 'pip-return', { composition: 'store' });
  await page.evaluate(() => window.fixture.startPip());
  await page.evaluate(() => { void window.fixture.expandPip(); });
  await expect.poll(() => actions(page)).toContainEqual(['control_game_pip', 'pip-fixture', 'playback', 0, false]);
  const statusReads = () => actions(page).then(entries => entries.filter(([method]) => method === 'get_game_pip_status').length);
  const reads = await statusReads();
  await page.evaluate(() => window.fixture.setPipStatus({ status: 'paused', position: 14 }));
  await expect.poll(statusReads).toBeGreaterThan(reads);
  expect(await actions(page)).not.toContainEqual(['destroy PiP view']);

  await page.evaluate(() => window.fixture.setPipStatus({ settled: true, position: 15 }));
  const video = page.locator('video');
  await expect.poll(() => video.evaluate(element => element.readyState >= 3 && !element.seeking)).toBe(true);
  expect(await video.evaluate(element => ({ position: element.currentTime, paused: element.paused })))
    .toEqual({ position: 5, paused: true });
  await expect(page.getByText('Loading video…')).toBeVisible();

  await page.evaluate(() => window.fixture.makeResumeTargetSeekable());
  const viewerPlay = page.getByRole('button', { name: 'Play', exact: true });
  await expect.poll(() => video.evaluate(element => element.currentTime)).toBeGreaterThanOrEqual(14);
  if (await video.evaluate(element => element.paused)) {
    await video.dispatchEvent('pointermove');
    await viewerPlay.click();
  }
  const resumedPosition = async () => (await actions(page)).find(([event]) => event === 'fullscreen resumed')?.[1];
  await expect.poll(resumedPosition).toBeGreaterThanOrEqual(14);
  expect(await resumedPosition()).toBeLessThanOrEqual(16);
  expect(errors).toEqual([]);
});

test('fullscreen to PiP and back releases the old renderer and opens a fresh stream at the same position', async ({ page }) => {
  const errors = await openFixture(page, 'pip-roundtrip', { composition: 'store' });
  const video = page.locator('video');
  const popOut = page.getByRole('button', { name: 'Pop out', exact: true });
  await expect(popOut).toBeEnabled();
  const original = await video.evaluate(element => element.currentSrc);
  await popOut.click();
  await expect.poll(() => actions(page)).toContainEqual(['close viewer']);
  const start = (await actions(page)).find(([method]) => method === 'start_game_pip');
  expect(start[9]).toEqual({ key: 'fullscreen-stream', url: original });
  expect(start[11]).toEqual([1280, 800]);
  expect(await actions(page)).toContainEqual(['get_media_source', 'test-film', '', 0, [1280, 800]]);
  expect(await actions(page)).toContainEqual(['load PiP view', '/pip-view', null]);

  await page.evaluate(async () => {
    window.fixture.setPipStatus({ position: 18 });
    await window.fixture.expandPip();
  });
  await expect.poll(() => video.evaluate(element => element.currentSrc)).toBe(original + '?session=fresh');
  await expect.poll(() => video.evaluate(element => element.currentTime)).toBeGreaterThanOrEqual(17);
  expect(await video.evaluate(element => element.currentTime)).toBeLessThan(19);
  expect(errors).toEqual([]);
});

test('stopping fullscreen after a PiP round trip returns focus to the movie card', async ({ page }) => {
  const errors = await openFixture(page, 'pip-library', { composition: 'store' });
  await page.locator('[data-browser-tab="library:2"]').focus();
  const movie = page.locator('[data-browser-item-id="movie-0"]');
  await movie.click();
  const video = page.locator('video');
  await expect(video).toBeVisible();
  const popOut = page.getByRole('button', { name: 'Pop out', exact: true });
  await expect(popOut).toBeEnabled();
  if (await video.evaluate(element => element.paused)) {
    await page.getByRole('button', { name: 'Play', exact: true }).click();
  }
  await popOut.click();
  await expect(video).toHaveCount(0);

  await page.evaluate(() => window.fixture.expandPip());
  await expect(video).toBeVisible();
  await expect.poll(() => video.evaluate(element => element.paused)).toBe(false);
  await page.getByRole('button', { name: 'Show controls' }).focus();
  await page.keyboard.press('Escape');
  await page.getByText('Stop playback', { exact: true }).click();
  await expect(movie).toBeFocused();
  expect(errors).toEqual([]);
});

test('B from the library root returns to the game even with focus on a movie', async ({ page }) => {
  const errors = await openFixture(page, 'pip-library', { composition: 'store', inGame: 'true' });
  await page.locator('[data-browser-tab="library:2"]').focus();
  const movie = page.locator('[data-browser-item-id="movie-0"]');
  await movie.focus();
  await expect(movie).toBeFocused();
  expect(await press(page, 'CANCEL')).toBe(false);
  await expect.poll(() => actions(page)).toContainEqual(['back to game']);
  expect(errors).toEqual([]);
});

test('the library keeps top-row focus in the grid and restores the selected album from Play Artist', async ({ page }, info) => {
  await page.clock.install();
  const errors = await openFixture(page, 'browser');
  const artists = page.locator('[data-browser-tab="artists"]');
  const firstArtist = page.locator('[data-browser-item-id="artist-0"]');
  await expect(artists).toBeFocused();
  await expect(firstArtist).toBeVisible();
  await expect.poll(() => page.locator('[data-browser-card] img').evaluateAll(images =>
    images.length > 0 && images.every(image => image.complete && image.naturalWidth > 0))).toBe(true);
  if (captureScreenshots) {
    await page.screenshot({ path: info.outputPath('library-browser.png'), animations: 'disabled' });
  }
  await firstArtist.focus();
  expect(await press(page, 'DIR_UP')).toBe(false);
  await expect(firstArtist).toBeFocused();

  // Reproduce navigation before the artist view's deferred focus has run.
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 100));
  await firstArtist.evaluate(element => element.click());
  const secondAlbum = page.locator('[data-browser-item-id="album-1"]');
  const playArtist = page.locator('[data-browser-play-collection]');
  await expect(secondAlbum).toBeVisible();
  await secondAlbum.focus();
  await press(page, 'DIR_UP');
  await expect(playArtist).toBeFocused();
  await page.clock.runFor(48);
  await expect(playArtist).toBeFocused();
  await press(page, 'DIR_DOWN');
  await expect(secondAlbum).toBeFocused();
  await page.clock.resume();
  await page.keyboard.press('Escape');
  await expect(firstArtist).toBeFocused();
  await firstArtist.click();
  await expect(page.locator('[data-browser-item-id="album-0"]')).toBeFocused();
  expect(errors).toEqual([]);
});

test('a pending page cannot replace artist details and appears after returning to the grid', async ({ page }) => {
  const errors = await openFixture(page, 'browser', { pagination: 'delayed' });
  const firstArtist = page.locator('[data-browser-item-id="artist-0"]');
  const finalArtist = page.locator('[data-browser-item-id="artist-11"]');
  await finalArtist.focus();
  await expect.poll(async () => (await actions(page)).some(([method, section, type, , offset]) =>
    method === 'get_section_contents' && section === '1' && type === 'artist' && offset === 12)).toBe(true);
  await firstArtist.click();
  await expect(page.locator('[data-browser-item-id="album-0"]')).toBeVisible();
  await page.evaluate(() => window.fixture.finishPage());
  await expect(page.locator('[data-browser-item-id="artist-12"]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-browser-item-id="artist-12"]')).toBeVisible();
  expect(errors).toEqual([]);
});

test('the bottom sidebar entry remains in view and blocks downward navigation', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 480 });
  const errors = await openFixture(page, 'browser');
  const search = page.locator('[data-browser-tab="search"]');
  await expect(page.locator('[data-browser-item-id="artist-0"]')).toBeVisible();
  await search.focus();
  await expect(search).toBeInViewport({ ratio: 1 });
  expect(await press(page, 'DIR_DOWN')).toBe(false);
  await expect(search).toBeFocused();
  expect(errors).toEqual([]);
});

test('Start focuses the search box after loading, and a failed search leaves the form usable', async ({ page }) => {
  const errors = await openFixture(page, 'browser');
  await expect(page.locator('[data-browser-tab="artists"]')).toBeFocused();
  await press(page, 'START');
  const search = page.getByPlaceholder('Search your Plex libraries…');
  await expect(search).toBeFocused();
  await search.fill('missing title');
  await search.press('Enter');
  await expect(page.getByText('No results found.')).toBeVisible();
  await expect(search).toHaveValue('missing title');
  await search.fill('Blue Atlas');
  await search.press('Enter');
  await expect(page.locator('[data-browser-item-id="artist-1"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(search).toHaveValue('Blue Atlas');
  const searches = (await actions(page)).filter(([method]) => method === 'search_library');
  expect(searches.map(([, query]) => query)).toEqual(['missing title', 'Blue Atlas']);
  expect(errors).toEqual([]);
});

test('Quick View collapses a focused queue, goes to Browse, then closes the tray on B', async ({ page }, info) => {
  await page.setViewportSize({ width: 440, height: 660 });
  const errors = await openFixture(page, 'quick');
  const browse = page.getByRole('button', { name: 'Browse Media' });
  const queue = page.getByRole('button', { name: 'Queue · 1/2' });
  await expect(browse).toBeVisible();
  await queue.click();
  const secondTrack = page.getByRole('button', { name: /Evening Current/ });
  await expect(secondTrack).toBeVisible();
  await expect.poll(() => page.locator('[data-quick-artwork] img').evaluateAll(images =>
    images.length > 0 && images.every(image => image.complete && image.naturalWidth > 0))).toBe(true);
  if (captureScreenshots) {
    await page.screenshot({ path: info.outputPath('quick-player.png'), animations: 'disabled' });
  }
  await secondTrack.focus();
  await press(page, 'CANCEL');
  await expect(secondTrack).toHaveCount(0);
  await expect(queue).toBeFocused();
  await press(page, 'CANCEL');
  await expect(browse).toBeFocused();
  await press(page, 'CANCEL', true);
  expect(await actions(page)).not.toContainEqual(['close tray']);
  await press(page, 'CANCEL');
  expect(await actions(page)).toContainEqual(['close tray']);
  expect(errors).toEqual([]);
});

test('signed-out Quick View provides a login shortcut and skips idle transport controls', async ({ page }) => {
  const errors = await openFixture(page, 'idle', { account: 'signed-out' });
  const login = page.getByRole('button', { name: 'Log in' });
  await expect(login).toBeEnabled();
  await expect(page.getByText('Nothing playing')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
  await login.click();
  expect((await actions(page)).map(([name]) => name)).toContain('login');
  expect(errors).toEqual([]);
});

test('light Quick View exposes video actions and keeps content within the tray width', async ({ page }, info) => {
  await page.setViewportSize({ width: 440, height: 660 });
  const errors = await openFixture(page, 'video', { theme: 'light' });
  const fullscreen = page.getByRole('button', { name: 'Full screen' });
  const popout = page.getByRole('button', { name: 'Pop out' });
  await expect(page.locator('[data-deckyplex-quick-player][data-deckyplex-light]')).toBeVisible();
  await expect(fullscreen).toBeEnabled();
  await expect(popout).toBeEnabled();
  const left = await fullscreen.boundingBox();
  const right = await popout.boundingBox();
  expect(left.y).toBeCloseTo(right.y);
  expect(left.x + left.width).toBeLessThan(right.x);
  expect(right.x + right.width).toBeLessThanOrEqual(440);
  if (captureScreenshots) {
    await page.screenshot({ path: info.outputPath('quick-video-light.png'), animations: 'disabled' });
  }
  await fullscreen.click();
  await popout.click();
  expect(await actions(page)).toEqual(expect.arrayContaining([['fullscreen'], ['pop out']]));
  expect(errors).toEqual([]);
});

test('the scrubber moves a visible draft and sends one seek after confirmation', async ({ page }) => {
  const errors = await openFixture(page, 'scrubber');
  const scrubber = page.getByRole('button', { name: /Playback position/ });
  await scrubber.focus();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Next control' })).toBeFocused();
  await scrubber.press('Enter');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(scrubber).toHaveAccessibleName('Playback position 1:50 of 10:00');
  expect(await actions(page)).not.toContainEqual(['seek', 110]);
  await page.keyboard.press('Escape');
  await expect(scrubber).toHaveAccessibleName('Playback position 1:40 of 10:00');
  await scrubber.press('Enter');
  await page.keyboard.press('ArrowRight');
  await scrubber.press('Enter');
  expect((await actions(page)).filter(([name]) => name === 'seek')).toEqual([['seek', 105]]);
  await expect(scrubber).toHaveAccessibleName('Playback position 1:45 of 10:00');
  expect(errors).toEqual([]);
});

test('display resolution limiting defaults on and can be disabled', async ({ page }) => {
  const errors = await openFixture(page, 'settings');
  await page.getByRole('tab', { name: 'Interface' }).click();
  const limit = page.getByRole('switch', { name: 'Limit video to display resolution' });
  await expect(limit).toBeChecked();
  await limit.click();
  await expect(limit).not.toBeChecked();
  expect(await actions(page)).toContainEqual(['set_settings', { video_limit_to_display: false }]);
  expect(errors).toEqual([]);
});

test('Players scrolls the help and discovery status above the footer when Refresh players has focus', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 340 });
  const errors = await openFixture(page, 'settings', { account: 'signed-out' });
  await page.getByRole('tab', { name: 'Players' }).click();
  const refresh = page.getByRole('button', { name: 'Refresh players' });
  const help = page.getByText('Connect a Plex server in Advanced to send music from your library.');
  await expect(refresh).toBeEnabled();
  await refresh.focus();
  await expect(refresh).toBeFocused();
  const bottomClearance = locator => locator.evaluate(element => {
    const panel = element.closest('[role="tabpanel"]');
    return panel.getBoundingClientRect().bottom - element.getBoundingClientRect().bottom;
  });
  await expect.poll(() => bottomClearance(help)).toBeGreaterThan(65);
  await refresh.press('Enter');
  const status = page.getByRole('status').filter({ hasText: 'No Plex players found.' });
  await expect.poll(() => bottomClearance(status)).toBeGreaterThan(65);
  expect(errors).toEqual([]);
});

test('Advanced skips Connect until a local address exists and opens a music-first library picker', async ({ page }) => {
  const errors = await openFixture(page, 'settings', { account: 'signed-out' });
  await page.getByRole('tab', { name: 'Advanced' }).click();
  const address = page.getByRole('textbox', { name: /Local Plex server address/ });
  const connect = page.getByRole('button', { name: 'Connect', exact: true });
  await expect(connect).toHaveCount(0);
  await address.press('Tab');
  await expect(page.getByRole('slider', { name: 'Connection timeout: 8s' })).toBeFocused();
  await address.fill('   ');
  await expect(connect).toHaveCount(0);
  await address.fill('test.invalid:32400');
  await address.press('Tab');
  await expect(connect).toBeFocused();
  await address.press('Enter');

  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('Choose Plex libraries')).toBeVisible();
  await expect(dialog.getByRole('switch', { name: /Music/ })).toBeChecked();
  await expect(dialog.getByRole('switch', { name: /Movies/ })).not.toBeChecked();
  await dialog.getByText('Continue', { exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(await actions(page)).toEqual(expect.arrayContaining([
    ['connect_local_server', 'test.invalid:32400'],
    ['set_library_selection', 'fixture', ['1'], false],
  ]));
  await expect(connect).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Disconnect' })).toBeEnabled();
  expect(errors).toEqual([]);
});

test('Advanced places Test connection directly after the signed-in address override', async ({ page }) => {
  const override = 'http://test.invalid:32400';
  const errors = await openFixture(page, 'settings', { override });
  await page.getByRole('tab', { name: 'Advanced' }).click();
  const address = page.getByRole('textbox', { name: /Plex server address override/ });
  const check = page.getByRole('button', { name: 'Test connection' });
  await expect(address).toHaveValue(override);
  await address.press('Tab');
  await expect(check).toBeFocused();
  await check.press('Enter');
  await expect(page.getByRole('status').filter({ hasText: 'Connected to Test Plex.' })).toBeVisible();
  expect(await actions(page)).toContainEqual(['validate_connection']);
  expect(errors).toEqual([]);
});
