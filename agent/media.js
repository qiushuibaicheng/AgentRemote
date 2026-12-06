'use strict';

const dgram = require('dgram');
const { spawn } = require('child_process');
const ffmpegPath = require('ffmpeg-static');
const { H264Packetizer, MediaStreamTrack, RTCPeerConnection, useH264 } = require('werift');

const SC = Buffer.from([0, 0, 0, 1]);
const H264_ENCODERS = [
  { name: 'h264_nvenc', extra: ['-preset', 'p1', '-tune', 'll', '-zerolatency', '1', '-forced-idr', '1'] },
  { name: 'h264_qsv', extra: [] },
  { name: 'h264_amf', extra: ['-quality', 'speed'] },
  { name: 'libx264', extra: ['-preset', 'ultrafast', '-tune', 'zerolatency'] }
];

function startStunResponder(port) {
  const socket = dgram.createSocket('udp4');
  socket.on('message', (msg, rinfo) => {
    if (msg.length < 20 || msg.readUInt16BE(0) !== 0x0001) return;
    const cookie = msg.readUInt32BE(4);
    if (cookie !== 0x2112a442) return;
    const txid = Buffer.from(msg.subarray(8, 20));
    const portXor = (rinfo.port ^ (cookie >>> 16)) & 0xffff;
    const addrNum = rinfo.address.split('.').reduce((n, p) => (n << 8) | Number(p), 0) >>> 0;
    const addrXor = (addrNum ^ cookie) >>> 0;
    const attr = Buffer.alloc(12);
    attr.writeUInt16BE(0x0020, 0);
    attr.writeUInt16BE(8, 2);
    attr[4] = 0;
    attr[5] = 0x01;
    attr.writeUInt16BE(portXor, 6);
    attr.writeUInt32BE(addrXor, 8);
    const header = Buffer.alloc(20);
    header.writeUInt16BE(0x0101, 0);
    header.writeUInt16BE(12, 2);
    header.writeUInt32BE(cookie, 4);
    txid.copy(header, 8);
    socket.send(Buffer.concat([header, attr]), rinfo.port, rinfo.address);
  });
  socket.bind(port, '0.0.0.0');
  return socket;
}

function extractNals(buf) {
  const starts = [];
  for (let i = 0; i < buf.length - 2; i++) {
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
      starts.push({ start: i > 0 && buf[i - 1] === 0 ? i - 1 : i, body: i + 3 });
    }
  }
  if (!starts.length) return { nals: [], rest: buf };
  const nals = starts.slice(0, -1).map((nal, i) => buf.subarray(nal.body, starts[i + 1].start));
  const rest = buf.subarray(starts[starts.length - 1].start);
  return { nals, rest };
}

let encoderProbe;

