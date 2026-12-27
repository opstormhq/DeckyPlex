import { Component, useEffect, useSyncExternalStore, type ReactNode } from 'react';
import { call, toaster } from '@decky/api';
import { Router, findModuleExport, getGamepadNavigationTrees, quickAccessMenuClasses } from '@decky/ui';
import { insertNextEpisode, queueFromEpisode, resumePosition } from './VideoQueue';
import { defaultPipPosition, defaultPipSize, getPipBounds, type PipPosition } from './PipPosition';

type SteamWindow = NonNullable<typeof Router.WindowStore.GamepadUIMainWindowInstance>;
type SteamView = ReturnType<SteamWindow['CreateBrowserView']>;
type CompositionHook = (level: number) => unknown;
type CompositionStore = {
  AddMinimumCompositionStateRequest(level: number, name: string): void;
  RemoveMinimumCompositionStateRequest(level: number, name: string): void;
};
const steamQuickAccessMenu = 2;
type Playback = {
  status: 'waiting' | 'ready' | 'playing' | 'paused' | 'ended' | 'error' | 'closed';
  position: number;
  duration: number;
  code?: string;
  committed?: boolean;
  settled?: boolean;
  playRequested?: boolean;
};

export interface VideoItem {
  id: string;
  key: string;
  title: string;
  index?: number;
  parentIndex?: number;
  type: string;
  thumb?: string;
  poster?: string;
  duration?: number;
  viewCount?: number;
  viewOffset?: number;
  parentTitle?: string;
  grandparentTitle?: string;
}

export type ActiveVideoHls = {
  url: string;
  manifest: string;
  handoff_key: string;
  proxy?: boolean;
  handoff_source?: string;
};

type ActiveVideoStream = {
  kind: 'direct' | 'hls' | 'http';
  url: string;
  mode?: 'audio-conversion' | 'direct-stream';
  manifest?: string;
  handoff_key: string;
};

export interface VideoResume {
  item: VideoItem;
  serverId: string;
  position: number;
  playing: boolean;
  quality: string;
  volume: number;
  muted: boolean;
  mediaIndex?: number;
  episodes?: VideoItem[];
  activeHls?: ActiveVideoHls;
  activeStream?: ActiveVideoStream;
  fromGamePip?: boolean;
}

interface Overlay {
  id: string;
  viewKey: string;
  item: VideoItem;
  serverId: string;
  quality: string;
  volume: number;
  muted: boolean;
  mediaIndex: number;
  autoplay: boolean;
  nextEpisodeAt?: number;
  steam: SteamWindow;
  view: SteamView;
  useComposition: CompositionHook;
  composed: boolean;
  bounds: string;
  position: PipPosition;
  size: number;
  playback?: Playback;
  clock: number;
  busy: boolean;
  episodes: VideoItem[];
  lastReport: number;
  timeline: Promise<unknown>;
}

interface PipRequest {
  item: VideoItem;
  serverId: string;
  quality: string;
  position: number;
  playing: boolean;
  volume: number;
  muted: boolean;
  mediaIndex?: number;
  episodes?: VideoItem[];
  preferredSource?: string;
  reuse?: { key: string; url: string; manifest?: string };
}

interface GamePipStore {
  overlay: Overlay | null;
  starting: boolean;
  revision: number;
  version: number;
  fullscreenRequest: VideoResume | null;
  listeners: Set<() => void>;
}

const pipWindow = window as Window & { __deckyPlexGamePipState?: GamePipStore };
const pipState = pipWindow.__deckyPlexGamePipState ??= {
  overlay: null, starting: false, revision: 0, version: 0, fullscreenRequest: null, listeners: new Set(),
};
export const gamePipFullscreenEvent = 'deckyplex-game-pip-fullscreen';
export const videoProgressEvent = 'deckyplex-video-progress-change';
export type VideoWatchState = { view_count?: number; view_offset?: number; collections?: Record<string, number> };
export type VideoProgressUpdate = VideoWatchState & { itemId: string; serverId: string };

export async function reportVideoProgress(itemId: string, serverId: string, position: number, duration: number,
  state: 'playing' | 'paused' | 'stopped') {
  const result = await call<[string, string, number, number, string], VideoWatchState | null>(
    'report_video_progress', itemId, serverId, position, duration, state,
  );
  if (state === 'stopped') {
    window.dispatchEvent(new CustomEvent<VideoProgressUpdate>(videoProgressEvent, { detail: { ...result, itemId, serverId } }));
  }
}

