import * as THREE from 'three';
import { TRACK, TRACK_POINTS, BANKED_SECTION } from './config.js';
import { clamp, lerp, smoothstep, fbm, noise2, mulberry, mergeParts, canvasTexture, textTexture } from './util.js';

const HW = TRACK.halfWidth;
const CURB_W = 1.1;
const CHUNK = 60;           // отсчётов трассы на один кусок геометрии
const CELL = 14;            // шаг сетки ландшафта, м

const C_GRASS_EDGE = new THREE.Color(0x6f7f3e);
const C_GRASS = new THREE.Color(0x5b7336);
const C_RAIL = new THREE.Color(0xb4babd);
const C_RAIL_DARK = new THREE.Color(0x878e92);
const C_POST = new THREE.Color(0x6a6f72);
const C_RED = new THREE.Color(0xc42a1e);
const C_WHITE = new THREE.Color(0xeeece4);

// Накопитель плоских четырёхугольников с цветом
class Quads {
  constructor() { this.p = []; this.c = []; }
  add(a, b, c, d, col) {
    this.p.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z, a.x, a.y, a.z, c.x, c.y, c.z, d.x, d.y, d.z);
    for (let i = 0; i < 6; i++) this.c.push(col.r, col.g, col.b);
  }
  build() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.p, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.c, 3));
    g.computeVertexNormals();
    return g;
  }
}

export class Track {
  constructor(scene) {
    this.scene = scene;
    this.group = new THREE.Group();
    scene.add(this.group);
    this.cullables = [];
    this.treeMeshes = [];
    this.exclusions = [];
    this.buildPath();
    this.buildTerrain();
    this.buildRoad();
    this.buildTrackside();
    this.buildStart();
    this.buildCheckpoints();
    this.buildSigns();
    this.buildTrees();
  }

  // ---------- Осевая линия ----------
  buildPath() {
    const pts = TRACK_POINTS.map(([x, z, y]) => new THREE.Vector3(x, y, z));
    const curve = new THREE.CatmullRomCurve3(pts, true, 'centripetal');
    const M = pts.length * 60;
    const dense = [];
    let len = 0;
    const cum = [0];
    for (let i = 0; i <= M; i++) {
      dense.push(curve.getPoint((i % M) / M));
      if (i) { len += Math.hypot(dense[i].x - dense[i - 1].x, dense[i].z - dense[i - 1].z); cum.push(len); }
    }
    const N = Math.round(len / TRACK.step / CHUNK) * CHUNK;
    let X = new Float64Array(N), Y = new Float64Array(N), Z = new Float64Array(N);
    for (let i = 0, j = 0; i < N; i++) {
      const s = (i / N) * len;
      while (cum[j + 1] < s) j++;
      const f = (s - cum[j]) / (cum[j + 1] - cum[j]);
      X[i] = lerp(dense[j].x, dense[j + 1].x, f);
      Y[i] = lerp(dense[j].y, dense[j + 1].y, f);
      Z[i] = lerp(dense[j].z, dense[j + 1].z, f);
    }
    X = this.blur(X, 3, 2); Z = this.blur(Z, 3, 2); Y = this.blur(Y, 9, 3);

    this.n = N; this.x = X; this.y = Y; this.z = Z;
    this.tx = new Float64Array(N); this.tz = new Float64Array(N);
    let k = new Float64Array(N);
    let total = 0;
    for (let i = 0; i < N; i++) {
      const a = (i + N - 1) % N, b = (i + 1) % N;
      const dx = X[b] - X[a], dz = Z[b] - Z[a], l = Math.hypot(dx, dz);
      this.tx[i] = dx / l; this.tz[i] = dz / l;
      total += Math.hypot(X[b] - X[i], Z[b] - Z[i]);
    }
    this.length = total;
    this.step = total / N;
    for (let i = 0; i < N; i++) {
      const b = (i + 1) % N;
      // >0 — поворот налево
      const cross = this.tz[i] * this.tx[b] - this.tx[i] * this.tz[b];
      k[i] = Math.asin(clamp(cross, -1, 1)) / this.step;
    }
    this.k = k = this.blur(k, 2, 2);

    // Соответствие опорных точек отсчётам
    this.anchor = TRACK_POINTS.map(([x, z]) => this.nearestGlobal(x, z));
    this.anchor[0] = 0;
    this.sections = TRACK_POINTS.flatMap((p, i) => (p[3] ? [{ idx: this.anchor[i], name: p[3] }] : []));
    const bs = this.sections.findIndex((q) => q.name === BANKED_SECTION);
    this.banked = [this.sections[bs].idx, this.sections[bs + 1].idx];

    const [bA, bB] = this.banked;
    let slope = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      const banked = i > bA && i < bB && k[i] > 0.012;
      slope[i] = banked ? -clamp(k[i] * 6, 0, 0.21) : clamp(-k[i] * 2.4, -0.085, 0.085);
    }
    this.slope = this.blur(slope, 5, 2);

