// Камеры: облёт в меню, гараж, погоня (3-е лицо) и капот (1-е лицо).
import * as THREE from 'three';
import { clamp, damp, lerp, smoothstep, wrapAngle } from './util.js';

const UP = new THREE.Vector3(0, 1, 0);

export class CameraRig {
  constructor(track) {
    this.track = track;
    this.cam = new THREE.PerspectiveCamera(55, 1, 0.2, 2700);
    this.mode = 'menu';          // menu | garage | chase | hood
    this.view = 'chase';         // выбранный игроком вид в гонке
    this.t = 0; this.shot = 0; this.shotT = 0;
    this.dir = 0; this.dist = 6; this.y = 0; this.shake = 0; this.fov = 55;
    this.orbit = 0.7; this.orbitPitch = 0.16; this.dragging = false;
    this.offX = 0; this.offY = 0; this.zoom = 1;
    this.flyIdx = 300;
    this.look = new THREE.Vector3();
    this.tmp = new THREE.Vector3(); this.q = new THREE.Quaternion(); this.e = new THREE.Euler(0, 0, 0, 'YXZ');
    this.onCut = null;
    this.panel = 430;            // ширина панели гаража, px
  }

  resize(w, h) { this.w = w; this.h = h; this.cam.aspect = w / h; this.applyOffset(); }

  applyOffset() {
    if (Math.abs(this.offX) + Math.abs(this.offY) > 0.002) this.cam.setViewOffset(this.w, this.h, this.offX * this.w, this.offY * this.h, this.w, this.h);
    else this.cam.clearViewOffset();
    this.cam.updateProjectionMatrix();
  }

  setMode(mode) {
    if (mode === 'race') mode = this.view;
    if (this.mode !== mode && (mode === 'chase' || mode === 'hood')) this.snap = true;
    if (mode === 'menu' && this.mode !== 'menu') { this.shot = 0; this.shotT = 0; }
    this.mode = mode;
  }

  toggle() {
    this.view = this.view === 'chase' ? 'hood' : 'chase';
    if (this.mode === 'chase' || this.mode === 'hood') this.setMode(this.view);
    return this.view;
  }

  get hidesCabin() { return this.mode === 'hood'; }

  drag(dx, dy) {
    this.orbit -= dx * 0.006;
    this.orbitPitch = clamp(this.orbitPitch + dy * 0.004, 0.03, 0.75);
  }

  hit(p) { this.shake = Math.max(this.shake, p); }

