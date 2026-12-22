// The hero: files drift as a cloud, then settle into one orbit per file type.
(() => {
  document.documentElement.classList.add('js');
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;

  const seen = new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) { e.target.classList.add('in'); seen.unobserve(e.target); }
  }, { threshold: 0.18 });
  document.querySelectorAll('.reveal').forEach((n) => seen.observe(n));

  // Each phase plays when it arrives, and again if you scroll back to it.
  const play = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (e.intersectionRatio >= 0.2) e.target.classList.add('in');
      else if (!e.isIntersecting) e.target.classList.remove('in');
    }
  }, { threshold: [0, 0.2] });
  document.querySelectorAll('.phase, .ai').forEach((n) => play.observe(n));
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
  const colours = ['#5b8cff', '#34e0ff', '#b79cff', '#8ff0b4', '#ff9db1'];
  let w = 0, h = 0, cx = 0, cy = 0, unit = 0, files = [], stars = [], frame = 0, visible = true;
  const rnd = Math.random;

  function size() {
    const ratio = Math.min(devicePixelRatio || 1, 2);
    w = canvas.clientWidth; h = canvas.clientHeight;
    canvas.width = w * ratio; canvas.height = h * ratio;
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    const narrow = w < 860;
    cx = w / 2;
    cy = h * 0.42;
    // On a narrow screen the outer orbits may run off the sides so the moon stays big.
    unit = Math.min(w / (narrow ? 1.6 : 2.02), h * 0.68);
    stars = Array.from({ length: Math.round((w * h) / 9000) }, () => [rnd() * w, rnd() * h, rnd()]);
    files = Array.from({ length: narrow ? 90 : 190 }, (_, i) => {
      const kind = i % colours.length;
      return { kind, a: rnd() * Math.PI * 2, size: 1.5 + rnd() ** 3 * 5, wild: [rnd() * 2.4 - 1.2, rnd() * 1.3 - 0.65], lane: 0.42 + kind * 0.14 + rnd() * 0.035 };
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
      g.ellipse(cx, cy, unit * (0.44 + k * 0.14), unit * (0.44 + k * 0.14) * 0.62, -0.28, 0, Math.PI * 2);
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
      g.arc(cx + fx + (ox - fx) * order, cy + fy + (oy - fy) * order, f.size * Math.max(1, unit / 420), 0, Math.PI * 2);
      g.fill();
    }
    // The moon from the app icon: a blue crescent with a small node circling it.
    const r = unit * 0.27;
    g.globalAlpha = 1;
    const halo = g.createRadialGradient(cx, cy, 0, cx, cy, r * 2);
    halo.addColorStop(0, 'rgba(61,123,255,.45)');
    halo.addColorStop(1, 'rgba(61,123,255,0)');
    g.fillStyle = halo;
    g.beginPath(); g.arc(cx, cy, r * 2, 0, Math.PI * 2); g.fill();
    g.save();
    g.beginPath();
    g.rect(0, 0, w, h);
    g.arc(cx + r * 0.52, cy - r * 0.46, r * 0.866, 0, Math.PI * 2);
    g.clip('evenodd');
    const lit = g.createRadialGradient(cx - r * 0.3, cy - r * 0.4, 0, cx - r * 0.3, cy - r * 0.4, r * 1.6);
    lit.addColorStop(0, '#f4f8ff');
    lit.addColorStop(0.45, '#8db4ff');
    lit.addColorStop(1, '#2e6bff');
    g.fillStyle = lit;
    g.beginPath(); g.arc(cx, cy, r, 0, Math.PI * 2); g.fill();
    g.restore();
    const na = still ? -0.3 : t * 0.5 - 0.3;
    g.save();
    g.shadowColor = '#34e0ff';
    g.shadowBlur = 18;
    g.fillStyle = '#34e0ff';
    g.beginPath(); g.arc(cx + Math.cos(na) * r * 1.3, cy + Math.sin(na) * r * 0.55, r * 0.14, 0, Math.PI * 2); g.fill();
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
