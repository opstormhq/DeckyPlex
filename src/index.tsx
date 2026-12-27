import { definePlugin, routerHook } from '@decky/api';
import { Navigation, Router, useParams } from '@decky/ui';
import { useLayoutEffect, useRef, useState } from 'react';
import { FaMusic } from 'react-icons/fa';
import { QuickPlayer } from './components/QuickPlayer';
import { setGamepadSoundsMuted } from './components/GamepadSounds';
import { PlayerProvider, startLocalVolumeSession } from './context/PlayerContext';
import { BrowserPage } from './components/BrowserPage';
import { SettingsPage } from './components/SettingsPage';
import { GamePipHost, gamePipFullscreenEvent, prepareGamePipFullscreen, stopGamePip } from './components/GamePip';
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

function getSteamWindow() {
  return window.SteamUIStore?.GetFocusedWindowInstance?.()
    ?? Router?.WindowStore?.GamepadUIMainWindowInstance
    ?? Router?.WindowStore?.SteamUIWindows?.[0];
}

function isBrowserRoute(path: string | undefined) {
  return path === BROWSER_ROUTE || path?.startsWith(`${BROWSER_ROUTE}/`) === true;
}

function browseVisitFromPath(path?: string) {
  return isBrowserRoute(path) ? path?.split('/')[2] || undefined : undefined;
}

function openPluginPage(route: typeof pluginRoutes[number]) {
  const steamWindow = getSteamWindow();
  const current = steamWindow?.m_locationPathname;
  const inBrowser = isBrowserRoute(current);
  const alreadyOpen = route === BROWSER_ROUTE
    ? inBrowser && (!latestBrowseVisit || browseVisitFromPath(current) === latestBrowseVisit)
    : current === route;
  if (!alreadyOpen) {
    if (route === SETTINGS_ROUTE || route === LOGIN_ROUTE) suspendVideoPlayback();
    let destination: string = route;
    if (route === BROWSER_ROUTE) {
      latestBrowseVisit = `${browserSession}-${++browseCount}`;
      destination = `${BROWSER_ROUTE}/${latestBrowseVisit}`;
    }
    if (typeof steamWindow?.Navigate === 'function') {
      // Keep the Steam page underneath the plugin as the Back destination.
      const replace = inBrowser || pluginRoutes.some(path => path === current);
      steamWindow.Navigate(destination, replace, false);
    } else {
      Navigation.Navigate(destination);
    }
  }
  Navigation.CloseSideMenus();
}

function BrowserPageWithProvider() {
  const params = useParams?.<{ visit?: string }>();
  const path = getSteamWindow()?.m_locationPathname;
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
      Navigation.NavigateBack();
    }
    return () => window.clearTimeout(timeout);
  }, [superseded, visitKey]);

  if (superseded) return null;

  return (
    <PlayerProvider>
      <BrowserPage />
    </PlayerProvider>
  );
}

function LoginPage() {
  return <SettingsPage startLogin />;
}

export default definePlugin(() => {
  try { window.localStorage.removeItem('deckyplex-grid-columns'); } catch {}
  const stopPreservingPreferences = preservePreferencesDuringUpdates();
  const endLocalVolumeSession = startLocalVolumeSession();
  window.addEventListener('deckyplex-local-music-playing', clearPausedVideo);
  routerHook.addRoute(BROWSER_ROUTE_PATTERN, BrowserPageWithProvider, { exact: true });
  routerHook.addRoute(SETTINGS_ROUTE, SettingsPage, { exact: true });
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
          void prepareGamePipFullscreen().then(prepared => {
            if (!prepared) return;
            openPluginPage(BROWSER_ROUTE);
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
      window.removeEventListener('deckyplex-local-music-playing', clearPausedVideo);
      clearPausedVideo();
      routerHook.removeGlobalComponent(GAME_PIP_HOST);
      routerHook.removeRoute(BROWSER_ROUTE_PATTERN);
      routerHook.removeRoute(SETTINGS_ROUTE);
      routerHook.removeRoute(LOGIN_ROUTE);
    },
  };
});