  update(dt, car) {
    this.t += dt;
    const V = car.view, cam = this.cam;
    let fov = 50, ox = 0, oy = 0;
    const portrait = this.w < this.h * 0.95;

    if (this.mode === 'menu') {
      this.shotT += dt;
      const len = this.shot % 2 ? 15 : 14;
      if (this.shotT > len - 0.45 && !this.cutting) { this.cutting = true; this.onCut?.(); }
      if (this.shotT > len) {
        this.shot++; this.shotT = 0; this.cutting = false;
        if (this.shot % 2) this.flyIdx = Math.floor(this.track.n * ((this.shot * 0.29) % 1));
      }
      if (this.shot % 2 === 0) {
        const a = V.yaw + 0.55 + this.shotT * 0.16 + this.shot, r = (portrait ? 11.5 : 6.6) - this.shotT * 0.05;
        cam.position.set(V.pos.x + Math.sin(a) * r, V.pos.y + 1.15 + this.shotT * 0.05, V.pos.z + Math.cos(a) * r);
        this.look.set(V.pos.x, V.pos.y + 0.62, V.pos.z);
        fov = 42; ox = portrait ? 0 : -0.17; oy = portrait ? 0.22 : 0;
      } else {
        const f = this.flyIdx + (this.shotT * 46) / this.track.step, i = Math.floor(f), k = f - i;
        const at = (q, d, h) => this.track.point(i + q, d, h).lerp(this.track.point(i + q + 1, d, h), k);
        const p = at(0, 7 * Math.sin(this.shotT * 0.3), 12);
        const g = this.track.terrainHeight(p.x, p.z);
        cam.position.copy(p); cam.position.y = Math.max(p.y, g + 6);
        const target = at(24, 0, 0);
        if (this.shotT <= dt * 1.5) this.look.copy(target);
        this.look.lerp(target, 1 - Math.exp(-3 * dt));
        fov = 58;
      }
      this.place(this.look, fov);
    } else if (this.mode === 'garage') {
      if (!this.dragging) this.orbit += dt * 0.16;
      // Машина целиком помещается в свободной от панели части экрана
      const free = portrait ? 1 : 1 - this.panel / this.w, p = this.orbitPitch;
      const a = V.yaw + this.orbit, r = clamp(5.4 / (0.728 * (this.w / this.h) * free), 6.4, 13);
      cam.position.set(V.pos.x + Math.sin(a) * r * Math.cos(p), V.pos.y + 0.5 + Math.sin(p) * r, V.pos.z + Math.cos(a) * r * Math.cos(p));
      this.look.set(V.pos.x, V.pos.y + 0.55, V.pos.z);
      fov = 40; ox = portrait ? 0 : -this.panel / this.w / 2; oy = portrait ? 0.26 : 0;
      this.place(this.look, fov);
    } else if (this.mode === 'hood') {
      this.e.set(V.pitch, V.yaw + Math.PI, -V.roll * 0.8);
      this.q.setFromEuler(this.e);
      this.tmp.set(0, 1.17, -0.42).applyQuaternion(this.q.clone());
      cam.position.copy(V.pos).add(this.tmp); cam.position.y += V.heave + car.setup.ride;
      cam.quaternion.copy(this.q);
      cam.rotateX(-0.055);
      fov = 66 + smoothstep(15, 80, car.speed) * 13;
      if (portrait) fov += 14;
      this.setFov(fov, dt);
    } else {
      // Погоня: смотрим по смеси курса кузова и направления скорости
      const v = car.speed;
      const drift = car.u > 4 ? clamp(car.beta, -0.9, 0.9) * 0.6 : 0;
      const want = V.yaw + drift;
      if (this.snap) { this.dir = want; this.y = V.pos.y; this.dist = 6; this.slope = car.gradF; }
      this.dir += wrapAngle(want - this.dir) * (1 - Math.exp(-(4.2 + v * 0.05) * dt));
      this.y = damp(this.y, V.pos.y + Math.max(0, V.heave) * 0.5, 16, dt);
      this.slope = damp(this.slope, car.gradF, 3, dt);
      this.dist = damp(this.dist, 5.6 + smoothstep(0, 75, v) * 1.3 - clamp(car.axF, -12, 12) * -0.02, 3, dt);
      const d = this.dist, sx = Math.sin(this.dir), sz = Math.cos(this.dir);
      cam.position.set(V.pos.x - sx * d, this.y + 2.05 - this.slope * d * 0.85, V.pos.z - sz * d);
      const s = this.track.sample(cam.position.x, cam.position.z, car.hint, (this.s ||= {}));
      cam.position.y = Math.max(cam.position.y, s.h + 0.9);
      this.look.set(V.pos.x + sx * 5, this.y + 1.0 + this.slope * 5, V.pos.z + sz * 5);
      fov = 58 + smoothstep(10, 80, v) * 18;
      if (portrait) fov += 16;
      cam.up.copy(UP); cam.lookAt(this.look);
      this.setFov(fov, dt);
      cam.rotateZ(-V.roll * 0.12);
    }

    // Тряска от скорости, обочины и ударов
    if (this.mode === 'chase' || this.mode === 'hood') {
      this.shake = damp(this.shake, 0, 6, dt);
      const amp = this.shake * 0.05 + (car.wheelsOnGrass / 4) * smoothstep(2, 30, car.speed) * 0.012 + smoothstep(45, 90, car.speed) * 0.0016;
      cam.rotateX(Math.sin(this.t * 61) * amp); cam.rotateY(Math.sin(this.t * 47 + 1) * amp * 0.7);
    }
    this.snap = false;

    const k = 1 - Math.exp(-5 * dt);
    if (Math.abs(ox - this.offX) + Math.abs(oy - this.offY) > 0.001) { this.offX = lerp(this.offX, ox, k); this.offY = lerp(this.offY, oy, k); this.applyOffset(); }
  }

  place(look, fov) {
    this.cam.up.copy(UP); this.cam.lookAt(look);
    if (this.fov !== fov) { this.fov = this.cam.fov = fov; this.cam.updateProjectionMatrix(); }
  }

  setFov(fov, dt) {
    this.fov = this.snap ? fov : damp(this.fov, fov, 4, dt);
    this.cam.fov = this.fov; this.cam.updateProjectionMatrix();
  }
}
