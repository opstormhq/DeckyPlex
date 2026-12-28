import { definePlugin, routerHook } from '@decky/api';
import { Focusable, Navigation, Router, useParams, type GamepadEvent } from '@decky/ui';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { FaMusic } from 'react-icons/fa';
import { QuickPlayer } from './components/QuickPlayer';
import { setGamepadSoundsMuted } from './components/GamepadSounds';
import { PlayerProvider, startLocalVolumeSession } from './context/PlayerContext';
import { BrowserPage } from './components/BrowserPage';
import { SettingsPage } from './components/SettingsPage';
import { GamePipHost, gamePipFullscreenEvent, prepareGamePipFullscreen, stopGamePip } from './components/GamePip';
import { findCompositionHook, type CompositionHook, type SteamWindow } from './components/SteamComposition';
import { preservePreferencesDuringUpdates } from './packagePreferences';
import { clearPausedVideo, requestPausedVideo, resumePausedVideoEvent, suspendVideoPlayback } from './components/VideoPlayback';

const BROWSER_ROUTE = "/deckyplex-browser";
const BROWSER_ROUTE_PATTERN = `${BROWSER_ROUTE}/:visit?`;
const SETTINGS_ROUTE = "/deckyplex-settings";
const LOGIN_ROUTE = "/deckyplex-settings/login";
const GAME_PIP_HOST = "DeckyPlexGamePip";
const pluginRoutes = [BROWSER_ROUTE, SETTINGS_ROUTE, LOGIN_ROUTE] as const;
const browserSession = Date.now().toString(36);
let browseCount = 0;
let latestBrowseVisit: string | undefined;

interface InGamePage {
  path: string;
  steam: SteamWindow;
  backToGame: boolean;
  useComposition?: CompositionHook;
}

let inGamePage: InGamePage | undefined;

function steamWindows() {
  return window.SteamUIStore?.WindowStore ?? window.SteamUIStore?.m_WindowStore ?? Router?.WindowStore;
}

function getSteamWindow() {
  return window.SteamUIStore?.GetFocusedWindowInstance?.()
    ?? steamWindows()?.GamepadUIMainWindowInstance
    ?? Router?.WindowStore?.SteamUIWindows?.[0];
}

function isGamePath(path?: string) {
  return /^\/(?:apprunning|appoverlay)(?:\/|$)/.test(path ?? '');
}

function gamePageAt(path?: string) {
  return inGamePage && inGamePage.path === path ? inGamePage : undefined;
}

function isBrowserRoute(path: string | undefined) {
  return path === BROWSER_ROUTE || path?.startsWith(`${BROWSER_ROUTE}/`) === true;
}

function browseVisitFromPath(path?: string) {
  return isBrowserRoute(path) ? path?.split('/')[2] || undefined : undefined;
}

function openPluginPage(route: typeof pluginRoutes[number], source = getSteamWindow()) {
  const openedOverGame = !!source && (source.IsGamepadUIOverlayWindow?.()
    || source.BIsOverlayPath?.() || isGamePath(source.m_locationPathname));
  const main = steamWindows()?.GamepadUIMainWindowInstance;
  // Decky injects plugin routes into Steam's main router, separate from the in-game overlay router.
  const steamWindow = openedOverGame ? main ?? source : source;
  const current = steamWindow?.m_locationPathname;
  const gamePage = gamePageAt(current);
  const inBrowser = isBrowserRoute(current);
  const alreadyOpen = route === BROWSER_ROUTE
    ? inBrowser && (!latestBrowseVisit || browseVisitFromPath(current) === latestBrowseVisit)
    : current === route;
  if (!alreadyOpen || (openedOverGame && !gamePage)) {
    if (route === SETTINGS_ROUTE || route === LOGIN_ROUTE) suspendVideoPlayback();
    let destination: string = route;
    if (route === BROWSER_ROUTE) {
      latestBrowseVisit = `${browserSession}-${++browseCount}`;
      destination = `${BROWSER_ROUTE}/${latestBrowseVisit}`;
    }
    if (steamWindow && typeof steamWindow.Navigate === 'function') {
      if (openedOverGame || gamePage) {
        inGamePage = {
          path: destination,
          steam: steamWindow,
          backToGame: gamePage?.backToGame ?? isGamePath(current),
          useComposition: gamePage?.useComposition ?? findCompositionHook(steamWindow, 'DeckyPlex page'),
        };
      } else {
        inGamePage = undefined;
      }
      // Keep the Steam page underneath the plugin as the Back destination.
      const replace = inBrowser || pluginRoutes.some(path => path === current);
      steamWindow.Navigate(destination, replace, false);
    } else {
      Navigation.Navigate(destination);
    }
  }
  // The window that owned Quick Access can differ from the one displaying the page.
  if (openedOverGame && typeof source?.MenuStore?.CloseSideMenus === 'function') source.MenuStore.CloseSideMenus();
  else Navigation.CloseSideMenus();
}

