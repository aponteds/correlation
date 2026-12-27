"use strict";
/* ================= Multiplayer Core Logic (Pure & Testable) ================= */
(function(global){
  const PLAYER_COLORS = [
    '#3f7fd6', // blue
    '#e2574c', // coral
    '#4f9a3c', // green
    '#e8a33d', // orange
    '#8b5cf6', // purple
    '#0d9488', // teal
    '#d946ef', // magenta
    '#b45309', // sienna
    '#2563eb', // royal
    '#db2777', // rose
    '#65a30d', // lime
    '#0284c7'  // sky
  ];

  const TEAM_COLORS = [
    '#3f7fd6', // blue
    '#e2574c', // coral
    '#4f9a3c', // green
    '#e8a33d', // orange
    '#8b5cf6', // purple
    '#0d9488', // teal
    '#d946ef', // magenta
    '#b45309', // sienna
    '#2563eb', // royal
    '#db2777', // rose
    '#65a30d', // lime
    '#0284c7'  // sky
  ];

  const DEFAULT_TEAM_NAMES = [
    'Team Alpha', 'Team Beta', 'Team Gamma', 'Team Delta',
    'Team Sigma', 'Team Lambda', 'Team Omega', 'Team Kappa',
    'Team Zeta', 'Team Theta', 'Team Prism', 'Team Vector'
  ];

  const DEFAULT_NAMES = [
    'Pearson', 'Gauss', 'Galton', 'Noether', 'Bayes', 'Fisher',
    'Tukey', 'Nightingale', 'Laplace', 'Markov', 'Euler', 'Bernoulli'
  ];

  const ALL_MODES = ['corr', 'line', 'mean', 'gravity', 'order', 'build', 'count', 'median', 'clusters', 'predict'];

  const DEFAULT_SETTINGS = {
    modes: [...ALL_MODES],
    includeOutlier: true,
    diff: 'medium',
    rounds: 6,
    timerSec: 25
  };

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const round2 = v => Math.round(v * 100) / 100;
  const round3 = v => Math.round(v * 1000) / 1000;
  const roundPts = pts => pts.map(([x, y]) => [round3(x), round3(y)]);
  const roundPts2 = pts => pts.map(([x, y]) => [round2(x), round2(y)]);

  function fmt(v, d = 2){
    if(!isFinite(v)) return '—';
    const s = Math.abs(v) < 0.5 * Math.pow(10, -d) ? (0).toFixed(d) : v.toFixed(d);
    return s.replace('-', '−');
  }

  function stats(p){
    const n = p.length;
    let mx = 0, my = 0;
    for(const [x, y] of p){ mx += x; my += y; }
    mx /= n; my /= n;
    let sxx = 0, syy = 0, sxy = 0;
    for(const [x, y] of p){
      const dx = x - mx, dy = y - my;
      sxx += dx * dx; syy += dy * dy; sxy += dx * dy;
    }
    const ok = sxx > 1e-12 && syy > 1e-12;
    const r = ok ? sxy / Math.sqrt(sxx * syy) : 0;
    const b = sxx > 1e-12 ? sxy / sxx : 0;
    return {
      n, mx, my, ok,
      sx: Math.sqrt(sxx / Math.max(1, n - 1)),
      sy: Math.sqrt(syy / Math.max(1, n - 1)),
      r, b, a: my - b * mx,
      sse: syy - (sxx > 1e-12 ? (sxy * sxy) / sxx : 0)
    };
  }

  function weightedStats(pts){
    const n = pts.length;
    let W = 0, wx = 0, wy = 0, mx = 0, my = 0;
    for(const q of pts){
      const x = q[0], y = q[1], rad = q[2] > 0 ? q[2] : 1;
      const m = rad * rad; // 2D area = mass proportional to radius squared
      W += m; wx += m * x; wy += m * y;
      mx += x; my += y;
    }
    if(W <= 1e-12) W = 1;
    wx /= W; wy /= W; mx /= Math.max(1, n); my /= Math.max(1, n);
    let vxx = 0, vyy = 0;
    for(const q of pts){
      const x = q[0], y = q[1], rad = q[2] > 0 ? q[2] : 1;
      const m = rad * rad;
      vxx += m * (x - wx) * (x - wx);
      vyy += m * (y - wy) * (y - wy);
    }
    return {
      n, wx, wy, mx, my, totalMass: W,
      sx: Math.sqrt(vxx / W) || 1,
      sy: Math.sqrt(vyy / W) || 1
    };
  }

  function viewOf(pts, pad = 0.1){
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for(const [x, y] of pts){
      if(x < x0) x0 = x; if(x > x1) x1 = x;
      if(y < y0) y0 = y; if(y > y1) y1 = y;
    }
    const dx = (x1 - x0) || 1, dy = (y1 - y0) || 1;
    return { xmin: x0 - dx * pad, xmax: x1 + dx * pad, ymin: y0 - dy * pad, ymax: y1 + dy * pad };
  }

  function sanitizeSettings(raw){
    const s = Object.assign({}, DEFAULT_SETTINGS, raw || {});
    const validModes = Array.isArray(s.modes) ? s.modes.filter(m => ALL_MODES.includes(m)) : [];
    s.modes = validModes.length ? [...new Set(validModes)] : ['corr'];
    if(!['easy', 'medium', 'hard'].includes(s.diff)) s.diff = 'medium';
    s.rounds = [3, 5, 6, 8, 10, 12].includes(Number(s.rounds)) ? Number(s.rounds) : 6;
    s.timerSec = [0, 15, 25, 40].includes(Number(s.timerSec)) ? Number(s.timerSec) : 25;
    s.includeOutlier = !!s.includeOutlier;
    return s;
  }

  function buildRoundSchedule(settings, rng = Math.random){
    const s = sanitizeSettings(settings);
    const total = s.rounds;
    const pool = [...s.modes];
    const schedule = [];
    let bag = [];
    const refill = () => {
      bag = [...pool];
      for(let i = bag.length - 1; i > 0; i--){
        const j = Math.floor(rng() * (i + 1));
        [bag[i], bag[j]] = [bag[j], bag[i]];
      }
      if(schedule.length && bag.length > 1 && bag[0] === schedule[schedule.length - 1]){
        [bag[0], bag[bag.length - 1]] = [bag[bag.length - 1], bag[0]];
      }
    };
    for(let i = 0; i < total; i++){
      if(!bag.length) refill();
      schedule.push(bag.shift());
    }
    if(s.includeOutlier && total >= 4){
      const idx = 1 + Math.floor(rng() * (total - 2)); // middle round (never first or last)
      schedule[idx] = 'outlier';
    }
    return schedule;
  }

  function roundDurationMs(kind, timerSec){
    if(!timerSec || timerSec <= 0) return 0;
    // Give Build mode a bit more breathing room to place 20+ points
    const sec = kind === 'build' ? Math.max(timerSec + 10, 35) : timerSec;
    return sec * 1000;
  }

  /* ---- Generators (using same math as solo game) ---- */
  function rand(a, b, rng = Math.random){ return a + rng() * (b - a); }
  function sgn(rng = Math.random){ return rng() < 0.5 ? -1 : 1; }
  function randn(rng = Math.random){
    let u = 0, v = 0;
    while(!u) u = rng();
    while(!v) v = rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(Math.PI * 2 * v);
  }
  function stdz(v){
    const n = v.length;
    let m = 0; for(const x of v) m += x; m /= n;
    let s = 0; for(const x of v) s += (x - m) * (x - m);
    s = Math.sqrt(s / n) || 1;
    return v.map(x => (x - m) / s);
  }
  function genZ(n, r, rng = Math.random){
    let a = [], b = [];
    for(let i = 0; i < n; i++){ a.push(randn(rng)); b.push(randn(rng)); }
    a = stdz(a); b = stdz(b);
    let c = 0; for(let i = 0; i < n; i++) c += a[i] * b[i]; c /= n;
    b = stdz(b.map((x, i) => x - c * a[i]));
    const k = Math.sqrt(Math.max(0, 1 - r * r));
    return a.map((x, i) => [x, r * x + k * b[i]]);
  }
  function randScale(rng = Math.random){
    return { mx: rand(20, 80, rng), my: rand(20, 80, rng), sx: rand(6, 16, rng), sy: rand(6, 16, rng) };
  }
  function scaleZ(z, o){ return z.map(([x, y]) => [o.mx + o.sx * x, o.my + o.sy * y]); }
  function pickR(diff, rng = Math.random){
    if(diff === 'easy') return rng() < 0.5 ? sgn(rng) * rand(0.76, 0.98, rng) : rand(-0.24, 0.24, rng);
    if(diff === 'hard') return sgn(rng) * rand(0.4, 0.7, rng);
    return rand(-0.97, 0.97, rng);
  }

  function generateRoundPayload(kind, diff = 'medium', rng = Math.random){
    if(kind === 'corr' || kind === 'line'){
      const pts = roundPts(scaleZ(genZ(100, pickR(diff, rng), rng), randScale(rng)));
      return { kind, diff, pts };
    }
    if(kind === 'mean'){
      let z = genZ(100, pickR(diff, rng), rng);
      const skew = rng() < 0.6;
      if(skew){
        let kx = rng() < 0.7 ? rand(0.5, 0.8, rng) * sgn(rng) : 0;
        let ky = rng() < 0.5 ? rand(0.5, 0.8, rng) * sgn(rng) : 0;
        if(!kx && !ky) kx = 0.7;
        z = z.map(([a, b]) => [kx ? Math.exp(kx * a) : a, ky ? Math.exp(ky * b) : b]);
      }
      const pts = roundPts(scaleZ(z, randScale(rng)));
      return { kind, diff, pts, skew };
    }
    if(kind === 'order'){
      const gap = { easy: 0.3, medium: 0.18, hard: 0.08 }[diff] || 0.18;
      let rs, tries = 0;
      const ok = a => {
        const s = [...a].sort((x, y) => x - y);
        for(let i = 1; i < 4; i++) if(s[i] - s[i - 1] < (tries > 2000 ? gap / 2 : gap)) return false;
        return true;
      };
      do { rs = [0, 1, 2, 3].map(() => pickR(diff, rng)); tries++; } while(!ok(rs) && tries < 4000);
      const sets = rs.map(r => roundPts(genZ(60, r, rng)));
      return { kind, diff, sets };
    }
    if(kind === 'build'){
      let target = Math.round(pickR(diff, rng) * 100) / 100;
      if(Math.abs(target) > 0.95) target = Math.sign(target) * 0.95;
      return { kind, diff, target };
    }
    if(kind === 'count'){
      const range = diff === 'easy' ? [45, 160] : diff === 'hard' ? [150, 440] : [85, 300];
      const n = Math.round(rand(range[0], range[1], rng));
      const style = rng();
      let raw = [];
      if(style < 0.42){
        raw = scaleZ(genZ(n, rand(-0.9, 0.9, rng), rng), randScale(rng));
      } else if(style < 0.78){
        const k = 2 + Math.floor(rng() * 2);
        const ctrs = [];
        for(let i = 0; i < k; i++) ctrs.push([rand(20, 80, rng), rand(20, 80, rng), rand(6, 13, rng)]);
        for(let i = 0; i < n; i++){
          const c = ctrs[i % k];
          raw.push([c[0] + randn(rng) * c[2], c[1] + randn(rng) * c[2]]);
        }
      } else {
        raw = scaleZ(genZ(n, rand(-0.3, 0.3, rng), rng), randScale(rng));
      }
      const pts = roundPts2(raw);
      return { kind, diff, pts, count: pts.length };
    }
    if(kind === 'median'){
      const axis = rng() < 0.5 ? 'x' : 'y';
      const n = 90;
      let z = genZ(n, rand(-0.7, 0.7, rng), rng);
      const skewMode = rng() < 0.8;
      if(skewMode){
        const k = rand(0.65, 1.05, rng) * sgn(rng);
        z = z.map(([x, y]) => axis === 'x' ? [Math.exp(k * x), y] : [x, Math.exp(k * y)]);
      } else {
        const shift = rand(2.2, 3.2, rng);
        const split = Math.floor(n * rand(0.28, 0.42, rng));
        z = z.map(([x, y], i) => {
          const d = i < split ? -shift : shift * 0.45;
          return axis === 'x' ? [x + d, y] : [x, y + d];
        });
      }
      const pts = roundPts(scaleZ(z, randScale(rng)));
      return { kind, diff, pts, axis };
    }
    if(kind === 'clusters'){
      const k = 2 + Math.floor(rng() * 5); // 2..6 clusters
      const minDist = diff === 'easy' ? 27 : diff === 'hard' ? 16 : 21;
      const radRange = diff === 'easy' ? [3.6, 5.2] : diff === 'hard' ? [5.4, 7.6] : [4.4, 6.4];
      const centers = [];
      let tries = 0;
      while(centers.length < k && tries < 800){
        tries++;
        const cx = rand(14, 86, rng), cy = rand(14, 86, rng);
        const ok = centers.every(([ox, oy]) => Math.hypot(cx - ox, cy - oy) >= (tries > 400 ? minDist * 0.78 : minDist));
        if(ok) centers.push([cx, cy, rand(radRange[0], radRange[1], rng)]);
      }
      while(centers.length < k) centers.push([rand(15, 85, rng), rand(15, 85, rng), rand(radRange[0], radRange[1], rng)]);
      const pts = [], labels = [];
      centers.forEach(([cx, cy, sr], ci) => {
        const cnt = Math.round(rand(22, 36, rng));
        for(let i = 0; i < cnt; i++){
          pts.push([cx + randn(rng) * sr, cy + randn(rng) * sr]);
          labels.push(ci);
        }
      });
      return { kind, diff, pts: roundPts2(pts), labels, centers: centers.map(c => c.map(round2)), k };
    }
    if(kind === 'predict'){
      const rMag = diff === 'easy' ? rand(0.84, 0.96, rng) : diff === 'hard' ? rand(0.50, 0.78, rng) : rand(0.68, 0.90, rng);
      const pts = roundPts(scaleZ(genZ(85, sgn(rng) * rMag, rng), randScale(rng)));
      const v = viewOf(pts, 0.08);
      const frac = rng() < 0.5 ? rand(0.14, 0.30, rng) : rand(0.70, 0.86, rng);
      const xTarget = round3(v.xmin + (v.xmax - v.xmin) * frac);
      return { kind, diff, pts, xTarget };
    }
    if(kind === 'gravity'){
      const n = diff === 'easy'
        ? Math.round(rand(4, 6, rng))
        : diff === 'hard'
          ? Math.round(rand(14, 21, rng))
          : Math.round(rand(8, 13, rng));
      let bestPts = null, bestShift = -1;
      for(let attempt = 0; attempt < 24; attempt++){
        const pts = [];
        const bigCount = diff === 'easy' ? (rng() < 0.55 ? 1 : 2) : diff === 'hard' ? (1 + Math.floor(rng() * 3)) : (1 + Math.floor(rng() * 2));
        // Anchor heavy circles on one side and lighter dots across the field for real mass contrast
        const heavySide = rng() * Math.PI * 2;
        const radii = [];
        for(let i = 0; i < n; i++){
          if(i < bigCount) radii.push(rand(2.8, 4.0, rng));
          else if(diff === 'medium' && i < bigCount + 3) radii.push(rand(1.7, 2.5, rng));
          else radii.push(rand(1.0, 1.45, rng));
        }
        for(let i = 0; i < n; i++){
          const rad = radii[i];
          let px = 50, py = 50;
          for(let tr = 0; tr < 60; tr++){
            if(i < bigCount){
              const ang = heavySide + rand(-1.05, 1.05, rng);
              const dist = rand(14, 34, rng);
              px = clamp(50 + Math.cos(ang) * dist, 16, 84);
              py = clamp(50 + Math.sin(ang) * dist, 16, 84);
            } else {
              const bias = diff === 'hard' && rng() < 0.72;
              if(bias){
                const ang = heavySide + Math.PI + rand(-1.25, 1.25, rng);
                const dist = rand(10, 36, rng);
                px = clamp(50 + Math.cos(ang) * dist, 12, 88);
                py = clamp(50 + Math.sin(ang) * dist, 12, 88);
              } else {
                px = rand(12, 88, rng);
                py = rand(12, 88, rng);
              }
            }
            const ok = pts.every(([ox, oy, orad]) => Math.hypot(px - ox, py - oy) >= (rad + orad) * 2.7 + 2);
            if(ok) break;
          }
          pts.push([round2(px), round2(py), round2(rad)]);
        }
        const ws = weightedStats(pts);
        const shift = Math.hypot((ws.wx - ws.mx) / ws.sx, (ws.wy - ws.my) / ws.sy);
        if(shift > bestShift){ bestShift = shift; bestPts = pts; }
        if(shift >= 0.35) break;
      }
      return { kind, diff, pts: bestPts };
    }
    if(kind === 'outlier'){
      const r = sgn(rng) * rand(0.35, 0.85, rng), z = genZ(50, r, rng), dir = sgn(rng);
      const xo = dir * rand(3.3, 4.3, rng), yo = -Math.sign(r) * dir * rand(1.3, 2.4, rng);
      const idx = Math.floor(rng() * 51);
      z.splice(idx, 0, [xo, yo]);
      const pts = roundPts(scaleZ(z, randScale(rng)));
      return { kind, diff, pts, idx };
    }
    throw new Error('Unknown mode: ' + kind);
  }

  /* ---- Continuous accuracy curve ---- */
  function curvePts(err, fineT, closeT, maxT){
    if(!isFinite(err) || err > maxT) return 0;
    if(err <= fineT + 1e-9) return Math.round(100 - (err / fineT) * 15);
    if(err <= closeT + 1e-9) return Math.round(84 - ((err - fineT) / (closeT - fineT)) * 29);
    return Math.round(54 - ((err - closeT) / (maxT - closeT)) * 44);
  }

  function scoreSubmission(payload, sub, elapsedMs, durationMs){
    if(!sub || typeof sub !== 'object'){
      return { valid: false, grade: 'miss', basePts: 0, speedBonus: 0, err: Infinity, summary: 'Time’s up' };
    }
    const kind = payload.kind;
    const speedFrac = durationMs > 0 ? clamp(1 - (elapsedMs || 0) / durationMs, 0, 1) : 0.5;

    if(kind === 'corr'){
      const g = Number(sub.g);
      if(!isFinite(g) || g < -1 || g > 1) return { valid: false, grade: 'miss', basePts: 0, speedBonus: 0, err: Infinity, summary: 'Invalid' };
      const st = stats(payload.pts);
      const err = Math.abs(g - st.r);
      const gr = err <= 0.05 + 1e-9 ? 'fine' : err <= 0.10 + 1e-9 ? 'close' : 'miss';
      const basePts = curvePts(err, 0.05, 0.10, 0.35);
      return { valid: true, grade: gr, basePts, speedBonus: 0, err, g, summary: `r = ${fmt(g)} (err ${fmt(err)})` };
    }

    if(kind === 'line'){
      const a = Number(sub.a), b = Number(sub.b);
      if(!isFinite(a) || !isFinite(b)) return { valid: false, grade: 'miss', basePts: 0, speedBonus: 0, err: Infinity, summary: 'No line' };
      const st = stats(payload.pts), v = viewOf(payload.pts);
      let d = 0;
      for(let i = 0; i <= 40; i++){
        const x = v.xmin + (v.xmax - v.xmin) * i / 40;
        d += Math.abs((a + b * x) - (st.a + st.b * x));
      }
      d /= 41 * st.sy;
      const gr = d <= 0.12 + 1e-9 ? 'fine' : d <= 0.25 + 1e-9 ? 'close' : 'miss';
      const basePts = curvePts(d, 0.12, 0.25, 0.70);
      return { valid: true, grade: gr, basePts, speedBonus: 0, err: d, a, b, summary: `dist ${fmt(d)} σ` };
    }

    if(kind === 'mean'){
      if(!Array.isArray(sub.g) || sub.g.length !== 2) return { valid: false, grade: 'miss', basePts: 0, speedBonus: 0, err: Infinity, summary: 'No target' };
      const gx = Number(sub.g[0]), gy = Number(sub.g[1]);
      if(!isFinite(gx) || !isFinite(gy)) return { valid: false, grade: 'miss', basePts: 0, speedBonus: 0, err: Infinity, summary: 'No target' };
      const st = stats(payload.pts);
      const err = Math.hypot((gx - st.mx) / st.sx, (gy - st.my) / st.sy);
      const gr = err <= 0.15 + 1e-9 ? 'fine' : err <= 0.30 + 1e-9 ? 'close' : 'miss';
      const basePts = curvePts(err, 0.15, 0.30, 0.80);
      return { valid: true, grade: gr, basePts, speedBonus: 0, err, g: [gx, gy], summary: `dist ${fmt(err)} σ` };
    }

    if(kind === 'order'){
      const nums = sub.nums;
      if(!Array.isArray(nums) || nums.length !== 4) return { valid: false, grade: 'miss', basePts: 0, speedBonus: 0, err: Infinity, summary: 'Incomplete' };
      const sortedNums = [...nums].sort((x, y) => x - y);
      if(sortedNums.join(',') !== '1,2,3,4') return { valid: false, grade: 'miss', basePts: 0, speedBonus: 0, err: Infinity, summary: 'Incomplete' };
      const rs = payload.sets.map(pts => stats(pts).r);
      const seq = [0, 1, 2, 3].map(i => ({ num: nums[i], r: rs[i] })).sort((x, y) => x.num - y.num).map(x => x.r);
      let inv = 0;
      for(let i = 0; i < 4; i++) for(let j = i + 1; j < 4; j++) if(seq[i] > seq[j]) inv++;
      const gr = inv === 0 ? 'fine' : inv === 1 ? 'close' : 'miss';
      const table = [100, 70, 40, 15, 0, 0, 0];
      const basePts = table[inv] || 0;
      return { valid: true, grade: gr, basePts, speedBonus: 0, err: inv, nums, inv, summary: inv === 0 ? 'Perfect order!' : `${inv} ${inv === 1 ? 'inversion' : 'inversions'}` };
    }

    if(kind === 'build'){
      const pts = sub.pts;
      if(!Array.isArray(pts) || pts.length < 20 || pts.length > 30){
        return { valid: false, grade: 'miss', basePts: 0, speedBonus: 0, err: Infinity, summary: 'Need 20–30 pts' };
      }
      const cleanPts = [];
      for(const q of pts){
        if(!Array.isArray(q) || q.length !== 2 || !isFinite(q[0]) || !isFinite(q[1])){
          return { valid: false, grade: 'miss', basePts: 0, speedBonus: 0, err: Infinity, summary: 'Invalid points' };
        }
        cleanPts.push([clamp(q[0], 0, 10), clamp(q[1], 0, 10)]);
      }
      const st = stats(cleanPts);
      if(!st.ok) return { valid: false, grade: 'miss', basePts: 0, speedBonus: 0, err: Infinity, summary: 'Flat points' };
      const err = Math.abs(st.r - payload.target);
      const gr = err <= 0.05 + 1e-9 ? 'fine' : err <= 0.10 + 1e-9 ? 'close' : 'miss';
      const basePts = curvePts(err, 0.05, 0.10, 0.35);
      return { valid: true, grade: gr, basePts, speedBonus: 0, err, builtR: st.r, pts: roundPts(cleanPts), summary: `r = ${fmt(st.r)} (err ${fmt(err)})` };
    }

    if(kind === 'count'){
      const g = Math.round(Number(sub.g));
      if(!isFinite(g) || g < 1 || g > 2000) return { valid: false, grade: 'miss', basePts: 0, speedBonus: 0, err: Infinity, summary: 'No estimate' };
      const n = payload.pts.length;
      const diff = Math.abs(g - n);
      const rel = diff / Math.max(1, n);
      const effRel = diff <= 3 ? Math.min(rel, 0.04) : rel;
      const gr = (rel <= 0.08 + 1e-9 || diff <= 3) ? 'fine' : (rel <= 0.18 + 1e-9 || diff <= 7) ? 'close' : 'miss';
      const basePts = curvePts(effRel, 0.08, 0.18, 0.50);
      const deltaTxt = diff === 0 ? 'exact!' : `${g > n ? '+' : '−'}${diff}`;
      return { valid: true, grade: gr, basePts, speedBonus: 0, err: rel, g, summary: `${g} pts (${deltaTxt})` };
    }

    if(kind === 'median'){
      const cut = Number(sub.cut);
      if(!isFinite(cut)) return { valid: false, grade: 'miss', basePts: 0, speedBonus: 0, err: Infinity, summary: 'No cut' };
      const ax = payload.axis === 'y' ? 1 : 0;
      const n = payload.pts.length;
      let below = 0;
      for(const q of payload.pts){
        if(q[ax] < cut) below += 1;
        else if(q[ax] === cut) below += 0.5;
      }
      const frac = below / Math.max(1, n);
      const err = Math.abs(frac - 0.5);
      const gr = err <= 0.04 + 1e-9 ? 'fine' : err <= 0.09 + 1e-9 ? 'close' : 'miss';
      const basePts = curvePts(err, 0.04, 0.09, 0.30);
      const p1 = Math.round(frac * 100);
      return { valid: true, grade: gr, basePts, speedBonus: 0, err, cut, frac: round3(frac), summary: `${p1}% / ${100 - p1}%` };
    }

    if(kind === 'clusters'){
      const k = Math.round(Number(sub.k));
      if(!Number.isInteger(k) || k < 2 || k > 6) return { valid: false, grade: 'miss', basePts: 0, speedBonus: 0, err: Infinity, summary: 'No pick' };
      const diff = Math.abs(k - payload.k);
      const gr = diff === 0 ? 'fine' : diff === 1 ? 'close' : 'miss';
      const basePts = diff === 0 ? 85 : diff === 1 ? 55 : 0;
      const speedBonus = diff === 0 ? Math.round(speedFrac * 15) : 0;
      return { valid: true, grade: gr, basePts, speedBonus, err: diff, k, summary: `${k} groups ${diff === 0 ? '✓' : diff === 1 ? '(±1)' : '✗'}` };
    }

    if(kind === 'predict'){
      const y = Number(sub.y);
      if(!isFinite(y)) return { valid: false, grade: 'miss', basePts: 0, speedBonus: 0, err: Infinity, summary: 'No forecast' };
      const st = stats(payload.pts);
      const yTrue = st.a + st.b * payload.xTarget;
      const err = Math.abs(y - yTrue) / Math.max(1e-6, st.sy);
      const gr = err <= 0.18 + 1e-9 ? 'fine' : err <= 0.36 + 1e-9 ? 'close' : 'miss';
      const basePts = curvePts(err, 0.18, 0.36, 0.95);
      return { valid: true, grade: gr, basePts, speedBonus: 0, err, y, summary: `err ${fmt(err)} σ` };
    }

    if(kind === 'gravity'){
      if(!Array.isArray(sub.g) || sub.g.length !== 2) return { valid: false, grade: 'miss', basePts: 0, speedBonus: 0, err: Infinity, summary: 'No target' };
      const gx = Number(sub.g[0]), gy = Number(sub.g[1]);
      if(!isFinite(gx) || !isFinite(gy)) return { valid: false, grade: 'miss', basePts: 0, speedBonus: 0, err: Infinity, summary: 'No target' };
      const ws = weightedStats(payload.pts);
      const err = Math.hypot((gx - ws.wx) / ws.sx, (gy - ws.wy) / ws.sy);
      const gr = err <= 0.15 + 1e-9 ? 'fine' : err <= 0.30 + 1e-9 ? 'close' : 'miss';
      const basePts = curvePts(err, 0.15, 0.30, 0.80);
      return { valid: true, grade: gr, basePts, speedBonus: 0, err, g: [gx, gy], summary: `dist ${fmt(err)} σ` };
    }

    if(kind === 'outlier'){
      const sel = Number(sub.sel);
      if(!Number.isInteger(sel) || sel < 0 || sel >= payload.pts.length){
        return { valid: false, grade: 'miss', basePts: 0, speedBonus: 0, err: Infinity, summary: 'No pick' };
      }
      const right = sel === payload.idx;
      const basePts = right ? 85 : 0;
      const speedBonus = right ? Math.round(speedFrac * 15) : 0;
      return { valid: true, grade: right ? 'fine' : 'miss', basePts, speedBonus, err: right ? 0 : 1, sel, summary: right ? 'Caught it! ✓' : 'Missed ✗' };
    }

    return { valid: false, grade: 'miss', basePts: 0, speedBonus: 0, err: Infinity, summary: 'Unknown' };
  }

  function tallyRound(players, payload, submissionsById, durationMs){
    const scored = players.map(pl => {
      const entry = submissionsById[pl.id];
      const sc = scoreSubmission(payload, entry ? entry.sub : null, entry ? entry.elapsedMs : durationMs, durationMs);
      return { pl, sc, raw: sc.basePts + sc.speedBonus, elapsedMs: entry ? entry.elapsedMs : durationMs };
    });

    // Determine best-in-round bonus (+15) when >= 2 players and best raw > 0
    let bestIds = new Set();
    if(players.length >= 2){
      const valid = scored.filter(x => x.raw > 0);
      if(valid.length){
        const isBinary = payload.kind === 'outlier' || payload.kind === 'clusters';
        if(isBinary){
          const maxRaw = Math.max(...valid.map(x => x.raw));
          valid.filter(x => x.raw === maxRaw).forEach(x => bestIds.add(x.pl.id));
        } else {
          const minErr = Math.min(...valid.map(x => x.sc.err));
          valid.filter(x => Math.abs(x.sc.err - minErr) <= 1e-6).forEach(x => bestIds.add(x.pl.id));
        }
      }
    }

    const entries = scored.map(({ pl, sc, raw, elapsedMs }) => {
      const bestBonus = bestIds.has(pl.id) ? 15 : 0;
      const newStreak = sc.grade !== 'miss' ? (pl.streak || 0) + 1 : 0;
      const streakBonus = (sc.grade !== 'miss' && newStreak >= 3) ? 10 : 0;
      const gained = raw + bestBonus + streakBonus;
      const newScore = (pl.score || 0) + gained;
      const newBestStreak = Math.max(pl.bestStreak || 0, newStreak);
      const newFine = (pl.fine || 0) + (sc.grade === 'fine' ? 1 : 0);
      const histMark = !sc.valid ? 'timeout' : sc.grade;

      return {
        id: pl.id,
        name: pl.name,
        color: pl.color,
        grade: sc.grade,
        valid: sc.valid,
        basePts: sc.basePts,
        speedBonus: sc.speedBonus,
        bestBonus,
        streakBonus,
        gained,
        totalScore: newScore,
        streak: newStreak,
        bestStreak: newBestStreak,
        fine: newFine,
        histMark,
        err: isFinite(sc.err) ? round3(sc.err) : null,
        summary: sc.summary,
        // Compact per-mode visual fields for comparative reveal on canvas
        g: sc.g !== undefined ? sc.g : undefined,
        a: sc.a !== undefined ? sc.a : undefined,
        b: sc.b !== undefined ? sc.b : undefined,
        sel: sc.sel !== undefined ? sc.sel : undefined,
        nums: sc.nums !== undefined ? sc.nums : undefined,
        cut: sc.cut !== undefined ? round3(sc.cut) : undefined,
        frac: sc.frac !== undefined ? sc.frac : undefined,
        k: sc.k !== undefined ? sc.k : undefined,
        y: sc.y !== undefined ? round3(sc.y) : undefined,
        builtR: sc.builtR !== undefined ? sc.builtR : undefined,
        pts: sc.pts !== undefined ? sc.pts : undefined,
        elapsedMs: Math.round(elapsedMs || 0)
      };
    });

    entries.sort((x, y) => (y.gained - x.gained) || (y.totalScore - x.totalScore) || (x.elapsedMs - y.elapsedMs));
    return entries;
  }

  /* ---- Team Consensus & Fusion Scoring ---- */
  function computeTeamConsensus(payload, memberScored, durationMs){
    const valid = memberScored.filter(m => m.sc.valid);
    const kind = payload.kind;
    if(!valid.length){
      return {
        sc: { valid: false, grade: 'miss', basePts: 0, speedBonus: 0, err: Infinity, summary: 'No answers' },
        avgElapsedMs: durationMs,
        crowdBoost: false,
        avgMemberErr: null
      };
    }

    const k = valid.length;
    const avgElapsedMs = valid.reduce((s, m) => s + (m.elapsedMs || 0), 0) / k;
    const avgMemberErr = valid.reduce((s, m) => s + (isFinite(m.sc.err) ? m.sc.err : 0), 0) / k;
    let sc;

    if(kind === 'corr'){
      const gMean = valid.reduce((s, m) => s + m.sc.g, 0) / k;
      sc = scoreSubmission(payload, { g: gMean }, avgElapsedMs, durationMs);
      sc.summary = `avg r = ${fmt(gMean)} (err ${fmt(sc.err)})`;
    } else if(kind === 'line'){
      const aMean = valid.reduce((s, m) => s + m.sc.a, 0) / k;
      const bMean = valid.reduce((s, m) => s + m.sc.b, 0) / k;
      sc = scoreSubmission(payload, { a: aMean, b: bMean }, avgElapsedMs, durationMs);
      sc.summary = `fused dist ${fmt(sc.err)} σ`;
    } else if(kind === 'mean' || kind === 'gravity'){
      const xMean = valid.reduce((s, m) => s + m.sc.g[0], 0) / k;
      const yMean = valid.reduce((s, m) => s + m.sc.g[1], 0) / k;
      sc = scoreSubmission(payload, { g: [xMean, yMean] }, avgElapsedMs, durationMs);
      sc.summary = `avg dist ${fmt(sc.err)} σ`;
    } else if(kind === 'build'){
      const rMean = valid.reduce((s, m) => s + m.sc.builtR, 0) / k;
      const err = Math.abs(rMean - payload.target);
      const gr = err <= 0.05 + 1e-9 ? 'fine' : err <= 0.10 + 1e-9 ? 'close' : 'miss';
      const basePts = curvePts(err, 0.05, 0.10, 0.35);
      // Compute average regression line across valid member point sets for fused canvas preview
      const memberLines = valid.map(m => stats(m.sc.pts));
      const aMean = memberLines.reduce((s, st) => s + st.a, 0) / k;
      const bMean = memberLines.reduce((s, st) => s + st.b, 0) / k;
      sc = {
        valid: true, grade: gr, basePts, speedBonus: 0, err,
        builtR: rMean, a: aMean, b: bMean,
        summary: `avg r = ${fmt(rMean)} (err ${fmt(err)})`
      };
    } else if(kind === 'count'){
      const gMean = valid.reduce((s, m) => s + m.sc.g, 0) / k;
      const n = payload.pts.length;
      const diff = Math.abs(gMean - n);
      const rel = diff / Math.max(1, n);
      const effRel = diff <= 3 ? Math.min(rel, 0.04) : rel;
      const gr = (rel <= 0.08 + 1e-9 || diff <= 3) ? 'fine' : (rel <= 0.18 + 1e-9 || diff <= 7) ? 'close' : 'miss';
      const basePts = curvePts(effRel, 0.08, 0.18, 0.50);
      const gTxt = Math.abs(gMean - Math.round(gMean)) < 1e-6 ? String(Math.round(gMean)) : fmt(gMean, 1);
      const dTxt = diff < 0.05 ? 'exact!' : `${gMean > n ? '+' : '−'}${Math.abs(diff - Math.round(diff)) < 1e-6 ? Math.round(diff) : fmt(diff, 1)}`;
      sc = { valid: true, grade: gr, basePts, speedBonus: 0, err: rel, g: round2(gMean), summary: `avg ${gTxt} pts (${dTxt})` };
    } else if(kind === 'median'){
      const cutMean = valid.reduce((s, m) => s + m.sc.cut, 0) / k;
      sc = scoreSubmission(payload, { cut: cutMean }, avgElapsedMs, durationMs);
      const p1 = Math.round(sc.frac * 100);
      sc.summary = `fused ${p1}% / ${100 - p1}%`;
    } else if(kind === 'clusters'){
      // Average all teammates' picks continuously so (4, 3) and (4, 5) score symmetrically
      const kMean = valid.reduce((s, m) => s + m.sc.k, 0) / k;
      const err = Math.abs(kMean - payload.k);
      const exactCnt = valid.filter(m => m.sc.k === payload.k).length;
      const speedFrac = durationMs > 0 ? clamp(1 - avgElapsedMs / durationMs, 0, 1) : 0.5;
      let gr, basePts, speedBonus = 0;
      if(err <= 1e-9){
        gr = 'fine'; basePts = 85; speedBonus = Math.round(speedFrac * 15);
      } else if(err <= 0.25 + 1e-9){
        gr = 'fine'; basePts = 85; speedBonus = Math.round(speedFrac * 10);
      } else if(err <= 1.0 + 1e-9){
        gr = 'close'; basePts = Math.round(84 - ((err - 0.25) / 0.75) * 29);
      } else if(err <= 1.5 + 1e-9){
        gr = 'miss'; basePts = Math.round(54 - ((err - 1.0) / 0.5) * 34);
      } else {
        gr = 'miss'; basePts = 0;
      }
      const kTxt = Math.abs(kMean - Math.round(kMean)) < 1e-6 ? String(Math.round(kMean)) : fmt(kMean, 1);
      sc = {
        valid: true, grade: gr, basePts, speedBonus, err, k: round2(kMean),
        summary: `avg ${kTxt} (${exactCnt}/${k} ✓)`
      };
    } else if(kind === 'order'){
      const avgRank = [0, 1, 2, 3].map(j => valid.reduce((s, m) => s + m.sc.nums[j], 0) / k);
      const idxs = [0, 1, 2, 3].sort((a, b) => (avgRank[a] - avgRank[b]) || (a - b));
      const nums = [0, 0, 0, 0];
      idxs.forEach((plotIdx, rankIdx) => { nums[plotIdx] = rankIdx + 1; });
      // Score fractional inversions directly from averaged ranks so tied teammate ranks average fairly
      const rs = payload.sets.map(pts => stats(pts).r);
      let inv = 0;
      for(let i = 0; i < 4; i++){
        for(let j = i + 1; j < 4; j++){
          const diffR = rs[i] - rs[j];
          if(Math.abs(diffR) < 1e-12) continue;
          const diffRank = avgRank[i] - avgRank[j];
          if(Math.abs(diffRank) < 1e-9) inv += 0.5;
          else if((diffR < 0 && diffRank > 0) || (diffR > 0 && diffRank < 0)) inv += 1;
        }
      }
      const table = [100, 70, 40, 15, 0, 0, 0];
      const lo = Math.floor(inv), hi = Math.min(6, Math.ceil(inv));
      const basePts = Math.round(table[lo] + (table[hi] - table[lo]) * (inv - lo));
      const gr = inv <= 1e-9 ? 'fine' : inv <= 1 + 1e-9 ? 'close' : 'miss';
      const invTxt = Math.abs(inv - Math.round(inv)) < 1e-6 ? String(Math.round(inv)) : fmt(inv, 1);
      sc = {
        valid: true, grade: gr, basePts, speedBonus: 0, err: inv, nums, inv,
        avgRank: avgRank.map(round3),
        summary: inv <= 1e-9 ? 'Consensus: perfect!' : `Consensus: ${invTxt} ${inv === 1 ? 'inv.' : 'invs.'}`
      };
    } else if(kind === 'predict'){
      const yMean = valid.reduce((s, m) => s + m.sc.y, 0) / k;
      sc = scoreSubmission(payload, { y: yMean }, avgElapsedMs, durationMs);
      sc.summary = `fused err ${fmt(sc.err)} σ`;
    } else if(kind === 'outlier'){
      // Average accuracy across teammates so mixed picks get fair partial credit instead of 0/100 coin flip
      const buckets = new Map();
      valid.forEach(m => {
        const idx = m.sc.sel;
        if(!buckets.has(idx)) buckets.set(idx, { idx, count: 0, sumMs: 0 });
        const b = buckets.get(idx);
        b.count++;
        b.sumMs += (m.elapsedMs || 0);
      });
      const ranked = [...buckets.values()].sort((a, b) => (b.count - a.count) || ((a.sumMs / a.count) - (b.sumMs / b.count)));
      const pick = ranked[0].idx;
      const rightCount = valid.filter(m => m.sc.sel === payload.idx).length;
      const rightFrac = rightCount / k;
      const speedFrac = durationMs > 0 ? clamp(1 - avgElapsedMs / durationMs, 0, 1) : 0.5;
      const basePts = Math.round(rightFrac * 85);
      const speedBonus = rightCount > 0 ? Math.round(rightFrac * speedFrac * 15) : 0;
      const gr = rightCount === k ? 'fine' : rightFrac >= 0.5 ? 'close' : 'miss';
      sc = {
        valid: true, grade: gr,
        basePts,
        speedBonus,
        err: 1 - rightFrac,
        sel: pick,
        summary: rightCount === k
          ? `Caught it! (${rightCount}/${k} ✓)`
          : rightCount > 0
            ? `${rightCount}/${k} caught it (${Math.round(rightFrac * 100)}%)`
            : `Missed (0/${k} ✓)`
      };
    } else {
      sc = { valid: false, grade: 'miss', basePts: 0, speedBonus: 0, err: Infinity, summary: 'Unknown' };
    }

    const isContinuous = kind === 'corr' || kind === 'line' || kind === 'mean' || kind === 'gravity' || kind === 'build' || kind === 'count' || kind === 'median' || kind === 'predict' || kind === 'clusters';
    const crowdBoost = k >= 2 && isContinuous && isFinite(sc.err) && isFinite(avgMemberErr) && (sc.err + 0.005 < avgMemberErr);

    return { sc, avgElapsedMs, crowdBoost, avgMemberErr: isFinite(avgMemberErr) ? round3(avgMemberErr) : null };
  }

  function tallyTeamRound(teams, players, payload, submissionsById, durationMs){
    const activeTeams = teams.filter(t => players.some(p => p.teamId === t.id));
    const teamResults = activeTeams.map(team => {
      const members = players.filter(p => p.teamId === team.id);
      const memberScored = members.map(pl => {
        const entry = submissionsById[pl.id];
        const sc = scoreSubmission(payload, entry ? entry.sub : null, entry ? entry.elapsedMs : durationMs, durationMs);
        return { pl, sc, elapsedMs: entry ? entry.elapsedMs : durationMs };
      });
      const consensus = computeTeamConsensus(payload, memberScored, durationMs);
      const raw = consensus.sc.basePts + consensus.sc.speedBonus;
      return { team, memberScored, consensus, raw };
    });

    // Sharpest team bonus (+15) when >= 2 active teams
    const bestTeamIds = new Set();
    if(teamResults.length >= 2){
      const valid = teamResults.filter(x => x.raw > 0);
      if(valid.length){
        const isBinary = payload.kind === 'outlier' || payload.kind === 'clusters';
        if(isBinary){
          const maxRaw = Math.max(...valid.map(x => x.raw));
          valid.filter(x => x.raw === maxRaw).forEach(x => bestTeamIds.add(x.team.id));
        } else {
          const minErr = Math.min(...valid.map(x => x.consensus.sc.err));
          valid.filter(x => Math.abs(x.consensus.sc.err - minErr) <= 1e-6).forEach(x => bestTeamIds.add(x.team.id));
        }
      }
    }

    const teamEntries = teamResults.map(({ team, memberScored, consensus, raw }) => {
      const sc = consensus.sc;
      const bestBonus = bestTeamIds.has(team.id) ? 15 : 0;
      const newStreak = sc.grade !== 'miss' ? (team.streak || 0) + 1 : 0;
      const streakBonus = (sc.grade !== 'miss' && newStreak >= 3) ? 10 : 0;
      const gained = raw + bestBonus + streakBonus;
      const newScore = (team.score || 0) + gained;
      const newBestStreak = Math.max(team.bestStreak || 0, newStreak);
      const newFine = (team.fine || 0) + (sc.grade === 'fine' ? 1 : 0);
      const histMark = !sc.valid ? 'timeout' : sc.grade;

      const members = memberScored.map(({ pl, sc: msc, elapsedMs }) => {
        const mNewStreak = msc.grade !== 'miss' ? (pl.streak || 0) + 1 : 0;
        const mGained = msc.basePts + msc.speedBonus;
        return {
          id: pl.id,
          name: pl.name,
          color: pl.color,
          teamId: team.id,
          valid: msc.valid,
          grade: msc.grade,
          gained: mGained,
          totalScore: (pl.score || 0) + mGained,
          streak: mNewStreak,
          bestStreak: Math.max(pl.bestStreak || 0, mNewStreak),
          fine: (pl.fine || 0) + (msc.grade === 'fine' ? 1 : 0),
          histMark: !msc.valid ? 'timeout' : msc.grade,
          err: isFinite(msc.err) ? round3(msc.err) : null,
          summary: msc.summary,
          g: msc.g !== undefined ? msc.g : undefined,
          a: msc.a !== undefined ? msc.a : undefined,
          b: msc.b !== undefined ? msc.b : undefined,
          sel: msc.sel !== undefined ? msc.sel : undefined,
          nums: msc.nums !== undefined ? msc.nums : undefined,
          cut: msc.cut !== undefined ? round3(msc.cut) : undefined,
          frac: msc.frac !== undefined ? msc.frac : undefined,
          k: msc.k !== undefined ? msc.k : undefined,
          y: msc.y !== undefined ? round3(msc.y) : undefined,
          builtR: msc.builtR !== undefined ? msc.builtR : undefined,
          pts: msc.pts !== undefined ? msc.pts : undefined,
          elapsedMs: Math.round(elapsedMs || 0)
        };
      });

      return {
        id: team.id,
        name: team.name,
        color: team.color,
        isTeam: true,
        grade: sc.grade,
        valid: sc.valid,
        basePts: sc.basePts,
        speedBonus: sc.speedBonus,
        bestBonus,
        streakBonus,
        gained,
        totalScore: newScore,
        streak: newStreak,
        bestStreak: newBestStreak,
        fine: newFine,
        histMark,
        err: isFinite(sc.err) ? round3(sc.err) : null,
        avgMemberErr: consensus.avgMemberErr,
        crowdBoost: consensus.crowdBoost,
        summary: sc.summary,
        g: sc.g !== undefined ? sc.g : undefined,
        a: sc.a !== undefined ? sc.a : undefined,
        b: sc.b !== undefined ? sc.b : undefined,
        sel: sc.sel !== undefined ? sc.sel : undefined,
        nums: sc.nums !== undefined ? sc.nums : undefined,
        cut: sc.cut !== undefined ? round3(sc.cut) : undefined,
        frac: sc.frac !== undefined ? sc.frac : undefined,
        k: sc.k !== undefined ? sc.k : undefined,
        y: sc.y !== undefined ? round3(sc.y) : undefined,
        builtR: sc.builtR !== undefined ? sc.builtR : undefined,
        validCount: members.filter(m => m.valid).length,
        memberCount: members.length,
        members,
        elapsedMs: Math.round(consensus.avgElapsedMs || 0)
      };
    });

    teamEntries.sort((x, y) => (y.gained - x.gained) || (y.totalScore - x.totalScore) || (x.elapsedMs - y.elapsedMs));
    return teamEntries;
  }

  const MPCore = {
    PLAYER_COLORS,
    TEAM_COLORS,
    DEFAULT_NAMES,
    DEFAULT_TEAM_NAMES,
    ALL_MODES,
    DEFAULT_SETTINGS,
    sanitizeSettings,
    buildRoundSchedule,
    roundDurationMs,
    generateRoundPayload,
    scoreSubmission,
    tallyRound,
    computeTeamConsensus,
    tallyTeamRound,
    stats,
    weightedStats,
    viewOf,
    fmt
  };

  if(typeof module !== 'undefined' && module.exports) module.exports = MPCore;
  else global.MPCore = MPCore;
})(typeof window !== 'undefined' ? window : globalThis);
