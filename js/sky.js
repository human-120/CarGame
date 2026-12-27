import * as THREE from 'three';
import { mulberry } from './util.js';

export const SUN_DIR = new THREE.Vector3(-0.55, 0.62, -0.5).normalize();
export const FOG_COLOR = 0xc9d3d3;

function skyMaterial() {
  return new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, fog: false,
    uniforms: {
      top: { value: new THREE.Color(0x3f78a8) }, mid: { value: new THREE.Color(0x9fbfce) },
      low: { value: new THREE.Color(FOG_COLOR) }, sun: { value: SUN_DIR },
    },
    vertexShader: 'varying vec3 vDir; void main(){ vDir = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
    fragmentShader: `varying vec3 vDir; uniform vec3 top, mid, low, sun;
      void main(){
        vec3 d = normalize(vDir);
        vec3 c = mix(low, mid, smoothstep(0.02, 0.22, d.y));
        c = mix(c, top, smoothstep(0.18, 0.75, d.y));
        float s = max(dot(d, sun), 0.0);
        c += vec3(1.0,0.86,0.62) * (pow(s, 8.0) * 0.16 + pow(s, 900.0) * 3.0);
        gl_FragColor = vec4(c, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
}

export class Sky {
  constructor(scene, renderer) {
    this.scene = scene;
    scene.fog = new THREE.FogExp2(FOG_COLOR, 0.00105);
    this.dome = new THREE.Mesh(new THREE.SphereGeometry(2300, 24, 16), skyMaterial());
    this.dome.frustumCulled = false;
    this.dome.renderOrder = -10;
    scene.add(this.dome);

    scene.add(new THREE.HemisphereLight(0xd3e6f3, 0x5a5c3a, 1.5));
    this.sun = new THREE.DirectionalLight(0xffedcf, 2.7);
    const cam = this.sun.shadow.camera;
    cam.left = cam.bottom = -55; cam.right = cam.top = 55; cam.near = 1; cam.far = 320;
    this.sun.shadow.bias = -0.0006;
    this.sun.shadow.normalBias = 0.06;
    scene.add(this.sun, this.sun.target);

    this.addClouds();
    this.envMap = this.buildEnv(renderer);
  }

  addClouds() {
    const rnd = mulberry(11);
    const mesh = new THREE.InstancedMesh(
      new THREE.IcosahedronGeometry(1, 1),
      new THREE.MeshLambertMaterial({ color: 0xffffff, emissive: 0x8d9aa3, fog: false, flatShading: true }), 90);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion();
    let n = 0;
    for (let c = 0; c < 18; c++) {
      const a = (c / 18) * Math.PI * 2 + rnd() * 0.2, r = 1300 + rnd() * 700, y = 330 + rnd() * 260;
      for (let k = 0; k < 5; k++) {
        const s = 34 + rnd() * 50;
        m.compose(new THREE.Vector3(Math.cos(a) * r + (k - 2) * 62 * -Math.sin(a), y + rnd() * 16, Math.sin(a) * r + (k - 2) * 62 * Math.cos(a)),
          q, new THREE.Vector3(s * 1.5, s * 0.42, s * 1.2));
        mesh.setMatrixAt(n++, m);
      }
    }
    mesh.frustumCulled = false;
    this.clouds = mesh;
    this.scene.add(mesh);
  }

  // Карта отражений для лака и стекла: то же небо, тёмная земля и пара «софтбоксов»
  buildEnv(renderer) {
    const s = new THREE.Scene();
    s.add(new THREE.Mesh(new THREE.SphereGeometry(50, 24, 16), skyMaterial()));
    const ground = new THREE.Mesh(new THREE.CircleGeometry(49, 24), new THREE.MeshBasicMaterial({ color: 0x33382c }));
    ground.rotation.x = -Math.PI / 2; ground.position.y = -1.5;
    s.add(ground);
    const wood = new THREE.Mesh(new THREE.CylinderGeometry(46, 46, 7, 24, 1, true), new THREE.MeshBasicMaterial({ color: 0x29352a, side: THREE.BackSide }));
    s.add(wood);
    const box = new THREE.MeshBasicMaterial({ color: new THREE.Color(3, 3, 3) });
    for (const x of [-22, 22]) {
      const p = new THREE.Mesh(new THREE.BoxGeometry(3, 1, 34), box);
      p.position.set(x, 24, 0); s.add(p);
    }
    const gen = new THREE.PMREMGenerator(renderer);
    const map = gen.fromScene(s, 0.02).texture;
    gen.dispose();
    return map;
  }

  setQuality(q) {
    this.sun.castShadow = q.shadows;
    this.sun.shadow.mapSize.set(q.shadowMap, q.shadowMap);
    if (this.sun.shadow.map) { this.sun.shadow.map.dispose(); this.sun.shadow.map = null; }
  }

  update(camera, focus) {
    this.dome.position.copy(camera.position);
    this.clouds.position.set(camera.position.x, 0, camera.position.z);
    // Привязка к сетке, чтобы тени не дрожали
    const g = 1.5;
    this.sun.target.position.set(Math.round(focus.x / g) * g, Math.round(focus.y / g) * g, Math.round(focus.z / g) * g);
    this.sun.position.copy(this.sun.target.position).addScaledVector(SUN_DIR, 160);
  }
}