function leaveInGamePage(page: InGamePage) {
  if (page.steam.m_locationPathname !== page.path) return;
  inGamePage = undefined;
  const ui = window.SteamUIStore ?? Router;
  if (!page.backToGame && ui?.BCanNavigateToRunningApp?.() !== false
      && typeof page.steam.NavigateToRunningApp === 'function') {
    page.steam.NavigateToRunningApp(true);
  } else {
    page.steam.NavigateBack();
  }
}

function returnToGameAfterPopOut() {
  const steam = steamWindows()?.GamepadUIMainWindowInstance ?? getSteamWindow();
  if (!steam || !isBrowserRoute(steam.m_locationPathname)) return;
  const page = gamePageAt(steam.m_locationPathname);
  if (page) {
    leaveInGamePage(page);
    return;
  }
  const ui = window.SteamUIStore ?? Router;
  if (ui?.BCanNavigateToRunningApp?.() ?? !!ui?.MainRunningAppID) steam.NavigateToRunningApp?.(true);
}

function InGamePageFocus({ page }: { page: InGamePage }) {
  const useComposition = page.useComposition;
  // A notification can be displayed over the game without taking input. A full page needs Steam's foreground composition.
  useComposition?.(3);
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      if (inGamePage !== page || page.steam.m_locationPathname !== page.path) return;
      steamWindows()?.EnsureMainWindowCreated?.(true);
      page.steam.FocusApplicationRoot?.();
    });
    return () => {
      window.cancelAnimationFrame(frame);
      if (inGamePage === page && page.steam.m_locationPathname !== page.path) inGamePage = undefined;
    };
  }, [page]);
  return null;
}

function InGameSettings({ page, children }: { page: InGamePage; children: ReactNode }) {
  const back = (event: GamepadEvent) => {
    if (event.defaultPrevented || event.detail?.is_repeat) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    leaveInGamePage(page);
  };
  return (
    <Focusable style={{ height: '100%', minHeight: 0 }} onCancel={back} onCancelActionDescription="Back">
      <InGamePageFocus page={page} />
      {children}
    </Focusable>
  );
}

