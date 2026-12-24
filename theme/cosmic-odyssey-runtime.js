/**
 * Cosmic Odyssey · 星际漫游 — Renderer Runtime Engine
 * Accepts payload: { version, css, config, backgrounds, prevTheme }
 */
((payload) => {
  const STATE_KEY = "__COSMIC_ODYSSEY_RUNTIME__";
  const STYLE_ID = "cosmic-odyssey-style";
  const STAGE_ID = "cosmic-odyssey-stage";
  const POPOVER_ID = "cosmic-odyssey-popover";

  const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[ch]));

  let disposed = false;

  const cleanupPrevious = () => {
    const prev = globalThis[STATE_KEY];
    if (!prev) return;
    try {
      if (typeof prev.dispose === "function") prev.dispose();
      if (prev.rafId) cancelAnimationFrame(prev.rafId);
      if (prev.observer) prev.observer.disconnect();
      if (prev.obsFrame) cancelAnimationFrame(prev.obsFrame);
      if (prev.healthTimer) clearTimeout(prev.healthTimer);
      if (prev.onResize) window.removeEventListener("resize", prev.onResize);
      if (prev.onPointerMove) window.removeEventListener("pointermove", prev.onPointerMove);
      if (prev.onPointerDown) window.removeEventListener("pointerdown", prev.onPointerDown);
      if (prev.onPointerLeave) document.removeEventListener("pointerleave", prev.onPointerLeave);
      if (prev.onKeyDown) window.removeEventListener("keydown", prev.onKeyDown);
      if (prev.onVisibility) document.removeEventListener("visibilitychange", prev.onVisibility);
      if (prev.onFocus) window.removeEventListener("focus", prev.onFocus);
      if (prev.onBlur) window.removeEventListener("blur", prev.onBlur);
      if (prev.reducedQuery && prev.onReduced) {
        try { prev.reducedQuery.removeEventListener("change", prev.onReduced); } catch {}
      }
      if (prev.blobUrls) {
        for (const u of Object.values(prev.blobUrls)) {
          try { URL.revokeObjectURL(u); } catch {}
        }
      }
    } catch {}
    document.getElementById(STYLE_ID)?.remove();
    document.getElementById(STAGE_ID)?.remove();
    document.getElementById(POPOVER_ID)?.remove();
    delete globalThis[STATE_KEY];
  };

  const restoreNative = (reason) => {
    disposed = true;
    const prevTheme = globalThis.__COSMIC_ODYSSEY_PREV_THEME__;
    cleanupPrevious();
    const root = document.documentElement;
    delete root.dataset.cosmicOdyssey;
    delete root.dataset.cosmicPage;
    delete root.dataset.cosmicScope;
    delete root.dataset.cosmicIntensity;
    if (prevTheme !== undefined) {
      if (prevTheme === null) root.removeAttribute("data-theme");
      else root.setAttribute("data-theme", prevTheme);
    }
    root.style.removeProperty("color-scheme");
    if (reason) {
      console.warn("[Cosmic Odyssey] Auto-restored native UI:", reason);
    }
  };

  // Expose clean restore hook for manager/watchdog
  globalThis.__COSMIC_ODYSSEY_RESTORE__ = restoreNative;

  if (!payload || payload.action === "restore") {
    delete globalThis.__COSMIC_ODYSSEY_USER_PAUSED__;
    restoreNative();
    return;
  }
  delete globalThis.__COSMIC_ODYSSEY_USER_PAUSED__;

  cleanupPrevious();

  const root = document.documentElement;
  if (globalThis.__COSMIC_ODYSSEY_PREV_THEME__ === undefined) {
    globalThis.__COSMIC_ODYSSEY_PREV_THEME__ = root.getAttribute("data-theme");
  }

  // Merge persisted local tweaks (if user changed bg/intensity via Alt+Shift+C)
  let localPrefs = {};
  try {
    localPrefs = JSON.parse(localStorage.getItem("cosmicOdyssey.prefs") || "{}");
  } catch {}
  const cfg = {
    activeBackground: payload.config?.activeBackground || "carina-cliffs",
    backgroundScope: payload.config?.backgroundScope || "workspace",
    intensity: payload.config?.intensity || "balanced",
    parallax: payload.config?.parallax !== false,
    shootingStars: payload.config?.shootingStars !== false,
    gravityRipples: payload.config?.gravityRipples !== false,
    ...localPrefs,
  };
  if (payload.forceConfig) {
    Object.assign(cfg, payload.config);
    try { localStorage.setItem("cosmicOdyssey.prefs", JSON.stringify(cfg)); } catch {}
  }

  // Apply root markers & stylesheet immediately before async image decode
  root.dataset.cosmicOdyssey = "active";
  root.dataset.cosmicScope = cfg.backgroundScope;
  root.dataset.cosmicIntensity = cfg.intensity;
  root.setAttribute("data-theme", "dark");
  root.style.colorScheme = "dark";

  const styleEl = document.createElement("style");
  styleEl.id = STYLE_ID;
  styleEl.textContent = payload.css;
  (document.head || root).appendChild(styleEl);

  const dataUrlToBlobUrl = (dataUrl) => {
    if (!dataUrl || !dataUrl.startsWith("data:")) return null;
    const comma = dataUrl.indexOf(",");
    const mime = /^data:([^;,]+)/.exec(dataUrl)?.[1] || "image/webp";
    const bin = atob(dataUrl.slice(comma + 1));
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return URL.createObjectURL(new Blob([arr], { type: mime }));
  };

  const blobUrls = {};
  const bgMap = new Map();
  for (const bg of payload.backgrounds || []) {
    bgMap.set(bg.slug, bg);
    if (bg.dataUrl) {
      const bUrl = dataUrlToBlobUrl(bg.dataUrl);
      if (bUrl) blobUrls[bg.slug] = bUrl;
    }
  }

  const mountUI = () => {
    if (disposed) return;
    // 1. Mount Cosmic Stage behind app shell
    const stage = document.createElement("div");
    stage.id = STAGE_ID;
    stage.setAttribute("aria-hidden", "true");
    stage.innerHTML = `
      <div id="cosmic-odyssey-nebula"></div>
      <div id="cosmic-odyssey-aurora"></div>
      <div id="cosmic-odyssey-veil"></div>
      <canvas id="cosmic-odyssey-canvas"></canvas>
    `;
    (document.body || root).prepend(stage);

    const nebulaEl = stage.querySelector("#cosmic-odyssey-nebula");
    const canvas = stage.querySelector("#cosmic-odyssey-canvas");
    const ctx = canvas.getContext("2d", { alpha: true });

    const applyBackground = (slug) => {
      const info = bgMap.get(slug) || (payload.backgrounds || [])[0];
      if (!info) return;
      cfg.activeBackground = info.slug;
      const url = blobUrls[info.slug] || info.dataUrl;
      if (url && nebulaEl) {
        nebulaEl.style.backgroundImage = `url("${url}")`;
        nebulaEl.style.setProperty("--co-focal-point", info.focalPoint || "50% 48%");
      }
      syncIntensity();
    };

    const intensityMultipliers = () => {
      if (cfg.intensity === "quiet") return { stars: 0.6, dust: 0.5, nebulaOpacity: 0.72, meteors: 0.5 };
      if (cfg.intensity === "vivid") return { stars: 1.35, dust: 1.35, nebulaOpacity: 0.98, meteors: 1.4 };
      return { stars: 1.0, dust: 1.0, nebulaOpacity: 0.88, meteors: 1.0 };
    };

    const syncIntensity = () => {
      root.dataset.cosmicIntensity = cfg.intensity;
      root.dataset.cosmicScope = cfg.backgroundScope;
      const m = intensityMultipliers();
      if (nebulaEl) nebulaEl.style.setProperty("--co-nebula-opacity", String(m.nebulaOpacity));
    };

    const findActiveMain = () => {
      const mains = [...document.querySelectorAll('main[data-app-shell-main-surface], main.main-surface, main')];
      return mains.find((m) => {
        const r = m.getBoundingClientRect();
        return r.width > 80 && r.height > 80;
      }) || mains[0] || null;
    };

    // 2. Route classifier for Codex 26.1120
    const classifyRoute = () => {
      const main = findActiveMain();
      if (!main) return;
      const isSettings = Boolean(
        main.querySelector('[data-settings-panel], input[name="appearance-theme"], [style*="--settings-surface-background"]') ||
        ([...document.querySelectorAll('[data-settings-panel]')].some((el) => el.getBoundingClientRect().width > 80))
      );
      const isConversation = !isSettings && Boolean(
        main.querySelector('[data-markdown-text-tone="user-message"], [data-markdown-text-style="assistant-message"], [data-response-update-turn], [data-thread-user-message-navigation-item-id]')
      );
      const isHome = !isSettings && !isConversation && Boolean(
        main.querySelector('[data-composer-navigation-target], .composer-surface-chrome, [class*="ComposerLayoutRoot"]')
      );
      root.dataset.cosmicPage = isSettings ? "settings" : isConversation ? "conversation" : isHome ? "home" : "system";
    };

    // 3. Interactive Canvas Engine: Stars + Dust + Shooting Stars + Parallax + Star Halo + Gravity Ripples
    let width = 1280;
    let height = 800;
    let dpr = 1;
    let stars = [];
    let dust = [];
    let meteors = [];
    let ripples = [];
    let nextMeteorAt = performance.now() + 2600;

    const pointer = {
      x: -9999,
      y: -9999,
      nx: 0,
      ny: 0,
      smoothNx: 0,
      smoothNy: 0,
      active: false,
      lastTrailAt: 0,
      lastX: -9999,
      lastY: -9999,
    };

    const STAR_COLORS = [
      [244, 248, 255], // crisp starlight white
      [186, 230, 253], // sapphire cyan
      [221, 214, 254], // nebula amethyst
      [253, 230, 138], // warm cosmic gold
      [165, 180, 252], // celestial indigo
    ];

    const rebuildField = () => {
      dpr = Math.min(window.devicePixelRatio || 1, 1.75);
      width = Math.max(320, window.innerWidth || 1280);
      height = Math.max(320, window.innerHeight || 800);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const m = intensityMultipliers();
      const areaFactor = (width * height) / (1366 * 860);
      const totalStars = Math.round(Math.min(260, Math.max(95, 175 * areaFactor * m.stars)));
      stars = [];
      for (let i = 0; i < totalStars; i++) {
        const tierRoll = Math.random();
        const tier = tierRoll < 0.62 ? 0 : tierRoll < 0.90 ? 1 : 2;
        const col = STAR_COLORS[Math.floor(Math.random() * STAR_COLORS.length)];
        stars.push({
          x: Math.random() * width,
          y: Math.random() * height,
          r: tier === 0 ? 0.55 + Math.random() * 0.55 : tier === 1 ? 1.0 + Math.random() * 0.8 : 1.7 + Math.random() * 1.1,
          tier,
          parallax: tier === 0 ? 5 : tier === 1 ? 12 : 21,
          baseAlpha: tier === 0 ? 0.30 + Math.random() * 0.35 : tier === 1 ? 0.50 + Math.random() * 0.35 : 0.72 + Math.random() * 0.25,
          phase: Math.random() * Math.PI * 2,
          speed: 0.6 + Math.random() * 1.6,
          col,
        });
      }

      const totalDust = Math.round(Math.min(60, Math.max(20, 34 * areaFactor * m.dust)));
      dust = [];
      for (let i = 0; i < totalDust; i++) {
        const col = i % 3 === 0 ? [246, 200, 122] : i % 2 === 0 ? [125, 211, 252] : [192, 132, 252];
        dust.push({
          x: Math.random() * width,
          y: Math.random() * height,
          vx: (Math.random() - 0.35) * 0.14,
          vy: -0.08 - Math.random() * 0.14,
          r: 1.0 + Math.random() * 2.2,
          alpha: 0.08 + Math.random() * 0.14,
          col,
        });
      }
    };

    const spawnMeteor = (now) => {
      const m = intensityMultipliers();
      const startX = width * (0.18 + Math.random() * 0.78);
      const startY = height * (0.04 + Math.random() * 0.30);
      const angle = (Math.PI * 0.68) + (Math.random() - 0.5) * 0.22; // sleek diagonal down-left
      const speed = 780 + Math.random() * 340;
      meteors.push({
        x: startX,
        y: startY,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        length: 120 + Math.random() * 85,
        life: 0,
        maxLife: 0.72 + Math.random() * 0.30,
        warm: Math.random() < 0.35,
      });
      nextMeteorAt = now + (4800 + Math.random() * 5600) / m.meteors;
    };

    const spawnRipple = (x, y, strong = false) => {
      if (!cfg.gravityRipples) return;
      ripples.push({
        x,
        y,
        r: strong ? 14 : 10,
        maxR: strong ? 260 : 120,
        alpha: strong ? 0.34 : 0.15,
        speed: strong ? 235 : 135,
        strong,
      });
      if (ripples.length > 10) ripples.shift();
    };

    const reducedQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    let reducedMotion = reducedQuery.matches;
    let paused = false;
    let rafId = 0;
    let lastTs = performance.now();
    let state = { rafId: 0 };

    const drawStatic = () => {
      ctx.clearRect(0, 0, width, height);
      for (const s of stars) {
        ctx.fillStyle = `rgba(${s.col[0]}, ${s.col[1]}, ${s.col[2]}, ${s.baseAlpha.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
        ctx.fill();
      }
    };

    const tick = (now) => {
      if (disposed || paused || reducedMotion || !canvas.isConnected) {
        rafId = 0;
        state.rafId = 0;
        return;
      }
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTs) / 1000));
      lastTs = now;
      const tSec = now * 0.001;

      // Damped mouse spatial parallax
      const targetNx = cfg.parallax && pointer.active ? pointer.nx : 0;
      const targetNy = cfg.parallax && pointer.active ? pointer.ny : 0;
      pointer.smoothNx += (targetNx - pointer.smoothNx) * 0.075;
      pointer.smoothNy += (targetNy - pointer.smoothNy) * 0.075;

      if (nebulaEl) {
        const px = (-pointer.smoothNx * 15).toFixed(2);
        const py = (-pointer.smoothNy * 10).toFixed(2);
        nebulaEl.style.transform = `translate3d(${px}px, ${py}px, 0) scale(1.045)`;
      }

      ctx.clearRect(0, 0, width, height);

      // Subtle cursor celestial nebula aura
      if (pointer.active) {
        const grad = ctx.createRadialGradient(pointer.x, pointer.y, 0, pointer.x, pointer.y, 175);
        grad.addColorStop(0, "rgba(125, 211, 252, 0.075)");
        grad.addColorStop(0.45, "rgba(167, 139, 250, 0.032)");
        grad.addColorStop(1, "rgba(0, 0, 0, 0)");
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(pointer.x, pointer.y, 175, 0, Math.PI * 2);
        ctx.fill();
      }

      // Draw & animate stars with twinkle + parallax + cursor proximity halo + gravity warp
      const haloRadius = 142;
      for (const s of stars) {
        let sx = s.x - pointer.smoothNx * s.parallax;
        let sy = s.y - pointer.smoothNy * s.parallax;

        // Subtle gravitational lensing displacement from active ripples
        for (const rp of ripples) {
          const dx = sx - rp.x;
          const dy = sy - rp.y;
          const dist = Math.hypot(dx, dy);
          if (dist > 1 && Math.abs(dist - rp.r) < 34) {
            const wave = Math.cos(((dist - rp.r) / 34) * (Math.PI / 2));
            const push = (rp.strong ? 7.5 : 3.0) * wave * (rp.alpha / 0.34);
            sx += (dx / dist) * push;
            sy += (dy / dist) * push;
          }
        }

        const twinkle = 0.72 + 0.28 * Math.sin(tSec * s.speed + s.phase);
        let alpha = s.baseAlpha * twinkle;
        let boost = 0;

        if (pointer.active) {
          const dx = sx - pointer.x;
          const dy = sy - pointer.y;
          const dist = Math.hypot(dx, dy);
          if (dist < haloRadius) {
            boost = 1 - dist / haloRadius;
            alpha = Math.min(1, alpha + boost * 0.45);
          }
        }

        const [r, g, b] = s.col;
        // Proximity halo or natural hero star aura
        if (boost > 0.08 || s.tier === 2) {
          const glowR = s.r * (s.tier === 2 ? 4.2 : 3.2) + boost * 11;
          const gGrad = ctx.createRadialGradient(sx, sy, 0, sx, sy, glowR);
          const gAlpha = (s.tier === 2 ? 0.22 * twinkle : 0) + boost * 0.32;
          gGrad.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${Math.min(0.65, gAlpha).toFixed(3)})`);
          gGrad.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
          ctx.fillStyle = gGrad;
          ctx.beginPath();
          ctx.arc(sx, sy, glowR, 0, Math.PI * 2);
          ctx.fill();

          // Subtle 4-point diffraction cross on hero stars or stars illuminated by cursor
          if (s.tier === 2 || boost > 0.42) {
            const spike = s.r * 3.8 + boost * 9.5;
            ctx.strokeStyle = `rgba(${r}, ${g}, ${b}, ${Math.min(0.55, (s.tier === 2 ? 0.24 : 0) + boost * 0.42).toFixed(3)})`;
            ctx.lineWidth = 0.75;
            ctx.beginPath();
            ctx.moveTo(sx - spike, sy);
            ctx.lineTo(sx + spike, sy);
            ctx.moveTo(sx, sy - spike);
            ctx.lineTo(sx, sy + spike);
            ctx.stroke();
          }
        }

        ctx.fillStyle = `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(sx, sy, s.r + boost * 0.65, 0, Math.PI * 2);
        ctx.fill();
      }

      // Drifting stardust motes with gentle ripple deflection
      for (const d of dust) {
        d.x += d.vx;
        d.y += d.vy;
        if (pointer.active) {
          const dx = d.x - pointer.x;
          const dy = d.y - pointer.y;
          const dist = Math.hypot(dx, dy);
          if (dist > 4 && dist < 110) {
            const force = (1 - dist / 110) * 0.38;
            d.x += (dx / dist) * force;
            d.y += (dy / dist) * force;
          }
        }
        if (d.x < -10) d.x = width + 10;
        if (d.x > width + 10) d.x = -10;
        if (d.y < -10) d.y = height + 10;
        if (d.y > height + 10) d.y = -10;

        ctx.fillStyle = `rgba(${d.col[0]}, ${d.col[1]}, ${d.col[2]}, ${d.alpha.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(d.x, d.y, d.r, 0, Math.PI * 2);
        ctx.fill();
      }

      // Gravitational wave / water-ripple distortion rings
      for (let i = ripples.length - 1; i >= 0; i--) {
        const rp = ripples[i];
        rp.r += rp.speed * dt;
        const progress = rp.r / rp.maxR;
        if (progress >= 1) {
          ripples.splice(i, 1);
          continue;
        }
        const a = rp.alpha * (1 - progress) * (1 - progress);
        ctx.strokeStyle = rp.strong
          ? `rgba(125, 211, 252, ${a.toFixed(3)})`
          : `rgba(196, 181, 253, ${a.toFixed(3)})`;
        ctx.lineWidth = rp.strong ? 1.5 : 1.0;
        ctx.beginPath();
        ctx.arc(rp.x, rp.y, rp.r, 0, Math.PI * 2);
        ctx.stroke();

        if (rp.strong && rp.r > 22) {
          ctx.strokeStyle = `rgba(246, 200, 122, ${(a * 0.58).toFixed(3)})`;
          ctx.lineWidth = 0.9;
          ctx.beginPath();
          ctx.arc(rp.x, rp.y, rp.r * 0.72, 0, Math.PI * 2);
          ctx.stroke();
        }
      }

      // Shooting stars / meteors
      if (cfg.shootingStars && now >= nextMeteorAt) {
        spawnMeteor(now);
      }
      for (let i = meteors.length - 1; i >= 0; i--) {
        const mt = meteors[i];
        mt.life += dt;
        if (mt.life >= mt.maxLife) {
          meteors.splice(i, 1);
          continue;
        }
        mt.x += mt.vx * dt;
        mt.y += mt.vy * dt;
        const env = Math.sin((mt.life / mt.maxLife) * Math.PI);
        const norm = Math.hypot(mt.vx, mt.vy) || 1;
        const tx = mt.x - (mt.vx / norm) * mt.length;
        const ty = mt.y - (mt.vy / norm) * mt.length;
        const grad = ctx.createLinearGradient(mt.x, mt.y, tx, ty);
        const headCol = mt.warm ? `rgba(254, 240, 199, ${(0.92 * env).toFixed(3)})` : `rgba(224, 242, 254, ${(0.92 * env).toFixed(3)})`;
        const midCol = mt.warm ? `rgba(246, 200, 122, ${(0.45 * env).toFixed(3)})` : `rgba(125, 211, 252, ${(0.45 * env).toFixed(3)})`;
        grad.addColorStop(0, headCol);
        grad.addColorStop(0.28, midCol);
        grad.addColorStop(1, "rgba(0, 0, 0, 0)");
        ctx.strokeStyle = grad;
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.moveTo(mt.x, mt.y);
        ctx.lineTo(tx, ty);
        ctx.stroke();

        ctx.fillStyle = headCol;
        ctx.beginPath();
        ctx.arc(mt.x, mt.y, 1.8, 0, Math.PI * 2);
        ctx.fill();
      }

      rafId = requestAnimationFrame(tick);
      state.rafId = rafId;
    };

    const startOrStopLoop = () => {
      if (disposed) return;
      paused = document.hidden;
      if (paused || reducedMotion) {
        if (rafId) cancelAnimationFrame(rafId);
        rafId = 0;
        state.rafId = 0;
        if (reducedMotion) drawStatic();
        return;
      }
      if (!rafId) {
        lastTs = performance.now();
        rafId = requestAnimationFrame(tick);
        state.rafId = rafId;
      }
    };

    const onPointerMove = (e) => {
      pointer.x = e.clientX;
      pointer.y = e.clientY;
      pointer.nx = (e.clientX / Math.max(1, width)) * 2 - 1;
      pointer.ny = (e.clientY / Math.max(1, height)) * 2 - 1;
      pointer.active = true;

      const now = performance.now();
      const moved = Math.hypot(e.clientX - pointer.lastX, e.clientY - pointer.lastY);
      if (moved > 28 && now - pointer.lastTrailAt > 140) {
        spawnRipple(e.clientX, e.clientY, false);
        pointer.lastTrailAt = now;
        pointer.lastX = e.clientX;
        pointer.lastY = e.clientY;
      }
    };

    const onPointerDown = (e) => {
      pointer.x = e.clientX;
      pointer.y = e.clientY;
      pointer.active = true;
      spawnRipple(e.clientX, e.clientY, true);
    };

    const onPointerLeave = () => {
      pointer.active = false;
    };

    // 4. Optional Quick Control Popover (Alt+Shift+C)
    const popover = document.createElement("aside");
    popover.id = POPOVER_ID;
    popover.setAttribute("aria-label", "Cosmic Odyssey 主题控制");
    const renderPopover = () => {
      const bgBtns = (payload.backgrounds || []).map((b) =>
        `<button type="button" data-co-bg="${escapeHtml(b.slug)}" data-active="${cfg.activeBackground === b.slug}">${escapeHtml(String(b.name || "").split("·")[0].trim())}</button>`
      ).join("");
      popover.innerHTML = `
        <div class="co-pop-head">
          <span>✦ Cosmic Odyssey · 星际漫游</span>
          <button type="button" data-co-close="1" style="padding:2px 7px;border-radius:6px">✕</button>
        </div>
        <div class="co-pop-sub">NASA 宇宙背景</div>
        <div class="co-grid">${bgBtns}</div>
        <div class="co-pop-sub">显示范围</div>
        <div class="co-grid">
          <button type="button" data-co-scope="workspace" data-active="${cfg.backgroundScope === "workspace"}">全工作区星云</button>
          <button type="button" data-co-scope="home" data-active="${cfg.backgroundScope === "home"}">仅主页展示</button>
        </div>
        <div class="co-pop-sub">星光动态强度</div>
        <div class="co-grid" style="grid-template-columns:repeat(3,1fr)">
          <button type="button" data-co-intensity="quiet" data-active="${cfg.intensity === "quiet"}">静谧</button>
          <button type="button" data-co-intensity="balanced" data-active="${cfg.intensity === "balanced"}">均衡</button>
          <button type="button" data-co-intensity="vivid" data-active="${cfg.intensity === "vivid"}">璀璨</button>
        </div>
        <div class="co-pop-actions">
          <button type="button" data-co-restore="1">暂时恢复原版</button>
        </div>
      `;
    };
    renderPopover();
    (document.body || root).appendChild(popover);

    popover.addEventListener("click", (ev) => {
      const btn = ev.target.closest("button");
      if (!btn) return;
      if (btn.dataset.coClose) {
        popover.dataset.open = "false";
        return;
      }
      if (btn.dataset.coBg) {
        applyBackground(btn.dataset.coBg);
      } else if (btn.dataset.coScope) {
        cfg.backgroundScope = btn.dataset.coScope;
        syncIntensity();
      } else if (btn.dataset.coIntensity) {
        cfg.intensity = btn.dataset.coIntensity;
        syncIntensity();
        rebuildField();
      } else if (btn.dataset.coRestore) {
        globalThis.__COSMIC_ODYSSEY_USER_PAUSED__ = true;
        restoreNative("User paused Cosmic Odyssey from Quick Control");
        return;
      }
      try { localStorage.setItem("cosmicOdyssey.prefs", JSON.stringify(cfg)); } catch {}
      renderPopover();
    });

    const onKeyDown = (e) => {
      if (e.altKey && e.shiftKey && e.code === "KeyC") {
        e.preventDefault();
        const isOpen = popover.dataset.open === "true";
        popover.dataset.open = isOpen ? "false" : "true";
        if (!isOpen) renderPopover();
      }
    };

    const onResize = () => rebuildField();
    const onVisibility = () => startOrStopLoop();
    const onFocus = () => startOrStopLoop();
    const onBlur = () => { /* keep starfield alive unless hidden, or slow down gracefully */ };
    const onReduced = () => {
      reducedMotion = reducedQuery.matches;
      startOrStopLoop();
    };

    window.addEventListener("resize", onResize, { passive: true });
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("pointerdown", onPointerDown, { passive: true });
    document.addEventListener("pointerleave", onPointerLeave, { passive: true });
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    try { reducedQuery.addEventListener("change", onReduced); } catch {}

    state = {
      rafId,
      observer: null,
      obsFrame: 0,
      healthTimer: 0,
      dispose: () => {
        disposed = true;
        paused = true;
        if (rafId) cancelAnimationFrame(rafId);
        rafId = 0;
      },
      onResize,
      onPointerMove,
      onPointerDown,
      onPointerLeave,
      onKeyDown,
      onVisibility,
      onFocus,
      onBlur,
      reducedQuery,
      onReduced,
      blobUrls,
      setConfig: (next) => {
        Object.assign(cfg, next || {});
        if (next?.activeBackground) applyBackground(next.activeBackground);
        syncIntensity();
        rebuildField();
        try { localStorage.setItem("cosmicOdyssey.prefs", JSON.stringify(cfg)); } catch {}
      },
      spawnMeteorNow: () => spawnMeteor(performance.now()),
      spawnRippleAt: (x, y) => spawnRipple(x, y, true),
    };

    const scheduleClassify = () => {
      if (state.obsFrame) return;
      state.obsFrame = requestAnimationFrame(() => {
        state.obsFrame = 0;
        classifyRoute();
      });
    };
    state.observer = new MutationObserver(scheduleClassify);
    state.observer.observe(root, { childList: true, subtree: true });

    // Compatibility & DOM visibility self-watchdog
    state.healthTimer = setTimeout(() => {
      try {
        const main = findActiveMain();
        const aside = document.querySelector('aside.app-shell-left-panel');
        if (!main || !aside) {
          restoreNative("Missing core Codex layout containers (main/aside)");
          return;
        }
        const mr = main.getBoundingClientRect();
        if (mr.width < 100 || mr.height < 100) {
          restoreNative("Main container geometry collapsed");
        }
      } catch (err) {
        restoreNative(String(err));
      }
    }, 1800);

    globalThis[STATE_KEY] = state;
    applyBackground(cfg.activeBackground);
    classifyRoute();
    rebuildField();
    startOrStopLoop();
  };

  const stateBootstrap = {
    dispose: () => { disposed = true; },
    blobUrls,
  };
  globalThis[STATE_KEY] = globalThis[STATE_KEY] || stateBootstrap;

  if (document.body) {
    mountUI();
  } else {
    document.addEventListener("DOMContentLoaded", mountUI, { once: true });
  }
})();
