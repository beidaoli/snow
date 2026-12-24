(() => {
  'use strict';

  if (window.top !== window.self) return;

  if (window.__SNOW_EAVES_CLEANUP__) {
    window.__SNOW_EAVES_CLEANUP__();
  }

  const hostKey = `disabled_host:${location.hostname}`;

  const storage = {
    getAll(defaults, cb) {
      try {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
          chrome.storage.local.get(defaults, (res) => cb(res || defaults));
          return;
        }
      } catch (_) {}
      cb(defaults);
    },
    set(key, val) {
      try {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
          chrome.storage.local.set({ [key]: val });
        }
      } catch (_) {}
    },
  };

  function boot(prefs) {
    const initiallyDocked = Boolean(prefs[hostKey]);

    const BIN_SIZE = 3;
    const MAX_SNOW_HEIGHT = 23;
    const IDLE_FROST_MS = 45000;

    const SCARF_COLORS = ['#e07a5f', '#5e81ac', '#81b29a', '#e9c46a', '#d48c9e', '#6d9dc5'];
    const HAT_STYLES = ['none', 'beanie', 'bucket', 'tophat', 'earmuffs', 'twig'];
    const CHIME_NOTES = [987.77, 1046.5, 1174.66, 1318.51, 1567.98, 1760.0, 1975.53, 2093.0];

    const state = {
      active: !initiallyDocked,
      collapsed: true,
      dockHover: false,
      mode: prefs.snow_mode || 'normal',
      soundOn: Boolean(prefs.snow_sound),
      autoFrost: prefs.auto_frost !== false, // 默认开启智能冷场起雾（音视频播放时避让，暂停45秒后起雾）
      mediaPlaying: false,
      showDebugRoofs: false,
      dpr: Math.min(window.devicePixelRatio || 1, 2),
      vw: window.innerWidth,
      vh: window.innerHeight,
      flakes: [],
      bursts: [],
      fallingIcicles: [],
      roofMap: new Map(),
      roofList: [],
      mouse: { x: -999, y: -999, vx: 0, vy: 0, lastX: -999, lastY: -999 },
      rolling: null,
      suppressClickUntil: 0,
      frost: {
        opacity: 0,
        target: 0,
        manual: false,
        melting: false,
        drawing: false,
        pointerId: null,
        startX: 0,
        startY: 0,
        dragMoved: false,
        activePoints: [],
        needsRedraw: false,
        pendingOnReturn: false,
        lastActiveWallTime: Date.now(),
      },
      needsPositionSync: false,
      rafId: 0,
      scanTimer: 0,
    };

    // ==========================================
    // 0. 智能音视频活动检测（区分真实观看/听歌 vs 静音网页背景装饰动图）
    //    - 播放中：不起雾，且恢复播放时自动融化已有雾气
    //    - 暂停时：从暂停那一刻重新开始计 45 秒，超时后温柔结霜
    // ==========================================
    function isRealMediaElementPlaying(el) {
      if (!el || el.paused || el.ended || el.readyState < 2) return false;
      const tag = el.tagName;
      const hasAudibleSound = !el.muted && el.volume > 0.01;

      if (tag === 'AUDIO') {
        return hasAudibleSound;
      }

      if (tag === 'VIDEO') {
        if (hasAudibleSound) return true;
        // 若用户静音看视频（如静音看字幕）：排除常见的官网短循环无控背景装饰视频 (<video autoplay muted loop>)
        const rect = el.getBoundingClientRect();
        const isLargeVisible =
          rect.width >= 200 &&
          rect.height >= 115 &&
          rect.bottom > 0 &&
          rect.top < state.vh &&
          rect.right > 0 &&
          rect.left < state.vw;
        if (!isLargeVisible) return false;

        const isKnownPlayer = Boolean(
          el.controls ||
            (el.duration && el.duration > 45) ||
            !el.loop ||
            (el.closest &&
              el.closest(
                '.bpx-player-container, #bilibili-player, #movie_player, .html5-video-player, [class*="player"], [id*="player"]'
              ))
        );
        return isKnownPlayer;
      }
      return false;
    }

    function collectMediaElements(root, out) {
      if (!root || !root.querySelectorAll) return;
      const list = root.querySelectorAll('video, audio');
      for (let i = 0; i < list.length; i++) out.push(list[i]);

      // 轻量穿透一层开放式 Web Components 播放器（如部分自定义播放器封装）
      const hosts = root.querySelectorAll('*');
      const limit = Math.min(hosts.length, 600);
      for (let i = 0; i < limit; i++) {
        if (hosts[i].shadowRoot) {
          const sList = hosts[i].shadowRoot.querySelectorAll('video, audio');
          for (let j = 0; j < sList.length; j++) out.push(sList[j]);
        }
      }
    }

    function checkActiveMediaPlayback() {
      const mediaEls = [];
      collectMediaElements(document, mediaEls);
      for (let i = 0; i < mediaEls.length; i++) {
        if (isRealMediaElementPlaying(mediaEls[i])) {
          return true;
        }
      }

      // 兼容通过 MediaSession 注册了明确曲目信息且处于 playing 状态的网页音乐播放器
      try {
        if (
          navigator.mediaSession &&
          navigator.mediaSession.playbackState === 'playing' &&
          navigator.mediaSession.metadata &&
          mediaEls.length === 0
        ) {
          return true;
        }
      } catch (_) {}

      return false;
    }

    function refreshMediaActivityState() {
      const wasPlaying = state.mediaPlaying;
      const nowPlaying = checkActiveMediaPlayback();
      state.mediaPlaying = nowPlaying;

      if (nowPlaying) {
        // 正在播放音视频：持续刷新活跃时间戳，且若屏幕上有自动结起的雾气则自动散开
        state.frost.lastActiveWallTime = Date.now();
        if (!state.frost.manual && (state.frost.opacity > 0 || state.frost.target > 0)) {
          startSlowMelt();
        }
      } else if (wasPlaying && !nowPlaying) {
        // 刚刚从“播放”切换为“暂停”：以暂停这一刻作为起点重新计 45 秒！
        state.frost.lastActiveWallTime = Date.now();
      }
    }

    const onMediaPlayEvent = (e) => {
      const el = e.target;
      if (el && (el.tagName === 'VIDEO' || el.tagName === 'AUDIO')) {
        // 给浏览器 60ms 更新 paused/readyState，随后若确认为有效媒体播放，立即化开雾气！
        setTimeout(() => {
          if (isRealMediaElementPlaying(el)) {
            state.mediaPlaying = true;
            state.frost.lastActiveWallTime = Date.now();
            if (state.frost.opacity > 0 || state.frost.target > 0) {
              startSlowMelt();
            }
          }
        }, 60);
      }
    };

    const onMediaPauseOrEndedEvent = (e) => {
      const el = e.target;
      if (el && (el.tagName === 'VIDEO' || el.tagName === 'AUDIO')) {
        setTimeout(() => {
          const stillPlaying = checkActiveMediaPlayback();
          state.mediaPlaying = stillPlaying;
          if (!stillPlaying) {
            // 暂停瞬间重置 45 秒倒计时，避免刚点暂停就立刻起雾
            state.frost.lastActiveWallTime = Date.now();
          }
        }, 60);
      }
    };

    // ==========================================
    // 1. Web Audio 清透风铃声与软糯捏雪声
    // ==========================================
    let audioCtx = null;
    function ensureAudio() {
      if (!state.soundOn) return null;
      if (!audioCtx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC) audioCtx = new AC();
      }
      if (audioCtx && audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {});
      }
      return audioCtx;
    }

    let lastChimeTime = 0;
    function playIcicleChime(lengthRatio = 0.5) {
      const ac = ensureAudio();
      if (!ac) return;
      const nowMs = performance.now();
      if (nowMs - lastChimeTime < 32) return;
      lastChimeTime = nowMs;

      const now = ac.currentTime;
      const idx = Math.min(
        CHIME_NOTES.length - 1,
        Math.max(0, Math.floor((1 - Math.min(1, lengthRatio)) * CHIME_NOTES.length))
      );
      const freq = CHIME_NOTES[idx] * (0.985 + Math.random() * 0.03);

      const osc = ac.createOscillator();
      const gain = ac.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now);
      osc.frequency.exponentialRampToValueAtTime(freq * 1.012, now + 0.09);

      gain.gain.setValueAtTime(0.001, now);
      gain.gain.linearRampToValueAtTime(0.055, now + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.62);

      osc.connect(gain);
      gain.connect(ac.destination);
      osc.start(now);
      osc.stop(now + 0.65);
    }

    function playSnowCrunch(pitch = 1) {
      const ac = ensureAudio();
      if (!ac) return;
      const now = ac.currentTime;
      const dur = 0.07;
      const bufSize = Math.floor(ac.sampleRate * dur);
      const buf = ac.createBuffer(1, bufSize, ac.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < bufSize; i++) {
        data[i] = (Math.random() * 2 - 1) * Math.sin((i / bufSize) * Math.PI);
      }

      const noise = ac.createBufferSource();
      noise.buffer = buf;
      const filter = ac.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(920 * pitch, now);
      filter.Q.setValueAtTime(1.7, now);

      const gain = ac.createGain();
      gain.gain.setValueAtTime(0.085, now);
      gain.gain.exponentialRampToValueAtTime(0.002, now + dur);

      noise.connect(filter);
      filter.connect(gain);
      gain.connect(ac.destination);
      noise.start(now);
    }

    // ==========================================
    // 2. 全屏画布 + 三层薄水膜霜雾绘制引擎
    // ==========================================
    const canvas = document.createElement('canvas');
    Object.assign(canvas.style, {
      position: 'fixed',
      inset: '0',
      width: '100vw',
      height: '100vh',
      pointerEvents: 'none',
      zIndex: '2147483646',
      display: state.active ? 'block' : 'none',
    });
    document.documentElement.appendChild(canvas);
    const ctx = canvas.getContext('2d');

    const FROST_SCALE = 0.6;
    const frostBaseCanvas = document.createElement('canvas');
    const frostBaseCtx = frostBaseCanvas.getContext('2d');

    const frostBakedCanvas = document.createElement('canvas');
    const frostBakedCtx = frostBakedCanvas.getContext('2d');

    const frostDisplayCanvas = document.createElement('canvas');
    const frostDisplayCtx = frostDisplayCanvas.getContext('2d');

    function strokeSmoothWipePath(targetCtx, points, scaleX, scaleY) {
      if (!points || points.length === 0) return;
      const avgScale = (scaleX + scaleY) * 0.5;
      const coreWidth = 24 * avgScale;
      const featherBlur = 14 * avgScale;

      targetCtx.save();
      targetCtx.lineCap = 'round';
      targetCtx.lineJoin = 'round';
      targetCtx.lineWidth = coreWidth;
      targetCtx.strokeStyle = '#000000';
      targetCtx.fillStyle = '#000000';
      targetCtx.shadowColor = '#000000';
      targetCtx.shadowBlur = featherBlur;

      targetCtx.beginPath();
      if (points.length === 1) {
        targetCtx.arc(points[0].x * scaleX, points[0].y * scaleY, coreWidth * 0.5, 0, Math.PI * 2);
        targetCtx.fill();
      } else if (points.length === 2) {
        targetCtx.moveTo(points[0].x * scaleX, points[0].y * scaleY);
        targetCtx.lineTo(points[1].x * scaleX, points[1].y * scaleY);
        targetCtx.stroke();
      } else {
        targetCtx.moveTo(points[0].x * scaleX, points[0].y * scaleY);
        for (let i = 1; i < points.length - 1; i++) {
          const cx = points[i].x * scaleX;
          const cy = points[i].y * scaleY;
          const midX = (points[i].x + points[i + 1].x) * 0.5 * scaleX;
          const midY = (points[i].y + points[i + 1].y) * 0.5 * scaleY;
          targetCtx.quadraticCurveTo(cx, cy, midX, midY);
        }
        const last = points[points.length - 1];
        targetCtx.lineTo(last.x * scaleX, last.y * scaleY);
        targetCtx.stroke();
      }
      targetCtx.restore();
    }

    function refreshFrostDisplay() {
      const fw = frostDisplayCanvas.width;
      const fh = frostDisplayCanvas.height;
      if (!fw || !fh) return;

      frostDisplayCtx.clearRect(0, 0, fw, fh);
      frostDisplayCtx.globalCompositeOperation = 'source-over';
      frostDisplayCtx.globalAlpha = 1;
      frostDisplayCtx.drawImage(frostBakedCanvas, 0, 0);

      if (state.frost.activePoints.length > 0) {
        strokeSmoothWipePath(frostDisplayCtx, state.frost.activePoints, fw / state.vw, fh / state.vh);
      }

      frostDisplayCtx.globalCompositeOperation = 'source-out';
      frostDisplayCtx.globalAlpha = 0.72;
      frostDisplayCtx.drawImage(frostBaseCanvas, 0, 0);

      frostDisplayCtx.globalCompositeOperation = 'destination-over';
      frostDisplayCtx.globalAlpha = 0.28;
      frostDisplayCtx.drawImage(frostBaseCanvas, 0, 0);

      frostDisplayCtx.globalCompositeOperation = 'source-over';
      frostDisplayCtx.globalAlpha = 1;
      state.frost.needsRedraw = false;
    }

    function paintBaseFrostTexture(fw, fh) {
      frostBaseCtx.clearRect(0, 0, fw, fh);

      const cx = fw * 0.5;
      const cy = fh * 0.5;
      const innerR = Math.min(fw, fh) * 0.1;
      const outerR = Math.hypot(cx, cy);

      const grad = frostBaseCtx.createRadialGradient(cx, cy, innerR, cx, cy, outerR);
      grad.addColorStop(0, 'rgba(238, 245, 253, 0.46)');
      grad.addColorStop(0.55, 'rgba(234, 243, 252, 0.70)');
      grad.addColorStop(1, 'rgba(224, 237, 250, 0.90)');

      frostBaseCtx.fillStyle = grad;
      frostBaseCtx.fillRect(0, 0, fw, fh);

      for (let i = 0; i < 18; i++) {
        const bx = Math.random() * fw;
        const by = Math.random() * fh;
        const br = 40 + Math.random() * 90;
        const bGrad = frostBaseCtx.createRadialGradient(bx, by, 2, bx, by, br);
        bGrad.addColorStop(0, 'rgba(255, 255, 255, 0.16)');
        bGrad.addColorStop(1, 'rgba(255, 255, 255, 0)');
        frostBaseCtx.fillStyle = bGrad;
        frostBaseCtx.beginPath();
        frostBaseCtx.arc(bx, by, br, 0, Math.PI * 2);
        frostBaseCtx.fill();
      }
    }

    function rebuildFrostLayer(preserveWipes = false) {
      const fw = Math.max(360, Math.floor(state.vw * FROST_SCALE));
      const fh = Math.max(220, Math.floor(state.vh * FROST_SCALE));

      let prevBaked = null;
      if (preserveWipes && frostBakedCanvas.width > 0 && frostBakedCanvas.height > 0) {
        prevBaked = document.createElement('canvas');
        prevBaked.width = frostBakedCanvas.width;
        prevBaked.height = frostBakedCanvas.height;
        prevBaked.getContext('2d').drawImage(frostBakedCanvas, 0, 0);
      }

      frostBaseCanvas.width = fw;
      frostBaseCanvas.height = fh;
      frostBakedCanvas.width = fw;
      frostBakedCanvas.height = fh;
      frostDisplayCanvas.width = fw;
      frostDisplayCanvas.height = fh;

      paintBaseFrostTexture(fw, fh);
      frostBakedCtx.clearRect(0, 0, fw, fh);
      if (prevBaked) {
        frostBakedCtx.drawImage(prevBaked, 0, 0, fw, fh);
      }
      refreshFrostDisplay();
    }

    function finishFrostStroke() {
      if (!state.frost.drawing) return;
      if (state.frost.activePoints.length > 0) {
        frostBakedCtx.globalCompositeOperation = 'source-over';
        strokeSmoothWipePath(
          frostBakedCtx,
          state.frost.activePoints,
          frostBakedCanvas.width / state.vw,
          frostBakedCanvas.height / state.vh
        );
        state.frost.activePoints = [];
        refreshFrostDisplay();
      }
      if (state.frost.dragMoved) {
        state.suppressClickUntil = performance.now() + 120;
      }
      state.frost.drawing = false;
      state.frost.pointerId = null;
      state.frost.dragMoved = false;
    }

    function startSlowFrost(isManual = false) {
      if (state.frost.opacity < 0.04) {
        state.frost.activePoints = [];
        rebuildFrostLayer(false);
      }
      state.frost.manual = isManual;
      state.frost.melting = false;
      state.frost.target = 0.92;
    }

    function startSlowMelt() {
      finishFrostStroke();
      state.frost.lastActiveWallTime = Date.now();
      state.frost.manual = false;
      state.frost.pendingOnReturn = false;
      state.frost.target = 0;
      state.frost.melting = true;
    }

    const onVisibilityChange = () => {
      if (!document.hidden) {
        refreshMediaActivityState();
        const awayMs = Date.now() - state.frost.lastActiveWallTime;
        // 仅当开启了自动起雾、且当前没有音视频在后台/前台播放时，切回屏幕才开始缓慢结霜
        if (state.autoFrost && !state.mediaPlaying && awayMs >= IDLE_FROST_MS && state.frost.opacity < 0.05) {
          state.frost.opacity = 0;
          state.frost.pendingOnReturn = true;
          startSlowFrost(false);
        }
        if (state.active) {
          cancelAnimationFrame(state.rafId);
          state.rafId = requestAnimationFrame(render);
        }
      }
    };

    function resizeCanvas() {
      state.vw = window.innerWidth;
      state.vh = window.innerHeight;
      state.dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.floor(state.vw * state.dpr);
      canvas.height = Math.floor(state.vh * state.dpr);
      ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
      rebuildFrostLayer(state.frost.opacity >= 0.05);
      state.needsPositionSync = true;
    }
    resizeCanvas();

    // ==========================================
    // 3. 屋檐探测 + 错落丰满的圆润冰凌挂点
    // ==========================================
    function parseAlpha(color) {
      if (!color || color === 'transparent') return 0;
      const m = color.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)/);
      if (!m) return 1;
      return m[4] !== undefined ? parseFloat(m[4]) : 1;
    }

    function parseRGB(color) {
      const m = color && color.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
      return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
    }

    function colorDiff(c1, c2) {
      const a = parseRGB(c1);
      const b = parseRGB(c2);
      if (!a || !b) return 999;
      return Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
    }

    function getAncestorBg(el) {
      let cur = el.parentElement;
      while (cur && cur !== document.documentElement) {
        const bg = window.getComputedStyle(cur).backgroundColor;
        if (parseAlpha(bg) > 0.12) return bg;
        cur = cur.parentElement;
      }
      return window.getComputedStyle(document.body).backgroundColor || 'rgb(0,0,0)';
    }

    function isInnerEditableWithoutBox(el, hasVisualBorder, hasShadow, hasDistinctBg) {
      const tag = el.tagName;
      const role = el.getAttribute('role');
      const isEditable =
        tag === 'TEXTAREA' ||
        tag === 'INPUT' ||
        role === 'textbox' ||
        el.isContentEditable ||
        Boolean(el.closest('[contenteditable="true"]'));
      if (!isEditable) return false;
      return !hasVisualBorder && !hasShadow && !hasDistinctBg;
    }

    function isCandidateRoof(el, rect) {
      const tag = el.tagName;
      if (
        tag === 'CANVAS' ||
        tag === 'HTML' ||
        tag === 'BODY' ||
        tag === 'SCRIPT' ||
        tag === 'STYLE' ||
        tag === 'P' ||
        tag === 'SPAN' ||
        tag === 'UL' ||
        tag === 'OL' ||
        tag === 'LI' ||
        tag === 'VIDEO' ||
        /^H[1-6]$/.test(tag)
      ) {
        return false;
      }
      if (panel.contains(el)) return false;

      if (rect.width < 84 || rect.height < 30) return false;
      if (rect.top < 18 || rect.top > state.vh - 16) return false;
      if (rect.right < 24 || rect.left > state.vw - 24) return false;
      if (rect.width > state.vw * 0.92 && rect.height > state.vh * 0.72) return false;
      if (rect.height > state.vh * 0.78) return false;

      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) < 0.2) {
        return false;
      }

      const hasTopBorder = parseFloat(style.borderTopWidth) >= 1 && parseAlpha(style.borderTopColor) > 0.12;
      const hasOutline =
        parseFloat(style.outlineWidth) >= 1 && style.outlineStyle !== 'none' && parseAlpha(style.outlineColor) > 0.12;
      const hasVisualBorder = hasTopBorder || hasOutline;
      const hasShadow = Boolean(style.boxShadow && style.boxShadow !== 'none');

      const bgAlpha = parseAlpha(style.backgroundColor);
      const ancestorBg = getAncestorBg(el);
      const hasDistinctBg = bgAlpha > 0.14 && colorDiff(style.backgroundColor, ancestorBg) > 16;

      if (isInnerEditableWithoutBox(el, hasVisualBorder, hasShadow, hasDistinctBg)) return false;
      if (!hasVisualBorder && !hasShadow && !hasDistinctBg) return false;

      let parent = el.parentElement;
      let depth = 0;
      while (parent && parent !== document.body && depth < 5) {
        const pRect = parent.getBoundingClientRect();
        if (pRect.width < state.vw * 0.9 && pRect.height < state.vh * 0.65) {
          const pStyle = window.getComputedStyle(parent);
          const pHasBox =
            (parseFloat(pStyle.borderTopWidth) >= 1 && parseAlpha(pStyle.borderTopColor) > 0.12) ||
            (pStyle.boxShadow && pStyle.boxShadow !== 'none') ||
            (parseAlpha(pStyle.backgroundColor) > 0.15 && colorDiff(pStyle.backgroundColor, getAncestorBg(parent)) > 16);

          if (pHasBox && rect.width > pRect.width * 0.68 && rect.top > pRect.top + 8 && rect.bottom <= pRect.bottom + 4) {
            return false;
          }
        }
        parent = parent.parentElement;
        depth++;
      }

      const sampleX = Math.min(Math.max(rect.left + rect.width * 0.5, 6), state.vw - 6);
      const sampleY = Math.min(Math.max(rect.top + 6, 6), state.vh - 6);
      const topEl = document.elementFromPoint(sampleX, sampleY);
      if (topEl && topEl !== el && !el.contains(topEl) && !topEl.contains(el)) {
        return false;
      }

      return true;
    }

    function computeCornerDrop(relX, width, rL, rR) {
      if (relX < rL && rL > 2) {
        const dx = rL - relX;
        return rL - Math.sqrt(Math.max(0, rL * rL - dx * dx));
      }
      if (relX > width - rR && rR > 2) {
        const dx = relX - (width - rR);
        return rR - Math.sqrt(Math.max(0, rR * rR - dx * dx));
      }
      return 0;
    }

    function parseCornerRadii(style, rect) {
      const maxR = Math.min(rect.width * 0.45, rect.height * 0.5, 44);
      return {
        rL: Math.min(maxR, Math.max(0, parseFloat(style.borderTopLeftRadius) || 0)),
        rR: Math.min(maxR, Math.max(0, parseFloat(style.borderTopRightRadius) || 0)),
        bL: Math.min(maxR, Math.max(0, parseFloat(style.borderBottomLeftRadius) || 0)),
        bR: Math.min(maxR, Math.max(0, parseFloat(style.borderBottomRightRadius) || 0)),
      };
    }

    function initIcicleSlots(roof) {
      const slots = [];
      const safeStart = Math.max(12, roof.bL * 0.85 + 4);
      const safeEnd = roof.width - Math.max(12, roof.bR * 0.85 + 4);
      const span = safeEnd - safeStart;
      if (span < 36) return slots;

      let cursor = safeStart + 4 + Math.random() * 14;
      while (cursor < safeEnd - 6 && slots.length < 22) {
        const clusterSize = 2 + Math.floor(Math.random() * 3);
        for (let c = 0; c < clusterSize && cursor < safeEnd - 6; c++) {
          const isTall = c === 1 || Math.random() < 0.35;
          const maxLen = isTall ? 15 + Math.random() * 15 : 6 + Math.random() * 9;
          slots.push({
            relX: cursor,
            len: 0,
            maxLen,
            width: isTall ? 5.2 + Math.random() * 2.4 : 3.8 + Math.random() * 1.8,
            growRate: 0.038 + Math.random() * 0.032,
            threshold: 2.2 + Math.random() * 2.0,
            cooldown: 0,
          });
          cursor += 6.5 + Math.random() * 6;
        }
        cursor += 18 + Math.random() * 34;
      }
      return slots;
    }

    function rebuildBaseProfile(roof) {
      roof.baseDrop = new Float32Array(roof.bins);
      roof.capProfile = new Float32Array(roof.bins);
      for (let i = 0; i < roof.bins; i++) {
        const relX = Math.min(roof.width, i * BIN_SIZE + BIN_SIZE * 0.5);
        roof.baseDrop[i] = computeCornerDrop(relX, roof.width, roof.rL, roof.rR);

        let edgeFactor = 1;
        const effL = Math.max(10, roof.rL * 1.05);
        const effR = Math.max(10, roof.rR * 1.05);
        if (relX < effL) {
          edgeFactor = Math.pow(Math.max(0, relX / effL), 0.75);
        } else if (relX > roof.width - effR) {
          edgeFactor = Math.pow(Math.max(0, (roof.width - relX) / effR), 0.75);
        }
        const wave = 0.86 + 0.14 * Math.sin(i * 0.19 + roof.seed);
        roof.capProfile[i] = MAX_SNOW_HEIGHT * edgeFactor * wave;
      }
    }

    function createOrUpdateRoof(el, rect) {
      const style = window.getComputedStyle(el);
      const { rL, rR, bL, bR } = parseCornerRadii(style, rect);
      const bins = Math.max(6, Math.ceil(rect.width / BIN_SIZE));
      const existing = state.roofMap.get(el);

      if (existing) {
        const sizeChanged = Math.abs(existing.bins - bins) > 3;
        const radiusChanged = Math.abs(existing.rL - rL) > 1 || Math.abs(existing.rR - rR) > 1;
        existing.left = rect.left;
        existing.right = rect.right;
        existing.top = rect.top;
        existing.bottom = rect.bottom;
        existing.height = rect.height;
        existing.width = rect.width;
        existing.rL = rL;
        existing.rR = rR;
        existing.bL = bL;
        existing.bR = bR;
        existing.lastSeen = performance.now();

        if (sizeChanged) {
          const nextHeights = new Float32Array(bins);
          const ratio = existing.bins / bins;
          for (let i = 0; i < bins; i++) {
            nextHeights[i] = existing.heights[Math.min(existing.bins - 1, Math.floor(i * ratio))] || 0;
          }
          existing.heights = nextHeights;
          existing.bins = bins;
          existing.icicles = initIcicleSlots(existing);
        }
        if (sizeChanged || radiusChanged) {
          rebuildBaseProfile(existing);
        }
        return existing;
      }

      const roof = {
        el,
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        height: rect.height,
        width: rect.width,
        rL,
        rR,
        bL,
        bR,
        bins,
        seed: Math.random() * Math.PI * 2,
        heights: new Float32Array(bins),
        baseDrop: new Float32Array(bins),
        capProfile: new Float32Array(bins),
        figures: [],
        icicles: [],
        lastSeen: performance.now(),
      };
      rebuildBaseProfile(roof);
      roof.icicles = initIcicleSlots(roof);
      state.roofMap.set(el, roof);
      return roof;
    }

    function scanRoofs() {
      if (!state.active || document.fullscreenElement) return;

      // 每次周期扫描时顺便同步当前页面的媒体播放状态（仅1.3秒一次，零帧率负担）
      refreshMediaActivityState();

      const selector =
        'div, form, nav, aside, header, footer, section, article, pre, button, textarea, input:not([type="hidden"]), [role="dialog"]';
      const nodes = document.querySelectorAll(selector);
      const candidates = [];

      const step = nodes.length > 1500 ? Math.ceil(nodes.length / 1500) : 1;
      for (let i = 0; i < nodes.length; i += step) {
        const el = nodes[i];
        if (panel.contains(el)) continue;
        const rect = el.getBoundingClientRect();
        if (isCandidateRoof(el, rect)) {
          candidates.push({ el, rect });
        }
      }

      candidates.sort((a, b) => a.rect.top - b.rect.top || b.rect.width - a.rect.width);
      const accepted = [];

      for (const item of candidates) {
        const r = item.rect;
        let duplicate = false;
        for (const acc of accepted) {
          if (Math.abs(acc.rect.top - r.top) < 14) {
            const overlap = Math.min(acc.rect.right, r.right) - Math.max(acc.rect.left, r.left);
            if (overlap > Math.min(acc.rect.width, r.width) * 0.55) {
              duplicate = true;
              break;
            }
          }
        }
        if (!duplicate) {
          accepted.push(item);
          if (accepted.length >= 28) break;
        }
      }

      const now = performance.now();
      const activeList = [];
      for (const item of accepted) {
        activeList.push(createOrUpdateRoof(item.el, item.rect));
      }

      for (const [el, roof] of state.roofMap.entries()) {
        if (roof.lastSeen < now - 100) {
          shedSnowFromRoof(roof, 1.0);
          state.roofMap.delete(el);
        }
      }
      state.roofList = activeList;
    }

    function syncRoofPositions() {
      state.needsPositionSync = false;
      for (let i = state.roofList.length - 1; i >= 0; i--) {
        const roof = state.roofList[i];
        if (!roof.el.isConnected) continue;
        const rect = roof.el.getBoundingClientRect();
        const dy = rect.top - roof.top;
        const dx = rect.left - roof.left;
        const dist = Math.hypot(dx, dy);

        roof.left = rect.left;
        roof.right = rect.right;
        roof.top = rect.top;
        roof.bottom = rect.bottom;
        roof.height = rect.height;
        roof.width = rect.width;

        if (dist > 42) {
          shedSnowFromRoof(roof, Math.min(0.65, dist / 190), dy * 0.07);
        }
      }
    }

    function breakIcicle(roof, ic, extraVx = 0) {
      if (ic.len < 3.5) return;
      playIcicleChime(ic.len / 30);
      state.fallingIcicles.push({
        x: roof.left + ic.relX,
        y: roof.bottom,
        vx: extraVx * 0.22 + (Math.random() - 0.5) * 0.7,
        vy: 0.5 + Math.random() * 0.8,
        len: ic.len,
        width: ic.width,
        rot: 0,
        vRot: (Math.random() - 0.5) * 0.12,
        alpha: 0.9,
      });
      ic.len = 0;
      ic.cooldown = 90 + Math.floor(Math.random() * 70);
    }

    function shedSnowFromRoof(roof, ratio = 1.0, extraVy = 0) {
      for (let i = 0; i < roof.bins; i++) {
        const h = roof.heights[i];
        if (h > 1.0) {
          const drop = h * ratio;
          roof.heights[i] -= drop;
          if (Math.random() < 0.42 && state.bursts.length < 240) {
            const baseY = roof.top + roof.baseDrop[i];
            state.bursts.push({
              x: roof.left + i * BIN_SIZE + Math.random() * BIN_SIZE,
              y: baseY - h * 0.5,
              vx: (Math.random() - 0.5) * 1.5,
              vy: Math.random() * 1.2 + 0.4 + Math.max(0, extraVy),
              r: Math.min(2.3, 0.9 + drop * 0.15),
              alpha: 0.78,
            });
          }
        }
      }
      if (ratio > 0.75) {
        roof.figures.length = 0;
        for (const ic of roof.icicles) {
          if (ic.len >= 3.5) breakIcicle(roof, ic);
        }
      }
    }

    function relaxRoofSnow(roof) {
      const h = roof.heights;
      const drop = roof.baseDrop;
      const cap = roof.capProfile;
      const len = roof.bins;

      for (let i = 0; i < len - 1; i++) {
        const surfA = h[i] - drop[i] * 0.55;
        const surfB = h[i + 1] - drop[i + 1] * 0.55;
        const diff = surfA - surfB;
        if (Math.abs(diff) > 0.95) {
          const flow = diff * 0.24;
          h[i] = Math.max(0, h[i] - flow);
          h[i + 1] = Math.max(0, h[i + 1] + flow);
        }
      }
      for (let i = 0; i < len; i++) {
        if (h[i] > cap[i]) {
          h[i] = cap[i] + (h[i] - cap[i]) * 0.78;
        }
      }
      h[0] *= 0.4;
      h[len - 1] *= 0.4;

      if (roof.bottom < state.vh - 14 && roof.height < 420) {
        for (const ic of roof.icicles) {
          if (ic.cooldown > 0) {
            ic.cooldown--;
            continue;
          }
          const bin = Math.min(len - 1, Math.max(0, Math.floor(ic.relX / BIN_SIZE)));
          const nearSnow = Math.max(
            h[bin] || 0,
            h[Math.max(0, bin - 3)] || 0,
            h[Math.min(len - 1, bin + 3)] || 0
          );
          const roomBelow = Math.max(6, state.vh - roof.bottom - 4);
          const effMax = Math.min(ic.maxLen, roomBelow);

          if (nearSnow > ic.threshold && ic.len < effMax) {
            ic.len = Math.min(effMax, ic.len + ic.growRate);
          } else if (nearSnow < 0.8 && ic.len > 0) {
            ic.len = Math.max(0, ic.len - 0.025);
          }
        }
      }
    }

    // ==========================================
    // 4. 柔边微雪絮 + 六角细冰晶
    // ==========================================
    const puffSprite = document.createElement('canvas');
    puffSprite.width = 32;
    puffSprite.height = 32;
    const pCtx = puffSprite.getContext('2d');
    const pGrad = pCtx.createRadialGradient(16, 16, 1.5, 16, 16, 15);
    pGrad.addColorStop(0, 'rgba(255, 255, 255, 0.96)');
    pGrad.addColorStop(0.42, 'rgba(244, 249, 255, 0.58)');
    pGrad.addColorStop(0.78, 'rgba(226, 240, 255, 0.16)');
    pGrad.addColorStop(1, 'rgba(226, 240, 255, 0)');
    pCtx.fillStyle = pGrad;
    pCtx.fillRect(0, 0, 32, 32);

    function targetFlakeCount() {
      if (state.mode === 'paused') return 0;
      const scale = Math.min(1.35, Math.max(0.65, state.vw / 1280));
      if (state.mode === 'light') return Math.floor(85 * scale);
      if (state.mode === 'heavy') return Math.floor(270 * scale);
      return Math.floor(155 * scale);
    }

    function spawnFlake(randomY = false) {
      const isCrystal = Math.random() < 0.22;
      const depth = Math.random();
      const r = isCrystal ? 2.1 + depth * 1.6 : 0.75 + depth * 1.55;

      return {
        kind: isCrystal ? 'crystal' : 'puff',
        x: Math.random() * state.vw,
        y: randomY ? Math.random() * state.vh : -12 - Math.random() * 36,
        r,
        vy: 0.36 + depth * 0.62 + Math.random() * 0.22,
        vx: (Math.random() - 0.5) * 0.38,
        phase: Math.random() * Math.PI * 2,
        swaySpeed: 0.01 + Math.random() * 0.016,
        swayAmp: 0.22 + depth * 0.32,
        angle: Math.random() * Math.PI * 2,
        rotSpeed: (Math.random() - 0.5) * 0.018,
        alpha: isCrystal ? 0.42 + depth * 0.36 : 0.32 + depth * 0.5,
        squash: 0.78 + Math.random() * 0.22,
      };
    }

    for (let i = 0; i < targetFlakeCount(); i++) {
      state.flakes.push(spawnFlake(true));
    }

    function drawFlake(f) {
      if (f.kind === 'crystal') {
        ctx.save();
        ctx.translate(f.x, f.y);
        ctx.rotate(f.angle);
        ctx.strokeStyle = `rgba(240, 248, 255, ${f.alpha.toFixed(2)})`;
        ctx.lineWidth = 0.75;
        ctx.lineCap = 'round';
        const arm = f.r;
        ctx.beginPath();
        for (let k = 0; k < 3; k++) {
          const a = (k * Math.PI) / 3;
          const dx = Math.cos(a) * arm;
          const dy = Math.sin(a) * arm;
          ctx.moveTo(-dx, -dy);
          ctx.lineTo(dx, dy);
          const bx = Math.cos(a) * arm * 0.58;
          const by = Math.sin(a) * arm * 0.58;
          const sideA = a + Math.PI / 4;
          const twig = arm * 0.34;
          ctx.moveTo(bx, by);
          ctx.lineTo(bx + Math.cos(sideA) * twig, by + Math.sin(sideA) * twig);
          ctx.moveTo(-bx, -by);
          ctx.lineTo(-bx - Math.cos(sideA) * twig, -by - Math.sin(sideA) * twig);
        }
        ctx.stroke();
        ctx.restore();
      } else {
        const drawSize = f.r * 3.1;
        ctx.save();
        ctx.globalAlpha = f.alpha;
        ctx.translate(f.x, f.y);
        ctx.rotate(f.angle * 0.5);
        ctx.scale(1, f.squash);
        ctx.drawImage(puffSprite, -drawSize * 0.5, -drawSize * 0.5, drawSize, drawSize);
        ctx.restore();
      }
    }

    // ==========================================
    // 5. 捕获阶段 PointerEvent 全接管
    // ==========================================
    function createSnowmanTraits(baseSnowAtBirth = 0) {
      return {
        scarf: SCARF_COLORS[Math.floor(Math.random() * SCARF_COLORS.length)],
        accent: SCARF_COLORS[Math.floor(Math.random() * SCARF_COLORS.length)],
        hat: HAT_STYLES[Math.floor(Math.random() * HAT_STYLES.length)],
        buttons: Math.random() < 0.65 ? 2 : 0,
        mood: Math.random() < 0.55 ? 'smile' : 'calm',
        headTilt: (Math.random() - 0.5) * 0.22,
        dir: Math.random() < 0.5 ? 1 : -1,
        birthSnow: baseSnowAtBirth,
      };
    }

    function findSnowHit(clientX, clientY, forceAlt) {
      for (const roof of state.roofList) {
        const margin = Math.max(8, Math.min(roof.rL, roof.rR) * 0.35);
        if (clientX < roof.left + margin || clientX > roof.right - margin) continue;

        for (let i = 0; i < roof.figures.length; i++) {
          const fig = roof.figures[i];
          const bin = Math.min(roof.bins - 1, Math.max(0, Math.floor(fig.relX / BIN_SIZE)));
          const sx = roof.left + fig.relX;
          const hitR = Math.max(15, fig.r1 + (fig.r2 || 0));
          const sy = roof.top + roof.baseDrop[bin] - hitR * 0.6;
          if (Math.hypot(clientX - sx, clientY - sy) < hitR + 5) {
            return { roof, figIndex: i, bin };
          }
        }

        const bin = Math.min(roof.bins - 1, Math.max(0, Math.floor((clientX - roof.left) / BIN_SIZE)));
        const snowH = roof.heights[bin] || 0;
        const baseY = roof.top + roof.baseDrop[bin];
        const hitSnow = snowH >= 2.5 && clientY >= baseY - snowH - 14 && clientY <= baseY + 3;
        const hitAltEdge = forceAlt && clientY >= baseY - 24 && clientY <= baseY + 10;

        if (hitSnow || hitAltEdge) {
          return { roof, figIndex: -1, bin };
        }
      }
      return null;
    }

    function burstSnowAt(x, y, count = 18) {
      for (let i = 0; i < count; i++) {
        const ang = Math.random() * Math.PI * 2;
        const spd = 0.6 + Math.random() * 2.2;
        state.bursts.push({
          x,
          y,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd - 1.0,
          r: 1.0 + Math.random() * 1.4,
          alpha: 0.85,
        });
      }
    }

    const onDragOrSelectStart = (e) => {
      if (!state.active) return;
      if (state.frost.drawing || state.rolling) {
        e.preventDefault();
      }
    };

    const onPointerDown = (e) => {
      if (!state.active || e.button !== 0 || panel.contains(e.target)) return;

      const hit = findSnowHit(e.clientX, e.clientY, e.altKey);
      if (hit && hit.figIndex < 0 && hit.roof.figures.length < 8) {
        state.rolling = {
          pointerId: e.pointerId,
          roof: hit.roof,
          startX: e.clientX,
          relX: e.clientX - hit.roof.left,
          lastBin: Math.floor((e.clientX - hit.roof.left) / BIN_SIZE),
          radius: 5.0,
          dragging: false,
        };
        e.preventDefault();
        return;
      }

      if (state.frost.opacity > 0.08 && !hit) {
        state.frost.drawing = true;
        state.frost.pointerId = e.pointerId;
        state.frost.startX = e.clientX;
        state.frost.startY = e.clientY;
        state.frost.dragMoved = false;
        state.frost.activePoints = [{ x: e.clientX, y: e.clientY }];
        state.frost.needsRedraw = true;

        const target = e.target;
        // 放行输入框以及视频播放器控制条（确保起雾时点播放按钮能直接触发播放散雾！）
        const isPassThroughControl =
          target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.tagName === 'VIDEO' ||
            target.tagName === 'AUDIO' ||
            target.isContentEditable ||
            Boolean(
              target.closest &&
                target.closest(
                  'input, textarea, select, video, audio, [contenteditable="true"], .bpx-player-control-wrap, .ytp-chrome-bottom'
                )
            ));

        if (!isPassThroughControl) {
          e.preventDefault();
        }
      }
    };

    const onPointerMove = (e) => {
      if (!state.active) return;

      if (state.frost.drawing && e.pointerId === state.frost.pointerId) {
        if (e.pointerType === 'mouse' && (e.buttons & 1) === 0) {
          finishFrostStroke();
          return;
        }
        const samples = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : null;
        const list = samples && samples.length > 0 ? samples : [e];
        const pts = state.frost.activePoints;

        for (let i = 0; i < list.length; i++) {
          const s = list[i];
          if (!state.frost.dragMoved && Math.hypot(s.clientX - state.frost.startX, s.clientY - state.frost.startY) > 5) {
            state.frost.dragMoved = true;
            try {
              window.getSelection()?.removeAllRanges();
            } catch (_) {}
          }
          const last = pts[pts.length - 1];
          if (!last || Math.hypot(s.clientX - last.x, s.clientY - last.y) >= 1.8) {
            pts.push({ x: s.clientX, y: s.clientY });
            state.frost.needsRedraw = true;
          }
        }
      } else if (state.frost.opacity < 0.02 && state.frost.target === 0) {
        state.frost.lastActiveWallTime = Date.now();
      }

      if (state.mouse.lastX > -900) {
        state.mouse.vx = (e.clientX - state.mouse.lastX) * 0.32;
        state.mouse.vy = (e.clientY - state.mouse.lastY) * 0.32;
      }
      state.mouse.x = e.clientX;
      state.mouse.y = e.clientY;

      if (state.rolling && e.pointerId === state.rolling.pointerId) {
        if (e.pointerType === 'mouse' && (e.buttons & 1) === 0) {
          finishRollingSnowball();
          return;
        }
        const roll = state.rolling;
        const roof = roll.roof;
        if (Math.abs(e.clientX - roll.startX) > 5) {
          roll.dragging = true;
        }
        if (roll.dragging) {
          const margin = Math.max(10, Math.min(roof.rL, roof.rR) * 0.4);
          roll.relX = Math.max(margin, Math.min(roof.width - margin, e.clientX - roof.left));
          const curBin = Math.min(roof.bins - 1, Math.max(0, Math.floor(roll.relX / BIN_SIZE)));

          const minB = Math.min(roll.lastBin, curBin);
          const maxB = Math.max(roll.lastBin, curBin);
          let gathered = 0;
          for (let b = minB; b <= maxB; b++) {
            const avail = roof.heights[b];
            if (avail > 0.5) {
              const take = avail * 0.72;
              roof.heights[b] -= take;
              gathered += take;
            }
          }
          const distBins = Math.abs(curBin - roll.lastBin);
          roll.radius = Math.min(15.5, roll.radius + gathered * 0.055 + distBins * 0.06);
          roll.lastBin = curBin;
        }
        state.mouse.lastX = e.clientX;
        state.mouse.lastY = e.clientY;
        return;
      }

      const speed = Math.hypot(state.mouse.vx, state.mouse.vy);
      if (speed > 3.2) {
        for (const roof of state.roofList) {
          if (e.clientX >= roof.left - 8 && e.clientX <= roof.right + 8) {
            if (speed > 4.6 && e.clientX >= roof.left && e.clientX <= roof.right) {
              const bin = Math.floor((e.clientX - roof.left) / BIN_SIZE);
              if (bin >= 0 && bin < roof.bins) {
                const h = roof.heights[bin] || 0;
                const baseY = roof.top + roof.baseDrop[bin];
                if (h > 1.4 && Math.abs(e.clientY - (baseY - h * 0.5)) < 15) {
                  for (let k = -4; k <= 4; k++) {
                    const idx = bin + k;
                    if (idx >= 0 && idx < roof.bins && roof.heights[idx] > 0.5) {
                      roof.heights[idx] -= roof.heights[idx] * 0.52;
                      if (state.bursts.length < 240) {
                        state.bursts.push({
                          x: roof.left + idx * BIN_SIZE,
                          y: roof.top + roof.baseDrop[idx] - roof.heights[idx],
                          vx: state.mouse.vx * (0.35 + Math.random() * 0.35),
                          vy: -Math.abs(state.mouse.vx) * 0.16 - Math.random() * 1.2,
                          r: 1.0 + Math.random() * 1.2,
                          alpha: 0.78,
                        });
                      }
                    }
                  }
                }
              }
            }

            for (const ic of roof.icicles) {
              if (ic.len >= 4) {
                const ix = roof.left + ic.relX;
                const iy = roof.bottom + ic.len * 0.5;
                const prevX = state.mouse.lastX;
                const crossedX =
                  Math.abs(e.clientX - ix) < 12 ||
                  (prevX > -900 && ((prevX <= ix && e.clientX >= ix) || (prevX >= ix && e.clientX <= ix)));
                if (crossedX && Math.abs(e.clientY - iy) < ic.len * 0.75 + 12) {
                  breakIcicle(roof, ic, state.mouse.vx);
                }
              }
            }
          }
        }
      }

      state.mouse.lastX = e.clientX;
      state.mouse.lastY = e.clientY;
    };

    function finishRollingSnowball() {
      if (!state.rolling) return;
      const roll = state.rolling;
      state.rolling = null;

      if (!roll.dragging) return;
      state.suppressClickUntil = performance.now() + 120;

      const roof = roll.roof;
      const bin = Math.min(roof.bins - 1, Math.max(0, Math.floor(roll.relX / BIN_SIZE)));
      const curSnow = roof.heights[bin] || 0;

      let targetBall = null;
      for (const fig of roof.figures) {
        if (fig.type === 'ball' && Math.abs(fig.relX - roll.relX) < fig.r1 + roll.radius + 7) {
          targetBall = fig;
          break;
        }
      }

      if (targetBall) {
        const bigR = Math.max(targetBall.r1, roll.radius);
        const smallR = Math.min(targetBall.r1, roll.radius);
        targetBall.type = 'snowman';
        targetBall.r1 = bigR;
        targetBall.r2 = Math.max(4.6, Math.min(bigR * 0.82, smallR));
        targetBall.wobbleV = 0.28;
        Object.assign(targetBall, createSnowmanTraits(curSnow));
        playSnowCrunch(1.15);
      } else {
        roof.figures.push({
          type: 'ball',
          relX: roll.relX,
          r1: Math.max(5.5, roll.radius),
          r2: 0,
          wobble: 0,
          wobbleV: 0.18,
          ...createSnowmanTraits(curSnow),
        });
        playSnowCrunch(0.92);
      }
    }

    const onPointerUp = (e) => {
      if (state.frost.drawing && (state.frost.pointerId === null || e.pointerId === state.frost.pointerId)) {
        finishFrostStroke();
      }
      if (state.rolling && (state.rolling.pointerId === null || e.pointerId === state.rolling.pointerId)) {
        finishRollingSnowball();
      }
    };

    const onClickCapture = (e) => {
      if (!state.active || panel.contains(e.target)) return;
      if (performance.now() < state.suppressClickUntil) {
        state.suppressClickUntil = 0;
        e.stopPropagation();
        e.preventDefault();
        return;
      }

      const hit = findSnowHit(e.clientX, e.clientY, e.altKey);
      if (!hit) return;

      e.stopPropagation();
      e.preventDefault();

      const { roof, figIndex, bin } = hit;
      if (figIndex >= 0) {
        const fig = roof.figures[figIndex];
        if (fig.type === 'ball') {
          fig.type = 'snowman';
          fig.r2 = Math.max(4.8, fig.r1 * 0.68);
          fig.wobbleV = 0.28;
          playSnowCrunch(1.12);
        } else {
          fig.hat = HAT_STYLES[(HAT_STYLES.indexOf(fig.hat) + 1) % HAT_STYLES.length];
          fig.wobbleV = 0.3;
          playSnowCrunch(1.25);
        }
      } else if (roof.figures.length < 8) {
        for (let k = -3; k <= 3; k++) {
          const idx = bin + k;
          if (idx >= 0 && idx < roof.bins) {
            roof.heights[idx] = Math.max(1.8, roof.heights[idx] * 0.72);
          }
        }
        const curSnow = roof.heights[bin] || 0;
        const r1 = 7.2 + Math.random() * 2.8;
        const r2 = r1 * (0.64 + Math.random() * 0.14);
        roof.figures.push({
          type: 'snowman',
          relX: e.clientX - roof.left,
          r1,
          r2,
          wobble: 0,
          wobbleV: 0.25,
          ...createSnowmanTraits(curSnow),
        });
        playSnowCrunch(1.08);
      }
    };

    const onDblClickCapture = (e) => {
      if (!state.active || panel.contains(e.target)) return;
      const hit = findSnowHit(e.clientX, e.clientY, false);
      if (hit && hit.figIndex >= 0) {
        e.stopPropagation();
        e.preventDefault();
        const [removed] = hit.roof.figures.splice(hit.figIndex, 1);
        const bin = Math.min(hit.roof.bins - 1, Math.max(0, Math.floor(removed.relX / BIN_SIZE)));
        burstSnowAt(hit.roof.left + removed.relX, hit.roof.top + hit.roof.baseDrop[bin] - 10, 22);
        playSnowCrunch(0.8);
      }
    };

    // ==========================================
    // 6. 无描边扁平插画风绘制
    // ==========================================
    function drawSoftSnowball(cx, cy, rx, ry) {
      const grad = ctx.createRadialGradient(cx - rx * 0.22, cy - ry * 0.28, rx * 0.15, cx, cy, Math.max(rx, ry) * 1.08);
      grad.addColorStop(0, '#ffffff');
      grad.addColorStop(0.68, '#f5f9ff');
      grad.addColorStop(1, '#dce8f7');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    function drawSnowmanHat(fig, headY, r2) {
      const topY = headY - r2 * 0.86;
      if (fig.hat === 'beanie') {
        ctx.fillStyle = fig.scarf;
        ctx.beginPath();
        ctx.arc(0, topY + r2 * 0.22, r2 * 0.88, Math.PI, 0);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = fig.accent;
        ctx.beginPath();
        ctx.roundRect(-r2 * 0.94, topY + r2 * 0.08, r2 * 1.88, r2 * 0.3, r2 * 0.15);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(0, topY - r2 * 0.68, r2 * 0.26, 0, Math.PI * 2);
        ctx.fill();
      } else if (fig.hat === 'bucket') {
        ctx.fillStyle = '#e07a5f';
        ctx.beginPath();
        ctx.moveTo(-r2 * 0.72, topY + r2 * 0.18);
        ctx.lineTo(-r2 * 0.52, topY - r2 * 0.72);
        ctx.lineTo(r2 * 0.52, topY - r2 * 0.72);
        ctx.lineTo(r2 * 0.72, topY + r2 * 0.18);
        ctx.closePath();
        ctx.fill();
      } else if (fig.hat === 'tophat') {
        ctx.fillStyle = '#3d4f60';
        ctx.beginPath();
        ctx.roundRect(-r2 * 0.95, topY + r2 * 0.05, r2 * 1.9, r2 * 0.22, 2);
        ctx.fill();
        ctx.beginPath();
        ctx.roundRect(-r2 * 0.58, topY - r2 * 0.78, r2 * 1.16, r2 * 0.88, 2);
        ctx.fill();
        ctx.fillStyle = fig.scarf;
        ctx.fillRect(-r2 * 0.58, topY - r2 * 0.12, r2 * 1.16, r2 * 0.18);
      } else if (fig.hat === 'earmuffs') {
        ctx.strokeStyle = fig.scarf;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(0, headY, r2 * 0.98, Math.PI * 1.05, Math.PI * 1.95);
        ctx.stroke();
        ctx.fillStyle = fig.scarf;
        ctx.beginPath();
        ctx.arc(-r2 * 0.98, headY + 0.4, r2 * 0.34, 0, Math.PI * 2);
        ctx.arc(r2 * 0.98, headY + 0.4, r2 * 0.34, 0, Math.PI * 2);
        ctx.fill();
      } else if (fig.hat === 'twig') {
        ctx.strokeStyle = '#7c5c43';
        ctx.lineWidth = 1.2;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(0, topY + 1);
        ctx.quadraticCurveTo(2, topY - 4, 3.5, topY - 6);
        ctx.stroke();
        ctx.fillStyle = '#81b29a';
        ctx.beginPath();
        ctx.ellipse(4.5, topY - 6, 2.6, 1.4, -0.4, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    function drawFigure(roof, fig) {
      const bin = Math.min(roof.bins - 1, Math.max(0, Math.floor(fig.relX / BIN_SIZE)));
      const curSnow = roof.heights[bin] || 0;
      const baseY = roof.top + roof.baseDrop[bin];

      const extraSnow = Math.max(0, curSnow - (fig.birthSnow || 0));
      const buryDepth = Math.min(fig.r1 * 1.35, extraSnow * 0.68);
      const x = roof.left + fig.relX;
      const y = baseY - curSnow + 2.2 + buryDepth;

      fig.wobbleV += -fig.wobble * 0.17;
      fig.wobbleV *= 0.84;
      fig.wobble += fig.wobbleV;

      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(fig.wobble);

      const r1 = fig.r1;

      ctx.fillStyle = 'rgba(186, 210, 238, 0.42)';
      ctx.beginPath();
      ctx.ellipse(0, 0.5, r1 * 0.95, 2.4, 0, 0, Math.PI * 2);
      ctx.fill();

      if (fig.type === 'snowman' && fig.r2 > 0) {
        const r2 = fig.r2;
        const armSpan = Math.max(4.5, r1 * 0.62);

        ctx.save();
        ctx.strokeStyle = '#9c7352';
        ctx.lineWidth = 1.4;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(-r1 * 0.85, -r1 * 1.05);
        ctx.lineTo(-r1 - armSpan, -r1 - armSpan * 0.78);
        ctx.moveTo(-r1 - armSpan * 0.7, -r1 - armSpan * 0.55);
        ctx.lineTo(-r1 - armSpan * 0.95, -r1 - armSpan * 0.3);
        ctx.moveTo(r1 * 0.85, -r1 * 1.05);
        ctx.lineTo(r1 + armSpan, -r1 - armSpan * 0.68);
        ctx.stroke();
        ctx.restore();

        drawSoftSnowball(0, -r1 + 1.8, r1 * 1.08, r1 * 0.94);

        if (fig.buttons > 0) {
          ctx.fillStyle = '#64748b';
          ctx.beginPath();
          ctx.arc(0, -r1 * 1.05, Math.max(1.0, r1 * 0.11), 0, Math.PI * 2);
          ctx.arc(0, -r1 * 0.65, Math.max(1.0, r1 * 0.11), 0, Math.PI * 2);
          ctx.fill();
        }

        const headY = -r1 * 1.8 - r2 + 3.4;
        ctx.save();
        ctx.translate(0, headY);
        ctx.rotate(fig.headTilt || 0);

        drawSoftSnowball(0, 0, r2 * 1.06, r2 * 0.96);

        const eyeX = Math.max(1.7, r2 * 0.36);
        ctx.fillStyle = 'rgba(244, 162, 158, 0.52)';
        ctx.beginPath();
        ctx.arc(-eyeX * 1.55, r2 * 0.16, Math.max(1.2, r2 * 0.22), 0, Math.PI * 2);
        ctx.arc(eyeX * 1.55, r2 * 0.16, Math.max(1.2, r2 * 0.22), 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = '#334155';
        ctx.beginPath();
        ctx.arc(-eyeX, -r2 * 0.12, Math.max(0.9, r2 * 0.16), 0, Math.PI * 2);
        ctx.arc(eyeX, -r2 * 0.12, Math.max(0.9, r2 * 0.16), 0, Math.PI * 2);
        ctx.fill();

        if (fig.mood === 'smile') {
          ctx.strokeStyle = '#475569';
          ctx.lineWidth = 0.95;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.arc(0, r2 * 0.22, r2 * 0.24, 0.2 * Math.PI, 0.8 * Math.PI);
          ctx.stroke();
        }

        ctx.fillStyle = '#eb7a53';
        ctx.beginPath();
        ctx.moveTo(0, -0.2);
        ctx.quadraticCurveTo(r2 * 0.85 * fig.dir, 1.1, 0, 2.3);
        ctx.closePath();
        ctx.fill();

        drawSnowmanHat(fig, 0, r2);
        ctx.restore();

        const neckW = r2 * 0.84;
        ctx.save();
        ctx.strokeStyle = fig.scarf;
        ctx.lineCap = 'round';
        ctx.lineWidth = Math.max(2.8, r2 * 0.46);
        ctx.beginPath();
        ctx.moveTo(-neckW, headY + r2 - 0.8);
        ctx.quadraticCurveTo(0, headY + r2 + 1.5, neckW, headY + r2 - 0.8);
        ctx.stroke();
        ctx.lineWidth = Math.max(2.3, r2 * 0.38);
        ctx.beginPath();
        ctx.moveTo(neckW * 0.48 * fig.dir, headY + r2 + 0.2);
        ctx.lineTo(neckW * 0.82 * fig.dir, headY + r2 + r2 * 0.95);
        ctx.stroke();
        ctx.restore();
      } else {
        drawSoftSnowball(0, -r1 + 1.8, r1 * 1.07, r1 * 0.93);
      }

      if (buryDepth > 1.8) {
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.ellipse(0, 1.2, r1 * 1.15, Math.min(r1 * 0.55, 2.2 + buryDepth * 0.28), 0, Math.PI, 0);
        ctx.closePath();
        ctx.fill();
      }

      ctx.restore();
    }

    function drawSingleFlatIcicle(x, y, w, len) {
      const hw = w * 0.5;
      const tipR = Math.max(0.9, w * 0.18);

      const grad = ctx.createLinearGradient(x, y, x, y + len);
      grad.addColorStop(0, 'rgba(235, 246, 255, 0.92)');
      grad.addColorStop(0.55, 'rgba(196, 228, 255, 0.78)');
      grad.addColorStop(1, 'rgba(165, 212, 252, 0.62)');

      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.moveTo(x - hw * 1.25, y);
      ctx.quadraticCurveTo(x - hw * 0.65, y + len * 0.45, x - tipR, y + len - tipR);
      ctx.arc(x, y + len - tipR, tipR, Math.PI, 0, true);
      ctx.quadraticCurveTo(x + hw * 0.65, y + len * 0.45, x + hw * 1.25, y);
      ctx.closePath();
      ctx.fill();

      if (len > 7) {
        ctx.fillStyle = 'rgba(255, 255, 255, 0.68)';
        ctx.beginPath();
        ctx.roundRect(x - hw * 0.35, y + 2, Math.max(1.0, w * 0.2), len * 0.52, 1);
        ctx.fill();
      }
    }

    function drawRoofIcicles(roof) {
      let grownCount = 0;
      for (const ic of roof.icicles) {
        if (ic.len >= 2.2) grownCount++;
      }
      if (grownCount === 0) return;

      ctx.save();
      for (const ic of roof.icicles) {
        if (ic.len < 2.2) continue;
        drawSingleFlatIcicle(roof.left + ic.relX, roof.bottom - 1, ic.width, ic.len);
      }
      ctx.restore();
    }

    function drawRoofSnow(roof) {
      let maxH = 0;
      for (let i = 0; i < roof.bins; i++) {
        if (roof.heights[i] > maxH) maxH = roof.heights[i];
      }

      if (state.showDebugRoofs) {
        ctx.save();
        ctx.strokeStyle = '#7aa2f7';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        for (let i = 0; i < roof.bins; i++) {
          const x = roof.left + i * BIN_SIZE + BIN_SIZE * 0.5;
          const y = roof.top + roof.baseDrop[i];
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
        ctx.restore();
      }

      if (maxH <= 0.55) return;

      let i = 0;
      while (i < roof.bins) {
        while (i < roof.bins && roof.heights[i] <= 0.35) i++;
        if (i >= roof.bins) break;
        const start = Math.max(0, i - 1);
        while (i < roof.bins && roof.heights[i] > 0.35) i++;
        const end = Math.min(roof.bins - 1, i);

        if (end - start >= 2) {
          ctx.save();
          const snowGrad = ctx.createLinearGradient(0, roof.top - maxH, 0, roof.top + 4);
          snowGrad.addColorStop(0, '#ffffff');
          snowGrad.addColorStop(0.75, '#f7fbff');
          snowGrad.addColorStop(1, '#e6f0fa');
          ctx.fillStyle = snowGrad;

          ctx.beginPath();
          const ptsTop = [];
          for (let k = start; k <= end; k++) {
            const x = Math.min(roof.right, roof.left + k * BIN_SIZE + BIN_SIZE * 0.5);
            const baseY = roof.top + roof.baseDrop[k];
            ptsTop.push({ x, y: baseY - roof.heights[k] });
          }

          ctx.moveTo(ptsTop[0].x, roof.top + roof.baseDrop[start] + 0.6);
          ctx.lineTo(ptsTop[0].x, ptsTop[0].y);
          for (let p = 0; p < ptsTop.length - 1; p++) {
            const midX = (ptsTop[p].x + ptsTop[p + 1].x) * 0.5;
            const midY = (ptsTop[p].y + ptsTop[p + 1].y) * 0.5;
            ctx.quadraticCurveTo(ptsTop[p].x, ptsTop[p].y, midX, midY);
          }
          const lastPt = ptsTop[ptsTop.length - 1];
          ctx.lineTo(lastPt.x, lastPt.y);

          for (let k = end; k >= start; k--) {
            const x = Math.min(roof.right, roof.left + k * BIN_SIZE + BIN_SIZE * 0.5);
            const baseY = roof.top + roof.baseDrop[k] + 0.8;
            ctx.lineTo(x, baseY);
          }
          ctx.closePath();
          ctx.fill();
          ctx.restore();
        }
      }
    }

    // ==========================================
    // 7. 主渲染循环（智能媒体避让 + 暂停45秒结霜 + 1.3秒轻快散雾）
    // ==========================================
    function render() {
      if (!state.active || document.fullscreenElement) return;
      if (state.needsPositionSync) syncRoofPositions();

      ctx.clearRect(0, 0, state.vw, state.vh);

      if (state.mediaPlaying) {
        state.frost.lastActiveWallTime = Date.now();
      } else if (!document.hidden && state.autoFrost) {
        const idleWallMs = Date.now() - state.frost.lastActiveWallTime;
        if (!state.frost.manual && !state.frost.melting && !state.frost.pendingOnReturn && idleWallMs >= IDLE_FROST_MS) {
          // 触发前再即时核验一次是否有视频正在播放，确保零误判
          if (!checkActiveMediaPlayback()) {
            startSlowFrost(false);
          } else {
            state.mediaPlaying = true;
            state.frost.lastActiveWallTime = Date.now();
          }
        }
      }

      if (state.frost.opacity < state.frost.target) {
        const step = state.frost.manual ? 0.0045 : 0.0017;
        state.frost.opacity = Math.min(state.frost.target, state.frost.opacity + step);
      } else if (state.frost.opacity > state.frost.target) {
        state.frost.opacity = Math.max(0, state.frost.opacity - 0.012);
        if (state.frost.opacity === 0) {
          state.frost.melting = false;
          state.frost.pendingOnReturn = false;
        }
      }

      if (state.frost.opacity > 0.008) {
        if (state.frost.needsRedraw) {
          refreshFrostDisplay();
        }
        ctx.save();
        ctx.globalAlpha = state.frost.opacity;
        ctx.drawImage(frostDisplayCanvas, 0, 0, state.vw, state.vh);
        ctx.restore();
      }

      const target = targetFlakeCount();
      while (state.flakes.length < target) state.flakes.push(spawnFlake(false));
      if (state.flakes.length > target) state.flakes.length = target;

      state.mouse.vx *= 0.9;
      state.mouse.vy *= 0.9;

      for (let i = 0; i < state.flakes.length; i++) {
        const f = state.flakes[i];
        f.phase += f.swaySpeed;
        f.angle += f.rotSpeed;

        const dx = f.x - state.mouse.x;
        const dy = f.y - state.mouse.y;
        const dist = Math.hypot(dx, dy);
        if (dist < 88 && dist > 1) {
          const force = (1 - dist / 88) * 0.38;
          f.vx += (dx / dist) * force * 0.28 + state.mouse.vx * force * 0.07;
        }
        f.vx *= 0.985;

        f.x += f.vx + Math.sin(f.phase) * f.swayAmp;
        f.y += f.vy;

        let landed = false;
        if (f.y > 16) {
          for (let r = 0; r < state.roofList.length; r++) {
            const roof = state.roofList[r];
            if (f.x >= roof.left + 4 && f.x <= roof.right - 4) {
              for (let g = 0; g < roof.figures.length; g++) {
                const fig = roof.figures[g];
                const fx = roof.left + fig.relX;
                if (Math.abs(f.x - fx) < fig.r1 * 1.1) {
                  const fBin = Math.min(roof.bins - 1, Math.max(0, Math.floor(fig.relX / BIN_SIZE)));
                  const topOfFig = roof.top + roof.baseDrop[fBin] - fig.r1 * 1.8 - (fig.r2 || 0) * 1.8;
                  const botOfFig = roof.top + roof.baseDrop[fBin];
                  if (f.y >= topOfFig && f.y <= botOfFig) {
                    if (fig.r1 < 17.5) {
                      fig.r1 += 0.055;
                      if (fig.r2 > 0) fig.r2 = Math.min(13.5, fig.r2 + 0.038);
                    }
                    landed = true;
                    break;
                  }
                }
              }
              if (landed) break;

              const bin = Math.floor((f.x - roof.left) / BIN_SIZE);
              if (bin >= 1 && bin < roof.bins - 1) {
                const baseY = roof.top + roof.baseDrop[bin];
                const curH = roof.heights[bin];
                const surfaceY = baseY - curH;
                if (f.y >= surfaceY - 1.5 && f.y <= baseY + 4) {
                  if (curH < roof.capProfile[bin]) {
                    const add = f.kind === 'crystal' ? f.r * 0.26 : f.r * 0.42;
                    roof.heights[bin] = Math.min(roof.capProfile[bin], curH + add);
                    roof.heights[bin - 1] += add * 0.38;
                    roof.heights[bin + 1] += add * 0.38;
                  }
                  landed = true;
                  break;
                }
              }
            }
          }
        }

        if (landed || f.y > state.vh + 14 || f.x < -20 || f.x > state.vw + 20) {
          state.flakes[i] = spawnFlake(false);
          continue;
        }
        drawFlake(f);
      }

      for (let i = state.fallingIcicles.length - 1; i >= 0; i--) {
        const ic = state.fallingIcicles[i];
        ic.vy += 0.13;
        ic.x += ic.vx;
        ic.y += ic.vy;
        ic.rot += ic.vRot;
        ic.alpha -= 0.013;

        let shattered = false;
        for (const roof of state.roofList) {
          if (ic.x >= roof.left && ic.x <= roof.right && Math.abs(ic.y - roof.top) < 8 && ic.vy > 1.5) {
            burstSnowAt(ic.x, roof.top, 6);
            shattered = true;
            break;
          }
        }

        if (shattered || ic.alpha <= 0.04 || ic.y > state.vh + 24) {
          state.fallingIcicles.splice(i, 1);
          continue;
        }

        ctx.save();
        ctx.globalAlpha = ic.alpha;
        ctx.translate(ic.x, ic.y);
        ctx.rotate(ic.rot);
        drawSingleFlatIcicle(0, -ic.len * 0.35, ic.width, ic.len);
        ctx.restore();
      }

      for (let i = state.bursts.length - 1; i >= 0; i--) {
        const b = state.bursts[i];
        b.vy += 0.055;
        b.vx *= 0.98;
        b.x += b.vx;
        b.y += b.vy;
        b.alpha -= 0.018;
        if (b.alpha <= 0.03 || b.y > state.vh + 10) {
          state.bursts.splice(i, 1);
          continue;
        }
        const sz = b.r * 2.8;
        ctx.save();
        ctx.globalAlpha = b.alpha;
        ctx.drawImage(puffSprite, b.x - sz * 0.5, b.y - sz * 0.5, sz, sz);
        ctx.restore();
      }

      for (const roof of state.roofList) {
        relaxRoofSnow(roof);
        drawRoofIcicles(roof);
        drawRoofSnow(roof);
        for (const fig of roof.figures) {
          drawFigure(roof, fig);
        }
      }

      if (state.rolling && state.rolling.dragging) {
        const roll = state.rolling;
        const roof = roll.roof;
        const bin = Math.min(roof.bins - 1, Math.max(0, Math.floor(roll.relX / BIN_SIZE)));
        const bx = roof.left + roll.relX;
        const by = roof.top + roof.baseDrop[bin] - roll.radius + 2;

        ctx.save();
        drawSoftSnowball(bx, by, roll.radius * 1.04, roll.radius * 0.96);
        ctx.restore();
      }

      state.rafId = requestAnimationFrame(render);
    }

    // ==========================================
    // 8. 扁平插画风小圆章控制器（保持极简，零多余开关）
    // ==========================================
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const panel = document.createElement('div');
    Object.assign(panel.style, {
      position: 'fixed',
      bottom: '22px',
      right: '18px',
      zIndex: '2147483647',
      display: 'inline-flex',
      alignItems: 'center',
      background: '#f7f5f0',
      color: '#334155',
      border: '1px solid #dde3ea',
      borderRadius: '999px',
      boxShadow: '0 2px 6px rgba(15, 23, 42, 0.08)',
      fontFamily: '"Hiragino Sans GB", "PingFang SC", -apple-system, sans-serif',
      fontSize: '12px',
      userSelect: 'none',
      padding: '3px',
      gap: '2px',
      transition: 'transform 0.22s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.2s ease, right 0.22s ease',
    });

    const badgeBtn = document.createElement('button');
    badgeBtn.type = 'button';
    Object.assign(badgeBtn.style, {
      all: 'unset',
      width: '28px',
      height: '28px',
      borderRadius: '50%',
      background: '#dce8f5',
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      cursor: 'pointer',
      flexShrink: '0',
    });

    const iconSvg = document.createElementNS(SVG_NS, 'svg');
    iconSvg.setAttribute('viewBox', '0 0 24 24');
    iconSvg.setAttribute('width', '18');
    iconSvg.setAttribute('height', '18');

    function svgEl(tag, attrs) {
      const node = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
      return node;
    }
    iconSvg.appendChild(svgEl('circle', { cx: '12', cy: '16.2', r: '5.2', fill: '#ffffff' }));
    iconSvg.appendChild(svgEl('circle', { cx: '12', cy: '9.2', r: '3.8', fill: '#ffffff' }));
    iconSvg.appendChild(svgEl('path', { d: 'M8.5 7.2 A3.6 3.6 0 0 1 15.5 7.2 Z', fill: '#e07a5f' }));
    iconSvg.appendChild(svgEl('circle', { cx: '12', cy: '4.1', r: '1.1', fill: '#ffffff' }));
    iconSvg.appendChild(svgEl('path', { d: 'M9 12.1 Q12 13.4 15 12.1', fill: 'none', stroke: '#e07a5f', 'stroke-width': '2.0', 'stroke-linecap': 'round' }));
    iconSvg.appendChild(svgEl('circle', { cx: '10.7', cy: '8.9', r: '0.75', fill: '#334155' }));
    iconSvg.appendChild(svgEl('circle', { cx: '13.3', cy: '8.9', r: '0.75', fill: '#334155' }));
    badgeBtn.appendChild(iconSvg);
    panel.appendChild(badgeBtn);

    const drawer = document.createElement('div');
    Object.assign(drawer.style, {
      display: 'none',
      alignItems: 'center',
      gap: '2px',
      padding: '0 4px 0 2px',
    });
    panel.appendChild(drawer);

    function applyPanelVisualState() {
      if (document.fullscreenElement) {
        panel.style.display = 'none';
        return;
      }
      panel.style.display = 'inline-flex';

      if (!state.active) {
        drawer.style.display = 'none';
        panel.style.left = 'auto';
        panel.style.right = '0px';
        panel.style.borderTopRightRadius = '0';
        panel.style.borderBottomRightRadius = '0';
        panel.style.transform = state.dockHover ? 'translateX(0)' : 'translateX(22px)';
        panel.style.opacity = state.dockHover ? '0.96' : '0.45';
        badgeBtn.title = '点击唤醒这场雪（或双击 Shift）';
      } else {
        panel.style.borderRadius = '999px';
        if (panel.style.left === 'auto' || !panel.style.left) {
          panel.style.right = '18px';
        }
        panel.style.transform = 'translateX(0)';
        panel.style.opacity = '1';
        drawer.style.display = state.collapsed ? 'none' : 'inline-flex';
        badgeBtn.title = '点积雪堆百变小雪人（再点换帽子）· 按住积雪推雪球 · 扫卡片底沿敲冰凌帘';
      }
    }

    panel.addEventListener('mouseenter', () => {
      state.dockHover = true;
      if (!state.active) applyPanelVisualState();
    });
    panel.addEventListener('mouseleave', () => {
      state.dockHover = false;
      if (!state.active) applyPanelVisualState();
    });

    function makeFlatBtn(label, title, onClick) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = label;
      btn.title = title;
      Object.assign(btn.style, {
        all: 'unset',
        cursor: 'pointer',
        padding: '3px 7px',
        borderRadius: '999px',
        fontSize: '11.5px',
        fontWeight: '500',
        color: '#475569',
        transition: 'background 0.12s, color 0.12s',
      });
      btn.addEventListener('mouseenter', () => {
        if (btn.dataset.active !== '1') btn.style.background = '#eae6df';
      });
      btn.addEventListener('mouseleave', () => {
        btn.style.background = btn.dataset.active === '1' ? '#dce7f3' : 'transparent';
      });
      btn.addEventListener('click', onClick);
      drawer.appendChild(btn);
      return btn;
    }

    const modeOrder = ['normal', 'light', 'heavy', 'paused'];
    const modeText = { normal: '小雪', light: '微雪', heavy: '大雪', paused: '停雪' };
    const modeBtn = makeFlatBtn(modeText[state.mode] || '小雪', '切换下雪量', () => {
      const next = modeOrder[(modeOrder.indexOf(state.mode) + 1) % modeOrder.length];
      state.mode = next;
      storage.set('snow_mode', next);
      modeBtn.textContent = modeText[next];
    });

    function toggleFrostAction() {
      if (!state.active) toggleActive(true);
      if (state.frost.target > 0 || state.frost.opacity > 0.2) {
        startSlowMelt();
      } else {
        startSlowFrost(true);
      }
    }

    makeFlatBtn('哈气', '屏幕缓慢结起白雾：按下触控板或鼠标左键拖动即可画出薄水痕笔迹（再点一次或敲键盘轻快散去）', toggleFrostAction);

    function syncSoundBtnUI() {
      soundBtn.textContent = state.soundOn ? '铃响' : '静音';
      soundBtn.dataset.active = state.soundOn ? '1' : '0';
      soundBtn.style.background = state.soundOn ? '#dce7f3' : 'transparent';
      soundBtn.style.color = state.soundOn ? '#1e3a8a' : '#475569';
    }

    const soundBtn = makeFlatBtn(state.soundOn ? '铃响' : '静音', '开启/关闭扫冰凌风铃琶音与捏雪声', () => {
      state.soundOn = !state.soundOn;
      storage.set('snow_sound', state.soundOn);
      syncSoundBtnUI();
      if (state.soundOn) playIcicleChime(0.35);
    });
    syncSoundBtnUI();

    makeFlatBtn('拂雪', '抖落所有积雪、冰凌并散去雾气', () => {
      startSlowMelt();
      for (const roof of state.roofList) shedSnowFromRoof(roof, 0.94, 0.5);
    });

    makeFlatBtn('贴边', '暂停下雪并缩进屏幕右边缘', () => {
      toggleActive(false);
    });

    document.documentElement.appendChild(panel);
    applyPanelVisualState();

    let panelDrag = null;
    const onBadgePointerDown = (e) => {
      if (!state.active || e.button !== 0) return;
      const rect = panel.getBoundingClientRect();
      panelDrag = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        dx: e.clientX - rect.left,
        dy: e.clientY - rect.top,
        moved: false,
      };
      e.preventDefault();
    };

    const onPanelPointerMove = (e) => {
      if (!panelDrag || e.pointerId !== panelDrag.pointerId) return;
      if (Math.hypot(e.clientX - panelDrag.startX, e.clientY - panelDrag.startY) > 4) {
        panelDrag.moved = true;
      }
      if (panelDrag.moved) {
        panel.style.right = 'auto';
        panel.style.bottom = 'auto';
        panel.style.left = `${Math.max(8, Math.min(state.vw - panel.offsetWidth - 8, e.clientX - panelDrag.dx))}px`;
        panel.style.top = `${Math.max(8, Math.min(state.vh - panel.offsetHeight - 8, e.clientY - panelDrag.dy))}px`;
      }
    };

    const onPanelPointerUp = (e) => {
      if (!panelDrag || e.pointerId !== panelDrag.pointerId) return;
      if (!panelDrag.moved) {
        state.collapsed = !state.collapsed;
        applyPanelVisualState();
      }
      panelDrag = null;
    };

    badgeBtn.addEventListener('pointerdown', onBadgePointerDown);
    badgeBtn.addEventListener('click', () => {
      if (!state.active) toggleActive(true);
    });

    // ==========================================
    // 9. 生命周期、菜单通信与全局事件绑定
    // ==========================================
    function toggleActive(nextState = !state.active, rememberForHost = false) {
      state.active = nextState;
      if (rememberForHost) storage.set(hostKey, !state.active);
      canvas.style.display = state.active && !document.fullscreenElement ? 'block' : 'none';
      if (state.active) {
        state.collapsed = true;
        state.frost.lastActiveWallTime = Date.now();
        applyPanelVisualState();
        scanRoofs();
        cancelAnimationFrame(state.rafId);
        state.rafId = requestAnimationFrame(render);
      } else {
        finishFrostStroke();
        cancelAnimationFrame(state.rafId);
        applyPanelVisualState();
      }
    }

    function toggleAutoFrostPref() {
      state.autoFrost = !state.autoFrost;
      storage.set('auto_frost', state.autoFrost);
      if (!state.autoFrost && !state.frost.manual && (state.frost.opacity > 0 || state.frost.target > 0)) {
        startSlowMelt();
      }
      state.frost.lastActiveWallTime = Date.now();
    }

    function snapshotStatus() {
      return {
        active: state.active,
        autoFrost: state.autoFrost,
        soundOn: state.soundOn,
        showDebugRoofs: state.showDebugRoofs,
        mediaPlaying: state.mediaPlaying,
      };
    }

    // A) Chrome Extension Popup 消息接口
    const onChromeMessage = (msg, _sender, sendResponse) => {
      if (!msg || msg.type !== 'SNOW_EAVES_CMD') return;
      if (msg.cmd === 'get_status') {
        sendResponse({ state: snapshotStatus() });
      } else if (msg.cmd === 'toggle') {
        toggleActive(!state.active);
        sendResponse({ msg: state.active ? '已唤醒这场雪' : '已缩至屏幕右边缘休眠', state: snapshotStatus() });
      } else if (msg.cmd === 'frost') {
        toggleFrostAction();
        sendResponse({
          msg: state.frost.target > 0 ? '玻璃正在慢慢起雾，按下拖动即可画画' : '雾气正在散去',
          state: snapshotStatus(),
        });
      } else if (msg.cmd === 'shed') {
        startSlowMelt();
        for (const roof of state.roofList) shedSnowFromRoof(roof, 0.94, 0.5);
        sendResponse({ msg: '已抖落屋檐积雪与冰凌', state: snapshotStatus() });
      } else if (msg.cmd === 'debug_roofs') {
        if (!state.active) toggleActive(true);
        state.showDebugRoofs = !state.showDebugRoofs;
        scanRoofs();
        sendResponse({
          msg: state.showDebugRoofs ? '已开启屋檐圆角透视线' : '已关闭屋檐透视线',
          state: snapshotStatus(),
        });
      } else if (msg.cmd === 'sound') {
        state.soundOn = !state.soundOn;
        storage.set('snow_sound', state.soundOn);
        syncSoundBtnUI();
        if (state.soundOn) playIcicleChime(0.35);
        sendResponse({ msg: state.soundOn ? '风铃音效已开启' : '已切换为静音', state: snapshotStatus() });
      } else if (msg.cmd === 'toggle_auto_frost') {
        toggleAutoFrostPref();
        sendResponse({
          msg: state.autoFrost ? '已开启智能起雾（播放音视频时避让，暂停45秒结雾）' : '已关闭冷场自动起雾（仍可手动点哈气）',
          state: snapshotStatus(),
        });
      } else if (msg.cmd === 'toggle_host') {
        toggleActive(!state.active, true);
        sendResponse({
          msg: state.active
            ? `已记住：在 ${location.hostname} 默认开启`
            : `已记住：在 ${location.hostname} 默认休眠`,
          state: snapshotStatus(),
        });
      }
    };

    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
        chrome.runtime.onMessage.addListener(onChromeMessage);
      }
    } catch (_) {}

    // B) Tampermonkey 油猴菜单命令接口
    try {
      if (typeof GM_registerMenuCommand === 'function') {
        GM_registerMenuCommand('❄️ 切换下雪 / 贴边休眠 (双击 Shift)', () => toggleActive(!state.active));
        GM_registerMenuCommand('🌫️ 切换冷场自动起雾 (智能音视频避让 / 关闭)', () => {
          toggleAutoFrostPref();
        });
        GM_registerMenuCommand('🔍 切换屋檐圆角识别辅助线', () => {
          state.showDebugRoofs = !state.showDebugRoofs;
          scanRoofs();
        });
        GM_registerMenuCommand(`📌 切换「${location.hostname}」默认开启状态`, () => {
          toggleActive(!state.active, true);
        });
      }
    } catch (_) {}

    const onScrollOrResize = () => {
      if (state.vw !== window.innerWidth || state.vh !== window.innerHeight) resizeCanvas();
      state.needsPositionSync = true;
      if (state.frost.opacity > 0 || state.frost.target > 0) startSlowMelt();
      else state.frost.lastActiveWallTime = Date.now();
    };

    const onFullscreenChange = () => {
      if (document.fullscreenElement) {
        canvas.style.display = 'none';
        panel.style.display = 'none';
        cancelAnimationFrame(state.rafId);
      } else {
        state.frost.lastActiveWallTime = Date.now();
        applyPanelVisualState();
        if (state.active) {
          canvas.style.display = 'block';
          cancelAnimationFrame(state.rafId);
          state.rafId = requestAnimationFrame(render);
        }
      }
    };

    const onKeyDown = (e) => {
      if (state.frost.opacity > 0 || state.frost.target > 0) startSlowMelt();
      else state.frost.lastActiveWallTime = Date.now();

      if (e.ctrlKey && e.shiftKey && e.code === 'KeyS') {
        e.preventDefault();
        toggleActive();
      }
    };

    let lastShiftTime = 0;
    const onKeyUp = (e) => {
      const activeEl = document.activeElement;
      const isTyping =
        activeEl &&
        (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.isContentEditable);
      if (isTyping) return;

      if (e.key === 'Shift' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        const now = Date.now();
        if (now - lastShiftTime < 300) {
          toggleActive();
          lastShiftTime = 0;
        } else {
          lastShiftTime = now;
        }
      } else {
        lastShiftTime = 0;
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    document.addEventListener('play', onMediaPlayEvent, { capture: true, passive: true });
    document.addEventListener('playing', onMediaPlayEvent, { capture: true, passive: true });
    document.addEventListener('pause', onMediaPauseOrEndedEvent, { capture: true, passive: true });
    document.addEventListener('ended', onMediaPauseOrEndedEvent, { capture: true, passive: true });
    window.addEventListener('pointerdown', onPointerDown, { capture: true });
    window.addEventListener('pointermove', onPointerMove, { capture: true, passive: true });
    window.addEventListener('pointerup', onPointerUp, { capture: true });
    window.addEventListener('pointercancel', onPointerUp, { capture: true });
    window.addEventListener('pointermove', onPanelPointerMove, { passive: true });
    window.addEventListener('pointerup', onPanelPointerUp);
    window.addEventListener('dragstart', onDragOrSelectStart, { capture: true });
    window.addEventListener('selectstart', onDragOrSelectStart, { capture: true });
    window.addEventListener('click', onClickCapture, { capture: true });
    window.addEventListener('dblclick', onDblClickCapture, { capture: true });
    window.addEventListener('scroll', onScrollOrResize, { passive: true, capture: true });
    window.addEventListener('resize', onScrollOrResize, { passive: true });
    document.addEventListener('fullscreenchange', onFullscreenChange);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);

    if (state.active) {
      scanRoofs();
      state.rafId = requestAnimationFrame(render);
    }
    state.scanTimer = window.setInterval(scanRoofs, 1300);

    window.__SNOW_EAVES_CLEANUP__ = () => {
      cancelAnimationFrame(state.rafId);
      clearInterval(state.scanTimer);
      if (audioCtx) audioCtx.close().catch(() => {});
      try {
        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
          chrome.runtime.onMessage.removeListener(onChromeMessage);
        }
      } catch (_) {}
      document.removeEventListener('visibilitychange', onVisibilityChange);
      document.removeEventListener('play', onMediaPlayEvent, { capture: true });
      document.removeEventListener('playing', onMediaPlayEvent, { capture: true });
      document.removeEventListener('pause', onMediaPauseOrEndedEvent, { capture: true });
      document.removeEventListener('ended', onMediaPauseOrEndedEvent, { capture: true });
      window.removeEventListener('pointerdown', onPointerDown, { capture: true });
      window.removeEventListener('pointermove', onPointerMove, { capture: true });
      window.removeEventListener('pointerup', onPointerUp, { capture: true });
      window.removeEventListener('pointercancel', onPointerUp, { capture: true });
      window.removeEventListener('pointermove', onPanelPointerMove);
      window.removeEventListener('pointerup', onPanelPointerUp);
      window.removeEventListener('dragstart', onDragOrSelectStart, { capture: true });
      window.removeEventListener('selectstart', onDragOrSelectStart, { capture: true });
      window.removeEventListener('click', onClickCapture, { capture: true });
      window.removeEventListener('dblclick', onDblClickCapture, { capture: true });
      window.removeEventListener('scroll', onScrollOrResize, { capture: true });
      window.removeEventListener('resize', onScrollOrResize);
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      canvas.remove();
      panel.remove();
    };
  }

  storage.getAll({ [hostKey]: false, snow_mode: 'normal', snow_sound: false, auto_frost: true }, boot);
})();