function BrowserPageWithProvider() {
  const params = useParams?.<{ visit?: string }>();
  const steam = steamWindows()?.GamepadUIMainWindowInstance ?? getSteamWindow();
  const path = steam?.m_locationPathname;
  const visit = params?.visit ?? browseVisitFromPath(path);
  const visitKey = visit ?? '';
  const [stayOnVisit, setStayOnVisit] = useState<string>();
  const skipped = useRef<string | undefined>(undefined);
  const superseded = typeof Navigation.NavigateBack === 'function'
    && (visit !== undefined || isBrowserRoute(path))
    && latestBrowseVisit !== undefined && visit !== latestBrowseVisit && stayOnVisit !== visitKey;

  useLayoutEffect(() => {
    if (!superseded) {
      skipped.current = undefined;
      return;
    }
    // Steam may be at the oldest entry. Keep the library usable if Back cannot move.
    const timeout = window.setTimeout(() => setStayOnVisit(visitKey), 600);
    if (skipped.current !== visitKey) {
      skipped.current = visitKey;
      if (isBrowserRoute(steam?.m_locationPathname) && typeof steam?.NavigateBack === 'function') steam.NavigateBack();
      else Navigation.NavigateBack();
    }
    return () => window.clearTimeout(timeout);
  }, [steam, superseded, visitKey]);

  if (superseded) return null;

  const gamePage = gamePageAt(visit ? `${BROWSER_ROUTE}/${visit}` : path);
  const browser = <BrowserPage onBack={gamePage && (() => leaveInGamePage(gamePage))}
    onPipTransferred={returnToGameAfterPopOut} />;
  return (
    <PlayerProvider>
      {gamePage ? <><InGamePageFocus key={gamePage.path} page={gamePage} />{browser}</> : browser}
    </PlayerProvider>
  );
}

function SettingsRoute({ startLogin = false }: { startLogin?: boolean }) {
  // Subscribe to Steam's route context when reopening the same settings path from Quick Access.
  useParams?.();
  const gamePage = gamePageAt(startLogin ? LOGIN_ROUTE : SETTINGS_ROUTE);
  const settings = <SettingsPage startLogin={startLogin} />;
  return gamePage ? <InGameSettings page={gamePage}>{settings}</InGameSettings> : settings;
}

function LoginPage() {
  return <SettingsRoute startLogin />;
}

export default definePlugin(() => {
  try { window.localStorage.removeItem('deckyplex-grid-columns'); } catch {}
  const stopPreservingPreferences = preservePreferencesDuringUpdates();
  const endLocalVolumeSession = startLocalVolumeSession();
  window.addEventListener('deckyplex-local-music-playing', clearPausedVideo);
  routerHook.addRoute(BROWSER_ROUTE_PATTERN, BrowserPageWithProvider, { exact: true });
  routerHook.addRoute(SETTINGS_ROUTE, SettingsRoute, { exact: true });
  routerHook.addRoute(LOGIN_ROUTE, LoginPage, { exact: true });
  routerHook.addGlobalComponent(GAME_PIP_HOST, GamePipHost);

  return {
    name: "DeckyPlex",
    // The playback engine receives Plex Companion commands even when the QAM is hidden.
    // Keep Decky's content tree alive so its frontend bridge remains available.
    alwaysRender: true,
    icon: <FaMusic />,
    content: (
      <PlayerProvider>
        <QuickPlayer onLogin={() => openPluginPage(LOGIN_ROUTE)} onBrowse={() => openPluginPage(BROWSER_ROUTE)}
          onSettings={() => openPluginPage(SETTINGS_ROUTE)} onResumeVideo={playing => {
            if (!requestPausedVideo(playing)) return;
            openPluginPage(BROWSER_ROUTE);
            window.requestAnimationFrame(() => window.dispatchEvent(new Event(resumePausedVideoEvent)));
          }} onExpandPip={() => {
          const source = getSteamWindow();
          void prepareGamePipFullscreen().then(prepared => {
            if (!prepared) return;
            openPluginPage(BROWSER_ROUTE, source);
            window.requestAnimationFrame(() => window.dispatchEvent(new Event(gamePipFullscreenEvent)));
          });
        }} />
      </PlayerProvider>
    ),
    onDismount() {
      setGamepadSoundsMuted(false);
      stopPreservingPreferences();
      endLocalVolumeSession();
      stopGamePip();
      inGamePage = undefined;
      window.removeEventListener('deckyplex-local-music-playing', clearPausedVideo);
      clearPausedVideo();
      routerHook.removeGlobalComponent(GAME_PIP_HOST);
      routerHook.removeRoute(BROWSER_ROUTE_PATTERN);
      routerHook.removeRoute(SETTINGS_ROUTE);
      routerHook.removeRoute(LOGIN_ROUTE);
    },
  };
});