function publish() {
  pipState.version++;
  pipState.listeners.forEach(listener => listener());
}

function subscribe(listener: () => void) {
  pipState.listeners.add(listener);
  return () => { pipState.listeners.delete(listener); };
}

function useOverlay() {
  useSyncExternalStore(subscribe, () => pipState.version);
  return pipState.overlay;
}

export function useGamePipPlayback() {
  const current = useOverlay();
  return current?.playback ? current : null;
}

export function useGamePipEpisodeQueue() {
  return useSyncExternalStore(subscribe, () => !!pipState.overlay?.playback && pipState.overlay.episodes.length > 0);
}

export async function getEpisodeQueue(itemId: string, serverId: string) {
  return call<[string, string], VideoItem[]>('get_episode_queue', itemId, serverId);
}

function loadEpisodeQueue(current: Overlay) {
  if (current.item.type !== 'episode') return;
  const id = current.id;
  void getEpisodeQueue(current.item.id, current.serverId).then(result => {
    if (pipState.overlay !== current || current.id !== id || !result?.length) return;
    current.episodes = queueFromEpisode(result, current.item.id);
    publish();
  }).catch(() => {});
}

async function getStatus(id: string) {
  return call<[string], Playback>('get_game_pip_status', id);
}

function report(current: Overlay, state: 'playing' | 'paused' | 'stopped') {
  const playback = current.playback;
  if (!playback || playback.position < 1) return;
  const position = Math.round(playback.position * 1000);
  const duration = Math.round(playback.duration * 1000);
  const { item, serverId } = current;
  current.timeline = current.timeline.then(() => reportVideoProgress(item.id, serverId, position, duration, state)).catch(() => {});
}

export function stopGamePip() {
  pipState.revision++;
  pipState.fullscreenRequest = null;
  const current = pipState.overlay;
  if (!current) return;
  pipState.overlay = null;
  window.clearTimeout(current.clock);
  try {
    current.view.Destroy();
  } catch {
    // Steam can destroy a browser view before the plugin is notified.
  }
  if (current.playback) report(current, 'stopped');
  void call('stop_game_pip', current.id).catch(() => {});
  publish();
}

function quickAccessLeft(view: Window | undefined, main: Window, screenWidth: number) {
  if (!view) return undefined;
  try {
    const doc = view.document;
    if (doc.hidden) return undefined;
    const menuClass = quickAccessMenuClasses?.Menu;
    const menus = [doc.getElementById('QuickAccess-Menu'), menuClass ? doc.getElementsByClassName(menuClass)[0] : undefined];
    const displayWidth = view.screen?.width || screenWidth;
    const viewportWidth = view.innerWidth || displayWidth;
    for (const menu of menus) {
      if (!menu) continue;
      const { left, right, width } = menu.getBoundingClientRect();
      if (!(width > 0)) continue;
      if (left >= viewportWidth) return screenWidth;
      const visibleWidth = Math.min(right, viewportWidth) - Math.max(0, left);
      if (visibleWidth <= 0) continue;
      if ((view === main || viewportWidth >= displayWidth - 2) && left > 0 && right >= viewportWidth * 0.97) {
        // A full-width Steam window can give us the panel's actual left edge.
        if (left >= viewportWidth * 0.1) return Math.floor(left * screenWidth / viewportWidth);
      } else if (view !== main && viewportWidth < displayWidth - 2) {
        // Use the reported offset of a separate window only if it lines up with this display.
        const scale = screenWidth / displayWidth;
        const origin = (view.screenX - main.screenX) * scale;
        if (origin > 0 && Math.abs(origin + viewportWidth * scale - screenWidth) <= 8) {
          return Math.floor(origin + Math.max(0, left) * scale);
        }
      }
    }
  } catch {
    // The focused Steam window can belong to a different browser view.
  }
  return undefined;
}

