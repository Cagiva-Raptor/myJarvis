import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { clone } from 'three/examples/jsm/utils/SkeletonUtils.js';

export type Landmark = { x: number; y: number; z?: number };

const CAL_KEY = 'myjarvis-hand3d-cal';

export type Hand3DCal = {
  rotX: number;
  rotY: number;
  rotZ: number;
  mirror: number;
  scaleMult: number;
  offsetZ: number;
  shiftForward: number;
  shiftSide: number;
  previewOffsetX: number;
  previewOffsetY: number;
};

const DEFAULT_CAL: Hand3DCal = {
  rotX: 0,
  rotY: 0,
  rotZ: 0,
  mirror: -1,
  scaleMult: 1.15,
  offsetZ: 0,
  shiftForward: 0,
  shiftSide: 0,
  previewOffsetX: 0,
  previewOffsetY: 0,
};

export function readHand3DCal(): Hand3DCal {
  try {
    const raw = localStorage.getItem(CAL_KEY);
    if (!raw) return { ...DEFAULT_CAL };
    const parsed = JSON.parse(raw);
    return { ...DEFAULT_CAL, ...parsed };
  } catch {
    return { ...DEFAULT_CAL };
  }
}

const HAND_JOINTS: string[] = [
  'wrist',
  'thumb-metacarpal', 'thumb-phalanx-proximal', 'thumb-phalanx-distal', 'thumb-tip',
  'index-finger-metacarpal', 'index-finger-phalanx-proximal', 'index-finger-phalanx-intermediate', 'index-finger-phalanx-distal', 'index-finger-tip',
  'middle-finger-metacarpal', 'middle-finger-phalanx-proximal', 'middle-finger-phalanx-intermediate', 'middle-finger-phalanx-distal', 'middle-finger-tip',
  'ring-finger-metacarpal', 'ring-finger-phalanx-proximal', 'ring-finger-phalanx-intermediate', 'ring-finger-phalanx-distal', 'ring-finger-tip',
  'pinky-finger-metacarpal', 'pinky-finger-phalanx-proximal', 'pinky-finger-phalanx-intermediate', 'pinky-finger-phalanx-distal', 'pinky-finger-tip',
];

const BONE_TO_LM: number[] = [
  0,
  1, 2, 3, 4,
  0, 5, 6, 7, 8,
  0, 9, 10, 11, 12,
  0, 13, 14, 15, 16,
  0, 17, 18, 19, 20,
];

const BONE_CHILD: number[] = [
  -1,
  2, 3, 4, -1,
  6, 7, 8, 9, -1,
  11, 12, 13, 14, -1,
  16, 17, 18, 19, -1,
  21, 22, 23, 24, -1,
];

const SKIP_METACARPALS = new Set([5, 10, 15, 20]);

interface HandRig {
  group: THREE.Group;
  bones: (THREE.Bone | null)[];
  restQuat: THREE.Quaternion[];
  restScale: THREE.Vector3[];
  restHandSize: number;
}

export class Hand3DRenderer {
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.OrthographicCamera;
  private rigs: HandRig[] = [];
  private loaded = false;
  private loading = false;
  private width = 1;
  private height = 1;

  private cal: Hand3DCal = readHand3DCal();
  private savedCal: Hand3DCal = readHand3DCal();
  private debugTick = 0;
  private interactive: boolean;
  private calMode = false;
  private hudEl: HTMLDivElement | null = null;
  private onKeyDownBound: (e: KeyboardEvent) => void = () => {};
  private toggleCalBound = () => this.toggleCal();

  constructor(canvas: HTMLCanvasElement, opts: { interactive?: boolean } = {}) {
    this.interactive = opts.interactive ?? true;
    this.renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
    this.renderer.setPixelRatio(window.devicePixelRatio || 1);
    this.scene = new THREE.Scene();
    this.camera = new THREE.OrthographicCamera(0, 1, 0, 1, -2000, 2000);

    this.resize(canvas.clientWidth || window.innerWidth, canvas.clientHeight || window.innerHeight);
    if (this.interactive) {
      this.setupCalibrationHud();
      this.onKeyDownBound = (e: KeyboardEvent) => this.handleKey(e);
      window.addEventListener('keydown', this.onKeyDownBound);
      window.addEventListener('myjarvis-hand3d-toggle-cal', this.toggleCalBound);
    }

    this.loadModel();
  }

