'use strict';

const { execFile } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const BUTTONS = ['left', 'right', 'middle'];
const DRAG_TIMEOUT = 2000;
const MAX_QUEUE = 48;
const MAX_INPUT_AGE = 1500;
// The Windows libnut backend forwards the raw wheel delta.
const WHEEL_DELTA = process.platform === 'win32' ? 120 : 1;
const KEY_NAMES = ['Escape', 'Tab', 'Enter', 'Backspace', 'Space', 'Up', 'Down', 'Left', 'Right',
  'LeftControl', 'LeftAlt', 'LeftShift', 'LeftWin', 'RightControl', 'RightAlt', 'RightShift',
  'Delete', 'Home', 'End', 'PageUp', 'PageDown', 'F5', ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  ...Array.from({ length: 10 }, (_, i) => 'Num' + i)];
const ALIASES = new Map(Object.entries({
  Control: 'LeftControl', Alt: 'LeftAlt', Shift: 'LeftShift', Win: 'LeftWin', Meta: 'LeftWin', Cmd: 'LeftWin',
  ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
  ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [String(i), 'Num' + i]))
}));

let textCommand;
function typeOnWindows(text, stillActive) {
  textCommand ||= Buffer.from(
    readFileSync(path.join(__dirname, 'windows-text.ps1'), 'utf8').replace(/^\uFEFF/, ''), 'utf16le'
  ).toString('base64');
  return new Promise((resolve, reject) => {
    let cancelled = false;
    const child = execFile('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', textCommand],
      { timeout: 6000, windowsHide: true }, error => {
        if (cancelled) reject(new Error('文字发送已取消'));
        else if (error) reject(new Error('Windows 拒绝文字输入或输入超时'));
        else resolve();
      });
    child.stdin.on('error', () => {}); // Process failure is reported by execFile.
    child.stdout.once('data', () => {
      cancelled = !stillActive();
      child.stdin.end(cancelled ? '' : Buffer.from(text, 'utf8').toString('base64') + '\n');
    });
  });
}

