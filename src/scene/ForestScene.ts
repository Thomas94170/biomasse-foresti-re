import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { ConvexGeometry } from 'three/examples/jsm/geometries/ConvexGeometry.js';
import { sampleGroundElevation } from '../reconstruction/pipeline';
import {
  ColorMode,
  CrownMode,
  GroundGrid,
  ParcelReconstruction,
  PointCloudData,
  RenderMode,
  TreeCluster,
} from '../types/forest';

const CLUSTER_PALETTE = [
  0x34d399, // emerald
  0x2dd4bf, // teal
  0x60a5fa, // sky
  0xa3e635, // lime
  0xfbbf24, // amber
  0x38bdf8, // cyan
  0x4ade80, // green
  0xf472b6, // pink
  0xa78bfa, // violet
  0xfb923c, // orange
];

function createCircleSpriteTexture(): THREE.CanvasTexture {
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const grad = ctx.createRadialGradient(size / 2, size / 2, 2, size / 2, size / 2, size / 2);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.65, 'rgba(255,255,255,0.9)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

function elevationColor(t: number, out: THREE.Color): void {
  const c = Math.max(0, Math.min(1, t));
  if (c < 0.25) {
    out.setRGB(0.15, 0.35 + c * 1.4, 0.65 + c * 0.8);
  } else if (c < 0.55) {
    const k = (c - 0.25) / 0.3;
    out.setRGB(0.12 + k * 0.25, 0.72 + k * 0.18, 0.48 - k * 0.25);
  } else if (c < 0.82) {
    const k = (c - 0.55) / 0.27;
    out.setRGB(0.37 + k * 0.55, 0.9 - k * 0.15, 0.23 - k * 0.15);
  } else {
    const k = (c - 0.82) / 0.18;
    out.setRGB(0.92 + k * 0.08, 0.75 - k * 0.4, 0.08 + k * 0.15);
  }
}

export class ForestScene {
  private container: HTMLElement;
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private raycaster = new THREE.Raycaster();

  private pointCloudObj: THREE.Points | null = null;
  private pointMaterial: THREE.PointsMaterial | null = null;
  private groundGroup = new THREE.Group();
  private treesGroup = new THREE.Group();
  private selectionGroup = new THREE.Group();

  private treeMeshes = new Map<
    number,
    {
      trunkMesh: THREE.Mesh;
      crownMesh: THREE.Mesh;
      wireMesh: THREE.LineSegments | null;
      crownMat: THREE.MeshStandardMaterial;
      trunkMat: THREE.MeshStandardMaterial;
    }
  >();

  private currentData: PointCloudData | null = null;
  private currentRecon: ParcelReconstruction | null = null;

  private renderMode: RenderMode = 'hybrid';
  private colorMode: ColorMode = 'cluster';
  private crownMode: CrownMode = 'convex';
  private selectedTreeId: number | null = null;
  private pointSize = 0.22;
  private crownOpacity = 0.72;
  private showWireframe = true;

  private targetPointOpacity = 0.55;
  private currentPointOpacity = 0.55;
  private targetTreeScale = 1;

  private pointerDownPos = { x: 0, y: 0 };
  private animFrameId = 0;
  private onSelectTree: (tree: TreeCluster | null) => void;

  constructor(container: HTMLElement, onSelectTree: (tree: TreeCluster | null) => void) {
    this.container = container;
    this.onSelectTree = onSelectTree;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x090f15);
    this.scene.fog = new THREE.FogExp2(0x090f15, 0.0085);

    const w = container.clientWidth || window.innerWidth;
    const h = container.clientHeight || window.innerHeight;

    this.camera = new THREE.PerspectiveCamera(48, w / h, 0.2, 450);
    this.camera.position.set(34, 26, 36);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setSize(w, h);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    container.appendChild(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.06;
    this.controls.maxPolarAngle = Math.PI * 0.49;
    this.controls.minDistance = 6;
    this.controls.maxDistance = 160;

    // Lighting
    const hemi = new THREE.HemisphereLight(0xdbeafe, 0x1e293b, 0.85);
    this.scene.add(hemi);

    const sun = new THREE.DirectionalLight(0xfffbeb, 1.45);
    sun.position.set(28, 48, 22);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.near = 5;
    sun.shadow.camera.far = 140;
    const d = 40;
    sun.shadow.camera.left = -d;
    sun.shadow.camera.right = d;
    sun.shadow.camera.top = d;
    sun.shadow.camera.bottom = -d;
    this.scene.add(sun);

    const rim = new THREE.DirectionalLight(0x38bdf8, 0.45);
    rim.position.set(-30, 18, -28);
    this.scene.add(rim);

    this.scene.add(this.groundGroup);
    this.scene.add(this.treesGroup);
    this.scene.add(this.selectionGroup);

    this.bindEvents();
    this.animate();
  }

  private bindEvents(): void {
    const dom = this.renderer.domElement;

    dom.addEventListener('pointerdown', (e) => {
      this.pointerDownPos = { x: e.clientX, y: e.clientY };
    });

    dom.addEventListener('pointerup', (e) => {
      const dist = Math.hypot(
        e.clientX - this.pointerDownPos.x,
        e.clientY - this.pointerDownPos.y
      );
      if (dist < 6) {
        this.handleClick(e);
      }
    });

    dom.addEventListener('pointermove', (e) => {
      this.handleHover(e);
    });

    window.addEventListener('resize', this.handleResize);
  }

  private handleResize = (): void => {
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    if (!w || !h) return;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  };

  private getNDC(e: PointerEvent): THREE.Vector2 {
    const rect = this.renderer.domElement.getBoundingClientRect();
    return new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1
    );
  }

  private pickTreeId(e: PointerEvent): number | null {
    if (!this.currentRecon) return null;
    const ndc = this.getNDC(e);
    this.raycaster.setFromCamera(ndc, this.camera);

    // 1. Check reconstructed meshes if visible
    if (this.renderMode !== 'points') {
      const hits = this.raycaster.intersectObjects(this.treesGroup.children, true);
      for (const hit of hits) {
        const id = hit.object.userData?.treeId;
        if (typeof id === 'number') return id;
      }
    }

    // 2. Check point cloud
    if (this.pointCloudObj && this.renderMode !== 'reconstructed') {
      this.raycaster.params.Points = { threshold: 0.75 };
      const hits = this.raycaster.intersectObject(this.pointCloudObj, false);
      for (const hit of hits) {
        if (hit.index !== undefined) {
          const treeId = this.currentRecon.pointTreeIds[hit.index];
          if (treeId >= 0) return treeId;
        }
      }
    }

    return null;
  }

  private handleHover(e: PointerEvent): void {
    const id = this.pickTreeId(e);
    this.renderer.domElement.style.cursor = id !== null ? 'pointer' : 'grab';
  }

  private handleClick(e: PointerEvent): void {
    const id = this.pickTreeId(e);
    this.selectTree(id);
  }

  public selectTree(treeId: number | null): void {
    this.selectedTreeId = treeId;
    this.updateSelectionVisuals();
    this.updatePointColors();

    if (treeId !== null && this.currentRecon) {
      const tree = this.currentRecon.trees.find((t) => t.id === treeId) ?? null;
      this.onSelectTree(tree);
    } else {
      this.onSelectTree(null);
    }
  }

  public setData(data: PointCloudData, recon: ParcelReconstruction): void {
    this.currentData = data;
    this.currentRecon = recon;
    this.selectedTreeId = null;

    this.buildGroundMesh(data, recon.groundGrid);
    this.buildPointCloud(data);
    this.buildReconstructedTrees(recon.trees);
    this.updatePointColors();
    this.updateSelectionVisuals();
    this.fitCameraToBounds(data);
  }

  public updateReconstruction(recon: ParcelReconstruction): void {
    this.currentRecon = recon;
    this.selectedTreeId = null;
    this.buildReconstructedTrees(recon.trees);
    this.updatePointColors();
    this.updateSelectionVisuals();
  }

  private fitCameraToBounds(data: PointCloudData): void {
    const { minX, maxX, minY, maxY, minZ, maxZ } = data.bounds;
    const cx = (minX + maxX) * 0.5;
    const cz = (minZ + maxZ) * 0.5;
    const cy = minY + (maxY - minY) * 0.32;
    const span = Math.max(maxX - minX, maxZ - minZ, 24);

    this.controls.target.set(cx, cy, cz);
    this.camera.position.set(cx + span * 0.78, cy + span * 0.56, cz + span * 0.78);
    this.controls.update();
  }

  private buildGroundMesh(data: PointCloudData, grid: GroundGrid): void {
    while (this.groundGroup.children.length > 0) {
      const obj = this.groundGroup.children[0] as THREE.Mesh;
      obj.geometry?.dispose();
      this.groundGroup.remove(obj);
    }

    const width = Math.max(10, data.bounds.maxX - data.bounds.minX + 4);
    const depth = Math.max(10, data.bounds.maxZ - data.bounds.minZ + 4);
    const segX = Math.min(64, Math.max(16, grid.cols));
    const segZ = Math.min(64, Math.max(16, grid.rows));

    const geo = new THREE.PlaneGeometry(width, depth, segX, segZ);
    geo.rotateX(-Math.PI / 2);

    const cx = (data.bounds.minX + data.bounds.maxX) * 0.5;
    const cz = (data.bounds.minZ + data.bounds.maxZ) * 0.5;

    const pos = geo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const wx = pos.getX(i) + cx;
      const wz = pos.getZ(i) + cz;
      const wy = sampleGroundElevation(grid, wx, wz) - 0.04;
      pos.setXYZ(i, wx, wy, wz);
    }
    geo.computeVertexNormals();

    const mat = new THREE.MeshStandardMaterial({
      color: 0x16222c,
      roughness: 0.95,
      metalness: 0.05,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    this.groundGroup.add(mesh);

    const wireMat = new THREE.MeshBasicMaterial({
      color: 0x243847,
      wireframe: true,
      transparent: true,
      opacity: 0.38,
    });
    const wire = new THREE.Mesh(geo, wireMat);
    this.groundGroup.add(wire);
  }

  private buildPointCloud(data: PointCloudData): void {
    if (this.pointCloudObj) {
      this.pointCloudObj.geometry.dispose();
      this.pointMaterial?.dispose();
      this.scene.remove(this.pointCloudObj);
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(data.positions, 3));
    geo.setAttribute(
      'color',
      new THREE.BufferAttribute(new Float32Array(data.pointCount * 3), 3)
    );
    geo.computeBoundingSphere();

    this.pointMaterial = new THREE.PointsMaterial({
      size: this.pointSize,
      map: createCircleSpriteTexture(),
      vertexColors: true,
      transparent: true,
      opacity: this.currentPointOpacity,
      alphaTest: 0.08,
      depthWrite: true,
    });

    this.pointCloudObj = new THREE.Points(geo, this.pointMaterial);
    this.scene.add(this.pointCloudObj);
  }

  private buildReconstructedTrees(trees: TreeCluster[]): void {
    while (this.treesGroup.children.length > 0) {
      const child = this.treesGroup.children[0];
      this.treesGroup.remove(child);
    }
    this.treeMeshes.forEach((m) => {
      m.trunkMesh.geometry.dispose();
      m.trunkMat.dispose();
      m.crownMesh.geometry.dispose();
      m.crownMat.dispose();
      m.wireMesh?.geometry.dispose();
    });
    this.treeMeshes.clear();

    for (const tree of trees) {
      const treeGroup = new THREE.Group();
      const colorHex = CLUSTER_PALETTE[tree.id % CLUSTER_PALETTE.length];

      // 1. Fitted Trunk Cylinder
      const trunkHeight = Math.max(0.5, tree.trunk.topY - tree.trunk.baseY);
      const trunkGeo = new THREE.CylinderGeometry(
        tree.trunk.radiusTop,
        tree.trunk.radiusBottom,
        trunkHeight,
        14
      );
      const trunkMat = new THREE.MeshStandardMaterial({
        color: 0x7c583c,
        roughness: 0.88,
        metalness: 0.04,
      });
      const trunkMesh = new THREE.Mesh(trunkGeo, trunkMat);
      trunkMesh.position.set(
        tree.trunk.baseX,
        tree.trunk.baseY + trunkHeight / 2,
        tree.trunk.baseZ
      );
      trunkMesh.castShadow = true;
      trunkMesh.receiveShadow = true;
      trunkMesh.userData = { treeId: tree.id };
      treeGroup.add(trunkMesh);

      // 2. Crown Geometry (ConvexGeometry or Deformed Organic Sphere)
      let crownGeo: THREE.BufferGeometry;
      if (this.crownMode === 'convex' && tree.crownPoints.length >= 12) {
        const pts: THREE.Vector3[] = [];
        for (let i = 0; i < tree.crownPoints.length; i += 3) {
          pts.push(
            new THREE.Vector3(
              tree.crownPoints[i],
              tree.crownPoints[i + 1],
              tree.crownPoints[i + 2]
            )
          );
        }
        try {
          crownGeo = new ConvexGeometry(pts);
        } catch {
          crownGeo = this.createOrganicCrownGeometry(tree);
        }
      } else {
        crownGeo = this.createOrganicCrownGeometry(tree);
      }

      const crownMat = new THREE.MeshStandardMaterial({
        color: colorHex,
        roughness: 0.62,
        metalness: 0.05,
        transparent: true,
        opacity: this.crownOpacity,
        flatShading: this.crownMode === 'convex',
      });

      const crownMesh = new THREE.Mesh(crownGeo, crownMat);
      crownMesh.castShadow = true;
      crownMesh.receiveShadow = true;
      crownMesh.userData = { treeId: tree.id };
      treeGroup.add(crownMesh);

      // Crisp edge wireframe overlay on the crown hull
      const edgesGeo = new THREE.EdgesGeometry(crownGeo, 18);
      const edgesMat = new THREE.LineBasicMaterial({
        color: colorHex,
        transparent: true,
        opacity: 0.45,
      });
      const wireMesh = new THREE.LineSegments(edgesGeo, edgesMat);
      wireMesh.visible = this.showWireframe;
      wireMesh.userData = { treeId: tree.id };
      treeGroup.add(wireMesh);

      this.treesGroup.add(treeGroup);
      this.treeMeshes.set(tree.id, {
        trunkMesh,
        crownMesh,
        wireMesh,
        crownMat,
        trunkMat,
      });
    }

    this.applyRenderModeTargets();
  }

  private createOrganicCrownGeometry(tree: TreeCluster): THREE.BufferGeometry {
    const crownSpan = Math.max(2.0, tree.heightM - tree.crownBaseM);
    const geo = new THREE.IcosahedronGeometry(1, 2);
    const pos = geo.attributes.position;
    const cy = tree.basePos.y + tree.crownBaseM + crownSpan * 0.5;

    for (let i = 0; i < pos.count; i++) {
      const vx = pos.getX(i);
      const vy = pos.getY(i);
      const vz = pos.getZ(i);
      const wobble =
        1 +
        0.16 * Math.sin(vx * 3.1 + tree.id) * Math.cos(vz * 2.7 - tree.id) +
        0.09 * Math.sin(vy * 4.3);
      pos.setXYZ(
        i,
        tree.basePos.x + vx * tree.crownRadiusM * 0.85 * wobble,
        cy + vy * crownSpan * 0.52 * wobble,
        tree.basePos.z + vz * tree.crownRadiusM * 0.85 * wobble
      );
    }
    geo.computeVertexNormals();
    return geo;
  }

  public updatePointColors(): void {
    if (!this.pointCloudObj || !this.currentData || !this.currentRecon) return;

    const data = this.currentData;
    const recon = this.currentRecon;
    const colorAttr = this.pointCloudObj.geometry.getAttribute(
      'color'
    ) as THREE.BufferAttribute;
    const colors = colorAttr.array as Float32Array;

    const tmp = new THREE.Color();
    const minH = 0;
    const maxH = Math.max(10, data.bounds.maxY - data.bounds.minY);

    for (let i = 0; i < data.pointCount; i++) {
      const treeId = recon.pointTreeIds[i];
      const isSelected = this.selectedTreeId !== null && treeId === this.selectedTreeId;
      const isDimmed = this.selectedTreeId !== null && !isSelected && treeId >= 0;

      if (this.colorMode === 'cluster') {
        if (data.classifications[i] === 2) {
          tmp.setHex(0x334155);
        } else if (treeId >= 0) {
          tmp.setHex(CLUSTER_PALETTE[treeId % CLUSTER_PALETTE.length]);
          if (isSelected) tmp.lerp(new THREE.Color(0xffffff), 0.35);
          else if (isDimmed) tmp.multiplyScalar(0.45);
        } else {
          tmp.setHex(0x475569);
        }
      } else if (this.colorMode === 'elevation') {
        const h = recon.pointHeights[i];
        elevationColor((h - minH) / maxH, tmp);
        if (isSelected) tmp.lerp(new THREE.Color(0xffffff), 0.35);
      } else if (this.colorMode === 'classification') {
        const c = data.classifications[i];
        if (c === 2) tmp.setHex(0x926239); // Ground
        else if (c === 3) tmp.setHex(0x84cc16); // Low veg
        else if (c === 4) tmp.setHex(0x22c55e); // Med veg
        else if (c === 5) tmp.setHex(0x10b981); // High veg / Tree
        else if (c === 6) tmp.setHex(0xf97316); // Building (orange tuile)
        else if (c === 1) tmp.setHex(0x94a3b8); // Unclassified (vehicles, street furniture)
        else if (c === 9) tmp.setHex(0x38bdf8); // Water
        else tmp.setHex(0x475569); // Other (noise, bridge, etc.)
      } else {
        const v = 0.2 + data.intensities[i] * 0.8;
        tmp.setRGB(v * 0.75, v, v * 0.9);
      }

      colors[i * 3] = tmp.r;
      colors[i * 3 + 1] = tmp.g;
      colors[i * 3 + 2] = tmp.b;
    }

    colorAttr.needsUpdate = true;
  }

  private updateSelectionVisuals(): void {
    while (this.selectionGroup.children.length > 0) {
      const c = this.selectionGroup.children[0] as THREE.Mesh;
      c.geometry?.dispose();
      this.selectionGroup.remove(c);
    }

    this.treeMeshes.forEach((m, id) => {
      const selected = id === this.selectedTreeId;
      const dimmed = this.selectedTreeId !== null && !selected;
      m.crownMat.emissive.setHex(selected ? 0x10b981 : 0x000000);
      m.crownMat.emissiveIntensity = selected ? 0.35 : 0;
      m.crownMat.opacity = dimmed ? this.crownOpacity * 0.45 : this.crownOpacity;
      m.trunkMat.emissive.setHex(selected ? 0x92400e : 0x000000);
      m.trunkMat.emissiveIntensity = selected ? 0.35 : 0;
    });

    if (this.selectedTreeId === null || !this.currentRecon) return;
    const tree = this.currentRecon.trees.find((t) => t.id === this.selectedTreeId);
    if (!tree) return;

    // Ground selection ring
    const ringGeo = new THREE.RingGeometry(
      Math.max(0.6, tree.trunk.radiusBottom * 2.2),
      Math.max(0.95, tree.trunk.radiusBottom * 2.2 + 0.32),
      32
    );
    ringGeo.rotateX(-Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0x34d399,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.9,
    });
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.position.set(tree.basePos.x, tree.basePos.y + 0.08, tree.basePos.z);
    this.selectionGroup.add(ring);

    // Outer crown footprint ring
    const outerGeo = new THREE.RingGeometry(
      tree.crownRadiusM - 0.08,
      tree.crownRadiusM + 0.08,
      48
    );
    outerGeo.rotateX(-Math.PI / 2);
    const outerMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.45,
    });
    const outerRing = new THREE.Mesh(outerGeo, outerMat);
    outerRing.position.set(tree.basePos.x, tree.basePos.y + 0.06, tree.basePos.z);
    this.selectionGroup.add(outerRing);
  }

  private applyRenderModeTargets(): void {
    if (this.renderMode === 'points') {
      this.targetPointOpacity = 1.0;
      this.targetTreeScale = 0;
      this.treesGroup.visible = false;
      if (this.pointCloudObj) this.pointCloudObj.visible = true;
    } else if (this.renderMode === 'hybrid') {
      this.targetPointOpacity = 0.5;
      this.targetTreeScale = 1;
      this.treesGroup.visible = true;
      if (this.pointCloudObj) this.pointCloudObj.visible = true;
    } else {
      this.targetPointOpacity = 0.0;
      this.targetTreeScale = 1;
      this.treesGroup.visible = true;
      if (this.pointCloudObj) this.pointCloudObj.visible = false;
    }
  }

  public setRenderMode(mode: RenderMode): void {
    this.renderMode = mode;
    this.applyRenderModeTargets();
  }

  public setColorMode(mode: ColorMode): void {
    this.colorMode = mode;
    this.updatePointColors();
  }

  public setCrownMode(mode: CrownMode): void {
    this.crownMode = mode;
    if (this.currentRecon) {
      this.buildReconstructedTrees(this.currentRecon.trees);
      this.updateSelectionVisuals();
    }
  }

  public setPointSize(size: number): void {
    this.pointSize = size;
    if (this.pointMaterial) {
      this.pointMaterial.size = size;
    }
  }

  public setCrownOpacity(opacity: number): void {
    this.crownOpacity = opacity;
    this.updateSelectionVisuals();
  }

  public setShowWireframe(show: boolean): void {
    this.showWireframe = show;
    this.treeMeshes.forEach((m) => {
      if (m.wireMesh) m.wireMesh.visible = show;
    });
  }

  private animate = (): void => {
    this.animFrameId = requestAnimationFrame(this.animate);
    this.controls.update();

    // Smooth opacity transition for point cloud
    if (this.pointMaterial) {
      this.currentPointOpacity += (this.targetPointOpacity - this.currentPointOpacity) * 0.16;
      this.pointMaterial.opacity = this.currentPointOpacity;
    }

    if (this.treesGroup.visible && this.targetTreeScale > 0) {
      const s = this.treesGroup.scale.y;
      if (s < 0.999) {
        const next = s + (1 - s) * 0.18;
        this.treesGroup.scale.set(1, next, 1);
      }
    }

    this.renderer.render(this.scene, this.camera);
  };

  public dispose(): void {
    cancelAnimationFrame(this.animFrameId);
    window.removeEventListener('resize', this.handleResize);
    this.controls.dispose();
    this.renderer.dispose();
  }
}