  private saveCal() {
    try {
      localStorage.setItem(CAL_KEY, JSON.stringify(this.cal));
    } catch {
      /* ignore */
    }
  }

  private setupCalibrationHud() {
    const div = document.createElement('div');
    div.style.cssText = [
      'position: fixed',
      'top: 14px',
      'left: 50%',
      'transform: translateX(-50%)',
      'z-index: 99999',
      'background: rgba(6, 27, 36, 0.9)',
      'border: 1px solid #22d3ee',
      'color: #a5f3fc',
      'font-family: monospace',
      'font-size: 12px',
      'padding: 8px 14px',
      'border-radius: 8px',
      'pointer-events: none',
      'box-shadow: 0 0 15px rgba(34, 211, 238, 0.3)',
      'display: none',
    ].join(';');
    document.body.appendChild(div);
    this.hudEl = div;
    this.updateHud();
  }

  private updateHud() {
    if (!this.hudEl) return;
    this.hudEl.style.display = this.calMode ? 'block' : 'none';
    if (!this.calMode) return;
    this.hudEl.innerHTML =
      `<b>3D Hand Kalibratie (Alt+C sluit)</b><br>` +
      `rotX: <b>${this.cal.rotX}°</b> [1/2] | ` +
      `rotY: <b>${this.cal.rotY}°</b> [3/4] | ` +
      `rotZ: <b>${this.cal.rotZ}°</b> [5/6]<br>` +
      `mirror: <b>${this.cal.mirror}</b> [7] | ` +
      `scale: <b>${this.cal.scaleMult.toFixed(2)}</b> [8/9]<br>` +
      `diepte (voor/achter): <b>${this.cal.offsetZ}</b> [[ / ]] | ` +
      `schuif vooruit/opzij: <b>${this.cal.shiftForward}</b> [W/S] <b>${this.cal.shiftSide}</b> [A/D] | ` +
      `preview offset: <b>${this.cal.previewOffsetX}</b> [J/L] <b>${this.cal.previewOffsetY}</b> [I/K] | ` +
      `Terug naar opgeslagen [0]`;
  }

  private toggleCal() {
    this.calMode = !this.calMode;
    if (this.calMode) {
      this.savedCal = readHand3DCal();
    }
    this.updateHud();
  }

  private handleKey(e: KeyboardEvent) {
    if (e.altKey && e.code === 'KeyC') {
      this.toggleCal();
      e.preventDefault();
      return;
    }

    if (!this.calMode) return;
    if (['INPUT', 'TEXTAREA'].includes((e.target as HTMLElement)?.tagName)) return;

    const step = e.shiftKey ? 5 : 15;
    let changed = true;

    switch (e.key) {
      case '1': this.cal.rotX -= step; break;
      case '2': this.cal.rotX += step; break;
      case '3': this.cal.rotY -= step; break;
      case '4': this.cal.rotY += step; break;
      case '5': this.cal.rotZ -= step; break;
      case '6': this.cal.rotZ += step; break;
      case '7': this.cal.mirror *= -1; break;
      case '8': this.cal.scaleMult = Math.max(0.2, +(this.cal.scaleMult - 0.05).toFixed(2)); break;
      case '9': this.cal.scaleMult = +(this.cal.scaleMult + 0.05).toFixed(2); break;
      case '[': this.cal.offsetZ -= (e.shiftKey ? 20 : 5); break;
      case ']': this.cal.offsetZ += (e.shiftKey ? 20 : 5); break;
      case 'w': case 'W': this.cal.shiftForward += (e.shiftKey ? 2 : 8); break;
      case 's': case 'S': this.cal.shiftForward -= (e.shiftKey ? 2 : 8); break;
      case 'd': case 'D': this.cal.shiftSide += (e.shiftKey ? 2 : 8); break;
      case 'a': case 'A': this.cal.shiftSide -= (e.shiftKey ? 2 : 8); break;
      case 'j': case 'J': this.cal.previewOffsetX -= (e.shiftKey ? 2 : 8); break;
      case 'l': case 'L': this.cal.previewOffsetX += (e.shiftKey ? 2 : 8); break;
      case 'i': case 'I': this.cal.previewOffsetY -= (e.shiftKey ? 2 : 8); break;
      case 'k': case 'K': this.cal.previewOffsetY += (e.shiftKey ? 2 : 8); break;
      case '0':
        this.cal = { ...this.savedCal };
        break;
      default:
        changed = false;
    }

    if (changed) {
      this.saveCal();
      this.updateHud();
    }
  }

