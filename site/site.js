// The hero: files drift as a cloud, then settle into one orbit per file type.
(() => {
  document.documentElement.classList.add('js');
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;

  const seen = new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) { e.target.classList.add('in'); seen.unobserve(e.target); }
  }, { threshold: 0.18 });
  document.querySelectorAll('.reveal').forEach((n) => seen.observe(n));
  document.querySelectorAll('[data-c]').forEach((n) => n.style.setProperty('--dot', n.dataset.c));

  const copy = document.getElementById('copy');
  if (navigator.clipboard) {
    copy.hidden = false;
    copy.addEventListener('click', async () => {
      await navigator.clipboard.writeText(document.getElementById('cmd').textContent);
      copy.textContent = 'Copied';
      setTimeout(() => (copy.textContent = 'Copy'), 1600);
    });
  }

  const canvas = document.getElementById('sky');
  const g = canvas.getContext('2d');
  const colours = ['#ffd479', '#7fd7ff', '#b79cff', '#8ff0b4', '#ff9db1'];
  let w = 0, h = 0, cx = 0, cy = 0, unit = 0, files = [], stars = [], frame = 0, visible = true;
  const rnd = Math.random;

  function size() {
    const ratio = Math.min(devicePixelRatio || 1, 2);
    w = canvas.clientWidth; h = canvas.clientHeight;
    canvas.width = w * ratio; canvas.height = h * ratio;
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    const narrow = w < 860;
    cx = narrow ? w / 2 : Math.max(w * 0.73, w / 2 + 300);
    cy = h / 2;
    unit = Math.min(narrow ? w : (w - cx) * 1.9, h) / 2;
    stars = Array.from({ length: Math.round((w * h) / 9000) }, () => [rnd() * w, rnd() * h, rnd()]);
    files = Array.from({ length: narrow ? 90 : 190 }, (_, i) => {
      const kind = i % colours.length;
      return { kind, a: rnd() * Math.PI * 2, size: 1.5 + rnd() ** 3 * 5, wild: [rnd() * 2.2 - 1.1, rnd() * 2.2 - 1.1], lane: 0.36 + kind * 0.15 + rnd() * 0.035 };
    });
  }

  const ease = (t) => (t < 0 ? 0 : t > 1 ? 1 : t * t * (3 - 2 * t));

  function draw(ms) {
    const t = ms / 1000;
    // 3s as a cloud, 3s settling, 8s in order, 2s letting go.
    const c = t % 16;
    const order = still ? 1 : c < 3 ? 0 : c < 6 ? ease((c - 3) / 3) : c < 14 ? 1 : 1 - ease((c - 14) / 2);
    g.clearRect(0, 0, w, h);
    for (const [x, y, s] of stars) {
      g.globalAlpha = 0.15 + 0.35 * Math.abs(Math.sin(t * 0.5 + s * 9));
      g.fillStyle = '#fff';
      g.fillRect(x, y, s * 1.6, s * 1.6);
    }
    g.lineWidth = 1;
    g.strokeStyle = '#fff';
    for (let k = 0; k < colours.length; k++) {
      g.globalAlpha = 0.09 * order;
      g.beginPath();
      g.ellipse(cx, cy, unit * (0.38 + k * 0.15), unit * (0.38 + k * 0.15) * 0.62, -0.28, 0, Math.PI * 2);
      g.stroke();
    }
    for (const f of files) {
      const a = f.a + (still ? 0 : t * (0.16 - f.kind * 0.022));
      const ex = Math.cos(a) * unit * f.lane, ey = Math.sin(a) * unit * f.lane * 0.62;
      const ox = ex * Math.cos(-0.28) - ey * Math.sin(-0.28), oy = ex * Math.sin(-0.28) + ey * Math.cos(-0.28);
      const fx = f.wild[0] * unit + Math.sin(t * 0.6 + f.a * 3) * 14, fy = f.wild[1] * unit + Math.cos(t * 0.5 + f.a * 5) * 14;
      g.globalAlpha = 0.85;
      g.fillStyle = colours[f.kind];
      g.beginPath();
      g.arc(cx + fx + (ox - fx) * order, cy + fy + (oy - fy) * order, f.size, 0, Math.PI * 2);
      g.fill();
    }
    // The moon: a lit disc with a shadow that waxes as things fall into place.
    const r = unit * 0.2;
    g.globalAlpha = 1;
    g.save();
    g.shadowColor = 'rgba(255,212,121,.55)';
    g.shadowBlur = 40;
    g.fillStyle = '#ffe3a6';
    g.beginPath(); g.arc(cx, cy, r, 0, Math.PI * 2); g.fill();
    g.restore();
    g.save();
    g.beginPath(); g.arc(cx, cy, r, 0, Math.PI * 2); g.clip();
    g.fillStyle = 'rgba(11,10,20,.86)';
    g.beginPath(); g.arc(cx - r * (0.45 + 1.6 * order), cy - r * 0.15, r, 0, Math.PI * 2); g.fill();
    g.restore();
  }

  function loop(ms) {
    draw(ms);
    frame = visible && !document.hidden ? requestAnimationFrame(loop) : 0;
  }
  const wake = () => { if (!still && !frame && visible && !document.hidden) frame = requestAnimationFrame(loop); };

  size();
  addEventListener('resize', () => { size(); if (still) draw(0); });
  new IntersectionObserver(([e]) => { visible = e.isIntersecting; wake(); }).observe(canvas);
  document.addEventListener('visibilitychange', wake);
  if (still) draw(0); else wake();
})();
