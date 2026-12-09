'use strict';

/* ============================================================
   Moondrive motion — GSAP-powered UI animation.

   Everything animated goes through window.Motion so the rest of the
   renderer never touches GSAP directly. If GSAP failed to load, or the
   user prefers reduced motion, every helper degrades to "just show it"
   (no element is ever left hidden).
   ============================================================ */

(function () {
  const gsap = window.gsap;
  // 'system' follows the OS reduce-motion setting (Windows: "Animation effects"),
  // 'on' always animates, 'off' never does.
  let preference = 'system';
  let systemReduce = false;
  let enabled = !!gsap;

  const apply = () => {
    enabled = !!gsap && (preference === 'on' || (preference === 'system' && !systemReduce));
    document.documentElement.classList.toggle('reduce-motion', !enabled);
  };

  if (gsap) {
    gsap.defaults({ duration: 0.5, ease: 'power3.out' });
    // Track the OS setting live via gsap.matchMedia().
    const mm = gsap.matchMedia();
    mm.add({ reduce: '(prefers-reduced-motion: reduce)', full: '(prefers-reduced-motion: no-preference)' }, (ctx) => {
      systemReduce = !!ctx.conditions.reduce;
      apply();
    });
  }
  apply();

  const list = (targets) => {
    if (!targets) return [];
    if (typeof targets === 'string') return Array.from(document.querySelectorAll(targets));
    if (targets instanceof Element) return [targets];
    return Array.from(targets).filter(Boolean);
  };

  const Motion = {
    get enabled() {
      return enabled;
    },
    get systemReduce() {
      return systemReduce;
    },

    /** 'system' | 'on' | 'off' — from the user's Settings. */
    setPreference(pref) {
      preference = pref === 'on' || pref === 'off' ? pref : 'system';
      apply();
      if (!enabled && gsap) {
        // Stop the idle glow and jump any running entrance to its end state.
        if (this._glow) {
          this._glow.kill();
          this._glow = null;
          gsap.set('.brand-logo', { clearProps: 'filter' });
        }
        gsap.globalTimeline
          .getChildren(true, true, false)
          .filter((t) => t.repeat() !== -1)
          .forEach((t) => t.progress(1));
      }
    },

    /** First-paint choreography: logo, nav, top bar, then the content. */
    intro() {
      if (!enabled) return;
      // fromTo with explicit end values + clearProps: the final state never
      // depends on what was computed at creation time.
      const end = { autoAlpha: 1, x: 0, y: 0, scale: 1, rotation: 0, clearProps: 'transform,opacity,visibility' };
      const tl = gsap.timeline({ defaults: { ease: 'power3.out' } });
      tl.fromTo('.brand-logo', { scale: 0.4, rotation: -40, autoAlpha: 0 }, { ...end, duration: 0.8, ease: 'back.out(1.8)' })
        .fromTo('.brand-text > *', { x: -12, autoAlpha: 0 }, { ...end, stagger: 0.06, duration: 0.45 }, '-=0.5')
        .fromTo('.nav > *', { x: -18, autoAlpha: 0 }, { ...end, stagger: 0.03, duration: 0.4 }, '-=0.35')
        .fromTo('.sidebar-section, .sidebar-footer', { y: 12, autoAlpha: 0 }, { ...end, stagger: 0.08, duration: 0.4 }, '-=0.3')
        .fromTo('.topbar > *', { y: -10, autoAlpha: 0 }, { ...end, stagger: 0.08, duration: 0.4 }, 0.2)
        .fromTo('.view.active', { y: 14, autoAlpha: 0 }, { ...end, duration: 0.55 }, 0.3);
      // Gentle idle drift on the logo's glow so the brand feels alive.
      this._glow = gsap.to('.brand-logo', {
        filter: 'drop-shadow(0 0 22px rgba(61,123,255,0.75))',
        duration: 2.6,
        ease: 'sine.inOut',
        repeat: -1,
        yoyo: true,
        delay: 1,
      });
      return tl;
    },

    /** A view became active: slide it in and cascade its main blocks. */
    viewIn(viewEl) {
      if (!enabled || !viewEl) return;
      gsap.killTweensOf(viewEl);
      gsap.fromTo(viewEl, { autoAlpha: 0, y: 12 }, { autoAlpha: 1, y: 0, duration: 0.4, clearProps: 'transform,opacity,visibility' });
      const blocks = viewEl.querySelectorAll(
        ':scope .list-head, :scope .setting-card, :scope .dupes-summary, :scope .table-wrap, :scope .chat-intro > *'
      );
      if (blocks.length) {
        gsap.fromTo(
          blocks,
          { autoAlpha: 0, y: 16 },
          { autoAlpha: 1, y: 0, duration: 0.45, stagger: 0.05, delay: 0.05, clearProps: 'transform,opacity,visibility' }
        );
      }
    },

    /** Rows / cards rendered into a list — staggered rise. Caps to the visible-ish first rows. */
    rows(targets, { max = 40 } = {}) {
      const els = list(targets).slice(0, max);
      if (!enabled || !els.length) return;
      gsap.fromTo(
        els,
        { autoAlpha: 0, y: 10 },
        { autoAlpha: 1, y: 0, duration: 0.35, stagger: 0.02, ease: 'power2.out', clearProps: 'transform,opacity,visibility' }
      );
    },

    /** A single element entering (chat bubble, details panel, provider panel…). */
    pop(el, { from = 'bottom' } = {}) {
      if (!enabled || !el) return;
      const offset = from === 'right' ? { x: 16 } : from === 'top' ? { y: -12 } : { y: 12 };
      gsap.fromTo(
        el,
        { autoAlpha: 0, scale: 0.97, ...offset },
        { autoAlpha: 1, scale: 1, x: 0, y: 0, duration: 0.4, ease: 'back.out(1.4)', clearProps: 'transform,opacity,visibility' }
      );
    },

    /** Count a number up/down inside `el`, formatted by `fmt`. */
    count(el, to, fmt = (n) => Math.round(n).toLocaleString()) {
      if (!el) return;
      const from = Number(el.dataset.value || 0);
      el.dataset.value = String(to);
      if (!enabled || from === to) {
        el.textContent = fmt(to);
        return;
      }
      const obj = { v: from };
      gsap.killTweensOf(el.__countObj || {});
      el.__countObj = obj;
      gsap.to(obj, {
        v: to,
        duration: 1.1,
        ease: 'power2.out',
        onUpdate: () => (el.textContent = fmt(obj.v)),
      });
      gsap.fromTo(el, { scale: 1.12 }, { scale: 1, duration: 0.6, ease: 'elastic.out(1, 0.5)', clearProps: 'transform' });
    },

    /** Celebrate a finished scan: pulse the stats and the rescan button. */
    scanDone() {
      if (!enabled) return;
      gsap.fromTo(
        '.stat-pill',
        { boxShadow: '0 0 0 0 rgba(87,165,255,0.0)' },
        { boxShadow: '0 0 22px 2px rgba(87,165,255,0.45)', duration: 0.45, yoyo: true, repeat: 1, stagger: 0.1, clearProps: 'boxShadow' }
      );
    },

    /** Modal card entrance. */
    modalIn(backdrop) {
      if (!enabled || !backdrop) return;
      const card = backdrop.querySelector('.modal');
      gsap.fromTo(backdrop, { autoAlpha: 0 }, { autoAlpha: 1, duration: 0.2, clearProps: 'opacity,visibility' });
      if (card) {
        gsap.fromTo(
          card,
          { autoAlpha: 0, scale: 0.92, y: 14 },
          { autoAlpha: 1, scale: 1, y: 0, duration: 0.42, ease: 'back.out(1.6)', clearProps: 'transform,opacity,visibility' }
        );
      }
    },
  };

  window.Motion = Motion;
})();
