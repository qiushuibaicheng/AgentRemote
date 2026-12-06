'use strict';

function createScreen({ send, config, token, reconnect }) {
  const $ = selector => document.querySelector(selector);
  const pad = $('#pad');
  const preview = $('#previewArea');
  const canvas = $('#screenCanvas');
  const context = canvas.getContext('2d', { alpha: false, desynchronized: true });
  const audio = typeof createScreenAudio === 'function'
    ? createScreenAudio({ button: $('#screenAudio'), status: $('#screenAudioStatus'), token }) : null;
  const video = $('#screenVideo');
  const profilePicker = $('#videoProfile');
  const image = $('#screenImage');
  const cursorEl = $('#cursor');
  const draft = $('#remoteText');
  const dragButton = $('[data-mouse=drag]');
  const privacyButton = $('#screenPrivacy');
  const privacyStatus = $('#privacyStatus');
  const modes = [...document.querySelectorAll('#modeSeg button')];
  const controls = [...document.querySelectorAll('#pointerButtons button,#keysWrap button')];
  const modifiers = new Set();
  let mode = localStorage.getItem('rpc-mode') === 'tap' ? 'tap' : 'pad';
  let visible = false;
  let nativeVisible = true;
  const savedProfile = localStorage.getItem('rpc-video-profile');
  let videoProfile = ['fast', 'detail'].includes(savedProfile) ? savedProfile : 'smooth';
  let effectiveProfile = videoProfile;
  let lowFrameSamples = 0;
  let streamHeight = 0;
  let attempts = [];
  let videoSocket;
  const viewerId = Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, '0')).join('');
  let videoRevision = 0;
  let frameCount = 0;
  let fps = 0;
  // 服务端实测采集帧率（来自 video-stats 消息）
  let serverFps = 0;
  let serverTarget = 0;
  let mediaRenewalAt = 0;
  let statsAt = performance.now();
  let lastRender = 0;
  profilePicker.value = videoProfile;
  let connected = false;
  let live = false;
  let ready = false;
  let privacyState = 'off';
  let privacyError = '';
  let privacyRenewalAt = 0;
  let dragging = false;
  let gesture;
  let cursor;
  let cursorAt = -Infinity;
  let controlMessageAt = -Infinity;
  let predictedAt = -Infinity;
  let moveFrame = 0;
  let moveDirty = false;
  let seq = 0;
  let moveSeq = 0;
  let textInFlight;
  let feedbackSeq = 0;
  let photo;
  let photoUrl;
  let rtc;
  let rtcId = 0;
  let frameAt = -Infinity;
  let source = '';
  let statsTimer;
  let feedbackTimer;

  function feedback(text, error = false) {
    const el = $('#screenFeedback');
    clearTimeout(feedbackTimer);
    el.textContent = text;
    el.dataset.error = String(error);
    if (text && !error) feedbackTimer = setTimeout(() => { el.textContent = ''; }, 3500);
  }

  function render() {
    const now = performance.now();
    const hasFrame = now - frameAt < 2500;
    const hasCursor = now - cursorAt < 2000;
    const nextReady = live && hasFrame && hasCursor;
    if (ready && !nextReady) cancelGesture(true);
    ready = nextReady;
    controls.forEach(button => { button.disabled = !ready; });
    $('#sendText').disabled = !ready || !!textInFlight || draft.value.length === 0;
    const input = $('#inputState');
    input.textContent = ready ? '输入可用' : connected && hasFrame ? '等待 Windows 输入' : '输入暂停';
    input.dataset.status = ready ? 'ok' : 'warn';
    pad.setAttribute('aria-disabled', String(!ready));
    let hint = '正在获取电脑画面';
    if (!connected) hint = '正在重连电脑';
    else if (source) hint = '画面中断，正在恢复';
    else if (photo?.failures >= 2) hint = '画面暂不可用，正在重试';
    $('#screenHint').textContent = hint;
    $('#screenPlaceholder').classList.toggle('hidden', hasFrame);
    const label = { direct: 'WebRTC 直连', socket: '公网连续视频', rtc: 'WebRTC 视频', photo: 'HTTP 兼容画面' }[source];
    // 同时显示「服务端采集 fps」和「手机端实际渲染 fps」：
    // 两者差距大说明是网络/解码瓶颈，接近说明卡在捕获端。
    const serverPart = serverFps ? '采集 ' + serverFps + 'fps' : '';
    const targetPart = serverTarget && serverTarget !== serverFps ? '(目标 ' + serverTarget + ')' : '';
    $('#screenStats').textContent = hasFrame
      ? [label, streamHeight ? streamHeight + 'p' : '', fps ? '显示 ' + fps + 'fps' : '',
         serverPart + targetPart].filter(Boolean).join(' · ')
      : hint;
    audio?.update(config()?.systemAudio === true, live);
    renderPrivacy();
    paintCursor();
  }

  function renderPrivacy() {
    const enabled = config()?.screenPrivacy === true;
    privacyButton.classList.toggle('hidden', !enabled);
    privacyButton.disabled = !live || privacyState === 'closing' || (!ready && privacyState === 'off');
    privacyButton.setAttribute('aria-pressed', String(privacyState === 'on'));
    privacyButton.textContent = {
      off: '隐私黑屏', pending: '取消黑屏', on: '恢复亮屏', closing: '正在恢复'
    }[privacyState];
    const message = privacyError || {
      pending: '正在确认手机画面可以继续显示…',
      on: '电脑正在黑屏。手机可继续操作，在电脑上按 Ctrl+Alt+Shift+B 可恢复。',
      closing: '正在恢复电脑显示…'
    }[privacyState] || '';
    privacyStatus.textContent = message;
    privacyStatus.classList.toggle('hidden', !enabled || !message);
  }

  privacyButton.onclick = () => {
    const active = privacyState === 'off';
    if (!send({ kind: 'screen-privacy', active })) return;
    privacyError = '';
    privacyState = active ? 'pending' : 'closing';
    renderPrivacy();
  };

  function paintCursor() {
    cursorEl.classList.toggle('hidden', !ready || !cursor?.visible);
    if (!cursor) return;
    cursorEl.style.left = (cursor.x / cursor.w * 100) + '%';
    cursorEl.style.top = (cursor.y / cursor.h * 100) + '%';
    scheduleLoupe();
  }

  /* ================= 放大镜 =================
   * 手机屏幕小，把鼠标挪到网页上的小按钮很难。
   * 做法：向服务端要鼠标周围的原图（不是把低清画面拉大），
   * 裁成小窗显示在画面右下角，并用十字标出真正的目标点。 */
  const loupeOn = () => localStorage.getItem('rpc-loupe') === '1';
  let loupeTimer = 0;
  let loupeBusy = false;
  let loupePending = false;

  function scheduleLoupe() {
    if (!loupeOn() || !cursor || !live) { hideLoupe(); return; }
    // 节流：放大镜只需要 ~6fps，太频繁会把电脑端截图打满
    if (loupeBusy) { loupePending = true; return; }
    if (loupeTimer) return;
    loupeTimer = setTimeout(() => {
      loupeTimer = 0;
      fetchLoupe();
    }, 120);
  }

  async function fetchLoupe() {
    if (!cursor || !live || !loupeOn()) return;
    loupeBusy = true;
    const size = 300;
    const cx = Math.round(cursor.x);
    const cy = Math.round(cursor.y);
    try {
      const res = await fetch('/api/zoom?x=' + cx + '&y=' + cy + '&size=' + size +
        '&token=' + encodeURIComponent(token()), { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const rect = (res.headers.get('X-Zoom-Rect') || '').split(',').map(Number);
      const blob = await res.blob();
      const bitmap = await createImageBitmap(blob);
      const [rx, ry, rw, rh, sw, sh] = rect;
      const cv = $('#loupeCanvas');
      if (cv && rect.length === 6) {
        const ctx = cv.getContext('2d');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.clearRect(0, 0, cv.width, cv.height);
        // 从整屏截图里裁出以鼠标为中心的小块，铺满放大镜
        ctx.drawImage(bitmap, rx, ry, rw, rh, 0, 0, cv.width, cv.height);
        // 标出鼠标在放大镜里的相对位置（裁剪框可能被屏幕边缘夹过）
        const relX = ((cx - rx) / rw) * 100;
        const relY = ((cy - ry) / rh) * 100;
        const cross = $('#loupe .loupe-cross');
        if (cross) {
          cross.style.left = relX + '%';
          cross.style.top = relY + '%';
          cross.style.margin = '0';
          cross.style.transform = 'translate(-50%,-50%)';
        }
        const label = $('#loupeLabel');
        if (label) label.textContent = Math.round(sw) + '×' + Math.round(sh) + ' · ' + (Math.round(sw / rw * 10) / 10) + '×';
        $('#loupe').classList.remove('hidden');
      }
      bitmap.close?.();
    } catch (_) {
      // 放大镜失败不影响主画面
    } finally {
      loupeBusy = false;
      if (loupePending) { loupePending = false; scheduleLoupe(); }
    }
  }

  function hideLoupe() {
    const el = $('#loupe');
    if (el) el.classList.add('hidden');
  }

  function setLoupe(on) {
    localStorage.setItem('rpc-loupe', on ? '1' : '0');
    const btn = $('#zoomToggle');
    if (btn) btn.setAttribute('aria-pressed', String(on));
    if (!on) hideLoupe();
    else scheduleLoupe();
    const hint = $('#zoomHint');
    if (hint) hint.textContent = on
      ? '放大镜已开启：右下角显示鼠标周围的高清细节，红圈就是鼠标真正的位置。'
      : '放大镜：开启后画面角落会显示鼠标周围的高清细节，方便点准小按钮。';
  }

  const zoomBtn = $('#zoomToggle');
  if (zoomBtn) {
    zoomBtn.setAttribute('aria-pressed', String(loupeOn()));
    if (loupeOn()) zoomBtn.setAttribute('aria-pressed', 'true');
    zoomBtn.onclick = () => setLoupe(!loupeOn());
  }
  // 初始提示文案跟随已保存的偏好
  const hint0 = $('#zoomHint');
  if (hint0 && loupeOn()) hint0.textContent = '放大镜已开启：右下角显示鼠标周围的高清细节，红圈就是鼠标真正的位置。';

  function position(x, y) {
    cursor.x = Math.max(0, Math.min(cursor.w - 1, x));
    cursor.y = Math.max(0, Math.min(cursor.h - 1, y));
    cursor.visible = true;
    predictedAt = performance.now();
    paintCursor();
  }

  function sendInput(action, fields = {}, describe = '') {
    if (!ready) return 0;
    const id = ++seq;
    if (!send({ kind: 'input', action, seq: id, ...fields })) return 0;
    if (describe) {
      feedbackSeq = id;
      feedback(describe);
    }
    return id;
  }

  function sendPosition(action, fields, description) {
    if (!cursor) return 0;
    const id = sendInput(action, { x: Math.round(cursor.x), y: Math.round(cursor.y), ...fields }, description);
    if (id) {
      moveSeq = id;
      predictedAt = performance.now();
    }
    return id;
  }

  function flushMove(force = false) {
    cancelAnimationFrame(moveFrame);
    moveFrame = 0;
    if (!moveDirty || (!force && moveSeq)) return;
    moveDirty = false;
    sendPosition('move');
  }

  function queueMove() {
    moveDirty = true;
    if (!moveFrame && !moveSeq) moveFrame = requestAnimationFrame(() => flushMove());
  }

  function setDrag(active) {
    dragging = active;
    dragButton.textContent = active ? '放下' : '拖拽';
    dragButton.setAttribute('aria-pressed', String(active));
    pad.dataset.drag = String(active);
    for (const button of document.querySelectorAll('#pointerButtons [data-mouse]:not([data-mouse=drag])')) {
      button.setAttribute('aria-disabled', String(active));
    }
  }

  function clearModifiers() {
    modifiers.clear();
    document.querySelectorAll('[data-modifier]').forEach(button => button.setAttribute('aria-pressed', 'false'));
  }

  function cancelGesture(release) {
    gesture = null;
    pad.classList.remove('active');
    cancelAnimationFrame(moveFrame);
    moveFrame = 0;
    moveDirty = false;
    moveSeq = 0;
    clearModifiers();
    if (release && dragging) {
      setDrag(false);
      send({ kind: 'input', action: 'release-all' });
    }
  }

  function applyMode() {
    modes.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.mode === mode)));
    pad.classList.toggle('hidden', mode !== 'pad');
    preview.classList.toggle('interactive', mode === 'tap');
    $('#pointerHint').classList.toggle('hidden', mode !== 'tap');
  }
  applyMode();
  modes.forEach(button => button.onclick = () => {
    if (button.dataset.mode === mode) return;
    cancelGesture(true);
    mode = button.dataset.mode;
    localStorage.setItem('rpc-mode', mode);
    applyMode();
    feedback('');
  });

  function toScreen(e) {
    const r = preview.getBoundingClientRect();
    return [(e.clientX - r.left) * cursor.w / r.width, (e.clientY - r.top) * cursor.h / r.height];
  }

  function scroll(g, dx, dy) {
    if (!g.scrollAxis && Math.max(Math.abs(g.wheelX - dx), Math.abs(g.wheelY - dy)) >= 9) {
      g.scrollAxis = Math.abs(g.wheelY - dy) >= Math.abs(g.wheelX - dx) ? 'y' : 'x';
      g.moved = true;
    }
    g.wheelX -= dx;
    g.wheelY -= dy;
    const stepsX = g.scrollAxis === 'x' ? Math.trunc(g.wheelX / 20) : 0;
    const stepsY = g.scrollAxis === 'y' ? Math.trunc(g.wheelY / 20) : 0;
    if (stepsX || stepsY) {
      g.wheelX -= stepsX * 20;
      g.wheelY -= stepsY * 20;
      flushMove(true);
      sendInput('scroll', { stepsX, stepsY });
    }
  }

  function bindSurface(surface, surfaceMode) {
    surface.addEventListener('contextmenu', event => { if (mode === surfaceMode) event.preventDefault(); });
    surface.addEventListener('pointerdown', event => {
      if (!ready || mode !== surfaceMode || (event.pointerType === 'mouse' && event.button !== 0)) return;
      const p = { x: event.clientX, y: event.clientY };
      surface.setPointerCapture(event.pointerId);
      if (!gesture) {
        gesture = {
          surface, points: new Map(), first: p, started: performance.now(), moved: false,
          multiple: false, invalid: false, wheelX: 0, wheelY: 0, scrollAxis: ''
        };
        pad.classList.toggle('active', surfaceMode === 'pad');
      }
      if (gesture.surface !== surface) return;
      gesture.points.set(event.pointerId, { ...p, start: p });
      if (gesture.points.size === 2) {
        if (gesture.multiple) gesture.invalid = true;
        gesture.multiple = true;
        if (dragging) {
          setDrag(false);
          send({ kind: 'input', action: 'release-all' });
          gesture.invalid = true;
        }
      }
      if (gesture.points.size > 2) gesture.invalid = true;
    });

    surface.addEventListener('pointermove', event => {
      const g = gesture;
      const previous = g?.surface === surface && g.points.get(event.pointerId);
      if (!previous || !ready || g.invalid) return;
      const dx = event.clientX - previous.x;
      const dy = event.clientY - previous.y;
      g.points.set(event.pointerId, { x: event.clientX, y: event.clientY, start: previous.start });
      if (g.multiple) {
        if (Math.hypot(event.clientX - previous.start.x, event.clientY - previous.start.y) >= 9) g.moved = true;
        if (g.points.size === 2) scroll(g, dx / 2, dy / 2);
        return;
      }
      const distance = Math.hypot(event.clientX - g.first.x, event.clientY - g.first.y);
      if (!g.moved && distance < 5) return;
      if (surfaceMode === 'pad') {
        const gain = cursor.w / Math.max(1, pad.clientWidth) * .62;
        const origin = g.moved ? previous : g.first;
        position(cursor.x + (event.clientX - origin.x) * gain, cursor.y + (event.clientY - origin.y) * gain);
        queueMove();
      } else if (dragging) {
        position(...toScreen(event));
        queueMove();
      }
      g.moved = true;
    });

    surface.addEventListener('pointerup', event => {
      const g = gesture;
      if (g?.surface !== surface || !g.points.delete(event.pointerId)) return;
      if (g.points.size) return;
      cancelPointer();
      if (!ready || dragging || g.invalid || g.moved) return;
      // 轻点判定：位移要小，且按住时间不能太长（长按应视为「按住不放」，不该触发点击）。
      // 原来只排除 >430ms，但长按期间光标已经被 pointermove 移动过，行为不一致；
      // 这里改成「长按直接不发 click」，由用户改用左键按钮。
      const heldMs = performance.now() - g.started;
      if (heldMs > 430) return;
      if (!g.multiple && Math.hypot(event.clientX - g.first.x, event.clientY - g.first.y) >= 5) return;
      if (surfaceMode === 'tap') position(...toScreen({ clientX: g.first.x, clientY: g.first.y }));
      sendPosition('click', { button: g.multiple ? 'right' : 'left' }, g.multiple ? '右键' : '左键');
    });

    for (const type of ['pointercancel', 'lostpointercapture']) {
      surface.addEventListener(type, event => {
        if (gesture?.surface === surface && gesture.points.has(event.pointerId)) cancelGesture(true);
      });
    }
  }

  function cancelPointer() {
    gesture = null;
    pad.classList.remove('active');
  }

  bindSurface(pad, 'pad');
  bindSurface(preview, 'tap');
  $('#pointerButtons').onclick = event => {
    const action = event.target.closest('[data-mouse]')?.dataset.mouse;
    if (!action || !ready) return;
    flushMove(true);
    if (action === 'drag') {
      const id = dragging
        ? sendInput('mouseup', { button: 'left' }, '放下')
        : sendPosition('mousedown', { button: 'left' }, '拖动手指移动，完成后点「放下」');
      if (id) setDrag(!dragging);
    } else if (!dragging) {
      sendPosition(action === 'double' ? 'dblclick' : 'click',
        { button: action === 'right' ? 'right' : 'left' },
        { left: '左键', right: '右键', double: '双击' }[action]);
    }
  };

  $('#keyboardToggle').onclick = () => {
    const expanded = $('#keysWrap').classList.toggle('hidden') === false;
    $('#keyboardToggle').setAttribute('aria-expanded', String(expanded));
    if (expanded) $('#keysWrap').scrollIntoView({ block: 'nearest' });
    else clearModifiers();
  };
  $('#keysWrap').onclick = event => {
    const button = event.target.closest('[data-key],[data-keys]');
    if (!button || !ready) return;
    if (button.hasAttribute('data-modifier')) {
      const key = button.dataset.key;
      if (!modifiers.delete(key)) modifiers.add(key);
      button.setAttribute('aria-pressed', String(modifiers.has(key)));
      return;
    }
    flushMove(true);
    const names = button.dataset.keys?.split(',') || [...modifiers, button.dataset.key];
    if (sendInput('keys', { keys: names })) clearModifiers();
  };
  $('#typeForm').onsubmit = event => {
    event.preventDefault();
    if (!draft.value || textInFlight) return;
    flushMove(true);
    const id = sendInput('text', { text: draft.value }, '正在发送文字…');
    if (id) textInFlight = { id, value: draft.value };
    render();
  };
  draft.oninput = render;

  function showFrame(kind, width, height) {
    const changed = source !== kind;
    source = kind;
    streamHeight = height;
    frameAt = performance.now();
    if (changed) {
      frameCount = 0;
      fps = 0;
      statsAt = frameAt;
      lowFrameSamples = 0;
      canvas.classList.toggle('hidden', kind !== 'rtc' && kind !== 'socket');
      image.classList.toggle('hidden', kind !== 'photo');
      video.classList.toggle('hidden', kind !== 'direct');
    }
    frameCount++;
    if (frameAt - statsAt >= 1000) {
      fps = Math.round(frameCount * 1000 / (frameAt - statsAt));
      frameCount = 0;
      statsAt = frameAt;
      if (kind === 'socket' && effectiveProfile === 'smooth') {
        const session = videoSocket;
        lowFrameSamples = fps < 43 ? lowFrameSamples + 1 : 0;
        if (lowFrameSamples >= 4 && session) {
          effectiveProfile = 'fast';
          queueMicrotask(() => { if (videoSocket === session) restartVideo(); });
        }
      }
    }
    if (changed || frameAt - lastRender >= 240) {
      if (width && height) $('#videoWrap').style.aspectRatio = width + '/' + height;
      lastRender = frameAt;
      render();
    }
  }

  function stopPhoto() {
    if (!photo) return;
    photo.controller?.abort();
    clearTimeout(photo.timer);
    photo = null;
  }

  function startPhoto() {
    if (!live || photo) return;
    const session = { controller: null, timer: 0, failures: 0 };
    photo = session;
    async function poll() {
      const started = performance.now();
      let delay = 110;
      const controller = new AbortController();
      session.controller = controller;
      const timeout = setTimeout(() => controller.abort(), 2300);
      let url;
      try {
        const response = await fetch('/api/screen-frame', {
          headers: { Authorization: 'Bearer ' + token() },
          cache: 'no-store', signal: controller.signal
        });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const blob = await response.blob();
        if (photo !== session) return;
        url = URL.createObjectURL(blob);
        const frame = new Image();
        frame.src = url;
        await frame.decode();
        if (photo !== session) return;
        image.src = url;
        if (photoUrl) URL.revokeObjectURL(photoUrl);
        photoUrl = url;
        url = null;
        session.failures = 0;
        showFrame('photo', frame.naturalWidth, frame.naturalHeight);
      } catch (_) {
        session.failures++;
        delay = 650;
      } finally {
        clearTimeout(timeout);
        if (url) URL.revokeObjectURL(url);
        if (photo === session) {
          render();
          session.timer = setTimeout(poll, Math.max(20, delay - (performance.now() - started)));
        }
      }
    }
    void poll();
  }

  function finishDecoder(session) {
    clearTimeout(session.timer);
    if (session.decoder && session.decoder.state !== 'closed') session.decoder.close();
  }

  function stopRtc() {
    if (!rtc) return;
    const session = rtc;
    rtc = null;
    video.onloadeddata = video.ontimeupdate = null;
    if (session.frameCallback != null) video.cancelVideoFrameCallback?.(session.frameCallback);
    video.pause();
    video.srcObject = null;
    session.pc.close();
    finishDecoder(session);
    send({ kind: 'rtc-stop', id: session.id });
  }

  function stopSocket() {
    if (!videoSocket) return;
    const session = videoSocket;
    videoSocket = null;
    finishDecoder(session);
    session.ws.close();
  }

  function currentTransport(session) {
    return rtc === session || videoSocket === session;
  }

  function fallback(session) {
    if (!currentTransport(session)) return;
    if (rtc === session) stopRtc();
    else stopSocket();
    startPhoto();
    nextTransport();
  }

  function decode(session, data) {
    if (!currentTransport(session) || data.length < 8) return;
    const header = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const id = header.getUint32(0);
    const index = header.getUint16(4);
    const total = header.getUint16(6);
    if (index >= total || total > 64 || id <= session.lastId) return;
    if (index === 0) session.pending = { id, total, chunks: [], bytes: 0 };
    const frame = session.pending;
    if (frame?.id !== id || frame.total !== total || index !== frame.chunks.length) return;
    frame.chunks.push(data.subarray(8));
    frame.bytes += data.length - 8;
    if (frame.chunks.length !== total) return;

    const bytes = new Uint8Array(frame.bytes);
    let at = 0;
    for (const chunk of frame.chunks) {
      bytes.set(chunk, at);
      at += chunk.length;
    }
    session.pending = null;
    if (id !== session.lastId + 1) session.needKey = true;
    session.lastId = id;

    let key = false;
    let codec;
    for (let i = 0; i + 3 < bytes.length; i++) {
      if (bytes[i] || bytes[i + 1] || bytes[i + 2] !== 1) continue;
      const type = bytes[i + 3] & 31;
      if (type === 5) key = true;
      if (type === 7 && i + 6 < bytes.length) {
        codec = 'avc1.' + Array.from(bytes.subarray(i + 4, i + 7), value => value.toString(16).padStart(2, '0')).join('');
      }
    }
    if (session.needKey && !key) return;
    try {
      if (!session.decoder) {
        if (!codec || !key) return;
        session.decoder = new VideoDecoder({
          output(frame) {
            try {
              if (!currentTransport(session)) return;
              if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
                canvas.width = frame.displayWidth;
                canvas.height = frame.displayHeight;
              }
              context.drawImage(frame, 0, 0);
              clearTimeout(session.timer);
              stopPhoto();
              showFrame(session.kind, canvas.width, canvas.height);
            } finally { frame.close(); }
          },
          error() { fallback(session); }
        });
        session.decoder.configure({ codec, optimizeForLatency: true });
      }
      if (session.decoder.decodeQueueSize > 4) { session.needKey = true; return; }
      session.decoder.decode(new EncodedVideoChunk({
        type: key ? 'key' : 'delta', timestamp: id * 1000, data: bytes
      }));
      session.needKey = false;
    } catch (_) { fallback(session); }
  }

  function attachTrack(session, event) {
    if (rtc !== session || event.track.kind !== 'video') return;
    if ('jitterBufferTarget' in event.receiver) event.receiver.jitterBufferTarget = 0;
    video.classList.remove('hidden');
    video.srcObject = event.streams[0] || new MediaStream([event.track]);
    const frame = (_, metadata) => {
      if (rtc !== session) return;
      clearTimeout(session.timer);
      stopPhoto();
      showFrame('direct', video.videoWidth, video.videoHeight);
      if (metadata && video.requestVideoFrameCallback) {
        session.frameCallback = video.requestVideoFrameCallback(frame);
      }
    };
    if (video.requestVideoFrameCallback) session.frameCallback = video.requestVideoFrameCallback(frame);
    else video.onloadeddata = video.ontimeupdate = frame;
    video.play().catch(() => fallback(session));
  }

  function startRtc() {
    const cfg = config() || {};
    const direct = cfg.videoTracks === true;
    if (typeof RTCPeerConnection !== 'function' || (!direct && typeof VideoDecoder !== 'function')) return false;
    const host = cfg.frpHost;
    try {
      const pc = new RTCPeerConnection({
        iceServers: host ? [{ urls: 'stun:' + host + ':' + (cfg.stunPort || 18790) }] : []
      });
      const session = { pc, kind: direct ? 'direct' : 'rtc', id: ++rtcId, lastId: 0, needKey: true };
      rtc = session;
      session.timer = setTimeout(() => fallback(session), 5400);
      pc.onconnectionstatechange = () => {
        if (['failed', 'closed'].includes(pc.connectionState)) fallback(session);
      };
      if (direct) pc.ontrack = event => attachTrack(session, event);
      else pc.ondatachannel = event => {
        const dc = event.channel;
        dc.binaryType = 'arraybuffer';
        dc.onmessage = message => decode(session, new Uint8Array(message.data));
        dc.onclose = () => fallback(session);
      };
      if (send({ kind: 'rtc-offer-request', id: session.id, track: direct, profile: effectiveProfile })) return true;
    } catch (_) {}
    stopRtc();
    return false;
  }

  function startSocket() {
    if (!config()?.videoSocket || typeof VideoDecoder !== 'function') return false;
    try {
      const url = new URL('/ws-video', location.href);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      url.searchParams.set('token', token());
      url.searchParams.set('profile', effectiveProfile);
      url.searchParams.set('viewer', viewerId);
      url.searchParams.set('rev', String(++videoRevision));
      const ws = new WebSocket(url);
      const session = { ws, kind: 'socket', lastId: 0, needKey: true };
      videoSocket = session;
      ws.binaryType = 'arraybuffer';
      ws.onmessage = event => decode(session, new Uint8Array(event.data));
      ws.onerror = ws.onclose = () => fallback(session);
      session.timer = setTimeout(() => fallback(session), 6000);
      return true;
    } catch (_) { stopSocket(); return false; }
  }

  function nextTransport() {
    while (live && attempts.length) {
      if (attempts.shift()()) return;
    }
  }

  function startVideo() {
    const host = location.hostname;
    // 只按「地址是不是内网」判断，不看协议：公网 HTTP 部署时 WebRTC 通常打不通，
    // 原来 `protocol === 'http:'` 一律当内网会导致每次都先尝试 WebRTC 再超时回退。
    const privateHost = host === 'localhost' ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      host.endsWith('.local') ||
      host === '::1' || host === '[::1]';
    const lan = config()?.frpHost === host || privateHost;
    attempts = lan ? [startRtc, startSocket] : [startSocket, startRtc];
    startPhoto();
    nextTransport();
  }

  async function acceptOffer(session, sdp) {
    const pc = session.pc;
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      function answer() {
        if (rtc !== session || pc.iceGatheringState !== 'complete') return;
        pc.onicegatheringstatechange = null;
        send({ kind: 'rtc-answer', id: session.id, sdp: pc.localDescription.sdp });
      }
      pc.onicegatheringstatechange = answer;
      answer();
    } catch (_) { fallback(session); }
  }

  function tick() {
    if (performance.now() - controlMessageAt > 3500) {
      reconnect();
      return;
    }
    if (performance.now() - frameAt >= 2200) {
      if (rtc?.kind === source && (rtc.decoder || video.srcObject)) fallback(rtc);
      else if (source === 'socket' && videoSocket?.decoder) fallback(videoSocket);
    }
    render();
    if (dragging && ready) send({ kind: 'input', action: 'drag-keepalive' });
    const now = performance.now();
    audio?.renew(now);
    if (now - mediaRenewalAt >= 1400) {
      mediaRenewalAt = now;
      if (rtc?.kind === 'direct') send({ kind: 'video-renew', id: rtc.id });
      if (videoSocket?.ws.readyState === WebSocket.OPEN) videoSocket.ws.send('renew');
    }
    if (ready && privacyState === 'on' && now - privacyRenewalAt >= 1000) {
      privacyRenewalAt = now;
      send({ kind: 'screen-privacy-renew' });
    }
  }

  function sync() {
    const next = visible && connected && nativeVisible && !document.hidden;
    if (next === live) { render(); return; }
    live = next;
    if (live) {
      effectiveProfile = videoProfile;
      controlMessageAt = performance.now();
      send({ kind: 'cursor-request', active: true });
      startVideo();
      statsTimer = setInterval(tick, 400);
    } else {
      cancelGesture(false);
      setDrag(false);
      send({ kind: 'input', action: 'release-all' });
      send({ kind: 'cursor-request', active: false });
      privacyState = 'off';
      privacyError = '';
      stopRtc();
      stopSocket();
      stopPhoto();
      clearInterval(statsTimer);
      cursorAt = frameAt = predictedAt = -Infinity;
      source = '';
      canvas.classList.add('hidden');
      video.classList.add('hidden');
      image.classList.add('hidden');
      image.removeAttribute('src');
      if (photoUrl) URL.revokeObjectURL(photoUrl);
      photoUrl = null;
      if (textInFlight) feedback('未收到发送确认，草稿已保留。请在电脑上确认后再发。', true);
      textInFlight = null;
    }
    render();
  }

  function restartVideo() {
    if (!live) return;
    cancelGesture(true);
    stopRtc();
    stopSocket();
    stopPhoto();
    frameAt = -Infinity;
    source = '';
    fps = 0;
    render();
    startVideo();
  }
  $('#screenRetry').onclick = () => {
    effectiveProfile = videoProfile;
    restartVideo();
  };
  profilePicker.onchange = () => {
    videoProfile = profilePicker.value;
    effectiveProfile = videoProfile;
    localStorage.setItem('rpc-video-profile', videoProfile);
    restartVideo();
  };
  window.addEventListener('rpc-native-state', event => { nativeVisible = event.detail !== 'background'; sync(); });
  document.addEventListener('visibilitychange', sync);
  window.addEventListener('pagehide', () => { visible = false; sync(); });
  window.addEventListener('pageshow', () => {
    visible = !$('#tab-screen').classList.contains('hidden');
    sync();
  });

  function message(msg) {
    if (!live) return;
    if (msg.kind === 'video-stats') {
      // 服务端每秒汇报一次实测采集帧率
      serverFps = Number(msg.fps) || 0;
      serverTarget = Number(msg.targetFps) || 0;
      render();
      return;
    }
    if (msg.kind === 'cursor') {
      controlMessageAt = performance.now();
      if (!(msg.w > 0 && msg.h > 0 && Number.isFinite(msg.x) && Number.isFinite(msg.y))) return;
      cursorAt = performance.now();
      if (!cursor || (!moveSeq && !moveDirty && cursorAt - predictedAt > 170)) {
        cursor = {
          x: Math.max(0, Math.min(msg.w - 1, msg.x)),
          y: Math.max(0, Math.min(msg.h - 1, msg.y)), w: msg.w, h: msg.h, visible: msg.visible !== false
        };
      }
      render();
    } else if (msg.kind === 'screen-privacy-state' && ['off', 'pending', 'on'].includes(msg.state)) {
      if (privacyState === 'closing' && msg.state !== 'off') return;
      privacyError = msg.error || '';
      privacyState = msg.state;
      renderPrivacy();
    } else if (msg.kind === 'input-status') {
      controlMessageAt = performance.now();
      cursorAt = -Infinity;
      feedback(msg.error, true);
      render();
    } else if (msg.kind === 'input-result') {
      if (msg.seq === moveSeq) {
        moveSeq = 0;
        if (moveDirty) queueMove();
      }
      if (textInFlight?.id === msg.seq) {
        if (!msg.error && draft.value === textInFlight.value) draft.value = '';
        textInFlight = null;
        render();
        if (!msg.error) feedback('文字已发送');
      }
      if (msg.error && msg.error !== '输入已取消') {
        if (msg.seq === feedbackSeq && dragging) cancelGesture(true);
        feedback(msg.error, true);
      }
    } else if (msg.kind === 'input-reset') {
      cancelGesture(false);
      setDrag(false);
      feedback(msg.reason, true);
    } else if (rtc && msg.id === rtc.id) {
      if (msg.kind === 'rtc-offer') void acceptOffer(rtc, msg.sdp);
      else if (msg.kind === 'rtc-error') fallback(rtc);
    }
  }

  return {
    open() { visible = true; sync(); },
    close() { visible = false; sync(); },
    connection(up) { connected = up; sync(); },
    message
  };
}