function pickEncoder() {
  encoderProbe ||= (async () => {
    const frames = Buffer.alloc(320 * 180 * 4 * 3, 128);
    for (const enc of H264_ENCODERS) {
      const ok = await new Promise(resolve => {
        const args = [
          '-hide_banner', '-loglevel', 'error',
          '-f', 'rawvideo', '-pixel_format', 'rgba', '-video_size', '320x180', '-framerate', '30', '-i', 'pipe:0',
          '-an', '-c:v', enc.name, ...enc.extra, '-b:v', '1M', '-pix_fmt', 'yuv420p', '-f', 'h264', 'pipe:1'
        ];
        const child = spawn(ffmpegPath, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
        const timeout = setTimeout(() => child.kill(), 3000);
        let bytes = 0;
        child.stdout.on('data', chunk => { bytes += chunk.length; });
        child.stdin.on('error', () => {});
        child.on('error', () => resolve(false));
        child.on('close', code => { clearTimeout(timeout); resolve(code === 0 && bytes > 100); });
        child.stdin.end(frames);
      });
      if (ok) return enc;
    }
    return null;
  })();
  return encoderProbe;
}

/**
 * 画面档位表。
 *
 * 实测本机能力（2026-12-06）：
 *   - 编码器（NVENC/QSV/libx264）：720p 390–525fps，1080p 270–320fps —— 完全不是瓶颈
 *   - 屏幕捕获 node-screenshots：约 34–54fps —— **这才是真瓶颈**
 * 所以最高档位设到 120fps 是「尽量逼近捕获上限」，而不是「一定能跑满」。
 * 前端会显示实测 fps，用户能自己看到实际值。
 */
const PROFILES = {
  // 流畅优先：小图 + 高帧率，适合拖窗口、滚动网页
  smooth: { maxWidth: 1280, fps: 90, bitrateLocal: 6, bitrateRemote: 2.5 },
  // 极速：更小的图换更高帧率
  fast: { maxWidth: 960, fps: 120, bitrateLocal: 3.5, bitrateRemote: 1.5 },
  // 高帧率 720p：用户明确要求「720p 上 120 帧」
  hd120: { maxWidth: 1280, fps: 120, bitrateLocal: 8, bitrateRemote: 3 },
  // 1080p 60fps：清晰度与流畅度平衡
  hd60: { maxWidth: 1920, fps: 60, bitrateLocal: 10, bitrateRemote: 4 },
  // 清晰优先：1080p、帧率让步
  detail: { maxWidth: 1920, fps: 45, bitrateLocal: 12, bitrateRemote: 4.5 },
  // 原生分辨率：显示器本身就小于 1080p 时用，避免放大模糊
  native: { maxWidth: 4096, fps: 60, bitrateLocal: 12, bitrateRemote: 5 },
};

function videoSettings(monitor, profile, maxFps, maxMbps, remote = false) {
  const key = PROFILES[profile] ? profile : 'smooth';
  const p = PROFILES[key];
  const nativeWidth = monitor.width();
  const nativeHeight = monitor.height();
  const scale = Math.min(1, p.maxWidth / Math.max(nativeWidth, nativeHeight));
  const fpsCeiling = Math.max(15, Number(maxFps) || 60);
  return {
    profile: key,
    width: Math.max(2, Math.floor(nativeWidth * scale / 2) * 2),
    height: Math.max(2, Math.floor(nativeHeight * scale / 2) * 2),
    // 档位帧率不能超过环境变量给定的上限（BITRATE/FPS 仍是总闸）
    fps: Math.min(p.fps, fpsCeiling),
    bitrateMbps: Math.min(p[remote ? 'bitrateRemote' : 'bitrateLocal'], Number(maxMbps) || 10),
  };
}

class MediaSession {
  constructor(opts) {
    this.opts = opts;
    this.nals = [];
    this.tail = Buffer.alloc(0);
    this.monitor = opts.monitor;
    this.frameId = 0;
    this.needsKey = true;
  }

  async start() {
    if (!this.monitor || !ffmpegPath) throw new Error('Screen capture or encoder unavailable');
    this.encoder = await pickEncoder();
    if (this.stopped) return;
    if (!this.encoder) throw new Error('H.264 encoder unavailable');

    if (this.opts.socket) {
      this.beginCapture(!!this.opts.fastCapture);
      return;
    }

    const cfg = {
      iceServers: [], iceUseDefaultStunServer: false,
      icePortRange: [this.opts.udpPort, this.opts.udpPort + 1]
    };
    if (this.opts.frpHost) cfg.iceAdditionalHostAddresses = [this.opts.frpHost];
    if (this.opts.track) cfg.codecs = { video: [useH264()] };
    this.pc = new RTCPeerConnection(cfg);

    if (this.opts.track) {
      this.track = new MediaStreamTrack({ kind: 'video' });
      this.pc.addTransceiver(this.track, { direction: 'sendonly' });
      this.packetizer = new H264Packetizer({ inputFormat: 'annexb', maxPayloadSize: 1130 });
      this.pc.connectionStateChange.subscribe(status => {
        if (this.stopped) return;
        if (status === 'connected' && !this.ffmpeg) this.beginCapture(!!this.opts.fastCapture);
        if (status === 'failed' || status === 'closed') this.opts.onFailure();
      });
    } else {
      this.dc = this.pc.createDataChannel('screen', { ordered: true, maxRetransmits: 0 });
      this.dc.onopen = () => this.beginCapture(false);
      this.dc.onclose = () => { if (!this.stopped) this.opts.onFailure(); };
    }
  }

  async offer() {
    const pc = this.pc;
    await pc.setLocalDescription(await pc.createOffer());
    return pc.localDescription.sdp;
  }

  async accept(sdp) {
    await this.pc.setRemoteDescription({ type: 'answer', sdp });
  }

  /**
   * 开始采集。两条路径：
   *   fast=true  → ffmpeg ddagrab（DXGI Desktop Duplication，GPU 直出），
   *                实测比 node-screenshots 高约 70%（94fps vs 55fps）
   *   fast=false → node captureImage 逐帧推送（兼容性更好，任何机器都能跑）
   * 开启 fast 时如果 ddagrab 起不来（老驱动/无 D3D11），会自动回退到慢路径。
   */
  beginCapture(fast) {
    if (this.ffmpeg || this.stopped) return;
    const inputWidth = this.monitor.width();
    const inputHeight = this.monitor.height();
    const { width = inputWidth, height = inputHeight, fps = 30 } = this.opts;
    const bitrate = Math.min(20000000, Math.max(850000, Math.round(Number(this.opts.bitrateMbps || 5) * 1e6)));
    const scale = 'scale=' + width + ':' + height + ':flags=fast_bilinear';
    const capture = fast
      // 鼠标指针交给 ddagrab 直接画进来，避免和前端自绘的光标重影；
      // 这里 draw_mouse=1 保证录到的是「带光标」的真实画面。
      ? ['-f', 'lavfi', '-i', 'ddagrab=output_idx=0:draw_mouse=1:framerate=' + fps,
          '-vf', 'hwdownload,format=bgra,' + scale]
      : ['-f', 'rawvideo', '-pixel_format', 'rgba', '-video_size', inputWidth + 'x' + inputHeight,
          '-framerate', String(fps), '-i', 'pipe:0', '-vf', scale];
    const args = [
      '-hide_banner', '-loglevel', 'error', ...capture,
      '-an', '-fps_mode', 'passthrough', '-c:v', this.encoder.name, ...this.encoder.extra,
      // 高帧率下 baseline 对编码更友好，且兼容手机硬解
      '-profile:v', 'baseline', '-b:v', String(bitrate), '-maxrate', String(bitrate),
      '-bufsize', String(Math.round(bitrate / 5)), '-g', String(Math.max(15, Math.round(fps / 2))),
      '-bf', '0', '-pix_fmt', 'yuv420p', '-bsf:v', 'h264_metadata=aud=insert',
      '-flush_packets', '1', '-f', 'h264', 'pipe:1'
    ];
    const encoder = spawn(ffmpegPath, args, { stdio: [fast ? 'ignore' : 'pipe', 'pipe', 'pipe'], windowsHide: true });
    this.ffmpeg = encoder;
    const fail = () => {
      if (this.stopped || this.ffmpeg !== encoder) return;
      this.ffmpeg = null;
      clearTimeout(this.timer);
      clearTimeout(this.captureDeadline);
      if (fast) {
        encoder.kill();
        this.nals = [];
        this.tail = Buffer.alloc(0);
        this.hasVcl = false;
        this.needsKey = true;
        this.beginCapture(false);
      } else this.opts.onFailure();
    };
    if (fast) this.captureDeadline = setTimeout(fail, 3500);
    encoder.on('error', fail);
    encoder.on('exit', fail);
    encoder.stdin?.on('error', fail);
    encoder.stderr.on('data', chunk => this.opts.onLog?.('编码器: ' + String(chunk).trim().slice(0, 200)));
    encoder.stdout.on('data', chunk => {
      if (this.ffmpeg !== encoder) return;
      if (this.captureDeadline) {
        clearTimeout(this.captureDeadline);
        this.captureDeadline = null;
      }
      this.onEncoded(chunk);
    });
    if (fast) return;

    const interval = 1000 / fps;
    let frames = 0;
    let measuredAt = performance.now();
    let measuredFps = 0;

    // 追帧循环。
    // 关键点：不在「抓完一帧后固定 sleep」，而是计算下一帧的目标时刻，
    // 如果已经落后就直接抓（不 sleep）。这样在捕获比目标 fps 慢时
    // 能跑满硬件上限，而不是被 setTimeout 的最小粒度进一步拖慢。
    const loop = async () => {
      if (this.stopped || this.ffmpeg !== encoder) return;
      const start = performance.now();
      try {
        const image = await this.monitor.captureImage();
        if (this.stopped || this.ffmpeg !== encoder) return;
        // 用 toRawSync（实测 1.1ms，比异步 toRaw 的 6.5ms 快得多）
        if (encoder.stdin.writable && !encoder.stdin.writableNeedDrain) {
          encoder.stdin.write(image.toRawSync(true));
          frames++;
        }
      } catch (error) {
        if (!this.stopped) this.opts.onLog?.('截图失败: ' + error.message);
      }

      // 每秒汇报一次实测帧率，方便前端显示真实值
      const now = performance.now();
      if (now - measuredAt >= 1000) {
        measuredFps = Math.round(frames * 1000 / (now - measuredAt));
        this.measuredFps = measuredFps;
        frames = 0;
        measuredAt = now;
        this.opts.onStats?.({ fps: measuredFps, targetFps: fps, width, height });
      }

      if (!this.stopped && this.ffmpeg === encoder) {
        const spent = performance.now() - start;
        // 落后于目标帧率时连续抓（sleep 0），否则补足到目标间隔
        const wait = Math.max(0, interval - spent);
        this.timer = setTimeout(loop, wait < 1 ? 0 : wait - 1);
      }
    };
    void loop();
  }

  /** 当前实测采集帧率（供 /api/config 之类查询）。 */
  stats() {
    return { fps: this.measuredFps || 0, targetFps: this.opts.fps || 0, width: this.opts.width, height: this.opts.height };
  }

  onEncoded(chunk) {
    const { nals, rest } = extractNals(Buffer.concat([this.tail, chunk]));
    this.tail = rest;
    for (const nal of nals) {
      const type = nal[0] & 31;
      if (type === 9 && this.hasVcl) this.flushFrame();
      this.nals.push(nal);
      if (type === 1 || type === 5) this.hasVcl = true;
    }
  }

  flushFrame() {
    const units = this.nals;
    this.nals = [];
    this.hasVcl = false;
    const id = ++this.frameId;
    const key = units.some(nal => (nal[0] & 31) === 5);
    if (this.needsKey && !key) return;

    if (this.opts.socket && this.opts.socket.readyState !== 1) {
      this.needsKey = true;
      return;
    }
    // 背压阈值：太高会让延迟暴涨（帧堆在 socket 里），太低会频繁丢帧并要求关键帧
    // （关键帧体积大，反而更容易堵）。实测 96KB 在 120fps 下太保守，
    // 这里按「约 2 帧缓冲」来算，并设一个下限防止极端情况。
    if (this.opts.socket) {
      const budget = this.opts.socket.bufferedAmount > (this.frameBudgetBytes || 256_000);
      if (budget) {
        this.dropped = (this.dropped || 0) + 1;
        // 只有持续拥堵才要求下一次发关键帧；偶发丢一帧不必打断
        if (this.dropped > 8) { this.needsKey = true; this.dropped = 0; }
        return;
      }
      this.dropped = 0;
    }
    if (!this.opts.socket && !this.track && (this.dc?.readyState !== 'open' || this.dc.bufferedAmount > 512_000)) {
      this.needsKey = true;
      return;
    }
    this.needsKey = false;
    const frame = Buffer.concat(units.flatMap(nal => [SC, nal]));
    if (this.track) {
      const timestamp = (performance.now() * 90) >>> 0;
      for (const packet of this.packetizer.packetize(frame, timestamp)) this.track.writeRtp(packet);
      return;
    }
    if (this.opts.socket) {
      const header = Buffer.alloc(8);
      header.writeUInt32BE(id, 0);
      header.writeUInt16BE(1, 6);
      this.opts.socket.send(Buffer.concat([header, frame]), { binary: true, compress: false });
      return;
    }
    const chunkSize = 60000;
    const total = Math.ceil(frame.length / chunkSize);
    for (let i = 0; i < total; i++) {
      const header = Buffer.alloc(8);
      header.writeUInt32BE(id, 0);
      header.writeUInt16BE(i, 4);
      header.writeUInt16BE(total, 6);
      this.dc.send(Buffer.concat([header, frame.subarray(i * chunkSize, (i + 1) * chunkSize)]));
    }
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.captureDeadline);
    const encoder = this.ffmpeg;
    this.ffmpeg = null;
    if (encoder) {
      encoder.stdin?.end();
      encoder.kill();
    }
    this.track?.stop();
    if (this.pc) void this.pc.close().catch(() => {});
    this.pc = null;
  }
}

module.exports = { startStunResponder, MediaSession, pickEncoder, videoSettings };