    // Расстояние до отбойников слева и справа
    let oL = new Float64Array(N), oR = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      const wide = 4.6 + 3.4 * noise2(i * 0.02, 3.3);
      const outer = clamp(Math.abs(k[i]) * 220, 0, 4);
      oL[i] = HW + wide + (k[i] < 0 ? outer : 0);
      oR[i] = HW + wide + (k[i] > 0 ? outer : 0);
    }
    for (let i = 0; i < N; i++) {
      let kl = 0, kr = 0;
      for (let j = -8; j <= 8; j++) {
        const q = k[(i + j + N) % N];
        kl = Math.max(kl, q); kr = Math.max(kr, -q);
      }
      if (kl > 0.01) oL[i] = Math.min(oL[i], 1 / kl - 3.5);
      if (kr > 0.01) oR[i] = Math.min(oR[i], 1 / kr - 3.5);
      const straight = Math.min(i, N - i) < 70;
      if (straight) { oL[i] = 11; oR[i] = 11; }
    }
    this.offL = this.blur(oL, 6, 2); this.offR = this.blur(oR, 6, 2);

    // Поребрики
    this.curbL = new Uint8Array(N); this.curbR = new Uint8Array(N);
    for (let i = 0; i < N; i++) {
      if (Math.abs(k[i]) < 1 / 170) continue;
      for (let j = -5; j <= 7; j++) {
        const q = (i + j + N) % N;
        if (k[i] > 0) this.curbL[q] = 1; else this.curbR[q] = 1;
        if (Math.abs(k[i]) > 1 / 90) { this.curbL[q] = 1; this.curbR[q] = 1; }
      }
    }

    this.checkpoints = [];
    for (let c = 1; c <= TRACK.checkpoints; c++) this.checkpoints.push(Math.round((c / TRACK.checkpoints) * N) % N);
  }

  blur(src, radius, passes) {
    let a = src;
    const n = src.length;
    for (let p = 0; p < passes; p++) {
      const b = new Float64Array(n);
      let sum = 0;
      for (let j = -radius; j <= radius; j++) sum += a[(j + n) % n];
      for (let i = 0; i < n; i++) {
        b[i] = sum / (radius * 2 + 1);
        sum += a[(i + radius + 1) % n] - a[(i - radius + n) % n];
      }
      a = b;
    }
    return a;
  }

  nearestGlobal(x, z) {
    let best = 0, bd = Infinity;
    for (let i = 0; i < this.n; i++) {
      const d = (this.x[i] - x) ** 2 + (this.z[i] - z) ** 2;
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  }

  // Высота полотна/обочины у отсчёта i со смещением d (влево — плюс)
  heightAt(i, d) {
    const e = clamp(d, -HW, HW);
    return this.y[i] + e * this.slope[i] - Math.max(0, Math.abs(d) - HW) * 0.06;
  }

  point(i, d, up = 0) {
    i = (i + this.n) % this.n;
    return new THREE.Vector3(this.x[i] + this.tz[i] * d, this.heightAt(i, d) + up, this.z[i] - this.tx[i] * d);
  }

  heading(i) { return Math.atan2(this.tx[i], this.tz[i]); }

  // Проекция точки на трассу. hint — прошлый индекс; результат пишется в out.
  sample(x, z, hint, out) {
    const n = this.n;
    let i = hint;
    let bd = (this.x[i] - x) ** 2 + (this.z[i] - z) ** 2;
    for (const dir of [1, -1]) {
      for (let g = 0; g < 80; g++) {
        const j = (i + dir + n) % n;
        const d = (this.x[j] - x) ** 2 + (this.z[j] - z) ** 2;
        if (d >= bd) break;
        bd = d; i = j;
      }
    }
    let u = i, a = i, b = i, f = 0, cx, cz, tx, tz, d = 0;
    for (let it = 0; it < 3; it++) {
      const fl = Math.floor(u);
      f = u - fl; a = ((fl % n) + n) % n; b = (a + 1) % n;
      cx = lerp(this.x[a], this.x[b], f); cz = lerp(this.z[a], this.z[b], f);
      tx = lerp(this.tx[a], this.tx[b], f); tz = lerp(this.tz[a], this.tz[b], f);
      const l = Math.hypot(tx, tz); tx /= l; tz /= l;
      const px = x - cx, pz = z - cz;
      d = px * tz - pz * tx;
      if (it < 2) u += clamp((px * tx + pz * tz) / (this.step * Math.max(0.3, 1 - this.k[a] * d)), -2, 2);
    }
    // Высота осевой — кубическая интерполяция, чтобы подвеска не чувствовала стыков
    const p0 = this.y[(a - 1 + n) % n], p1 = this.y[a], p2 = this.y[b], p3 = this.y[(b + 1) % n];
    const h = p1 + 0.5 * f * (p2 - p0 + f * (2 * p0 - 5 * p1 + 4 * p2 - p3 + f * (3 * (p1 - p2) + p3 - p0)));
    const ad = Math.abs(d);
    const curb = d > 0 ? this.curbL[a] : this.curbR[a];
    out.idx = a; out.s = (a + f) * this.step; out.d = d; out.tx = tx; out.tz = tz;
    out.offL = lerp(this.offL[a], this.offL[b], f); out.offR = lerp(this.offR[a], this.offR[b], f);
    out.surface = ad < HW ? 'asphalt' : curb && ad < HW + CURB_W ? 'curb' : 'grass';
    out.h = h + clamp(d, -HW, HW) * lerp(this.slope[a], this.slope[b], f) - Math.max(0, ad - HW) * 0.06;
    // Мелкие неровности
    if (out.surface === 'asphalt') out.bump = 0.004 * Math.sin(out.s * 1.7 + d) + 0.006 * Math.sin(out.s * 0.43 + d * 0.6);
    else if (out.surface === 'curb') out.bump = 0.045 + 0.014 * Math.sin(out.s * 5.2);
    else out.bump = 0.028 * Math.sin(out.s * 1.9 + d * 1.3) + 0.022 * Math.sin(out.s * 0.9 - d * 2.1) - 0.02;
    return out;
  }

  // ---------- Ландшафт ----------
  buildTerrain() {
    const pad = 620;
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let i = 0; i < this.n; i++) {
      x0 = Math.min(x0, this.x[i]); x1 = Math.max(x1, this.x[i]);
      z0 = Math.min(z0, this.z[i]); z1 = Math.max(z1, this.z[i]);
    }
    x0 -= pad; z0 -= pad; x1 += pad; z1 += pad;
    const nx = Math.ceil((x1 - x0) / CELL) + 1, nz = Math.ceil((z1 - z0) / CELL) + 1;
    const H = new Float32Array(nx * nz), D = new Float32Array(nx * nz);
    this.grid = { x0, z0, nx, nz, H, D };

    const cs = [];
    for (let i = 0; i < this.n; i += 4) cs.push(i);
    const cx = Float64Array.from(cs, (i) => this.x[i]), cz = Float64Array.from(cs, (i) => this.z[i]), cy = Float64Array.from(cs, (i) => this.y[i]);
    this.coarse = { cs, cx, cz };
    for (let iz = 0; iz < nz; iz++) {
      for (let ix = 0; ix < nx; ix++) {
        const x = x0 + ix * CELL, z = z0 + iz * CELL;
        let sw = 0, sh = 0, best = Infinity, bi = 0;
        for (let c = 0; c < cs.length; c++) {
          const dx = cx[c] - x, dz = cz[c] - z, d2 = dx * dx + dz * dz;
          const w = 1 / (d2 * d2 + 1);
          sw += w; sh += w * cy[c];
          if (d2 < best) { best = d2; bi = c; }
        }
        const d = Math.sqrt(best), i = cs[bi];
        const rail = Math.max(this.offL[i], this.offR[i]);
        const f = fbm(x * 0.0031 + 40, z * 0.0031 + 7, 4);
        const startZone = 1 - smoothstep(180, 420, Math.hypot(x, z - 500));
        let h = sh / sw;
        h += (f - 0.36) * 125 * smoothstep(30, 270, d) * (1 - startZone * 0.8);
        h += (60 + 150 * f) * smoothstep(330, 900, d);
        h += (noise2(x * 0.03, z * 0.03) - 0.5) * 5 * smoothstep(26, 60, d);
        h -= 0.5 * (1 - smoothstep(30, 70, d)) + 2.4 * (1 - smoothstep(rail + 3, rail + 15, d));
        H[iz * nx + ix] = h; D[iz * nx + ix] = d;
      }
    }

    const mat = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true });
    const grassA = new THREE.Color(0x5d7535), grassB = new THREE.Color(0x7f8a42), dry = new THREE.Color(0x9a8a4c);
    const forest = new THREE.Color(0x3b5330), rock = new THREE.Color(0x7c7768), col = new THREE.Color();
    const TILE = 28;
    for (let tz = 0; tz < nz - 1; tz += TILE) {
      for (let tx = 0; tx < nx - 1; tx += TILE) {
        const w = Math.min(TILE, nx - 1 - tx), l = Math.min(TILE, nz - 1 - tz);
        const pos = [], cl = [], idx = [];
        for (let j = 0; j <= l; j++) {
          for (let i = 0; i <= w; i++) {
            const gx = tx + i, gz = tz + j, q = gz * nx + gx;
            const x = x0 + gx * CELL, z = z0 + gz * CELL;
            pos.push(x, H[q], z);
            const sx = H[gz * nx + Math.min(nx - 1, gx + 1)] - H[gz * nx + Math.max(0, gx - 1)];
            const sz = H[Math.min(nz - 1, gz + 1) * nx + gx] - H[Math.max(0, gz - 1) * nx + gx];
            const steep = Math.hypot(sx, sz) / (2 * CELL);
            col.copy(grassA).lerp(grassB, noise2(x * 0.02, z * 0.02));
            col.lerp(dry, smoothstep(0.6, 0.85, noise2(x * 0.007 + 5, z * 0.007)) * 0.6);
            col.lerp(forest, smoothstep(140, 420, D[q]) * 0.85);
            col.lerp(rock, smoothstep(0.55, 0.95, steep) * 0.8);
            cl.push(col.r, col.g, col.b);
          }
        }
        for (let j = 0; j < l; j++) {
          for (let i = 0; i < w; i++) {
            const a = j * (w + 1) + i, b = a + 1, c = a + w + 1, d = c + 1;
            idx.push(a, c, b, b, c, d);
          }
        }
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
        g.setAttribute('color', new THREE.Float32BufferAttribute(cl, 3));
        g.setIndex(idx);
        g.computeVertexNormals();
        const mesh = new THREE.Mesh(g, mat);
        mesh.receiveShadow = true;
        this.addCullable(mesh, 1.6);
      }
    }
  }

  // Высота реальной сетки ландшафта (по тем же треугольникам, что рисуются)
  terrainHeight(x, z) {
    const { x0, z0, nx, nz, H } = this.grid;
    const gx = clamp((x - x0) / CELL, 0, nx - 1.001), gz = clamp((z - z0) / CELL, 0, nz - 1.001);
    const ix = Math.floor(gx), iz = Math.floor(gz), fx = gx - ix, fz = gz - iz;
    const a = H[iz * nx + ix], b = H[iz * nx + ix + 1], c = H[(iz + 1) * nx + ix], d = H[(iz + 1) * nx + ix + 1];
    return fx + fz < 1 ? a + (b - a) * fx + (c - a) * fz : d + (c - d) * (1 - fx) + (b - d) * (1 - fz);
  }

  distToTrack(x, z) {
    const { cx, cz } = this.coarse;
    let best = Infinity;
    for (let c = 0; c < cx.length; c++) {
      const d = (cx[c] - x) ** 2 + (cz[c] - z) ** 2;
      if (d < best) best = d;
    }
    return Math.sqrt(best);
  }

  addCullable(obj, distScale = 1) {
    obj.geometry.computeBoundingSphere();
    let s = obj.geometry.boundingSphere;
    if (obj.isInstancedMesh) { obj.computeBoundingSphere(); s = obj.boundingSphere; }
    this.cullables.push({ obj, x: s.center.x, z: s.center.z, r: s.radius, k: distScale });
    this.group.add(obj);
  }

  // ---------- Полотно ----------
  buildRoad() {
    const rnd = mulberry(5);
    const tex = canvasTexture(512, 1024, (g, w, h) => {
      g.fillStyle = '#4b4e52'; g.fillRect(0, 0, w, h);
      for (let i = 0; i < 26000; i++) {
        const v = 55 + rnd() * 60 | 0;
        g.fillStyle = `rgba(${v},${v + 2},${v + 5},.35)`;
        g.fillRect(rnd() * w, rnd() * h, 1.6, 2.4);
      }
      // Заплатки, как на старых дорожных кольцах
      for (let i = 0; i < 5; i++) {
        g.fillStyle = `rgba(${rnd() < 0.5 ? '32,34,38' : '104,106,108'},.16)`;
        g.fillRect(40 + rnd() * 330, rnd() * (h - 260), 60 + rnd() * 120, 80 + rnd() * 180);
      }
      // Накатанная резина
      for (const [cx, sw] of [[0.36, 46], [0.64, 46]]) {
        const grd = g.createLinearGradient(w * cx - sw, 0, w * cx + sw, 0);
        grd.addColorStop(0, 'rgba(22,23,26,0)'); grd.addColorStop(0.5, 'rgba(22,23,26,.42)'); grd.addColorStop(1, 'rgba(22,23,26,0)');
        g.fillStyle = grd; g.fillRect(w * cx - sw, 0, sw * 2, h);
      }
      g.fillStyle = '#e9e7df';
      g.fillRect(12, 0, 7, h); g.fillRect(w - 19, 0, 7, h);
    });
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    const mat = new THREE.MeshLambertMaterial({ map: tex, vertexColors: true });
    const rep = Math.round(this.length / 24);
    const [bA, bB] = this.banked;
    for (let c = 0; c < this.n; c += CHUNK) {
      const pos = [], uv = [], col = [], idx = [];
      for (let j = 0; j <= CHUNK; j++) {
        const i = c + j, m = i % this.n;
        const concrete = m > bA && m < bB && this.k[m] > 0.012;
        for (let q = 0; q <= 2; q++) {
          const p = this.point(i, HW - q * HW);
          pos.push(p.x, p.y, p.z);
          uv.push(q / 2, (i / this.n) * rep);
          const v = (concrete ? 1.55 : 1) * (0.9 + 0.2 * noise2(i * 0.05, 1));
          col.push(v, v, v * (concrete ? 0.94 : 1));
        }
        if (j < CHUNK) {
          for (let q = 0; q < 2; q++) {
            const a = j * 3 + q, b = a + 1, d = a + 3, e = d + 1;
            idx.push(a, b, d, b, e, d);
          }
        }
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
      g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
      g.setIndex(idx);
      g.computeVertexNormals();
      const mesh = new THREE.Mesh(g, mat);
      mesh.receiveShadow = true;
      this.addCullable(mesh, 1.4);
    }
  }

  // Обочины, поребрики, отбойники
  buildTrackside() {
    const mat = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide, flatShading: true });
    const col = new THREE.Color();
    const n = this.n;
    const outer = (i, side) => {
      const m = (i + n) % n, off = side > 0 ? this.offL[m] : this.offR[m];
      const kIn = side > 0 ? this.k[m] : -this.k[m];
      const o = Math.min(off + 16, kIn > 0.005 ? Math.max(off + 0.6, 0.92 / kIn) : Infinity);
      const p = this.point(m, side * o);
      p.y = Math.min(this.terrainHeight(p.x, p.z) - 0.35, p.y + 6);
      return p;
    };
    for (let c = 0; c < n; c += CHUNK) {
      const Q = new Quads();
      for (let j = 0; j < CHUNK; j++) {
        const i = c + j, i2 = (i + 1) % n;
        for (const side of [1, -1]) {
          const off = side > 0 ? this.offL : this.offR;
          const curb = side > 0 ? this.curbL : this.curbR;
          const quad = (d0a, d0b, d1a, d1b, u0, u1, color) => {
            const a = this.point(i, side * d0a, u0), b = this.point(i2, side * d0b, u0), e = this.point(i2, side * d1b, u1), f = this.point(i, side * d1a, u1);
            if (side > 0) Q.add(a, b, e, f, color); else Q.add(f, e, b, a, color);
          };
          // Обочина
          col.copy(C_GRASS_EDGE).lerp(C_GRASS, noise2(i * 0.31, side * 5)).multiplyScalar(0.93 + 0.14 * noise2(i * 0.9, side * 9));
          const mid = HW + 2.2;
          quad(HW - 0.05, HW - 0.05, mid, mid, -0.03, 0, col);
          quad(mid, mid, off[i] + 0.4, off[i2] + 0.4, 0, 0, col);
          const a = this.point(i, side * (off[i] + 0.4)), b = this.point(i2, side * (off[i2] + 0.4)), e = outer(i2, side), f = outer(i, side);
          if (side > 0) Q.add(a, b, e, f, col); else Q.add(f, e, b, a, col);
          // Поребрик
          if (curb[i]) {
            const cc = i % 2 ? C_RED : C_WHITE;
            quad(HW - 0.12, HW - 0.12, HW + CURB_W * 0.65, HW + CURB_W * 0.65, 0.012, 0.075, cc);
            quad(HW + CURB_W * 0.65, HW + CURB_W * 0.65, HW + CURB_W, HW + CURB_W, 0.075, -0.05, cc);
          }
          // Отбойник: гнутая балка
          const o1 = off[i], o2 = off[i2];
          quad(o1, o2, o1 - 0.07, o2 - 0.07, 0.36, 0.5, C_RAIL_DARK);
          quad(o1 - 0.07, o2 - 0.07, o1 - 0.07, o2 - 0.07, 0.5, 0.66, C_RAIL);
          quad(o1 - 0.07, o2 - 0.07, o1, o2, 0.66, 0.82, C_RAIL);
          if (i % 2 === 0) {
            const dx = this.tx[i] * 0.07, dz = this.tz[i] * 0.07;
            const lo = this.point(i, side * (o1 + 0.08), -0.4), hi = this.point(i, side * (o1 + 0.08), 0.84);
            const v = (p, s) => new THREE.Vector3(p.x + dx * s, p.y, p.z + dz * s);
            Q.add(v(lo, -1), v(lo, 1), v(hi, 1), v(hi, -1), C_POST);
          }
        }
      }
      const mesh = new THREE.Mesh(Q.build(), mat);
      mesh.receiveShadow = true;
      this.addCullable(mesh, 0.9);
    }
  }

  // ---------- Стартовая зона ----------
  buildStart() {
    const lift = 0.02;
    const decal = (i0, i1, d0, d1, material) => {
      const a = this.point(i0, d1, lift), b = this.point(i0, d0, lift), c = this.point(i1, d0, lift), d = this.point(i1, d1, lift);
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute([a, b, c, a, c, d].flatMap((p) => [p.x, p.y, p.z]), 3));
      g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1], 2));
      g.computeVertexNormals();
      const mesh = new THREE.Mesh(g, material);
      mesh.receiveShadow = true;
      this.group.add(mesh);
    };
    const checker = canvasTexture(256, 64, (g, w, h) => {
      for (let y = 0; y < 4; y++) for (let x = 0; x < 16; x++) { g.fillStyle = (x + y) % 2 ? '#15181b' : '#f0eee7'; g.fillRect(x * 16, y * 16, 16, 16); }
    });
    const opt = { polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 };
    decal(0, 1, -HW + 0.5, HW - 0.5, new THREE.MeshLambertMaterial({ map: checker, ...opt }));
    // Стартовые места
    const slot = canvasTexture(128, 256, (g, w, h) => {
      g.clearRect(0, 0, w, h); g.fillStyle = '#efede5';
      g.fillRect(0, 0, w, 14); g.fillRect(0, 0, 10, 100); g.fillRect(w - 10, 0, 10, 100);
    });
    const slotMat = new THREE.MeshLambertMaterial({ map: slot, transparent: true, ...opt });
    for (let s = 0; s < 6; s++) decal(-5 - s * 4, -3 - s * 4, s % 2 ? -4.2 : 1.8, s % 2 ? -1.8 : 4.2, slotMat);

    this.buildStand(-30, 1, 5);
    this.buildStand(24, 1, 4);
    this.buildPits(-34);
    for (const [i, side, text, bg, fg] of [
      [70, 1, 'TALON TYRES', '#f2b705', '#14181c'], [82, 1, 'KURVE MOTOR OIL', '#14181c', '#f2f1ec'],
      [96, -1, 'GRÜNRING 24H', '#c4261d', '#f2f1ec'], [this.n - 120, 1, 'FUCHS OPTIK', '#1e6b46', '#f2f1ec'],
      [this.n - 180, -1, 'TALON TYRES', '#f2b705', '#14181c'], [this.sections[4].idx - 40, 1, 'KURVE MOTOR OIL', '#14181c', '#f2f1ec'],
      [this.sections[10].idx + 70, -1, 'FUCHS OPTIK', '#1e6b46', '#f2f1ec'], [this.sections[15].idx + 30, 1, 'GRÜNRING 24H', '#c4261d', '#f2f1ec'],
    ]) this.buildBillboard(i, side, text, bg, fg);
  }

  // Локальная система: +X — наружу от трассы, +Z — вдоль неё
  placeBeside(i, side, d) {
    i = (i + this.n) % this.n;
    const g = new THREE.Group();
    const p = this.point(i, side * d);
    g.position.copy(p);
    g.rotation.y = this.heading(i) + (side > 0 ? 0 : Math.PI);
    this.group.add(g);
    return g;
  }

  buildStand(i, side, blocks) {
    const box = new THREE.BoxGeometry(1, 1, 1);
    const L = blocks * 14, rows = 8;
    const g = this.placeBeside(i, side, 15);
    this.exclusions.push([g.position.x, g.position.z, L * 0.62 + 12]);
    const parts = [];
    for (let r = 0; r < rows; r++) {
      parts.push({ geo: box, color: r % 2 ? 0xb9bbb7 : 0xa7aaa7, pos: [r * 1.1 + 0.55, r * 0.55 - 2.2, 0], scale: [1.1, r * 0.55 + 4.4 - r * 0.55 + 1.2, L] });
    }
    parts.push({ geo: box, color: 0xc4261d, pos: [-0.1, 0.9, 0], scale: [0.15, 1, L] });
    parts.push({ geo: box, color: 0xeceae3, pos: [4.2, 9.2, 0], rot: [0, 0, -0.1], scale: [11.5, 0.22, L + 2] });
    for (let k = 0; k <= blocks; k++) parts.push({ geo: box, color: 0x4a5157, pos: [9.2, 4, -L / 2 + k * 14], scale: [0.35, 10.5, 0.35] });
    parts.push({ geo: box, color: 0x59626a, pos: [9.3, 2.5, 0], scale: [0.2, 9.5, L] });
    const mesh = new THREE.Mesh(mergeParts(parts), new THREE.MeshLambertMaterial({ vertexColors: true }));
    mesh.castShadow = mesh.receiveShadow = true;
    g.add(mesh);

    const rnd = mulberry(i + 900), count = blocks * 90;
    const crowd = new THREE.InstancedMesh(new THREE.BoxGeometry(0.42, 0.85, 0.42), new THREE.MeshLambertMaterial(), count);
    const m = new THREE.Matrix4(), c = new THREE.Color();
    const tones = [0xc4261d, 0xe9e6dc, 0x25405f, 0xf2b705, 0x2f3338, 0x6e8b55, 0x8f5a3a];
    for (let k = 0; k < count; k++) {
      const r = Math.floor(rnd() * rows);
      m.setPosition(r * 1.1 + 0.6, r * 0.55 + 1, (rnd() - 0.5) * (L - 1));
      crowd.setMatrixAt(k, m);
      crowd.setColorAt(k, c.set(tones[Math.floor(rnd() * tones.length)]).multiplyScalar(0.7 + rnd() * 0.5));
    }
    g.add(crowd);
    (this.crowds ||= []).push({ mesh: crowd, max: count });
  }

  buildPits(i) {
    const box = new THREE.BoxGeometry(1, 1, 1);
    const g = this.placeBeside(i, -1, 17);
    const L = 84;
    this.exclusions.push([g.position.x, g.position.z, 62]);
    const parts = [
      { geo: box, color: 0xe6e4dc, pos: [5, 1.6, 0], scale: [10, 9, L] },
      { geo: box, color: 0x23303a, pos: [-0.05, 4.7, 0], scale: [0.3, 1.5, L - 2] },
      { geo: box, color: 0xc4261d, pos: [4.6, 6.3, 0], scale: [11.4, 0.45, L + 1.5] },
      { geo: box, color: 0xe6e4dc, pos: [6, 9, -L / 2 + 9], scale: [7, 6, 9] },
      { geo: box, color: 0x23303a, pos: [2.6, 10, -L / 2 + 9], scale: [0.3, 2.2, 8] },
    ];
    for (let k = 0; k < 12; k++) parts.push({ geo: box, color: k % 2 ? 0x59626a : 0x3a4249, pos: [-0.06, 1.6, -L / 2 + 5 + k * 6.8], scale: [0.25, 3.2, 5.4] });
    const mesh = new THREE.Mesh(mergeParts(parts), new THREE.MeshLambertMaterial({ vertexColors: true }));
    mesh.castShadow = mesh.receiveShadow = true;
    g.add(mesh);
  }

  buildBillboard(i, side, text, bg, fg) {
    i = (i + this.n) % this.n;
    const d = (side > 0 ? this.offL[i] : this.offR[i]) + 6;
    const g = this.placeBeside(i, side, d);
    this.exclusions.push([g.position.x, g.position.z, 10]);
    g.rotation.y = this.heading(i) + Math.PI + side * 0.45;
    g.position.y = this.point(i, side * (d - 6)).y;
    const panel = new THREE.Mesh(new THREE.PlaneGeometry(11, 2.6), new THREE.MeshLambertMaterial({ map: textTexture(text, { bg, fg, w: 1024, h: 242 }), side: THREE.DoubleSide }));
    panel.position.y = 3.4;
    const post = new THREE.Mesh(mergeParts([-4, 0, 4].map((x) => ({ geo: new THREE.BoxGeometry(0.22, 8, 0.22), color: 0x50575c, pos: [x, 0.4, -0.2] }))), new THREE.MeshLambertMaterial({ vertexColors: true }));
    g.add(panel, post);
  }

  buildCheckpoints() {
    const box = new THREE.BoxGeometry(1, 1, 1);
    this.gantries = [];
    this.checkpoints.forEach((idx, c) => {
      const start = idx === 0;
      const l = this.offL[idx] + 0.9, r = this.offR[idx] + 0.9;
      const base = this.y[idx], top = 6.6;
      const g = new THREE.Group();
      g.position.set(this.x[idx], base, this.z[idx]);
      g.rotation.y = this.heading(idx);
      const span = l + r, mid = (l - r) / 2;
      const main = start ? 0xc4261d : 0x2b343b;
      const mesh = new THREE.Mesh(mergeParts([
        { geo: box, color: 0x59626a, pos: [l, top / 2 - 1, 0], scale: [0.5, top + 2, 0.5] },
        { geo: box, color: 0x59626a, pos: [-r, top / 2 - 1, 0], scale: [0.5, top + 2, 0.5] },
        { geo: box, color: main, pos: [mid, top, 0], scale: [span + 0.5, 1.7, 0.7] },
      ]), new THREE.MeshLambertMaterial({ vertexColors: true }));
      mesh.castShadow = true;
      g.add(mesh);
      const text = start ? 'GRÜNRING  СТАРТ / ФИНИШ' : `СЕКТОР ${c + 1}`;
      const tex = textTexture(text, { bg: start ? '#c4261d' : '#2b343b', fg: '#f2f1ec', w: 1024, h: 128 });
      const banner = new THREE.Mesh(new THREE.PlaneGeometry(11.2, 1.4), new THREE.MeshLambertMaterial({ map: tex }));
      banner.position.set(mid, top, -0.37); banner.rotation.y = Math.PI;
      g.add(banner);
      const strip = new THREE.Mesh(new THREE.BoxGeometry(span, 0.16, 0.2), new THREE.MeshBasicMaterial({ color: 0xffc21a }));
      strip.position.set(mid, top - 0.98, -0.2);
      g.add(strip);
      this.group.add(g);
      this.gantries.push(strip);
    });
  }

  // Полоса на арке: жёлтая — следующая отметка, зелёная — пройдена
  setGantry(c, state) {
    this.gantries[c]?.material.color.set(state === 'done' ? 0x35d07a : state === 'next' ? 0xffc21a : 0x7b858c);
  }

  buildSigns() {
    const arrow = (dir) => canvasTexture(256, 180, (g, w, h) => {
      g.fillStyle = '#c4261d'; g.fillRect(0, 0, w, h);
      g.fillStyle = '#f4f2ec';
      if (dir < 0) { g.translate(w, 0); g.scale(-1, 1); }
      for (const o of [24, 132]) { g.beginPath(); g.moveTo(o, 18); g.lineTo(o + 44, 18); g.lineTo(o + 100, 90); g.lineTo(o + 44, 162); g.lineTo(o, 162); g.lineTo(o + 56, 90); g.fill(); }
    });
    const left = [], right = [], brake = { 150: [], 100: [], 50: [] };
    const n = this.n;
    for (let i = 0; i < n; i += 5) {
      if (Math.abs(this.k[i]) > 1 / 75) (this.k[i] > 0 ? left : right).push([i, this.k[i] > 0 ? -1 : 1]);
    }
    // Щиты торможения перед медленными поворотами
    this.corners = [];
    for (let i = 0; i < n; i++) {
      if (Math.abs(this.k[i]) > 1 / 60 && Math.abs(this.k[(i - 1 + n) % n]) <= 1 / 60) {
        this.corners.push(i);
        let calm = true;
        for (let j = 6; j < 62; j++) if (Math.abs(this.k[(i - j + n) % n]) > 1 / 95) calm = false;
        if (calm) for (const m of [150, 100, 50]) brake[m].push([(i - Math.round(m / this.step) + n) % n, this.k[i] > 0 ? -1 : 1]);
      }
    }
    const dummy = new THREE.Object3D();
    const put = (list, tex, w, h) => {
      if (!list.length) return;
      const mesh = new THREE.InstancedMesh(new THREE.PlaneGeometry(w, h), new THREE.MeshLambertMaterial({ map: tex, side: THREE.DoubleSide }), list.length);
      list.forEach(([i, side], q) => {
        const off = (side > 0 ? this.offL[i] : this.offR[i]) + 0.5;
        dummy.position.copy(this.point(i, side * off, 0.95 + h / 2));
        dummy.rotation.set(0, this.heading(i) + Math.PI + side * 0.35, 0);
        dummy.updateMatrix(); mesh.setMatrixAt(q, dummy.matrix);
      });
      mesh.frustumCulled = false;
      this.group.add(mesh);
    };
    put(left, arrow(-1), 1.9, 1.3); put(right, arrow(1), 1.9, 1.3);
    for (const m of [150, 100, 50]) put(brake[m], textTexture(String(m), { bg: '#f4f2ec', fg: '#14181c', w: 256, h: 180 }), 1.7, 1.2);
  }

  // ---------- Лес ----------
  buildTrees() {
    const rnd = mulberry(77);
    const cone = (r, h, s) => new THREE.ConeGeometry(r, h, s, 1);
    const trunk = new THREE.CylinderGeometry(0.16, 0.24, 1.6, 5, 1);
    const spruce = mergeParts([
      { geo: trunk, color: 0x5a4632, pos: [0, 0.7, 0] },
      { geo: cone(1.75, 3.2, 7), color: 0x9fae9c, pos: [0, 2.7, 0] },
      { geo: cone(1.3, 2.8, 7), color: 0xc3cfbf, pos: [0, 4.4, 0], rot: [0, 0.5, 0] },
      { geo: cone(0.8, 2.3, 7), color: 0xe9f0e4, pos: [0, 6, 0], rot: [0, 1, 0] },
    ]);
    const ico = new THREE.IcosahedronGeometry(1, 0);
    const leafy = mergeParts([
      { geo: trunk, color: 0x5f4c3a, pos: [0, 0.9, 0], scale: [1, 1.5, 1] },
      { geo: ico, color: 0xd6d6d6, pos: [0, 3.3, 0], scale: [1.75, 1.6, 1.75] },
      { geo: ico, color: 0xffffff, pos: [0.5, 4.5, 0.3], scale: [1.25, 1.15, 1.25], rot: [0.5, 1, 0] },
      { geo: ico, color: 0xc2c2c2, pos: [-0.8, 3.8, -0.4], scale: [1.1, 1, 1.1], rot: [1, 0.3, 0.6] },
    ]);
    const mat = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true });
    const spruceTones = [0x35563a, 0x2c4a35, 0x3e6141, 0x47663a];
    const leafTones = [0x6d8a3a, 0x86953a, 0xb98a2e, 0xa8602a, 0x5f7d38, 0xc7a53a];
    const cells = new Map();
    const c = new THREE.Color(), dummy = new THREE.Object3D();
    for (let a = 0; a < 13000; a++) {
      const i = Math.floor(rnd() * this.n), side = rnd() < 0.5 ? 1 : -1;
      const off = side > 0 ? this.offL[i] : this.offR[i];
      const d = off + 5 + Math.pow(rnd(), 1.6) * 150;
      const x = this.x[i] + this.tz[i] * d * side, z = this.z[i] - this.tx[i] * d * side;
      const dens = noise2(x * 0.011 + 3, z * 0.011);
      if (dens < 0.34 && rnd() < 0.82) continue;
      if (this.distToTrack(x, z) < off + 4.5) continue;
      if (this.exclusions.some(([ex, ez, r]) => Math.hypot(ex - x, ez - z) < r)) continue;
      const kind = noise2(x * 0.006, z * 0.006 + 20) > 0.52 ? 1 : 0;
      const key = `${Math.floor(x / 300)},${Math.floor(z / 300)},${rnd() < 0.88 ? kind : 1 - kind}`;
      if (!cells.has(key)) cells.set(key, []);
      cells.get(key).push([x, this.terrainHeight(x, z) - 0.35, z, 0.95 + rnd() * 0.95, rnd() * 6.28, rnd()]);
    }
    let total = 0;
    for (const [key, list] of cells) {
      const kind = +key.split(',')[2];
      const mesh = new THREE.InstancedMesh(kind ? leafy : spruce, mat, list.length);
      list.forEach(([x, y, z, s, r, t], q) => {
        dummy.position.set(x, y, z);
        dummy.rotation.set(0, r, 0);
        dummy.scale.set(s, s * (0.9 + t * 0.35), s);
        dummy.updateMatrix(); mesh.setMatrixAt(q, dummy.matrix);
        const tones = kind ? leafTones : spruceTones;
        mesh.setColorAt(q, c.set(tones[Math.floor(t * tones.length)]).multiplyScalar(1.05 + (r / 6.28) * 0.35));
      });
      mesh.castShadow = true;
      this.addCullable(mesh, 0.85);
      this.treeMeshes.push({ mesh, max: list.length });
      total += list.length;
    }
    this.treeCount = total;
  }

  setQuality(q) {
    this.drawDistance = q.drawDistance;
    for (const t of this.treeMeshes) t.mesh.count = Math.ceil(t.max * q.trees);
    for (const c of this.crowds) { c.mesh.count = Math.floor(c.max * q.crowd); c.mesh.visible = q.crowd > 0; }
  }

  update(camPos) {
    for (const c of this.cullables) {
      c.obj.visible = Math.hypot(c.x - camPos.x, c.z - camPos.z) - c.r < this.drawDistance * c.k;
    }
  }

  sectionAt(idx) {
    let name = this.sections[this.sections.length - 1].name;
    for (const s of this.sections) if (idx >= s.idx) name = s.name;
    return name;
  }
}