function createInputController(nut, bounds, send) {
  nut.mouse.config.autoDelayMs = 0;
  nut.keyboard.config.autoDelayMs = 0;
  const keyboard = nut.providerRegistry.getKeyboard();
  keyboard.setKeyboardDelay(0);
  const keys = new Map(KEY_NAMES.map(name => [name, nut.Key[name]]).filter(([, key]) => key !== undefined));
  const queue = [];
  const generations = new WeakMap();
  let drag = null;
  let busy = false;

  function point(msg) {
    if (!Number.isFinite(msg.x) || !Number.isFinite(msg.y)) throw new Error('坐标无效');
    const x = Math.min(bounds.w - 1, Math.max(0, msg.x));
    const y = Math.min(bounds.h - 1, Math.max(0, msg.y));
    return new nut.Point(Math.round((bounds.left + x) / bounds.scale), Math.round((bounds.top + y) / bounds.scale));
  }

  function ack(ws, msg, error = '') {
    if (Number.isSafeInteger(msg.seq)) send(ws, { kind: 'input-result', seq: msg.seq, error });
  }

  async function releaseDrag(ws) {
    if (drag?.ws !== ws) return;
    const current = drag;
    clearTimeout(current.timer);
    try {
      await nut.mouse.releaseButton(current.button);
      drag = null;
    } catch (error) {
      current.timer = setTimeout(() => cancel(ws), 250);
      throw error;
    }
  }

  function renewDrag(ws) {
    if (drag?.ws !== ws) return;
    const current = drag;
    clearTimeout(current.timer);
    current.timer = setTimeout(() => {
      if (drag !== current) return;
      send(ws, { kind: 'input-reset', reason: '拖拽已超时，正在释放' });
      cancel(ws);
    }, DRAG_TIMEOUT);
  }

  async function sendKeys(names) {
    if (!Array.isArray(names) || !names.length || names.length > 5) throw new Error('按键无效');
    const chord = [...new Set(names.map(name => keys.get(ALIASES.get(name) || name)))];
    if (chord.includes(undefined)) throw new Error('不支持该按键');
    const held = [];
    let failure;
    try {
      for (const key of chord) {
        held.push(key);
        await nut.keyboard.pressKey(key);
      }
    } catch (error) {
      failure = error;
    } finally {
      for (const key of held.reverse()) {
        try { await nut.keyboard.releaseKey(key); }
        catch (error) { failure ||= error; }
      }
    }
    if (failure) throw failure;
  }

  async function apply(ws, msg) {
    const { action } = msg;
    if (action === 'release-all' || action === 'mouseup') return releaseDrag(ws);
    if (drag && drag.ws !== ws) throw new Error('另一端正在拖拽');
    const name = msg.button ?? 'left';
    if (!BUTTONS.includes(name)) throw new Error('鼠标按钮无效');
    const button = nut.Button[name.toUpperCase()];

    switch (action) {
      case 'move':
        await nut.mouse.setPosition(point(msg));
        break;
      case 'click':
      case 'dblclick':
        if (drag) throw new Error('请先放下拖拽');
        await nut.mouse.setPosition(point(msg));
        await nut.mouse[action === 'click' ? 'click' : 'doubleClick'](button);
        break;
      case 'mousedown':
        if (drag) throw new Error('正在拖拽');
        if (msg.x !== undefined || msg.y !== undefined) await nut.mouse.setPosition(point(msg));
        drag = { ws, button, timer: null };
        renewDrag(ws);
        try { await nut.mouse.pressButton(button); }
        catch (error) {
          await releaseDrag(ws);
          throw error;
        }
        break;
      case 'scroll': {
        // 新客户端累积整格后发送，旧客户端仍可发送像素距离。
        const steps = value => Math.sign(value || 0) * Math.min(12, Math.round(Math.abs(value || 0)));
        const dx = steps(msg.stepsX ?? msg.dx / 40);
        const dy = steps(msg.stepsY ?? msg.dy / 40);
        if (dy) await nut.mouse[dy > 0 ? 'scrollDown' : 'scrollUp'](Math.abs(dy) * WHEEL_DELTA);
        if (dx) await nut.mouse[dx > 0 ? 'scrollRight' : 'scrollLeft'](Math.abs(dx) * WHEEL_DELTA);
        break;
      }
      case 'keys':
        await sendKeys(msg.keys);
        break;
      case 'text':
        if (typeof msg.text !== 'string' || !msg.text.length || msg.text.length > 2000) throw new Error('文本长度须为 1–2000 字符');
        if (process.platform === 'win32') {
          const generation = generations.get(ws);
          await typeOnWindows(msg.text.replace(/\r\n?/g, '\n'),
            () => ws.readyState === 1 && generations.get(ws) === generation);
        } else await keyboard.type(msg.text);
        break;
      default:
        throw new Error('不支持该输入');
    }
  }

  async function drain() {
    if (busy) return;
    busy = true;
    while (queue.length) {
      const { ws, msg, created } = queue.shift();
      try {
        if (msg.action !== 'release-all' && (ws.readyState !== 1 || (msg.action !== 'mouseup' && Date.now() - created > MAX_INPUT_AGE))) {
          ack(ws, msg, '输入已过期');
          continue;
        }
        await apply(ws, msg);
        ack(ws, msg);
      } catch (error) {
        console.warn('屏幕输入失败:', error.message);
        ack(ws, msg, '电脑端输入失败，' + error.message);
      }
    }
    busy = false;
  }

  function cancel(ws) {
    generations.set(ws, (generations.get(ws) || 0) + 1);
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].ws === ws && queue[i].msg.action !== 'release-all') {
        const [{ msg }] = queue.splice(i, 1);
        ack(ws, msg, '输入已取消');
      }
    }
    if (!queue.some(item => item.ws === ws && item.msg.action === 'release-all')) {
      queue.unshift({ ws, msg: { action: 'release-all' } });
    }
    void drain();
  }

  function submit(ws, msg) {
    if (msg.action === 'release-all') return cancel(ws);
    if (msg.action === 'drag-keepalive') return renewDrag(ws);
    const previous = queue[queue.length - 1];
    if (msg.action === 'move' && previous?.ws === ws && previous.msg.action === 'move') {
      queue.pop();
      ack(ws, previous.msg);
    }
    if (queue.length >= MAX_QUEUE) {
      if (msg.action === 'mouseup') cancel(ws);
      return ack(ws, msg, '输入繁忙，请重试');
    }
    queue.push({ ws, msg, created: Date.now() });
    void drain();
  }

  return { submit, cancel };
}

module.exports = { createInputController };
