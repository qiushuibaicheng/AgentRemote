'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createInputController } = require('../agent/input');

function fixture({ releaseFirstMove, onPressKey } = {}) {
  const events = [];
  const results = new Map();
  const ws = { readyState: 1 };
  const nut = {
    Button: { LEFT: 0, RIGHT: 2 },
    Key: { Escape: 0, A: 1, LeftControl: 2 },
    Point: class Point { constructor(x, y) { Object.assign(this, { x, y }); } },
    mouse: {
      config: {},
      setPosition: async ({ x, y }) => {
        events.push(['move', x, y]);
        if (releaseFirstMove && events.length === 1) await releaseFirstMove;
      },
      click: button => events.push(['click', button]),
      pressButton: button => events.push(['down', button]),
      releaseButton: button => events.push(['up', button]),
      scrollDown: delta => events.push(['scroll-down', delta])
    },
    keyboard: {
      config: {},
      pressKey: key => { events.push(['key-down', key]); onPressKey?.(key); },
      releaseKey: key => events.push(['key-up', key])
    },
    providerRegistry: { getKeyboard: () => ({ setKeyboardDelay() {} }) }
  };
  const controller = createInputController(nut, { left: 0, top: 0, w: 1920, h: 1080, scale: 1.25 },
    (_, message) => results.get(message.seq)?.(message.error));
  let seq = 0;
  function submit(action, fields = {}) {
    const id = ++seq;
    const ack = new Promise(resolve => results.set(id, resolve));
    controller.submit(ws, { action, seq: id, ...fields });
    return ack;
  }
  return { events, submit, cancel: () => controller.cancel(ws) };
}

test('Windows scale, edge clamping and wheel units are applied at injection', async () => {
  const { events, submit } = fixture();
  assert.equal(await submit('click', { x: 400, y: 250, button: 'right' }), '');
  assert.equal(await submit('move', { x: 3000, y: -10 }), '');
  assert.equal(await submit('scroll', { stepsY: 2 }), '');
  assert.deepEqual(events, [
    ['move', 320, 200], ['click', 2], ['move', 1535, 0],
    ['scroll-down', process.platform === 'win32' ? 240 : 2]
  ]);
});

test('coalesces pending moves while preserving drag press and release order', async () => {
  let unblock;
  const barrier = new Promise(resolve => { unblock = resolve; });
  const { events, submit } = fixture({ releaseFirstMove: barrier });
  const acks = [
    submit('move', { x: 20, y: 20 }), submit('mousedown', { x: 25, y: 25 }),
    submit('move', { x: 30, y: 30 }), submit('move', { x: 35, y: 35 }), submit('mouseup')
  ];
  unblock();
  assert.deepEqual(await Promise.all(acks), ['', '', '', '', '']);
  assert.deepEqual(events, [['move', 16, 16], ['move', 20, 20], ['down', 0], ['move', 28, 28], ['up', 0]]);
});

test('cancellation drops queued clicks and releases a drag exactly once', async () => {
  const { events, submit, cancel } = fixture();
  const press = submit('mousedown', { x: 25, y: 25 });
  const obsolete = submit('click', { x: 500, y: 500 });
  cancel();
  cancel();
  await press;
  assert.equal(await obsolete, '输入已取消');
  assert.equal(await submit('move', { x: 30, y: 30 }), '');
  assert.deepEqual(events, [['move', 20, 20], ['down', 0], ['up', 0], ['move', 24, 24]]);
});

test('key code zero works and a failed chord releases each pressed key', async () => {
  const { events, submit } = fixture({ onPressKey: key => { if (key === 1) throw new Error('test failure'); } });
  assert.equal(await submit('keys', { keys: ['Escape'] }), '');
  assert.match(await submit('keys', { keys: ['Control', 'A'] }), /test failure/);
  assert.deepEqual(events, [
    ['key-down', 0], ['key-up', 0], ['key-down', 2], ['key-down', 1], ['key-up', 1], ['key-up', 2]
  ]);
});