function updateBounds(current: Overlay, steam: SteamWindow) {
  const main = steam.BrowserWindow ?? window;
  const screenWidth = main.screen.width || main.innerWidth;
  const screenHeight = main.screen.height || main.innerHeight;
  const focused = window.SteamUIStore?.GetFocusedWindowInstance?.();
  // Decky locates Quick Access through this tree, including when the tray has its own window.
  const tray = getGamepadNavigationTrees?.()?.find((tree: { id?: string }) => tree?.id === 'QuickAccess-NA');
  const trayView: Window | undefined = tray?.m_Root?.m_element?.ownerDocument?.defaultView;
  const trayWindow = trayView && Router.WindowStore?.GetWindowInstanceFromWindow?.(trayView);
  const quickAccessOpen = steam.MenuStore?.IsSideMenuVisible?.(steamQuickAccessMenu)
    || focused?.MenuStore?.IsSideMenuVisible?.(steamQuickAccessMenu)
    || trayWindow?.MenuStore?.IsSideMenuVisible?.(steamQuickAccessMenu)
    || (tray?.BIsActive?.() && !!trayView && !trayView.document.hidden);
  let trayLeft: number | undefined;
  if (quickAccessOpen) {
    for (const view of new Set([trayView, focused?.BrowserWindow, main])) {
      const edge = quickAccessLeft(view, main, screenWidth);
      if (edge === undefined) continue;
      trayLeft = edge;
      if (edge < screenWidth) break;
    }
  }
  const position = quickAccessOpen && trayLeft === undefined
    ? (current.position === 'center' ? 'center-left' : current.position.replace(/-(center|right)$/, '-left')) as PipPosition
    : current.position;
  const { x, y, width, height } = getPipBounds(screenWidth, screenHeight, current.size, position, trayLeft);
  if (!(width > 0 && height > 0)) throw new Error('Steam did not report the overlay display size.');
  const bounds = `${x},${y},${width},${height}`;
  if (bounds !== current.bounds) {
    current.view.GetBrowser().SetBounds(x, y, width, height);
    current.bounds = bounds;
  }
}

function poll(current: Overlay) {
  current.clock = window.setTimeout(async () => {
    const id = current.id;
    if (pipState.overlay !== current || current.busy) return;
    try {
      const next = await getStatus(id);
      if (pipState.overlay !== current || current.id !== id || current.busy) return;
      if (next.status === 'closed') {
        stopGamePip();
        return;
      }
      const previous = current.playback;
      current.playback = next;
      if (next.status === 'ended') {
        const index = current.episodes.findIndex(episode => episode.id === current.item.id);
        const upcoming = index >= 0 ? current.episodes[index + 1] : undefined;
        if (!upcoming || !current.autoplay) stopGamePip();
        else {
          current.nextEpisodeAt ??= Date.now() + 5000;
          if (current.nextEpisodeAt <= Date.now()) void playGamePipEpisode(upcoming.id);
          else {
            publish();
            poll(current);
          }
        }
        return;
      }
      if (next.status === 'error') {
        logOverlay(current, 'failed', next.code || 'stream-error');
        throw new Error('The over-game stream stopped.');
      }
      if (next.status === 'playing' || next.status === 'paused') {
        if (!current.lastReport || next.status !== previous?.status
            || (next.status === 'playing' && Date.now() - current.lastReport >= 10000)) {
          current.lastReport = Date.now();
          report(current, next.status);
        }
      }
      if (next.status !== previous?.status || next.position !== previous?.position || next.duration !== previous?.duration) publish();
      updateBounds(current, current.steam);
      poll(current);
    } catch {
      if (pipState.overlay !== current || current.id !== id || current.busy) return;
      stopGamePip();
      void toaster.toast({ title: 'DeckyPlex', body: 'The over-game video stopped.' });
    }
  }, 800);
}

function control(id: string, action: string, value = 0, playing = false) {
  return call<[string, string, number, boolean], boolean>('control_game_pip', id, action, value, playing);
}

function logOverlay(current: Overlay, event: 'attempt' | 'ready' | 'failed' | 'waiting', code = '') {
  void call('log_video_event', current.item.id, current.quality, 'pip', event, code).catch(() => {});
}

