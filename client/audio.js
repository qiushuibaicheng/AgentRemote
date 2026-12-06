'use strict';

function createScreenAudio({ button, status, token }) {
  let allowed = false;
  let available = false;
  let active;
  let message = '';

  function render() {
    button.classList.toggle('hidden', !available);
    button.disabled = !allowed;
    button.textContent = active ? '关闭电脑声音' : '开启电脑声音';
    button.setAttribute('aria-pressed', String(!!active));
    const text = available ? message : '';
    if (status.textContent !== text) status.textContent = text;
  }

  function closeTransport(session) {
    const socket = session.socket;
    session.socket = null;
    socket?.close();
    if (session.decoder && session.decoder.state !== 'closed') session.decoder.close();
    session.decoder = null;
  }

  function stop(text = '') {
    const session = active;
    active = null;
    if (session) {
      closeTransport(session);
      void session.context.close().catch(() => {});
    }
    message = text;
    render();
  }

  function play(session, buffer) {
    if (active !== session || session.context.state !== 'running') return;
    const now = session.context.currentTime;
    if (session.playAt > now + .23) return;
    if (session.playAt < now + .018) session.playAt = now + .075;
    const audio = session.context.createBufferSource();
    audio.buffer = buffer;
    audio.connect(session.context.destination);
    audio.start(session.playAt);
    session.playAt += buffer.duration;
    if (message !== '电脑声音已开启') {
      message = '电脑声音已开启';
      render();
    }
  }

  function playPcm(session, frame) {
    if (!frame.byteLength || frame.byteLength % 2) return;
    const pcm = new DataView(frame);
    const buffer = session.context.createBuffer(1, pcm.byteLength / 2, 24000);
    const output = buffer.getChannelData(0);
    for (let i = 0; i < output.length; i++) output[i] = pcm.getInt16(i * 2, true) / 32768;
    play(session, buffer);
  }

  function connect(session, codec) {
    if (active !== session) return;
    const url = new URL('/ws-audio', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('token', token());
    url.searchParams.set('codec', codec);
    const socket = new WebSocket(url);
    session.socket = socket;
    socket.binaryType = 'arraybuffer';

    function failed() {
      if (active !== session || session.socket !== socket) return;
      if (codec === 'opus') {
        closeTransport(session);
        connect(session, 'pcm');
      } else stop('无法获取电脑声音，请检查 Windows 当前播放设备。');
    }

    if (codec === 'opus') {
      try {
        session.decoder = new AudioDecoder({
          error: failed,
          output(data) {
            try {
              if (active !== session || session.socket !== socket) return;
              const buffer = session.context.createBuffer(data.numberOfChannels, data.numberOfFrames, data.sampleRate);
              for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
                data.copyTo(buffer.getChannelData(channel), { format: 'f32-planar', planeIndex: channel });
              }
              play(session, buffer);
            } catch (_) { failed(); }
            finally { data.close(); }
          }
        });
        session.decoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 2 });
      } catch (_) { failed(); return; }
    }

    socket.onmessage = event => {
      if (active !== session || session.socket !== socket) return;
      if (typeof event.data === 'string') {
        try {
          if (JSON.parse(event.data).kind === 'audio-ready') {
            message = '已连接，等待电脑播放';
            render();
          }
        } catch (_) {}
        return;
      }
      if (codec === 'pcm') {
        playPcm(session, event.data);
        return;
      }
      if (session.decoder.decodeQueueSize > 5) return;
      try {
        session.decoder.decode(new EncodedAudioChunk({
          type: 'key', timestamp: session.packet++ * 20000, duration: 20000, data: event.data
        }));
      } catch (_) { failed(); }
    };
    socket.onerror = failed;
    socket.onclose = event => {
      if (active === session && session.socket === socket && event.code === 4001) {
        stop('另一台设备正在播放电脑声音。');
      } else failed();
    };
  }

  button.onclick = () => {
    if (active) { stop(); return; }
    if (!allowed || !available) return;
    try {
      const Context = window.AudioContext || window.webkitAudioContext;
      const context = new Context({ latencyHint: 'interactive' });
      const session = { context, socket: null, decoder: null, playAt: 0, packet: 0, renewedAt: 0 };
      active = session;
      message = '正在连接电脑声音…';
      render();
      Promise.resolve(context.resume()).then(async () => {
        if (active !== session) return;
        const opus = typeof AudioDecoder === 'function' && typeof AudioDecoder.isConfigSupported === 'function' &&
          (await AudioDecoder.isConfigSupported({ codec: 'opus', sampleRate: 48000, numberOfChannels: 2 }).catch(() => null))?.supported;
        if (active === session) connect(session, opus ? 'opus' : 'pcm');
      }).catch(() => {
        if (active === session) stop('手机无法开启音频播放，请再试一次。');
      });
    } catch (_) { stop('手机无法开启音频播放，请再试一次。'); }
  };

  return {
    update(enabled, live) {
      available = enabled && typeof (window.AudioContext || window.webkitAudioContext) === 'function';
      allowed = live;
      if (active && (!allowed || !available)) stop();
      render();
    },
    renew(now) {
      if (active?.socket?.readyState === WebSocket.OPEN && now - active.renewedAt >= 1400) {
        active.renewedAt = now;
        active.socket.send('renew');
      }
    }
  };
}
