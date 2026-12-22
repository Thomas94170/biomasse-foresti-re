import {
  GroundGrid,
  ParcelReconstruction,
  PointCloudData,
  ReconstructionParams,
  TreeCluster,
  TrunkCylinder,
} from '../types/forest';

export const DEFAULT_RECONSTRUCTION_PARAMS: ReconstructionParams = {
  dtmCellSize: 2.0,
  minTreeHeight: 3.5,
  clusterMinSpacing: 3.4,
  maxCrownRadius: 6.2,
};

const CO2_PER_CARBON = 44 / 12; // ~3.6667

/** ASPRS vegetation classes: 3=LowVeg, 4=MedVeg, 5=HighVeg */
function isVegetationClass(c: number): boolean {
  return c === 3 || c === 4 || c === 5;
}

function buildGroundGrid(
  data: PointCloudData,
  cellSize: number
): GroundGrid {
  const { minX, maxX, minZ, maxZ } = data.bounds;
  const cols = Math.max(2, Math.ceil((maxX - minX) / cellSize) + 1);
  const rows = Math.max(2, Math.ceil((maxZ - minZ) / cellSize) + 1);
  const total = cols * rows;

  const groundMin = new Float32Array(total).fill(Infinity);
  const anyMin = new Float32Array(total).fill(Infinity);

  const pos = data.positions;
  const cls = data.classifications;

  for (let i = 0; i < data.pointCount; i++) {
    const x = pos[i * 3];
    const y = pos[i * 3 + 1];
    const z = pos[i * 3 + 2];
    const col = Math.min(cols - 1, Math.max(0, Math.floor((x - minX) / cellSize)));
    const row = Math.min(rows - 1, Math.max(0, Math.floor((z - minZ) / cellSize)));
    const idx = row * cols + col;

    if (y < anyMin[idx]) anyMin[idx] = y;
    if (cls[i] === 2 && y < groundMin[idx]) {
      groundMin[idx] = y;
    }
  }

  const elevations = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    elevations[i] = Number.isFinite(groundMin[i]) ? groundMin[i] : anyMin[i];
  }

  // Fill empty cells from neighbors (4 passes)
  for (let pass = 0; pass < 6; pass++) {
    let missing = 0;
    const next = new Float32Array(elevations);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c;
        if (Number.isFinite(elevations[idx])) continue;
        missing++;
        let sum = 0;
        let count = 0;
        for (let dr = -1; dr <= 1; dr++) {
          for (let dc = -1; dc <= 1; dc++) {
            const nr = r + dr;
            const nc = c + dc;
            if (nr >= 0 && nr < rows && nc >= 0 && nc < cols) {
              const v = elevations[nr * cols + nc];
              if (Number.isFinite(v)) {
                sum += v;
                count++;
              }
            }
          }
        }
        if (count > 0) next[idx] = sum / count;
      }
    }
    elevations.set(next);
    if (missing === 0) break;
  }

  // Fallback for any remaining Infinity
  for (let i = 0; i < total; i++) {
    if (!Number.isFinite(elevations[i])) elevations[i] = data.bounds.minY;
  }

  return { minX, minZ, cellSize, cols, rows, elevations };
}

export function sampleGroundElevation(grid: GroundGrid, x: number, z: number): number {
  const gx = (x - grid.minX) / grid.cellSize;
  const gz = (z - grid.minZ) / grid.cellSize;
  const c0 = Math.min(grid.cols - 2, Math.max(0, Math.floor(gx)));
  const r0 = Math.min(grid.rows - 2, Math.max(0, Math.floor(gz)));
  const tx = Math.min(1, Math.max(0, gx - c0));
  const tz = Math.min(1, Math.max(0, gz - r0));

  const e00 = grid.elevations[r0 * grid.cols + c0];
  const e10 = grid.elevations[r0 * grid.cols + c0 + 1];
  const e01 = grid.elevations[(r0 + 1) * grid.cols + c0];
  const e11 = grid.elevations[(r0 + 1) * grid.cols + c0 + 1];

  const e0 = e00 * (1 - tx) + e10 * tx;
  const e1 = e01 * (1 - tx) + e11 * tx;
  return e0 * (1 - tz) + e1 * tz;
}