async function prepareView(current: Overlay, url: string, checkActive: () => void,
  { position, playing }: Pick<PipRequest, 'position' | 'playing'>) {
  logOverlay(current, 'attempt');
  const browser = current.view.GetBrowser();
  current.view.LoadURL(url);
  browser.SetVisible(true);
  let activated = false;
  let commitSent: number | undefined;
  let phase = 'waiting-for-stream';
  let statusCode = '';
  const deadline = Date.now() + 55000;
  while (Date.now() < deadline) {
    checkActive();
    const status = await getStatus(current.id);
    statusCode = status.code || '';
    checkActive();
    if (status.status === 'error' || status.status === 'closed') {
      logOverlay(current, 'failed', status.code || status.status);
      throw new Error('The over-game view did not start playing.');
    }
    if (status.status === 'ready' && !current.composed && !activated) phase = 'steam-composition';
    if (status.status === 'ready' && current.composed && !activated) {
      phase = 'activate';
      browser.NotifyUserActivation?.();
      activated = await control(current.id, 'activate', position, false);
      if (!activated) break;
    } else if (commitSent !== undefined && status.committed && (status.status === 'playing' || status.status === 'paused')) {
      const elapsed = playing ? (Date.now() - commitSent) / 1000 : 0;
      const expected = Math.min(position, status.duration || position);
      if (status.position < expected - 0.25 || status.position > expected + elapsed + 0.25) {
        const diagnostic = `position-expected-${Math.round(expected)}-actual-${Math.round(status.position)}`;
        logOverlay(current, 'failed', diagnostic);
        throw new Error('The over-game view could not match the playback position.');
      }
      current.playback = status;
      logOverlay(current, 'ready', statusCode);
      return;
    } else if (activated && commitSent === undefined && status.status === 'paused' && status.settled) {
      phase = 'commit';
      const expected = Math.min(position, status.duration || position);
      if (Math.abs(status.position - expected) > 1) {
        logOverlay(current, 'failed', `position-expected-${Math.round(expected)}-actual-${Math.round(status.position)}`);
        throw new Error('The over-game view could not match the playback position.');
      }
      browser.NotifyUserActivation?.();
      commitSent = Date.now();
      if (!await control(current.id, 'commit', position, playing)) break;
      checkActive();
    }
    await new Promise(resolve => window.setTimeout(resolve, 400));
  }
  logOverlay(current, 'failed', `${phase}${statusCode ? `:${statusCode}` : ''}`.slice(0, 96));
  throw new Error('The over-game view did not start playing.');
}

function findCompositionHook(steam: SteamWindow): CompositionHook | undefined {
  const useComposition = findModuleExport(value => {
    if (typeof value !== 'function') return false;
    const source = String(value);
    return source.includes('AddMinimumCompositionStateRequest')
      && source.includes('ChangeMinimumCompositionStateRequest')
      && source.includes('RemoveMinimumCompositionStateRequest')
      && !source.includes('m_mapCompositionStateRequests');
  });
  if (typeof useComposition === 'function') return useComposition;

  // Steam's ES module build keeps this hook private but exposes the same store on the window.
  const store = (steam as SteamWindow & { CompositionStateStore?: CompositionStore }).CompositionStateStore;
  if (typeof store?.AddMinimumCompositionStateRequest !== 'function'
      || typeof store.RemoveMinimumCompositionStateRequest !== 'function') return undefined;

  return function useWindowComposition(level) {
    useEffect(() => {
      const name = 'DeckyPlex PiP';
      store.AddMinimumCompositionStateRequest(level, name);
      return () => store.RemoveMinimumCompositionStateRequest(level, name);
    }, [level]);
  };
}

export async function startGamePip(request: PipRequest, signal: AbortSignal) {
  if (pipState.starting || pipState.overlay) throw new Error('Close the over-game video before opening another one.');
  const steam = Router.WindowStore?.GamepadUIMainWindowInstance;
  if (!steam || steam.m_params?.bViaGamescope === false || typeof steam.CreateBrowserView !== 'function') {
    throw new Error('Steam’s over-game video view is unavailable.');
  }
  const useComposition = findCompositionHook(steam);
  if (!useComposition) throw new Error('DeckyPlex could not find Steam’s composition hook or window store.');

  pipState.starting = true;
  const run = ++pipState.revision;
  let id: string | undefined;
  let view: SteamView | undefined;
  let managed = false;
  const checkActive = () => {
    if (signal.aborted || pipState.revision !== run) throw new Error('Over-game picture-in-picture was canceled.');
  };
  try {
    checkActive();
    const result = await call<unknown[], { id?: string; url?: string; error?: string; pip_position?: PipPosition; pip_size?: number; video_autoplay?: boolean }>(
      'start_game_pip', request.item.id, request.serverId, request.quality, request.position, request.volume, request.muted,
      '', request.preferredSource || '', request.reuse ?? null, request.mediaIndex ?? 0,
    );
    id = result?.id;
    checkActive();
    if (!id || !result.url) throw new Error(result?.error || 'Could not prepare the over-game video.');
    view = steam.CreateBrowserView('deckyplex-video', { bOnlyAllowTrustedPopups: true });
    const browser = view?.GetBrowser?.();
    if (!browser || typeof browser.SetBounds !== 'function' || typeof browser.SetVisible !== 'function'
        || typeof view.LoadURL !== 'function' || typeof view.Destroy !== 'function') {
      throw new Error('Steam could not create the over-game video view.');
    }
    const current: Overlay = {
      id, viewKey: id, steam, view, useComposition, item: request.item, serverId: request.serverId,
      quality: request.quality, volume: request.volume, muted: request.muted, episodes: request.episodes || [],
      mediaIndex: request.mediaIndex ?? 0, autoplay: result.video_autoplay !== false,
      position: result.pip_position ?? defaultPipPosition, size: result.pip_size ?? defaultPipSize,
      composed: false, bounds: '', busy: false, clock: 0, lastReport: 0, timeline: Promise.resolve(),
    };
    pipState.overlay = current;
    managed = true;
    publish();
    updateBounds(current, steam);
    await prepareView(current, result.url, checkActive, request);
    checkActive();
    publish();
    if (!request.episodes) loadEpisodeQueue(current);
    poll(current);
  } catch (error) {
    if (id && pipState.overlay?.id === id) {
      stopGamePip();
    } else if (!managed) {
      try { view?.Destroy(); } catch {}
      if (id) void call('stop_game_pip', id).catch(() => {});
    }
    throw error;
  } finally {
    pipState.starting = false;
  }
}

