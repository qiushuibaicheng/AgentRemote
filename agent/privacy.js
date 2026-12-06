'use strict';

const { spawn } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');

function createPrivacyController(monitor, send) {
  const supported = process.platform === 'win32' && !!monitor;
  const reply = (ws, state, error = '') => send(ws, { kind: 'screen-privacy-state', state, error });
  let current;
  let command;

  async function countLitSamples() {
    const image = await monitor.captureImage();
    const pixels = await image.toRaw();
    let lit = 0;
    for (let row = 1; row < 16; row++) {
      for (let col = 1; col < 24; col++) {
        const offset = (image.width * Math.floor(row * image.height / 16) + Math.floor(col * image.width / 24)) * 4;
        if (Math.max(pixels[offset], pixels[offset + 1], pixels[offset + 2]) > 18) lit++;
      }
    }
    return lit;
  }

  function finish(session) {
    if (current !== session) return;
    clearTimeout(session.startup);
    clearTimeout(session.kill);
    current = null;
    reply(session.ws, 'off', session.error);
  }

  function stop(session, error = '') {
    if (session.stopping) return;
    session.stopping = true;
    session.error = error;
    clearTimeout(session.startup);
    if (!session.child) {
      finish(session);
      return;
    }
    session.child.stdin.end();
    session.kill = setTimeout(() => session.child.kill(), 1100);
  }

  async function enable(ws) {
    if (!supported) return reply(ws, 'off', '此电脑暂不支持隐私黑屏');
    if (current) {
      if (current.ws !== ws) return reply(ws, 'off', '另一台手机已启用隐私黑屏');
      return reply(ws, current.ready && !current.stopping ? 'on' : 'pending');
    }
    const session = { ws, error: '' };
    current = session;
    reply(ws, 'pending');
    session.startup = setTimeout(() => stop(session, '隐私黑屏启动超时'), 8000);

    try {
      const before = await countLitSamples();
      if (current !== session) return;
      command ||= Buffer.from(readFileSync(path.join(__dirname, 'windows-privacy.ps1'), 'utf8').replace(/^\uFEFF/, ''),
        'utf16le').toString('base64');
      const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', command];
      const child = spawn('powershell.exe', args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      session.child = child;
      child.stdin.on('error', () => {});
      child.stderr.on('data', () => {});
      child.on('error', () => {
        session.error = 'Windows 隐私黑屏启动失败';
        finish(session);
      });
      child.on('close', code => {
        if (code !== 0 && !session.stopping) session.error = 'Windows 未能启用隐私黑屏';
        finish(session);
      });
      let stdout = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', async data => {
        if (session.checking || session.stopping || current !== session) return;
        stdout += data;
        if (!stdout.includes('ready\r\n') && !stdout.includes('ready\n')) return;
        session.checking = true;
        try {
          const after = await countLitSamples();
          if (session.stopping || current !== session) return;
          // 判定「黑幕有没有挡住手机画面」要看「开启后是否仍然亮」。
          // 原来要求 before >= 12 才做判断，桌面本来就暗时等于跳过验证，
          // 黑幕可能真的挡住了却放行。改成：开启后仍明显亮 → 黑幕没生效；开启后明显暗 → 正常。
          const screenStillLit = after >= 12;
          if (screenStillLit) {
            // 盖幕前就暗、盖幕后还亮，说明黑幕没盖住（或盖在了别的显示器上）
            return stop(session, '黑幕未生效，已恢复显示');
          }
          if (before < 12 && after > before + 2) {
            // 原本就暗，开启后反而更亮：可疑，保守起见也恢复
            return stop(session, '无法确认黑幕效果，已恢复显示');
          }
          clearTimeout(session.startup);
          session.ready = true;
          renew(ws);
          reply(ws, 'on');
        } catch (_) {
          stop(session, '黑幕开启后无法获取画面，已恢复显示');
        }
      });
    } catch (_) {
      stop(session, '无法验证桌面画面，隐私黑屏未开启');
    }
  }

  function renew(ws) {
    if (current?.ws === ws && current.ready && !current.stopping && current.child.stdin.writable) {
      current.child.stdin.write('renew\n');
    }
  }

  function disable(ws) {
    if (current?.ws === ws) stop(current);
    else reply(ws, 'off');
  }

  function release(ws) {
    if (current?.ws === ws) stop(current);
  }

  return { supported, enable, disable, renew, release };
}

module.exports = { createPrivacyController };
