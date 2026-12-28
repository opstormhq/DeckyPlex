import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserPage } from '../../src/components/BrowserPage';
import { GamePipHost, gamePipFullscreenEvent, prepareGamePipFullscreen, startGamePip, stopGamePip, takeGamePipFullscreen } from '../../src/components/GamePip';
import { MediaViewer } from '../../src/components/MediaViewer';
import { QuickPlayer } from '../../src/components/QuickPlayer';
import { SettingsPage } from '../../src/components/SettingsPage';
import { VideoScrubber } from '../../src/components/VideoScrubber';
import { resumePausedVideoEvent, setViewerPlayback } from '../../src/components/VideoPlayback';
import { GamepadButton, HostContext, Router } from './decky-host';

const params = new URLSearchParams(location.search);
const screen = params.get('screen');
const actions = [];
const record = name => (...args) => actions.push([name, ...args]);
const settings = {
  has_plex_token: params.get('account') !== 'signed-out', selected_server_id: 'fixture',
  selected_server_url: 'https://media.example.invalid', browse_all_media: true, library_selection_ids: ['1', '2'],
  grid_columns: 6, interface_theme: params.get('theme') || 'dark', quick_player_show_idle: true,
};
const libraries = [{ id: '1', type: 'artist', name: 'Music' }, { id: '2', type: 'movie', name: 'Movies' }];
if (screen === 'settings') {
  Object.assign(settings, {
    companion_device_name: 'DeckyPlex', playback_target: 'local', connection_timeout: 8, verify_tls: false,
    manual_server_url: params.get('override') || '', local_server_enabled: false,
    selected_server_id: settings.has_plex_token ? 'fixture' : '',
  });
}
const catalog = () => ({ libraries, server_id: 'fixture', selected_ids: settings.library_selection_ids });
const art = [
  ['#183153', '#ed9a4c'], ['#3c1852', '#d199c4'], ['#073935', '#75d4c0'],
  ['#28264e', '#547fe4'], ['#4c2320', '#ec7570'], ['#344211', '#e5bb61'],
];

function cover(index) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 288;
  const context = canvas.getContext('2d');
  const [background, color] = art[index % art.length];
  const gradient = context.createLinearGradient(0, 288, 288, 0);
  gradient.addColorStop(0, background);
  gradient.addColorStop(1, color);
  context.fillStyle = gradient;
  context.fillRect(0, 0, 288, 288);
  context.translate(144, 144);
  context.rotate(index * Math.PI / 10);
  context.lineWidth = 1.6;
  for (let ring = 0; ring < 18; ring++) {
    context.strokeStyle = ring % 2 ? '#ffffff55' : '#0f172c55';
    context.beginPath();
    context.ellipse(0, 0, 12 + ring * 6.5, 10 + ring * 5.5, 0, 0, Math.PI * 2);
    context.stroke();
  }
  context.fillStyle = '#fff9';
  context.fillRect(-2, -2, 4, 4);
  return canvas.toDataURL('image/jpeg', 0.9);
}

const artwork = art.map((_, index) => cover(index));
const media = (id, title, type, index, sectionId = '1') => ({
  id, title, type, key: `/library/metadata/${id}`, thumb: artwork[index % artwork.length], sectionId,
});
const artists = [
  'Afterlight', 'Blue Atlas', 'Cloud Harbor', 'Deep Signal', 'Evening Standard', 'Field Notes',
  'Glass Avenue', 'Harbor Lights', 'Indigo Drift', 'Juniper Coast', 'Kite Lines', 'Low Current',
].map((title, index) => media(`artist-${index}`, title, 'artist', index));
const albums = ['Signals', 'The Long Way Home', 'Late Transit', 'Northern Lines', 'Paper Satellites', 'Quiet Hours']
  .map((title, index) => ({ ...media(`album-${index}`, title, 'album', index), artist: 'Afterlight' }));
const movies = ['Amber Sky', 'Blue Hour', 'Coastline'].map((title, index) => media(`movie-${index}`, title, 'movie', index, '2'));
const nextArtists = [media('artist-12', 'Moon Harbor', 'artist', 0)];
const paginate = params.get('pagination') === 'delayed';
let resolveNextPage;
const nextPage = new Promise(resolve => { resolveNextPage = resolve; });
const tracks = [
  { ...media('track-1', 'Soft Signal', 'track', 0), artist: 'Afterlight', album: 'Signals', duration: 240 },
  { ...media('track-2', 'Evening Current', 'track', 1), artist: 'Afterlight', album: 'Signals', duration: 180 },
];
const pipPlayback = { status: 'ready', position: 100, duration: 600, settled: true };
const originalUrl = 'https://deckyplex.test/test-playback.wav';
let mediaReads = 0;
let finishPipSetup;
const pipSetup = new Promise(resolve => { finishPipSetup = resolve; });

