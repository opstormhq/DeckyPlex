import assert from 'node:assert/strict';
import test from 'node:test';
import { hostModules, jsxRuntime, loadModule, renderHooks } from './fixtures/frontend.mjs';

const libraryPath = '/deckyplex-browser';
const libraryRoute = `${libraryPath}/:visit?`;
const initialPage = '/library/home';
const laterPage = '/settings/display';

function setup(entries = [initialPage]) {
  const routes = new Map();
  const pages = entries.slice();
  const hooks = renderHooks();
  const cleanups = [];
  let afterBackTimeout;
  let cursor = pages.length - 1;
  const steam = {
    get m_locationPathname() { return pages[cursor]; },
    Navigate(path, replace) {
      if (replace) pages[cursor] = path;
      else {
        pages.splice(cursor + 1, pages.length, path);
        cursor++;
      }
    },
    NavigateBack() { if (cursor > 0) cursor--; },
  };
  const noop = () => {};
  const { default: start } = loadModule(new URL('../src/index.tsx', import.meta.url), {
    window: {
      SteamUIStore: { GetFocusedWindowInstance: () => steam },
      addEventListener: noop,
      removeEventListener: noop,
      setTimeout: callback => { afterBackTimeout = callback; return 1; },
      clearTimeout: () => { afterBackTimeout = undefined; },
    },
    require: hostModules({
      '@decky/api': {
        definePlugin: factory => factory,
        routerHook: {
          addRoute: (route, component) => routes.set(route, component),
          removeRoute: route => { cleanups.push(route); routes.delete(route); },
          addGlobalComponent: noop,
          removeGlobalComponent: noop,
        },
      },
      '@decky/ui': {
        Navigation: { NavigateBack: () => steam.NavigateBack(), CloseSideMenus: noop },
        useParams: () => ({ visit: steam.m_locationPathname.split('/')[2] }),
      },
      react: { ...hooks.react, useLayoutEffect: hooks.react.useEffect },
      'react/jsx-runtime': jsxRuntime,
      'react-icons/fa': {},
      './components/QuickPlayer': { QuickPlayer: 'quick-player' },
      './components/GamepadSounds': { setGamepadSoundsMuted: noop },
      './context/PlayerContext': { PlayerProvider: 'player-provider', startLocalVolumeSession: () => noop },
      './components/BrowserPage': { BrowserPage: 'library' },
      './components/SettingsPage': { SettingsPage: 'settings' },
      './components/GamePip': { stopGamePip: noop },
      './packagePreferences': { preservePreferencesDuringUpdates: () => noop },
      './components/VideoPlayback': { suspendVideoPlayback: noop, clearPausedVideo: noop },
    }),
  });
  const plugin = start();
  const player = plugin.content.props.children.props;
  return {
    pages, steam, cleanups,
    browse: player.onBrowse,
    settings: player.onSettings,
    renderLibrary: () => hooks.render(routes.get(libraryRoute)),
    unload: plugin.onDismount,
    allowBackTimeout: () => afterBackTimeout?.(),
  };
}

test('Back skips a superseded Browse visit and reaches the previous Steam page', () => {
  const { browse, pages, renderLibrary, steam } = setup();
  browse();
  const earlierVisit = steam.m_locationPathname;
  assert.equal(renderLibrary().props.children.type, 'library');

  steam.Navigate(laterPage);
  browse();
  const currentVisit = steam.m_locationPathname;
  assert.notEqual(currentVisit, earlierVisit);
  assert.equal(renderLibrary().props.children.type, 'library');

  steam.NavigateBack();
  assert.equal(steam.m_locationPathname, laterPage);
  steam.NavigateBack();
  assert.equal(steam.m_locationPathname, earlierVisit);
  assert.equal(renderLibrary(), null);
  assert.equal(steam.m_locationPathname, initialPage);
  assert.deepEqual(pages, [initialPage, earlierVisit, laterPage, currentVisit]);
});

test('reopening the visible library and switching plugin screens adds no history entries', () => {
  const { browse, cleanups, pages, renderLibrary, settings, steam, unload } = setup();
  browse();
  const visit = steam.m_locationPathname;
  browse();
  assert.deepEqual(pages, [initialPage, visit]);

  settings();
  assert.deepEqual(pages, [initialPage, '/deckyplex-settings']);
  browse();
  assert.deepEqual(pages, [initialPage, steam.m_locationPathname]);
  assert.equal(renderLibrary().props.children.type, 'library');

  steam.NavigateBack();
  assert.equal(steam.m_locationPathname, initialPage);
  unload();
  assert.ok(cleanups.includes(libraryRoute));
});

test('a new Browse visit also skips older entries that predate visit tracking', () => {
  const { browse, renderLibrary, steam } = setup([initialPage, libraryPath, laterPage]);
  browse();
  steam.NavigateBack();
  steam.NavigateBack();
  assert.equal(steam.m_locationPathname, libraryPath);
  assert.equal(renderLibrary(), null);
  assert.equal(steam.m_locationPathname, initialPage);
});

test('Steam Back can reopen the latest library visit after leaving it for another Steam screen', () => {
  const { browse, renderLibrary, steam } = setup();
  browse();
  const visit = steam.m_locationPathname;
  steam.Navigate(laterPage);
  steam.NavigateBack();
  assert.equal(steam.m_locationPathname, visit);
  assert.equal(renderLibrary().props.children.type, 'library');
});

test('an oldest library entry stays usable if Steam has no earlier page', () => {
  const { allowBackTimeout, browse, renderLibrary, steam } = setup([libraryPath, laterPage]);
  browse();
  steam.NavigateBack();
  steam.NavigateBack();
  assert.equal(renderLibrary(), null);
  assert.equal(steam.m_locationPathname, libraryPath);
  allowBackTimeout();
  assert.equal(renderLibrary().props.children.type, 'library');
});
