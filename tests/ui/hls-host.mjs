export default class HlsHost {
  static DefaultConfig = { loader: class {} };
  static Events = { MANIFEST_PARSED: 'manifest', BUFFER_APPENDED: 'buffer', ERROR: 'error' };
  static isSupported() { return true; }

  currentLevel = 0;
  levels = [{ details: { targetduration: 12 } }];
  listeners = new Map();

  on(event, listener) { this.listeners.set(event, listener); }
  loadSource(source) { this.source = source; }

  attachMedia(video) {
    this.video = video;
    Object.defineProperty(video, 'seekable', { configurable: true,
      value: { length: 1, start: () => 0, end: () => 10 } });
    video.addEventListener('loadedmetadata', () => { video.currentTime = 5; }, { once: true });
    window.fixture.makeResumeTargetSeekable = () => {
      delete video.seekable;
      this.listeners.get(HlsHost.Events.BUFFER_APPENDED)?.();
    };
    video.src = this.source;
    this.listeners.get(HlsHost.Events.MANIFEST_PARSED)?.();
  }

  destroy() { delete this.video.seekable; }
}