window.fixture = {
  actions,
  finishPipSetup,
  finishPage: () => resolveNextPage({ items: nextArtists, has_more: false }),
  async rpc(method, ...args) {
    actions.push([method, ...args]);
    switch (method) {
      case 'get_settings':
      case 'get_quick_player_settings': return { ...settings };
      case 'get_companion_status': return { active: false };
      case 'discover_players': return { players: [] };
      case 'discover_servers': return { servers: [{ id: 'fixture', name: 'Test Plex' }] };
      case 'get_library_catalog': return catalog();
      case 'set_settings': return { ...Object.assign(settings, args[0]) };
      case 'validate_connection': return { valid: true, serverName: 'Test Plex' };
      case 'connect_local_server':
        Object.assign(settings, { local_server_enabled: true, selected_server_id: 'fixture', selected_server_name: 'Test Plex',
          selected_server_url: `http://${args[0]}`, library_selection_ids: ['1'] });
        return { ...settings, catalog: catalog() };
      case 'set_library_selection':
        settings.library_selection_ids = args[1];
        return { ...settings };
      case 'get_library_sections': return { sections: libraries };
      case 'get_metadata_children': return { items: args[0]?.startsWith('artist-') ? albums : tracks };
      case 'get_section_contents':
        if (args[0] === '2') return { items: movies };
        if (!paginate) return { items: artists };
        return args[3] === 0 ? { items: artists, has_more: true, next_offset: artists.length } : nextPage;
      case 'search_library': return { items: artists.filter(artist => artist.title.toLowerCase().includes(args[0].toLowerCase())) };
      case 'get_media_source': return { server_id: 'fixture', quality: 'auto', duration_ms: 30000,
        handoff_key: 'fullscreen-stream', streams: [{ kind: screen === 'pip-return' ? 'hls' : 'direct',
          url: screen === 'pip-roundtrip' && mediaReads++ > 0 ? originalUrl + '?session=fresh' : originalUrl }] };
      case 'get_video_skip_markers': return [];
      case 'start_game_pip':
        if (screen === 'pip-viewer') {
          const video = document.querySelector('video');
          actions.push(['fullscreen at PiP request', video.currentTime, video.paused]);
          if (!await pipSetup) return { error: 'PiP setup failed' };
        }
        return { id: 'pip-fixture', url: '/pip-view' };
      case 'get_game_pip_status': return { ...pipPlayback };
      case 'control_game_pip':
        if (screen === 'pip-return' && args[1] === 'playback') {
          pipPlayback.settled = false;
          pipPlayback.playRequested = args[3];
          return true;
        }
        pipPlayback.status = args[3] ? 'playing' : 'paused';
        pipPlayback.playRequested = args[3];
        if (args[1] === 'activate' || args[1] === 'seek') pipPlayback.position = args[2];
        pipPlayback.committed = args[1] === 'commit';
        return true;
      case 'log_video_event':
      case 'stop_game_pip': return true;
      case 'report_video_progress': return null;
      default: throw new Error(`Unexpected fixture RPC: ${method}`);
    }
  },
  press(button, repeat = false) {
    return document.activeElement.dispatchEvent(new CustomEvent('vgp_onbuttondown', {
      bubbles: true, cancelable: true, detail: { button: GamepadButton[button], is_repeat: repeat },
    }));
  },
};