/**
 * Algebraic circle fit (Kåsa method) on 2D (x, z) trunk slice points.
 * Returns center, radius, and fit confidence [0..1].
 */
function fitTrunkCircle(
  xs: number[],
  zs: number[],
  fallbackHeightM: number
): { cx: number; cz: number; radius: number; confidence: number } {
  const n = xs.length;
  // Compute median as robust initial center
  const sortedX = [...xs].sort((a, b) => a - b);
  const sortedZ = [...zs].sort((a, b) => a - b);
  const medX = sortedX[Math.floor(n / 2)] ?? 0;
  const medZ = sortedZ[Math.floor(n / 2)] ?? 0;

  // Allometric prior for DBH (m) when trunk points are sparse (common in aerial LiDAR)
  const priorRadius = Math.max(0.08, Math.min(0.45, (fallbackHeightM * 0.021) / 2));

  if (n < 10) {
    return { cx: medX, cz: medZ, radius: priorRadius, confidence: 0.35 };
  }

  // Filter points within 0.65m of median center to exclude low branches / understory
  const fx: number[] = [];
  const fz: number[] = [];
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - medX;
    const dz = zs[i] - medZ;
    if (dx * dx + dz * dz <= 0.65 * 0.65) {
      fx.push(dx);
      fz.push(dz);
    }
  }

  if (fx.length < 10) {
    return { cx: medX, cz: medZ, radius: priorRadius, confidence: 0.4 };
  }

  // Solve 3x3 linear system for circle: x^2 + z^2 + A*x + B*z + C = 0
  let sxx = 0,
    szz = 0,
    sxz = 0,
    sx = 0,
    sz = 0;
  let sx3 = 0,
    sz3 = 0,
    sxz2 = 0,
    sx2z = 0,
    sx2pz2 = 0;
  const m = fx.length;

  for (let i = 0; i < m; i++) {
    const x = fx[i];
    const z = fz[i];
    const x2 = x * x;
    const z2 = z * z;
    const r2 = x2 + z2;
    sxx += x2;
    szz += z2;
    sxz += x * z;
    sx += x;
    sz += z;
    sx3 += x2 * x;
    sz3 += z2 * z;
    sxz2 += x * z2;
    sx2z += x2 * z;
    sx2pz2 += r2;
  }

  // Normal equations (centered at median)
  const m00 = sxx,
    m01 = sxz,
    m02 = sx;
  const m10 = sxz,
    m11 = szz,
    m12 = sz;
  const m20 = sx,
    m21 = sz,
    m22 = m;

  const rhs0 = -(sx3 + sxz2);
  const rhs1 = -(sx2z + sz3);
  const rhs2 = -sx2pz2;

  const det =
    m00 * (m11 * m22 - m12 * m21) -
    m01 * (m10 * m22 - m12 * m20) +
    m02 * (m10 * m21 - m11 * m20);

  if (Math.abs(det) < 1e-8) {
    return { cx: medX, cz: medZ, radius: priorRadius, confidence: 0.45 };
  }

  const invDet = 1 / det;
  const A =
    invDet *
    (rhs0 * (m11 * m22 - m12 * m21) -
      m01 * (rhs1 * m22 - m12 * rhs2) +
      m02 * (rhs1 * m21 - m11 * rhs2));
  const B =
    invDet *
    (m00 * (rhs1 * m22 - m12 * rhs2) -
      rhs0 * (m10 * m22 - m12 * m20) +
      m02 * (m10 * rhs2 - rhs1 * m20));
  const C =
    invDet *
    (m00 * (m11 * rhs2 - rhs1 * m21) -
      m01 * (m10 * rhs2 - rhs1 * m20) +
      rhs0 * (m10 * m21 - m11 * m20));

  const cxRel = -A / 2;
  const czRel = -B / 2;
  const r2 = cxRel * cxRel + czRel * czRel - C;

  if (r2 <= 0.0025 || r2 > 0.64 || Math.hypot(cxRel, czRel) > 0.6) {
    return { cx: medX, cz: medZ, radius: priorRadius, confidence: 0.5 };
  }

  const r = Math.sqrt(r2);
  // Check radial RMSE to score fit confidence
  let errSum = 0;
  for (let i = 0; i < m; i++) {
    const d = Math.hypot(fx[i] - cxRel, fz[i] - czRel) - r;
    errSum += d * d;
  }
  const rmse = Math.sqrt(errSum / m);
  const confidence = Math.max(0.55, Math.min(0.98, 1 - rmse / 0.12));

  // Blend slightly with allometric prior if confidence is moderate
  const blendedR =
    confidence > 0.8 ? r : r * confidence + priorRadius * (1 - confidence);

  return {
    cx: medX + cxRel,
    cz: medZ + czRel,
    radius: Math.max(0.06, Math.min(0.65, blendedR)),
    confidence,
  };
}