export function toggleGamePipPlayback() {
  const current = pipState.overlay;
  if (current?.playback && !current.busy) {
    void control(current.id, 'playback', 0, current.playback.status !== 'playing').catch(() => {});
  }
}

export function seekGamePip(position: number) {
  const current = pipState.overlay;
  if (current?.playback && !current.busy && Number.isFinite(position)) {
    const target = Math.max(0, Math.min(position, current.playback.duration));
    current.playback = { ...current.playback, position: target };
    publish();
    void control(current.id, 'seek', target).catch(() => {});
  }
}

export function setGamePipVolume(volume: number) {
  const current = pipState.overlay;
  if (!current?.playback || current.busy) return;
  current.volume = volume;
  if (volume > 0) current.muted = false;
  publish();
  void control(current.id, 'volume', volume).catch(() => {});
}

export function setGamePipMuted(muted: boolean) {
  const current = pipState.overlay;
  if (!current?.playback || current.busy) return;
  current.muted = muted;
  publish();
  void control(current.id, 'mute', muted ? 1 : 0).catch(() => {});
}

export function removeGamePipEpisode(id: string) {
  if (!pipState.overlay || pipState.overlay.item.id === id) return;
  pipState.overlay.episodes = pipState.overlay.episodes.filter(episode => episode.id !== id);
  publish();
}

export function queueGamePipEpisodeNext(episode: VideoItem) {
  if (!pipState.overlay || pipState.overlay.item.type !== 'episode') return;
  pipState.overlay.episodes = insertNextEpisode(pipState.overlay.episodes, pipState.overlay.item.id, episode);
  publish();
}

export async function playGamePipEpisode(itemId: string) {
  const current = pipState.overlay;
  const item = current?.episodes.find(entry => entry.id === itemId);
  if (!current?.playback || current.busy || !item || current.item.id === item.id) return;
  current.busy = true;
  window.clearTimeout(current.clock);
  publish();
  let replaced = false;
  const duration = (item.duration || 0) / 1000;
  const initialPosition = resumePosition(item.viewOffset || 0, item.duration || 0);
  try {
    const result = await call<unknown[], { id?: string; url?: string; error?: string }>(
      'start_game_pip', item.id, current.serverId, current.quality, initialPosition, current.volume, current.muted, current.id,
    );
    if (pipState.overlay !== current) {
      if (result.id) void call('stop_game_pip', result.id).catch(() => {});
      return;
    }
    if (!result.id || !result.url) throw new Error(result.error || 'Could not open that episode.');
    report(current, 'stopped');
    current.id = result.id;
    current.item = item;
    current.mediaIndex = 0;
    current.nextEpisodeAt = undefined;
    current.playback = { status: 'waiting', position: initialPosition, duration };
    current.lastReport = 0;
    replaced = true;
    publish();
    await prepareView(current, result.url, () => {
      if (pipState.overlay !== current) throw new Error('The over-game video has closed.');
    }, { position: initialPosition, playing: true });
  } catch (error) {
    if (pipState.overlay !== current) return;
    if (replaced || current.playback?.status === 'ended') stopGamePip();
    void toaster.toast({ title: 'DeckyPlex', body: error instanceof Error ? error.message : 'Could not open that episode.' });
  } finally {
    if (pipState.overlay === current) {
      current.busy = false;
      publish();
      poll(current);
    }
  }
}