  private createRig(source: THREE.Object3D): HandRig {
    const object = clone(source) as THREE.Group;
    object.visible = false;
    this.scene.add(object);

    const mesh = object.getObjectByProperty('type', 'SkinnedMesh') as THREE.SkinnedMesh | null;
    if (mesh) {
      mesh.frustumCulled = false;
      mesh.material = new THREE.MeshBasicMaterial({
        color: 0x061b24,
        transparent: true,
        opacity: 0.55,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1,
      });

      const wireMat = new THREE.MeshBasicMaterial({
        color: 0x22d3ee,
        wireframe: true,
        transparent: true,
        opacity: 0.85,
      });
      const wireMesh = new THREE.SkinnedMesh(mesh.geometry, wireMat);
      wireMesh.bind(mesh.skeleton, mesh.bindMatrix);
      wireMesh.frustumCulled = false;
      (mesh.parent ?? object).add(wireMesh);
    }

    object.updateMatrixWorld(true);

    const skelBones = mesh?.skeleton?.bones ?? [];
    const byName = new Map(skelBones.map((b) => [b.name, b]));
    const bones = HAND_JOINTS.map(
      (name) => (byName.get(name) as THREE.Bone | null) ?? (object.getObjectByName(name) as THREE.Bone | null),
    );

    let restHandSize = 0.09;
    if (bones[0] && bones[11]) {
      const wPos = new THREE.Vector3();
      const kPos = new THREE.Vector3();
      bones[0].getWorldPosition(wPos);
      bones[11].getWorldPosition(kPos);
      restHandSize = wPos.distanceTo(kPos) || 0.09;
    }

    const restQuat = bones.map((b) => (b ? b.quaternion.clone() : new THREE.Quaternion()));
    const restScale = bones.map((b) => (b ? b.scale.clone() : new THREE.Vector3(1, 1, 1)));

    return { group: object, bones, restQuat, restScale, restHandSize };
  }

  private loadModel() {
    if (this.loading) return;
    this.loading = true;
    const loader = new GLTFLoader();
    loader.load(
      `${import.meta.env.BASE_URL}models/right.glb`,
      (gltf) => {
        const template = gltf.scene.children[0];
        this.rigs = [this.createRig(template), this.createRig(template)];
        // Only the posed clones may render. The glTF original would stay visible at the origin.
        for (const child of [...gltf.scene.children]) child.removeFromParent();
        this.loaded = true;
      },
      undefined,
      (err) => {
        console.error('Hand3D load error', err);
      },
    );
  }

  resize(w: number, h: number) {
    this.width = Math.max(1, w);
    this.height = Math.max(1, h);
    this.renderer.setSize(this.width, this.height, false);
    this.camera.left = 0;
    this.camera.right = this.width;
    this.camera.top = 0;
    this.camera.bottom = this.height;
    this.camera.updateProjectionMatrix();
  }

