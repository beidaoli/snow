// ==UserScript==
// @name         冬日网页雪檐 · Winter Snow Eaves
// @namespace    https://tampermonkey.net/winter-snow-eaves
// @version      2.1.0
// @description  自动识别网页卡片、输入框与按钮圆角积雪，支持鼠标扫雪、滚动甩雪、堆插画风小雪人与贴边收纳
// @author       Gemini & You
// @match        *://*/*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// ==/UserScript==

(() => {
  'use strict';

  // 1. 仅在顶层窗口运行，跳过嵌套 iframe 广告或编辑器子框
  if (window.top !== window.self) return;

  // 若控制台或旧版本已挂载实例，先平滑清理
  if (window.__SNOW_EAVES_CLEANUP__) {
    window.__SNOW_EAVES_CLEANUP__();
  }

  // 读取按域名保存的停用名单与偏好（油猴环境下持久化，普通控制台降级为内存态）
  const storage = {
    get(key, fallback) {
      try {
        if (typeof GM_getValue === 'function') return GM_getValue(key, fallback);
      } catch (_) {}
      return fallback;
    },
    set(key, val) {
      try {
        if (typeof GM_setValue === 'function') GM_setValue(key, val);
      } catch (_) {}
    },
  };

  const hostKey = `disabled_host:${location.hostname}`;
  const initiallyDocked = Boolean(storage.get(hostKey, false));

  const BIN_SIZE = 3;
  const MAX_SNOW_HEIGHT = 22;
  const SCARF_COLORS = ['#e07a5f', '#5e81ac', '#81b29a', '#d4a373', '#b5838d'];

  const state = {
    active: !initiallyDocked, // active=false 时进入右侧贴边休眠态
    collapsed: true,          // 默认收起为小雪人圆徽章
    dockHover: false,
    mode: storage.get('snow_mode', 'normal'), // 'light' | 'normal' | 'heavy' | 'paused'
    showDebugRoofs: false,
    dpr: Math.min(window.devicePixelRatio || 1, 2),
    vw: window.innerWidth,
    vh: window.innerHeight,
    flakes: [],
    bursts: [],
    roofMap: new Map(),
    roofList: [],
    mouse: { x: -999, y: -999, vx: 0, vy: 0, lastX: -999, lastY: -999 },
    needsPositionSync: false,
    rafId: 0,
    scanTimer: 0,
  };

  // 2. 创建全屏事件穿透画布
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

  function resizeCanvas() {
    state.vw = window.innerWidth;
    state.vh = window.innerHeight;
    state.dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.floor(state.vw * state.dpr);
    canvas.height = Math.floor(state.vh * state.dpr);
    ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
    state.needsPositionSync = true;
  }
  resizeCanvas();

  // 3. 视觉边界与圆角屋檐探测（排除无边框内嵌编辑区）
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

    if (isInnerEditableWithoutBox(el, hasVisualBorder, hasShadow, hasDistinctBg)) {
      return false;
    }
    if (!hasVisualBorder && !hasShadow && !hasDistinctBg) {
      return false;
    }

    // 跳过大卡片肚子里的同宽子分区，只保留最外层真实卡片外壳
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
    const rawL = parseFloat(style.borderTopLeftRadius) || 0;
    const rawR = parseFloat(style.borderTopRightRadius) || 0;
    return {
      rL: Math.min(maxR, Math.max(0, rawL)),
      rR: Math.min(maxR, Math.max(0, rawR)),
    };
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
    const { rL, rR } = parseCornerRadii(style, rect);
    const bins = Math.max(6, Math.ceil(rect.width / BIN_SIZE));
    const existing = state.roofMap.get(el);

    if (existing) {
      const sizeChanged = Math.abs(existing.bins - bins) > 3;
      const radiusChanged = Math.abs(existing.rL - rL) > 1 || Math.abs(existing.rR - rR) > 1;
      existing.left = rect.left;
      existing.right = rect.right;
      existing.top = rect.top;
      existing.width = rect.width;
      existing.rL = rL;
      existing.rR = rR;
      existing.lastSeen = performance.now();

      if (sizeChanged) {
        const nextHeights = new Float32Array(bins);
        const ratio = existing.bins / bins;
        for (let i = 0; i < bins; i++) {
          nextHeights[i] = existing.heights[Math.min(existing.bins - 1, Math.floor(i * ratio))] || 0;
        }
        existing.heights = nextHeights;
        existing.bins = bins;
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
      width: rect.width,
      rL,
      rR,
      bins,
      seed: Math.random() * Math.PI * 2,
      heights: new Float32Array(bins),
      baseDrop: new Float32Array(bins),
      capProfile: new Float32Array(bins),
      snowmen: [],
      lastSeen: performance.now(),
    };
    rebuildBaseProfile(roof);
    state.roofMap.set(el, roof);
    return roof;
  }

  function scanRoofs() {
    if (!state.active || document.fullscreenElement) return;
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
      roof.width = rect.width;

      if (dist > 42) {
        shedSnowFromRoof(roof, Math.min(0.65, dist / 190), dy * 0.07);
      }
    }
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
    if (ratio > 0.85) roof.snowmen.length = 0;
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
  }

  // 4. 离屏柔边微雪絮 + 纤细六角冰晶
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

  // 5. 鼠标扫雪与堆雪人交互
  window.addEventListener(
    'mousemove',
    (e) => {
      if (!state.active) return;
      if (state.mouse.lastX > -900) {
        state.mouse.vx = (e.clientX - state.mouse.lastX) * 0.32;
        state.mouse.vy = (e.clientY - state.mouse.lastY) * 0.32;
      }
      state.mouse.x = state.mouse.lastX = e.clientX;
      state.mouse.y = state.mouse.lastY = e.clientY;

      const speed = Math.hypot(state.mouse.vx, state.mouse.vy);
      if (speed > 4.5) {
        for (const roof of state.roofList) {
          if (e.clientX >= roof.left && e.clientX <= roof.right) {
            const bin = Math.floor((e.clientX - roof.left) / BIN_SIZE);
            if (bin < 0 || bin >= roof.bins) continue;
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
      }
    },
    { passive: true }
  );

  function findSnowHit(clientX, clientY, forceAlt) {
    for (const roof of state.roofList) {
      const margin = Math.max(8, Math.min(roof.rL, roof.rR) * 0.35);
      if (clientX < roof.left + margin || clientX > roof.right - margin) continue;

      for (let i = 0; i < roof.snowmen.length; i++) {
        const sm = roof.snowmen[i];
        const bin = Math.min(roof.bins - 1, Math.max(0, Math.floor(sm.relX / BIN_SIZE)));
        const sx = roof.left + sm.relX;
        const sy = roof.top + roof.baseDrop[bin] - 11 * sm.scale;
        if (Math.hypot(clientX - sx, clientY - sy) < 19) {
          return { roof, snowmanIndex: i };
        }
      }

      const bin = Math.min(roof.bins - 1, Math.max(0, Math.floor((clientX - roof.left) / BIN_SIZE)));
      const snowH = roof.heights[bin] || 0;
      const baseY = roof.top + roof.baseDrop[bin];
      const hitSnow = snowH >= 2.5 && clientY >= baseY - snowH - 14 && clientY <= baseY + 3;
      const hitAltEdge = forceAlt && clientY >= baseY - 24 && clientY <= baseY + 10;

      if (hitSnow || hitAltEdge) {
        return { roof, snowmanIndex: -1, bin };
      }
    }
    return null;
  }

  function explodeSnowman(roof, sm) {
    const bin = Math.min(roof.bins - 1, Math.max(0, Math.floor(sm.relX / BIN_SIZE)));
    const cx = roof.left + sm.relX;
    const cy = roof.top + roof.baseDrop[bin] - 10;
    for (let i = 0; i < 22; i++) {
      const ang = Math.random() * Math.PI * 2;
      const spd = 0.6 + Math.random() * 2.2;
      state.bursts.push({
        x: cx,
        y: cy,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd - 1.0,
        r: 1.0 + Math.random() * 1.4,
        alpha: 0.85,
      });
    }
  }

  window.addEventListener(
    'click',
    (e) => {
      if (!state.active || panel.contains(e.target)) return;
      const hit = findSnowHit(e.clientX, e.clientY, e.altKey);
      if (!hit) return;

      e.stopPropagation();
      e.preventDefault();

      const { roof, snowmanIndex, bin } = hit;
      if (snowmanIndex >= 0) {
        const sm = roof.snowmen[snowmanIndex];
        if (sm.stage < 3) sm.stage += 1;
        sm.wobbleV = 0.3;
      } else if (roof.snowmen.length < 6) {
        for (let k = -4; k <= 4; k++) {
          const idx = bin + k;
          if (idx >= 0 && idx < roof.bins) {
            roof.heights[idx] = Math.max(2.0, roof.heights[idx] * 0.75);
          }
        }
        roof.snowmen.push({
          relX: e.clientX - roof.left,
          stage: 1,
          scale: 0.86 + Math.random() * 0.22,
          wobble: 0,
          wobbleV: 0.24,
          scarf: SCARF_COLORS[Math.floor(Math.random() * SCARF_COLORS.length)],
          dir: Math.random() < 0.5 ? 1 : -1,
        });
      }
    },
    true
  );

  window.addEventListener(
    'dblclick',
    (e) => {
      if (!state.active || panel.contains(e.target)) return;
      const hit = findSnowHit(e.clientX, e.clientY, false);
      if (hit && hit.snowmanIndex >= 0) {
        e.stopPropagation();
        e.preventDefault();
        const [removed] = hit.roof.snowmen.splice(hit.snowmanIndex, 1);
        explodeSnowman(hit.roof, removed);
      }
    },
    true
  );

  // 6. 绘制插画风雪人与圆角贴合雪层
  function drawSnowman(roof, sm) {
    const bin = Math.min(roof.bins - 1, Math.max(0, Math.floor(sm.relX / BIN_SIZE)));
    const baseSnow = roof.heights[bin] || 0;
    const baseY = roof.top + roof.baseDrop[bin];
    const x = roof.left + sm.relX;
    const y = baseY - baseSnow * 0.45 + 1;

    sm.wobbleV += -sm.wobble * 0.17;
    sm.wobbleV *= 0.84;
    sm.wobble += sm.wobbleV;

    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(sm.wobble);
    ctx.scale(sm.scale, sm.scale);

    ctx.lineWidth = 1.25;
    ctx.strokeStyle = '#64748b';
    ctx.fillStyle = '#fdfcfb';

    const r1 = 8.2;
    ctx.beginPath();
    ctx.ellipse(0, -r1 + 1.8, r1 * 1.08, r1 * 0.94, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    if (sm.stage >= 2) {
      const r2 = 5.9;
      const headY = -r1 * 1.85 - r2 + 3.2;

      if (sm.stage >= 3) {
        ctx.save();
        ctx.strokeStyle = '#8c6239';
        ctx.lineWidth = 1.35;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(-r1 + 0.5, -r1 - 0.5);
        ctx.lineTo(-r1 - 5.5, -r1 - 5);
        ctx.moveTo(r1 - 0.5, -r1 - 0.5);
        ctx.lineTo(r1 + 5.5, -r1 - 4.5);
        ctx.stroke();
        ctx.restore();
      }

      ctx.beginPath();
      ctx.ellipse(0, headY, r2 * 1.05, r2 * 0.96, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      if (sm.stage >= 3) {
        ctx.save();
        ctx.strokeStyle = sm.scarf;
        ctx.lineCap = 'round';
        ctx.lineWidth = 3.0;
        ctx.beginPath();
        ctx.moveTo(-4.8, headY + r2 - 0.8);
        ctx.quadraticCurveTo(0, headY + r2 + 1.4, 4.8, headY + r2 - 0.8);
        ctx.stroke();
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.moveTo(2.4 * sm.dir, headY + r2 + 0.2);
        ctx.lineTo(4.2 * sm.dir, headY + r2 + 6.2);
        ctx.stroke();
        ctx.restore();

        ctx.fillStyle = 'rgba(244, 162, 158, 0.55)';
        ctx.beginPath();
        ctx.arc(-3.5, headY + 1.1, 1.3, 0, Math.PI * 2);
        ctx.arc(3.5, headY + 1.1, 1.3, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = '#334155';
        ctx.beginPath();
        ctx.arc(-2.1, headY - 0.8, 1.0, 0, Math.PI * 2);
        ctx.arc(2.1, headY - 0.8, 1.0, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = '#e76f51';
        ctx.beginPath();
        ctx.moveTo(0, headY + 0.3);
        ctx.lineTo(5.0 * sm.dir, headY + 1.5);
        ctx.lineTo(0, headY + 2.4);
        ctx.closePath();
        ctx.fill();
      }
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
        ctx.fillStyle = '#f8fafc';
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

        ctx.strokeStyle = 'rgba(148, 163, 184, 0.42)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(ptsTop[0].x, ptsTop[0].y);
        for (let p = 0; p < ptsTop.length - 1; p++) {
          const midX = (ptsTop[p].x + ptsTop[p + 1].x) * 0.5;
          const midY = (ptsTop[p].y + ptsTop[p + 1].y) * 0.5;
          ctx.quadraticCurveTo(ptsTop[p].x, ptsTop[p].y, midX, midY);
        }
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  function render() {
    if (!state.active || document.fullscreenElement) return;
    if (state.needsPositionSync) syncRoofPositions();

    ctx.clearRect(0, 0, state.vw, state.vh);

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
      drawRoofSnow(roof);
      for (const sm of roof.snowmen) {
        drawSnowman(roof, sm);
      }
    }

    state.rafId = requestAnimationFrame(render);
  }

  // 7. 扁平插画风小圆章 + 贴边半透明小耳朵收纳模式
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
    border: '1.5px solid #cbd5e1',
    borderRadius: '999px',
    boxShadow: '0 2px 0 #cbd5e1',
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
    background: '#e8eef5',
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
  iconSvg.appendChild(svgEl('circle', { cx: '12', cy: '15.5', r: '5.2', fill: '#ffffff', stroke: '#475569', 'stroke-width': '1.5' }));
  iconSvg.appendChild(svgEl('circle', { cx: '12', cy: '8.2', r: '3.8', fill: '#ffffff', stroke: '#475569', 'stroke-width': '1.5' }));
  iconSvg.appendChild(svgEl('path', { d: 'M9 11.2 Q12 12.6 15 11.2', fill: 'none', stroke: '#e07a5f', 'stroke-width': '2.1', 'stroke-linecap': 'round' }));
  iconSvg.appendChild(svgEl('circle', { cx: '10.7', cy: '7.8', r: '0.8', fill: '#334155' }));
  iconSvg.appendChild(svgEl('circle', { cx: '13.3', cy: '7.8', r: '0.8', fill: '#334155' }));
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
      // 贴边休眠态：缩进屏幕最右侧，只露 10px 半透明小耳朵，鼠标移过去探出头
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
      badgeBtn.title = '点击展开/收起工具栏 · 按住可拖拽位置 · 双击 Shift 快速贴边休眠';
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
      padding: '3px 8px',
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

  const roofBtn = makeFlatBtn('屋檐', '查看识别出的圆角屋檐线', () => {
    state.showDebugRoofs = !state.showDebugRoofs;
    roofBtn.dataset.active = state.showDebugRoofs ? '1' : '0';
    roofBtn.style.background = state.showDebugRoofs ? '#dce7f3' : 'transparent';
    roofBtn.style.color = state.showDebugRoofs ? '#1e3a8a' : '#475569';
    scanRoofs();
  });

  makeFlatBtn('拂雪', '抖落所有卡片上的积雪', () => {
    for (const roof of state.roofList) shedSnowFromRoof(roof, 0.94, 0.5);
  });

  makeFlatBtn('贴边', '暂停下雪并缩进屏幕右边缘（鼠标移到右边缘即可点醒）', () => {
    toggleActive(false);
  });

  document.documentElement.appendChild(panel);
  applyPanelVisualState();

  // 拖拽与点击展开/唤醒逻辑
  let dragState = null;
  badgeBtn.addEventListener('mousedown', (e) => {
    if (!state.active) return; // 贴边态直接交给 click 唤醒
    const rect = panel.getBoundingClientRect();
    dragState = {
      startX: e.clientX,
      startY: e.clientY,
      dx: e.clientX - rect.left,
      dy: e.clientY - rect.top,
      moved: false,
    };
    e.preventDefault();
  });

  window.addEventListener('mousemove', (e) => {
    if (!dragState) return;
    if (Math.hypot(e.clientX - dragState.startX, e.clientY - dragState.startY) > 4) {
      dragState.moved = true;
    }
    if (dragState.moved) {
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
      panel.style.left = `${Math.max(8, Math.min(state.vw - panel.offsetWidth - 8, e.clientX - dragState.dx))}px`;
      panel.style.top = `${Math.max(8, Math.min(state.vh - panel.offsetHeight - 8, e.clientY - dragState.dy))}px`;
    }
  });

  window.addEventListener('mouseup', () => {
    if (!dragState) return;
    if (!dragState.moved) {
      state.collapsed = !state.collapsed;
      applyPanelVisualState();
    }
    dragState = null;
  });

  badgeBtn.addEventListener('click', () => {
    if (!state.active) {
      toggleActive(true);
    }
  });

  // 8. 开关状态、全屏避让、无冲突手势与油猴菜单
  function toggleActive(nextState = !state.active, rememberForHost = false) {
    state.active = nextState;
    if (rememberForHost) {
      storage.set(hostKey, !state.active);
    }
    canvas.style.display = state.active && !document.fullscreenElement ? 'block' : 'none';
    if (state.active) {
      state.collapsed = true;
      applyPanelVisualState();
      scanRoofs();
      cancelAnimationFrame(state.rafId);
      state.rafId = requestAnimationFrame(render);
    } else {
      cancelAnimationFrame(state.rafId);
      applyPanelVisualState();
    }
  }

  // 油猴右上角插件菜单命令
  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('❄️ 切换下雪 / 贴边休眠 (双击 Shift)', () => toggleActive(!state.active));
    GM_registerMenuCommand(`📌 切换「${location.hostname}」默认开启状态`, () => {
      const nextActive = !state.active;
      toggleActive(nextActive, true);
    });
  }

  const onScrollOrResize = () => {
    if (state.vw !== window.innerWidth || state.vh !== window.innerHeight) resizeCanvas();
    state.needsPositionSync = true;
  };

  const onFullscreenChange = () => {
    if (document.fullscreenElement) {
      canvas.style.display = 'none';
      panel.style.display = 'none';
      cancelAnimationFrame(state.rafId);
    } else {
      applyPanelVisualState();
      if (state.active) {
        canvas.style.display = 'block';
        cancelAnimationFrame(state.rafId);
        state.rafId = requestAnimationFrame(render);
      }
    }
  };

  // 快捷键 1：Ctrl + Shift + S（极少与其他插件冲突）
  const onKeyDown = (e) => {
    if (e.ctrlKey && e.shiftKey && e.code === 'KeyS') {
      e.preventDefault();
      toggleActive();
    }
  };

  // 快捷键 2：非输入框焦点时，双击 Shift 键切换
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
    window.removeEventListener('scroll', onScrollOrResize, { capture: true });
    window.removeEventListener('resize', onScrollOrResize);
    document.removeEventListener('fullscreenchange', onFullscreenChange);
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('keyup', onKeyUp);
    canvas.remove();
    panel.remove();
  };
})();