export async function prepareGamePipFullscreen() {
  const current = pipState.overlay;
  if (!current?.playback || current.busy) return false;
  current.busy = true;
  window.clearTimeout(current.clock);
  publish();
  let resumePiP = false;
  try {
    let playback = await getStatus(current.id);
    if (pipState.overlay !== current) return false;
    const wasPlaying = playback.playRequested ?? (playback.status === 'playing');
    if (wasPlaying || playback.status !== 'paused' || !playback.settled) {
      resumePiP = wasPlaying;
      if (!await control(current.id, 'playback', 0, false)) throw new Error('Could not pause PiP.');
      const deadline = Date.now() + 3000;
      do {
        playback = await getStatus(current.id);
        if (pipState.overlay !== current) return false;
        if (playback.status === 'paused' && playback.settled) break;
        if (playback.status !== 'playing' && playback.status !== 'paused') break;
        await new Promise(resolve => window.setTimeout(resolve, 100));
      } while (Date.now() < deadline);
      if (playback.status !== 'paused' || !playback.settled) throw new Error('PiP did not confirm its pause position.');
    }
    const activeStream = await call<[string], ActiveVideoStream | null>('get_game_pip_resume_stream', current.id);
    if (pipState.overlay !== current) return false;
    if (!activeStream) throw new Error('Could not reuse the PiP stream in fullscreen.');
    const fullscreenRequest: VideoResume = {
      item: current.item, serverId: current.serverId, position: playback.position, playing: wasPlaying,
      quality: current.quality, volume: current.volume, muted: current.muted, episodes: current.episodes, mediaIndex: current.mediaIndex,
      activeStream, fromGamePip: true,
    };
    current.playback = playback;
    stopGamePip();
    pipState.fullscreenRequest = fullscreenRequest;
    return true;
  } catch {
    if (pipState.overlay === current) {
      if (resumePiP) void control(current.id, 'playback', 0, true).catch(() => {});
      current.busy = false;
      publish();
      poll(current);
      void toaster.toast({ title: 'DeckyPlex', body: 'Could not resume this video in fullscreen. Try again.' });
    }
    return false;
  }
}

export function takeGamePipFullscreen(serverId: string) {
  if (pipState.fullscreenRequest?.serverId !== serverId) return null;
  const request = pipState.fullscreenRequest;
  pipState.fullscreenRequest = null;
  return request;
}

class OverlayBoundary extends Component<{ children: ReactNode; fail: () => void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch() {
    this.props.fail();
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

function SteamNotificationLayer({ current }: { current: Overlay }) {
  const useComposition = current.useComposition;
  useComposition(1); // Steam's notification composition layer.
  useEffect(() => {
    current.composed = true;
    return () => { current.composed = false; };
  }, [current]);
  return null;
}

export function GamePipHost() {
  const current = useOverlay();
  useEffect(() => {
    window.addEventListener('deckyplex-local-music-playing', stopGamePip);
    return () => window.removeEventListener('deckyplex-local-music-playing', stopGamePip);
  }, []);
  useEffect(() => {
    if (!current) return;
    type PipSettings = { pip_position: PipPosition; pip_size: number; video_autoplay?: boolean };
    const applyBoundsSettings = (settings: PipSettings) => {
      if (pipState.overlay !== current) return;
      current.position = settings.pip_position;
      current.size = settings.pip_size;
      current.autoplay = settings.video_autoplay !== false;
      updateBounds(current, current.steam);
    };
    const refreshBounds = (event?: Event) => {
      const settings = (event as CustomEvent<PipSettings> | undefined)?.detail;
      if (settings?.pip_position && Number.isFinite(settings.pip_size)) applyBoundsSettings(settings);
      else return call<[], PipSettings>('get_settings').then(applyBoundsSettings).catch(() => {});
    };
    const timer = window.setInterval(() => {
      try { updateBounds(current, current.steam); } catch { /* The next playback poll handles a closed Steam view. */ }
    }, 150);
    window.addEventListener('deckyplex-settings-change', refreshBounds);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('deckyplex-settings-change', refreshBounds);
    };
  }, [current]);
  return current && (
    <OverlayBoundary key={current.viewKey} fail={() => { if (pipState.overlay === current) stopGamePip(); }}>
      <SteamNotificationLayer current={current} />
    </OverlayBoundary>
  );
}