  private updateSingleHand(rig: HandRig, lm: Landmark[], cw: number, ch: number) {
    rig.group.visible = true;

    const toScreen = (idx: number) =>
      new THREE.Vector3(
        (1 - lm[idx].x) * cw,
        lm[idx].y * ch,
        (lm[idx].z ?? 0) * cw * 0.7,
      );

    const pWrist = toScreen(0);
    const pThumbMcp = toScreen(1);
    const pIndex = toScreen(5);
    const pMiddle = toScreen(9);
    const pPinky = toScreen(17);

    const vPalm = new THREE.Vector2(pMiddle.x - pWrist.x, pMiddle.y - pWrist.y);
    const vThumb = new THREE.Vector2(pThumbMcp.x - pWrist.x, pThumbMcp.y - pWrist.y);
    const cross2D = vPalm.x * vThumb.y - vPalm.y * vThumb.x;
    const mirrorSign = cross2D < 0 ? -1 : 1;

    const handSizePx = pWrist.distanceTo(pMiddle) || 20;
    const scale = handSizePx / rig.restHandSize;
    rig.group.scale.set(mirrorSign * scale * this.cal.scaleMult, scale * this.cal.scaleMult, scale * this.cal.scaleMult);
    const forward = new THREE.Vector3().subVectors(pMiddle, pWrist).normalize();
    const across = new THREE.Vector3().subVectors(pPinky, pIndex).normalize();
    const palmNormal = new THREE.Vector3().crossVectors(forward, across).normalize();
    const orthoAcross = new THREE.Vector3().crossVectors(palmNormal, forward).normalize();

    rig.group.position.copy(pWrist)
      .addScaledVector(forward, this.cal.shiftForward)
      .addScaledVector(orthoAcross, this.cal.shiftSide);
    rig.group.position.z += this.cal.offsetZ;

    const rotMatrix = new THREE.Matrix4().makeBasis(
      palmNormal.clone().negate(),
      forward.clone().negate(),
      across,
    );
    rig.group.quaternion.setFromRotationMatrix(rotMatrix);

    const offsetEuler = new THREE.Euler(
      THREE.MathUtils.degToRad(this.cal.rotX),
      THREE.MathUtils.degToRad(this.cal.rotY),
      THREE.MathUtils.degToRad(this.cal.rotZ),
      'XYZ',
    );
    rig.group.quaternion.multiply(new THREE.Quaternion().setFromEuler(offsetEuler));
    rig.group.updateMatrixWorld(true);

    if (localStorage.getItem('myjarvis-hand3d-debug') === '1' && this.debugTick % 30 === 0) {
      const ring = rig.bones[16];
      const tipB = rig.bones[9];
      const wb = new THREE.Vector3();
      const tb = new THREE.Vector3();
      rig.bones[0]?.getWorldPosition(wb);
      tipB?.getWorldPosition(tb);
      console.log('RIGDIR', JSON.stringify({
        wristToIndexTipBone: tb.clone().sub(wb).toArray().map((v) => +v.toFixed(3)),
        wristToIndexTipLm: toScreen(8).sub(pWrist).toArray().map((v) => +v.toFixed(1)),
        handForward: forward.toArray().map((v) => +v.toFixed(3)),
        palmNormal: palmNormal.toArray().map((v) => +v.toFixed(3)),
        ringBone: ring ? 'ok' : 'none',
      }));
    }

    for (let i = 1; i < rig.bones.length; i++) {
      const bone = rig.bones[i];
      if (SKIP_METACARPALS.has(i)) {
        if (bone) {
          bone.quaternion.copy(rig.restQuat[i]);
          bone.scale.copy(rig.restScale[i]);
          bone.updateMatrixWorld(true);
        }
        continue;
      }
      const ci = BONE_CHILD[i];
      if (!bone || ci < 0 || !rig.bones[ci] || !bone.parent) continue;

      bone.quaternion.copy(rig.restQuat[i]);
      bone.scale.copy(rig.restScale[i]);
      bone.updateMatrixWorld(true);

      const bPos = new THREE.Vector3();
      const cPos = new THREE.Vector3();
      bone.getWorldPosition(bPos);
      rig.bones[ci]!.getWorldPosition(cPos);

      const currentVec = cPos.sub(bPos);
      const restLen = currentVec.length();
      const currentWorldDir = currentVec.clone().normalize();

      const pStart = toScreen(BONE_TO_LM[i]);
      const pEnd = toScreen(BONE_TO_LM[ci]);
      const targetVec = new THREE.Vector3().subVectors(pEnd, pStart);
      const targetLen = targetVec.length();
      const targetWorldDir = targetVec.clone().normalize();

      if (restLen > 1e-5 && targetLen > 1e-5) {
        // Transform the directions into the parent's (rig) local space, scale
        // included, so mirroring (negative scale) does not break the rotation.
        const parentMat = bone.parent.matrixWorld.clone();
        parentMat.setPosition(0, 0, 0);
        const invParentMat = parentMat.clone().invert();
        const currentLocalDir = currentWorldDir.clone().applyMatrix4(invParentMat).normalize();
        const targetLocalDir = targetWorldDir.clone().applyMatrix4(invParentMat).normalize();

        if (localStorage.getItem('myjarvis-hand3d-debug') === '1' && this.debugTick % 30 === 0 && i === 9) {
          console.log('BONE9', JSON.stringify({
            parentDet: +parentMat.determinant().toFixed(3),
            curLocal: currentLocalDir.toArray().map((v) => +v.toFixed(3)),
            tgtLocal: targetLocalDir.toArray().map((v) => +v.toFixed(3)),
            restLen: +restLen.toFixed(3),
            targetLen: +targetLen.toFixed(1),
          }));
        }
        const localDelta = new THREE.Quaternion().setFromUnitVectors(currentLocalDir, targetLocalDir);
        bone.quaternion.copy(rig.restQuat[i]);
        bone.quaternion.premultiply(localDelta);
        bone.updateMatrixWorld(true);
      }
    }

    if (localStorage.getItem('myjarvis-hand3d-debug') === '1' && ++this.debugTick % 30 === 0) {
      const tipBones = [4, 9, 14, 19, 24];
      const tipLms = [4, 8, 12, 16, 20];
      const wristBone = new THREE.Vector3();
      rig.bones[0]?.getWorldPosition(wristBone);
      const rows = tipBones.map((bi, k) => {
        const tip = new THREE.Vector3();
        rig.bones[bi]?.getWorldPosition(tip);
        const target = toScreen(tipLms[k]);
        return {
          finger: HAND_JOINTS[bi],
          errorPx: +tip.distanceTo(target).toFixed(1),
          boneTipY: +tip.y.toFixed(1),
          targetTipY: +target.y.toFixed(1),
          wristY: +pWrist.y.toFixed(1),
          boneReachPx: +tip.distanceTo(wristBone).toFixed(1),
          targetReachPx: +target.distanceTo(pWrist).toFixed(1),
        };
      });
      console.table(rows);
    }
  }

  setHands(
    hands: Landmark[][],
    cw: number,
    ch: number,
    realHand: boolean,
    _activeIndex: number,
  ) {
    if (!this.loaded || this.rigs.length === 0) return;

    if (!this.interactive) this.cal = readHand3DCal();

    if (cw > 1 && ch > 1 && (this.width !== cw || this.height !== ch)) {
      this.resize(cw, ch);
    }

    for (let r = 0; r < this.rigs.length; r++) {
      const lm = realHand ? hands[r] : undefined;
      if (!lm || lm.length < 21) {
        this.rigs[r].group.visible = false;
      } else {
        this.updateSingleHand(this.rigs[r], lm, cw, ch);
      }
    }
  }

  render() {
    if (!this.loaded) return;
    this.renderer.render(this.scene, this.camera);
  }

  dispose() {
    if (this.interactive) {
      window.removeEventListener('keydown', this.onKeyDownBound);
      window.removeEventListener('myjarvis-hand3d-toggle-cal', this.toggleCalBound);
      this.hudEl?.remove();
    }
    this.renderer.dispose();
  }
}