const idle = screen === 'idle';
const album = tracks[0];
const owner = Symbol();
const sampleFilm = { id: 'test-film', type: 'movie', title: 'Amber Sky', poster: artwork[2] };
if (screen === 'pip' || screen === 'pip-viewer' || screen === 'pip-return' || screen === 'pip-roundtrip' || screen === 'pip-library') {
  const composition = params.get('composition');
  const store = {
    AddMinimumCompositionStateRequest: record('add composition'),
    RemoveMinimumCompositionStateRequest: record('remove composition'),
  };
  function useSteamComposition(level) {
    useEffect(() => {
      store.AddMinimumCompositionStateRequest(level, 'DeckyPlex PiP');
      return () => store.RemoveMinimumCompositionStateRequest(level, 'DeckyPlex PiP');
    }, [level]);
  }
  useSteamComposition.toString = () =>
    'AddMinimumCompositionStateRequest ChangeMinimumCompositionStateRequest RemoveMinimumCompositionStateRequest';
  if (composition === 'export') window.fixture.steamExports = [useSteamComposition];
  Router.WindowStore = {
    GamepadUIMainWindowInstance: {
      m_params: { bViaGamescope: true },
      CompositionStateStore: composition === 'store' ? store : undefined,
      CreateBrowserView: () => ({
        GetBrowser: () => ({ SetBounds: () => {}, SetVisible: () => {} }),
        LoadURL(url) {
          const video = document.querySelector('video');
          actions.push(['load PiP view', url, video?.getAttribute('src') ?? null]);
          if (params.get('pipFailure') === 'load') pipPlayback.status = 'error';
        },
        Destroy: record('destroy PiP view'),
      }),
    },
  };
  window.fixture.startPip = () => startGamePip({
    item: sampleFilm, serverId: 'fixture', quality: 'auto', position: screen === 'pip-return' ? 14 : 100,
    playing: true, volume: 50, muted: false, episodes: [],
  }, new AbortController().signal, () => {});
  window.fixture.stopPip = stopGamePip;
  window.fixture.setPipStatus = status => Object.assign(pipPlayback, status);
}
const video = {
  item: sampleFilm, episodes: [], duration: 600, position: 100, playing: true, ready: true,
  seek: record('seek video'), stop: record('stop video'), toggle: record('toggle video'),
  expand: () => actions.push(['fullscreen']), popOut: () => actions.push(['pop out']),
};
if (screen === 'video') setViewerPlayback(owner, video);

function App() {
  const [volume, setVolume] = useState(64);
  const [muted, setMuted] = useState(false);
  const [queue, setQueue] = useState(idle ? [] : tracks);
  const [position, setPosition] = useState(100);
  const player = {
    playbackState: idle ? 'stopped' : 'playing', track: idle ? undefined : album,
    duration: idle ? 0 : 240, progress: idle ? 0 : 84, queueIndex: idle ? -1 : 0, queue,
    volume, localVolume: volume, localMuted: muted, volumeSliderRevision: 0,
    setVolume, setLocalVolume: setVolume, setLocalMuted: setMuted,
    play: record('play'), pause: record('pause'), stop: record('stop'), seek: record('seek music'),
    skipPrevious: record('previous'), skipNext: record('next'), playQueueIndex: record('queue selection'),
    removeFromQueue: index => setQueue(list => list.filter((_, i) => index !== i)),
    loadMusicArtwork: async () => '',
  };
  return <HostContext.Provider value={player}>
    {screen === 'settings' ? <SettingsPage /> : screen === 'browser' || screen === 'pip-library' ? (
      <BrowserPage onBack={params.has('inGame') ? record('back to game') : undefined} />
    ) : screen === 'scrubber' ? (
      <main className="fixture-scrubber">
        <VideoScrubber position={position} duration={600} seek={value => { actions.push(['seek', value]); setPosition(value); }} />
        <button>Next control</button>
      </main>
    ) : (
      <div className="fixture-tray">
        <header>DeckyPlex</header>
        <QuickPlayer onBrowse={record('browse')} onLogin={record('login')} onSettings={record('settings')}
          onExpandPip={record('fullscreen')} onResumeVideo={() => window.dispatchEvent(new Event(resumePausedVideoEvent))} />
      </div>
    )}
  </HostContext.Provider>;
}

const root = createRoot(document.getElementById('app'));
window.fixture.expandPip = async () => {
  if (!await prepareGamePipFullscreen()) return;
  if (screen === 'pip-library') {
    window.dispatchEvent(new Event(gamePipFullscreenEvent));
    return;
  }
  root.render(<MediaViewer key="return" item={sampleFilm} initialVolume={50} initialPlayback={takeGamePipFullscreen('fixture')}
    episodes={[]} episodeQueueReady saveVolume={record('save volume')} close={record('close viewer')}
    onPlaying={() => actions.push(['fullscreen resumed', document.querySelector('video').currentTime])} />);
};
root.render(screen === 'pip' || screen === 'pip-return' ? <GamePipHost /> : screen === 'pip-viewer' || screen === 'pip-roundtrip' ? <>
  <GamePipHost />
  <MediaViewer item={sampleFilm} initialPosition={Number(params.get('position') ?? 10)} initialVolume={50} overGamePip episodes={[]} episodeQueueReady
    saveVolume={record('save volume')} close={record('close viewer')} onPlaying={record('viewer playing')}
    onPipTransferred={record('return to game after PiP')} />
</> : <>{screen === 'pip-library' && <GamePipHost />}<App /></>);
