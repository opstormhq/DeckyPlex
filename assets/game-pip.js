(() => {
  const video = document.querySelector('video');
  let status = 'waiting';
  let sequence = 0;
  let appliedSequence = 0;
  let seekSequence = 0;
  let activated = false;
  let playRequest;
  let pendingSeek;
  let confirmedPosition = 0;
  let presentedPosition;
  let frameRequest;
  let loadPosition;
  let hls;
  let config;
  let streamIndex = 0;
  let startTimeout;
  let streamKind = '';
  let streamPath = '';
  const failures = [];

  const targetTime = position => Number.isFinite(video.duration)
    ? Math.min(position, Math.max(0, video.duration - 0.1))
    : position;
  const displayedTime = () => presentedPosition ?? video.currentTime;
  const pause = () => {
    playRequest = undefined;
    video.pause();
  };

  function loadStream(position) {
    const loadingStream = ++streamIndex;
    window.clearTimeout(startTimeout);
    video.cancelVideoFrameCallback?.(frameRequest);
    hls?.destroy();
    hls = undefined;
    pendingSeek = undefined;
    presentedPosition = undefined;
    appliedSequence = undefined;
    loadPosition = position;
    video.onerror = video.onloadedmetadata = video.oncanplay = video.onseeked = video.onseeking = null;
    pause();
    video.muted = true;
    video.removeAttribute('src');
    video.load();
    const stream = config.streams[loadingStream - 1];
    if (!stream) {
      status = 'error';
      return;
    }

    streamKind = stream.name;
    streamPath = stream.url;
    status = 'waiting';
    const fail = (code, target) => {
      if (loadingStream === streamIndex && status !== 'error') handleFailure(code, target);
    };
    const startTimer = (phase, ms) => {
      window.clearTimeout(startTimeout);
      startTimeout = window.setTimeout(() => fail(`startup-timeout-${phase}`), ms);
    };
    startTimer(stream.kind === 'hls' ? 'manifest' : 'metadata', 10000);
    let sought = false;
    video.onerror = () => fail(`media-error-${video.error?.code || 0}`);
    video.onloadedmetadata = () => {
      if (!hls && position > 0) {
        sought = true;
        video.currentTime = targetTime(position);
      }
    };
    const ready = () => {
      if (loadingStream !== streamIndex || status !== 'waiting' || video.seeking || video.readyState < 3) return;
      const target = targetTime(position);
      if (Math.abs(video.currentTime - target) > 0.5) {
        if (!sought && Array.from({ length: video.seekable.length }, (_, index) => index)
          .some(index => video.seekable.start(index) <= target && target < video.seekable.end(index))) {
          sought = true;
          video.currentTime = target;
        }
        return;
      }
      if (Math.abs(displayedTime() - target) > 1) return;
      window.clearTimeout(startTimeout);
      confirmedPosition = displayedTime();
      status = 'ready';
    };
    const rememberFrame = (_now, frame) => {
      if (loadingStream !== streamIndex || status === 'error' || status === 'ended') return;
      presentedPosition = frame.mediaTime;
      ready();
      frameRequest = video.requestVideoFrameCallback(rememberFrame);
    };
    frameRequest = video.requestVideoFrameCallback?.(rememberFrame);
    video.oncanplay = ready;
    video.onseeked = ready;
    video.onseeking = () => {
      const previous = presentedPosition ?? confirmedPosition;
      if (hls && status === 'playing' && !pendingSeek && Math.abs(video.currentTime - previous) > 1.5) {
        fail('unexpected-seek', previous);
      }
    };
    if (stream.kind === 'hls' && stream.video_codec === 'hevc'
        && !['hvc1.1.6.L153.B0', 'hvc1.2.4.L153.B0'].some(codec => window.MediaSource?.isTypeSupported(`video/mp4; codecs="${codec}"`))) {
      fail('hevc-unavailable');
    } else if (stream.kind === 'hls' && window.Hls?.isSupported()) {
      hls = new window.Hls({ enableWorker: false, startPosition: position });
      hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
        if (loadingStream === streamIndex && status === 'waiting') startTimer('segments', 14000);
      });
      hls.on(window.Hls.Events.LEVEL_LOADED, (_event, { details }) => {
        if (status === 'waiting' && !details.live && details.startSN > 0 && config.duration - details.totalduration > 2) {
          fail('trimmed-playlist');
        }
      });
      hls.on(window.Hls.Events.BUFFER_APPENDED, ready);
      hls.on(window.Hls.Events.ERROR, (_event, data) => {
        if (data.fatal) fail(`${data.details}${data.response?.code ? `:${data.response.code}` : ''}`);
        else if (data.details === 'bufferSeekOverHole' && status === 'playing') {
          const target = pendingSeek?.position ?? displayedTime();
          if (video.currentTime - target > 1) fail('hls-timeline-gap', target);
        }
      });
      hls.loadSource(stream.url);
      hls.attachMedia(video);
    } else if (stream.kind === 'hls' && !video.canPlayType('application/vnd.apple.mpegurl')) {
      fail('hls-unavailable');
    } else {
      video.src = stream.url;
    }
  }

  function handleFailure(code, target) {
    failures.push(`${streamKind}:${code}`);
    loadStream(target ?? pendingSeek?.position ?? (status === 'waiting' ? loadPosition : confirmedPosition));
  }

  function apply(command) {
    if (!command.active || !['ready', 'playing', 'paused'].includes(status)) return;
    if (command.sequence === appliedSequence && !pendingSeek) return;
    sequence = command.sequence;
    activated = true;
    if (command.seek_sequence !== seekSequence && typeof command.position === 'number') {
      seekSequence = command.seek_sequence;
      const position = targetTime(command.position);
      pendingSeek = { position, deadline: Date.now() + 8000 };
      pause();
      status = 'paused';
      video.currentTime = position;
    }
    if (pendingSeek) {
      if (!video.seeking && video.readyState >= 2 && Math.abs(displayedTime() - pendingSeek.position) <= 1) {
        confirmedPosition = displayedTime();
        pendingSeek = undefined;
      } else {
        if (Date.now() >= pendingSeek.deadline) handleFailure('seek-timeout');
        return;
      }
    }
    video.volume = command.volume;
    video.muted = !command.audible || command.muted;
    if (!command.playing) {
      pause();
      status = 'paused';
      appliedSequence = sequence;
    } else if (!playRequest) {
      if (status === 'playing' && !video.paused) {
        appliedSequence = sequence;
        return;
      }
      const request = video.play();
      playRequest = request;
      // The promise stays pending while media buffers. Poll controls in parallel.
      void request.then(() => {
        if (playRequest !== request) return;
        playRequest = undefined;
        status = 'playing';
        appliedSequence = sequence;
      }, error => {
        if (playRequest === request) handleFailure(error?.name || 'play-failed');
      });
    }
  }

  async function update() {
    try {
      const reported = status;
      if (!pendingSeek && !video.seeking && video.readyState >= 2 && ['ready', 'playing', 'paused'].includes(reported)) {
        confirmedPosition = displayedTime();
      }
      const response = await fetch('state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          status: reported, position: confirmedPosition, duration: video.duration, seek_sequence: seekSequence,
          stream_path: streamPath,
          applied_sequence: !pendingSeek && !video.seeking && !playRequest ? appliedSequence : undefined,
          code: failures.length ? failures.join('.').slice(-96) : streamKind,
        }),
      });
      if (!response.ok) throw new Error('Video session closed');
      if (reported === 'error' || reported === 'ended') return;
      apply(await response.json());
      window.setTimeout(update, status === 'error' || status === 'ended' ? 0 : 350);
    } catch {
      pause();
    }
  }

  video.onpause = () => {
    if (activated && video.paused && status === 'playing') status = 'paused';
  };
  video.onended = () => { if (activated) status = 'ended'; };
  fetch('config')
    .then(response => {
      if (!response.ok) throw new Error('Video is unavailable');
      return response.json();
    })
    .then(settings => {
      config = settings;
      confirmedPosition = config.position;
      loadStream(config.position);
      void update();
    })
    .catch(() => {
      failures.push('config-request');
      status = 'error';
      void update();
    });
})();
