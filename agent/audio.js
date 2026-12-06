'use strict';

const { spawn } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const ffmpegPath = require('ffmpeg-static');

let command;
const supported = process.platform === 'win32' && !!ffmpegPath;
const FRAME_LIMIT = 16 * 1024;

function opusPackets(onPacket) {
  let queued = Buffer.alloc(0);
  let packet = [];
  return chunk => {
    queued = queued.length ? Buffer.concat([queued, chunk]) : chunk;
    while (queued.length >= 27) {
      if (queued.toString('ascii', 0, 4) !== 'OggS') throw new Error('Invalid audio page');
      const limit = 27 + queued[26];
      if (queued.length < limit) return;
      let end = limit;
      for (let i = 27; i < limit; i++) end += queued[i];
      if (queued.length < end) return;
      let start = limit;
      for (let i = 27; i < limit; i++) {
        const length = queued[i];
        packet.push(queued.subarray(start, start + length));
        start += length;
        if (length < 255) {
          const data = packet.length === 1 ? packet[0] : Buffer.concat(packet);
          const header = data.toString('ascii', 0, 8);
          if (data.length && header !== 'OpusHead' && header !== 'OpusTags') onPacket(data);
          packet = [];
        }
      }
      queued = queued.subarray(end);
    }
  };
}

function pcmPackets(onPacket) {
  const bytesPerFrame = 24000 * 2 / 50;
  let queued = Buffer.alloc(0);
  return chunk => {
    queued = queued.length ? Buffer.concat([queued, chunk]) : chunk;
    while (queued.length >= bytesPerFrame) {
      onPacket(queued.subarray(0, bytesPerFrame));
      queued = queued.subarray(bytesPerFrame);
    }
  };
}

function startAudio(ws, codec) {
  if (!supported) { ws.close(1011, 'Audio unavailable'); return; }
  const opus = codec === 'opus';
  let ending = false;
  let capture;
  let encoder;
  let startup;
  function close(code, reason) {
    if (ending) return;
    ending = true;
    clearTimeout(startup);
    capture?.kill();
    encoder?.kill();
    if (ws.readyState === 1) ws.close(code, reason);
  }
  const fail = () => close(1011, 'Windows audio unavailable');
  ws.on('close', () => close(1000, ''));
  ws.on('error', fail);
  try {
    command ||= Buffer.from(
      readFileSync(path.join(__dirname, 'windows-audio.ps1'), 'utf8').replace(/^\uFEFF/, ''),
      'utf16le'
    ).toString('base64');
    capture = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-MTA', '-EncodedCommand', command],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const output = opus
      ? ['-c:a', 'libopus', '-application', 'lowdelay', '-frame_duration', '20', '-b:a', '72k',
          '-f', 'ogg', '-page_duration', '20000']
      : ['-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', '-f', 's16le'];
    encoder = spawn(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-probesize', '32', '-analyzeduration', '0',
      '-f', 's16le', '-ar', '48000', '-ac', '2', '-i', 'pipe:0',
      ...output, '-flush_packets', '1', 'pipe:1'
    ], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    startup = setTimeout(fail, 8000);
    const sendFrame = data => {
      if (ws.readyState !== 1 || ws.bufferedAmount > FRAME_LIMIT) return;
      ws.send(data, { binary: true, compress: false });
    };
    const parse = opus ? opusPackets(sendFrame) : pcmPackets(sendFrame);
    encoder.stdout.on('data', data => {
      try { parse(data); } catch (_) { fail(); }
    });
    encoder.stdin.on('error', fail);
    encoder.on('error', fail);
    encoder.on('exit', fail);
    capture.on('error', fail);
    capture.on('exit', fail);
    let readyMessage = '';
    capture.stderr.setEncoding('utf8');
    capture.stderr.on('data', text => {
      if (!startup) return;
      readyMessage = (readyMessage + text).slice(-2048);
      if (readyMessage.includes('capture-ready')) {
        clearTimeout(startup);
        startup = null;
        if (ws.readyState === 1) ws.send(JSON.stringify({ kind: 'audio-ready', codec: opus ? 'opus' : 'pcm' }));
      }
    });
    capture.stdout.pipe(encoder.stdin);
  } catch (_) { fail(); }
}

module.exports = { supported, startAudio };