export function reconstructForestParcel(
  data: PointCloudData,
  params: ReconstructionParams = DEFAULT_RECONSTRUCTION_PARAMS
): ParcelReconstruction {
  const t0 = performance.now();
  const groundGrid = buildGroundGrid(data, params.dtmCellSize);

  const pos = data.positions;
  const cls = data.classifications;
  const n = data.pointCount;

  const pointHeights = new Float32Array(n);
  const pointTreeIds = new Int32Array(n).fill(-1);

  for (let i = 0; i < n; i++) {
    const x = pos[i * 3];
    const y = pos[i * 3 + 1];
    const z = pos[i * 3 + 2];
    pointHeights[i] = Math.max(0, y - sampleGroundElevation(groundGrid, x, z));
  }

  // 1. Build 0.6m Canopy Height Model (CHM) grid for local maxima detection
  const chmCell = 0.6;
  const { minX, maxX, minZ, maxZ } = data.bounds;
  const chmCols = Math.max(3, Math.ceil((maxX - minX) / chmCell) + 1);
  const chmRows = Math.max(3, Math.ceil((maxZ - minZ) / chmCell) + 1);
  const chm = new Float32Array(chmCols * chmRows).fill(0);

  for (let i = 0; i < n; i++) {
    if (!isVegetationClass(cls[i])) continue;
    const h = pointHeights[i];
    if (h < params.minTreeHeight) continue;
    const x = pos[i * 3];
    const z = pos[i * 3 + 2];
    const c = Math.min(chmCols - 1, Math.max(0, Math.floor((x - minX) / chmCell)));
    const r = Math.min(chmRows - 1, Math.max(0, Math.floor((z - minZ) / chmCell)));
    const idx = r * chmCols + c;
    if (h > chm[idx]) chm[idx] = h;
  }

  // Smooth CHM (3x3 max-preserving smoothing)
  const smoothChm = new Float32Array(chmCols * chmRows);
  for (let r = 0; r < chmRows; r++) {
    for (let c = 0; c < chmCols; c++) {
      let sum = 0;
      let cnt = 0;
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          const nr = r + dr;
          const nc = c + dc;
          if (nr >= 0 && nr < chmRows && nc >= 0 && nc < chmCols) {
            const v = chm[nr * chmCols + nc];
            if (v > 0) {
              sum += v;
              cnt++;
            }
          }
        }
      }
      const center = chm[r * chmCols + c];
      smoothChm[r * chmCols + c] = cnt > 0 ? center * 0.5 + (sum / cnt) * 0.5 : 0;
    }
  }

  // Collect candidate peaks sorted descending by height
  const candidates: Array<{ x: number; z: number; h: number }> = [];
  for (let r = 1; r < chmRows - 1; r++) {
    for (let c = 1; c < chmCols - 1; c++) {
      const h = smoothChm[r * chmCols + c];
      if (h < params.minTreeHeight) continue;
      let isPeak = true;
      for (let dr = -1; dr <= 1 && isPeak; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          if (dr === 0 && dc === 0) continue;
          if (smoothChm[(r + dr) * chmCols + (c + dc)] > h) {
            isPeak = false;
            break;
          }
        }
      }
      if (isPeak) {
        candidates.push({
          x: minX + (c + 0.5) * chmCell,
          z: minZ + (r + 0.5) * chmCell,
          h,
        });
      }
    }
  }
  candidates.sort((a, b) => b.h - a.h);

  // Non-maximum suppression using clusterMinSpacing
  const seeds: Array<{ x: number; z: number; h: number }> = [];
  const minSpacingSq = params.clusterMinSpacing * params.clusterMinSpacing;
  for (const cand of candidates) {
    let tooClose = false;
    for (const s of seeds) {
      const dx = cand.x - s.x;
      const dz = cand.z - s.z;
      if (dx * dx + dz * dz < minSpacingSq) {
        tooClose = true;
        break;
      }
    }
    if (!tooClose) seeds.push(cand);
  }

  // 2. Assign vegetation points to nearest seed within maxCrownRadius
  const clusterBuckets: number[][] = seeds.map(() => []);
  const maxRadSq = params.maxCrownRadius * params.maxCrownRadius;

  for (let i = 0; i < n; i++) {
    if (!isVegetationClass(cls[i])) continue;
    const h = pointHeights[i];
    if (h < 0.35) continue;
    const x = pos[i * 3];
    const z = pos[i * 3 + 2];

    let bestSeed = -1;
    let bestScore = Infinity;

    for (let s = 0; s < seeds.length; s++) {
      const dx = x - seeds[s].x;
      const dz = z - seeds[s].z;
      const d2 = dx * dx + dz * dz;
      if (d2 > maxRadSq) continue;
      // Normalize slightly by tree height so taller trees own wider crowns
      const score = d2 / (0.65 + seeds[s].h * 0.03);
      if (score < bestScore) {
        bestScore = score;
        bestSeed = s;
      }
    }

    if (bestSeed >= 0) {
      clusterBuckets[bestSeed].push(i);
    }
  }

  // 3. Build TreeCluster objects: fit trunk cylinders & extract crown hulls
  const trees: TreeCluster[] = [];
  const species = data.speciesPreset;

  for (let s = 0; s < clusterBuckets.length; s++) {
    const indices = clusterBuckets[s];
    if (indices.length < 35) continue;

    let maxH = 0;
    const stemXs: number[] = [];
    const stemZs: number[] = [];

    for (const idx of indices) {
      const h = pointHeights[idx];
      if (h > maxH) maxH = h;
      if (cls[idx] !== 3 && h >= 0.7 && h <= 2.4) {
        stemXs.push(pos[idx * 3]);
        stemZs.push(pos[idx * 3 + 2]);
      }
    }

    if (maxH < params.minTreeHeight) continue;

    const treeId = trees.length;
    for (const idx of indices) {
      pointTreeIds[idx] = treeId;
    }

    // Fit trunk cylinder
    const fit =
      stemXs.length >= 6
        ? fitTrunkCircle(stemXs, stemZs, maxH)
        : fitTrunkCircle([seeds[s].x], [seeds[s].z], maxH);

    const groundY = sampleGroundElevation(groundGrid, fit.cx, fit.cz);

    // Estimate crown base height (where horizontal spread widens significantly)
    const crownBaseM = Math.max(1.8, maxH * 0.38);
    const trunkTopH = Math.min(maxH * 0.72, crownBaseM + (maxH - crownBaseM) * 0.25);

    const crownPtsList: number[] = [];
    let maxCrownR = 0;

    for (const idx of indices) {
      const h = pointHeights[idx];
      if (h >= crownBaseM) {
        const px = pos[idx * 3];
        const py = pos[idx * 3 + 1];
        const pz = pos[idx * 3 + 2];
        crownPtsList.push(px, py, pz);
        const r = Math.hypot(px - fit.cx, pz - fit.cz);
        if (r > maxCrownR) maxCrownR = r;
      }
    }

    // Subsample crown points to max ~180 points for fast ConvexGeometry
    let crownPoints: Float32Array;
    const totalCrownPts = crownPtsList.length / 3;
    if (totalCrownPts > 180) {
      const step = Math.ceil(totalCrownPts / 180);
      const sub: number[] = [];
      for (let i = 0; i < totalCrownPts; i += step) {
        sub.push(crownPtsList[i * 3], crownPtsList[i * 3 + 1], crownPtsList[i * 3 + 2]);
      }
      crownPoints = new Float32Array(sub);
    } else {
      crownPoints = new Float32Array(crownPtsList);
    }

    const dbhCm = fit.radius * 2 * 100;
    const trunk: TrunkCylinder = {
      baseX: fit.cx,
      baseY: groundY,
      baseZ: fit.cz,
      topX: fit.cx,
      topY: groundY + trunkTopH,
      topZ: fit.cz,
      radiusBottom: fit.radius * 1.1,
      radiusTop: fit.radius * 0.58,
      dbhCm,
      fitConfidence: fit.confidence,
    };

    // Forestry volume & carbon allometry
    const basalAreaM2 = Math.PI * fit.radius * fit.radius;
    const stemVolumeM3 = basalAreaM2 * maxH * species.stemFormFactor;
    const crownRadiusM = Math.max(1.0, maxCrownR);
    const crownSpan = Math.max(1.5, maxH - crownBaseM);
    // Ellipsoid-like convex hull volume estimate for display
    const crownHullVolumeM3 = (2 / 3) * Math.PI * crownRadiusM * crownRadiusM * crownSpan * 0.68;

    const biomassKg = stemVolumeM3 * species.woodDensityKgM3 * species.bef;
    const carbonKg = biomassKg * species.carbonFraction;
    const co2Kg = carbonKg * CO2_PER_CARBON;

    trees.push({
      id: treeId,
      label: `Arbre #${String(treeId + 1).padStart(2, '0')}`,
      basePos: { x: fit.cx, y: groundY, z: fit.cz },
      heightM: maxH,
      crownBaseM,
      crownRadiusM,
      trunk,
      pointIndices: new Uint32Array(indices),
      crownPoints,
      stemVolumeM3,
      crownHullVolumeM3,
      biomassKg,
      carbonKg,
      co2Kg,
    });
  }

  // 4. Parcel Summary KPIs
  const treeCount = trees.length;
  let sumH = 0;
  let sumDbh = 0;
  let sumBasalM2 = 0;
  let sumVol = 0;
  let sumBiomassKg = 0;
  let sumCarbonKg = 0;
  let sumCo2Kg = 0;

  for (const t of trees) {
    sumH += t.heightM;
    sumDbh += t.trunk.dbhCm;
    const r = t.trunk.dbhCm / 200;
    sumBasalM2 += Math.PI * r * r;
    sumVol += t.stemVolumeM3;
    sumBiomassKg += t.biomassKg;
    sumCarbonKg += t.carbonKg;
    sumCo2Kg += t.co2Kg;
  }

  const areaHa = Math.max(0.01, data.areaHa);
  const processingMs = Math.round(performance.now() - t0);

  return {
    trees,
    pointTreeIds,
    pointHeights,
    groundGrid,
    summary: {
      treeCount,
      areaHa,
      stemsPerHa: Math.round(treeCount / areaHa),
      meanHeightM: treeCount > 0 ? sumH / treeCount : 0,
      meanDbhCm: treeCount > 0 ? sumDbh / treeCount : 0,
      basalAreaM2Ha: sumBasalM2 / areaHa,
      totalVolumeM3: sumVol,
      totalBiomassTonnes: sumBiomassKg / 1000,
      totalCarbonTonnes: sumCarbonKg / 1000,
      totalCo2Tonnes: sumCo2Kg / 1000,
      processingMs,
    },
  };
}
