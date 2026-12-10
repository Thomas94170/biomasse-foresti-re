import { Copc, Getter, Hierarchy } from 'copc';
import { createLazPerf, LazPerf } from 'laz-perf';
import { PointCloudData } from '../types/forest';
import { SPECIES_PRESETS } from './species';
import { IgnCopcTile } from './geocoding';

let lazPerfPromise: Promise<LazPerf> | null = null;

async function getLazPerf(): Promise<LazPerf> {
  if (!lazPerfPromise) {
    lazPerfPromise = createLazPerf({
      locateFile: (file: string) =>
        file.endsWith('.wasm') ? `${import.meta.env.BASE_URL}laz-perf.wasm` : file,
    });
  }
  return lazPerfPromise;
}

function resetLazPerf(): void {
  lazPerfPromise = null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Global request queue to serialize Range requests (~90ms min gap)
let requestQueue: Promise<unknown> = Promise.resolve();
let lastRequestTime = 0;
const MIN_REQUEST_GAP_MS = 90;

function createResilientRangeGetter(url: string): Getter {
  return (begin: number, end: number): Promise<Uint8Array> => {
    const task = requestQueue.then(async () => {
      const expectedLen = end - begin;
      const maxAttempts = 4;

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const now = performance.now();
        const wait = Math.max(0, MIN_REQUEST_GAP_MS - (now - lastRequestTime));
        if (wait > 0) await sleep(wait);
        lastRequestTime = performance.now();

        const res = await fetch(url, {
          headers: {
            Range: `bytes=${begin}-${end - 1}`,
          },
        });

        if (res.status === 429 || res.status === 503) {
          const backoff = 350 * Math.pow(2, attempt);
          await sleep(backoff);
          continue;
        }

        if (!res.ok) {
          throw new Error(`HTTP ${res.status} lors de la lecture COPC (${url})`);
        }

        const buf = await res.arrayBuffer();
        if (buf.byteLength !== expectedLen) {
          if (attempt < maxAttempts - 1) {
            await sleep(250 * (attempt + 1));
            continue;
          }
          throw new Error(
            `Taille Range inattendue (${buf.byteLength} octets au lieu de ${expectedLen})`
          );
        }

        return new Uint8Array(buf);
      }

      throw new Error(`Échec après ${maxAttempts} tentatives HTTP Range sur ${url}`);
    });

    // Keep queue alive even if a single request fails
    requestQueue = task.catch(() => undefined);
    return task;
  };
}

const copcHeaderCache = new Map<string, Promise<Copc>>();
const hierarchyPageCache = new Map<string, Promise<Hierarchy.Subtree>>();

async function getCachedCopc(url: string, getter: Getter): Promise<Copc> {
  let cached = copcHeaderCache.get(url);
  if (!cached) {
    cached = Copc.create(getter).catch((err) => {
      copcHeaderCache.delete(url);
      throw err;
    });
    copcHeaderCache.set(url, cached);
  }
  return cached;
}

async function getCachedHierarchyPage(
  url: string,
  getter: Getter,
  page: Hierarchy.Page
): Promise<Hierarchy.Subtree> {
  const key = `${url}:${page.pageOffset}:${page.pageLength}`;
  let cached = hierarchyPageCache.get(key);
  if (!cached) {
    cached = Copc.loadHierarchyPage(getter, page).catch((err) => {
      hierarchyPageCache.delete(key);
      throw err;
    });
    hierarchyPageCache.set(key, cached);
  }
  return cached;
}

function parseVoxelKey(keyStr: string): [number, number, number, number] {
  const parts = keyStr.split('-').map(Number);
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 0];
}

function nodeIntersectsBBox2D(
  cube: number[],
  keyStr: string,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number
): boolean {
  const [d, x, y] = parseVoxelKey(keyStr);
  const spanX = (cube[3] - cube[0]) / (1 << d);
  const spanY = (cube[4] - cube[1]) / (1 << d);
  const nMinX = cube[0] + x * spanX;
  const nMaxX = nMinX + spanX;
  const nMinY = cube[1] + y * spanY;
  const nMaxY = nMinY + spanY;

  return nMaxX >= minX && nMinX <= maxX && nMaxY >= minY && nMinY <= maxY;
}

export interface LoadCopcParcelOptions {
  label: string;
  centerX: number;
  centerY: number;
  sizeMeters: number;
  tiles: IgnCopcTile[];
  maxPoints?: number;
  onProgress?: (msg: string) => void;
}

/**
 * Load a targeted forest parcel [centerX ± size/2, centerY ± size/2] from one or more
 * IGN .copc.laz tiles using serialized HTTP Range requests and laz-perf WASM.
 */
export async function loadCopcParcel(
  opts: LoadCopcParcelOptions
): Promise<PointCloudData> {
  const {
    label,
    centerX,
    centerY,
    sizeMeters,
    tiles,
    maxPoints = 100_000,
    onProgress,
  } = opts;

  if (tiles.length === 0) {
    throw new Error('Aucune dalle LiDAR HD IGN disponible pour cette zone.');
  }

  const half = sizeMeters * 0.5;
  const minX = centerX - half;
  const maxX = centerX + half;
  const minY = centerY - half;
  const maxY = centerY + half;

  const rawX: number[] = [];
  const rawY: number[] = [];
  const rawZ: number[] = [];
  const rawI: number[] = [];
  const rawC: number[] = [];

  const perTileBudget = Math.ceil(maxPoints / tiles.length);

  for (let tIdx = 0; tIdx < tiles.length; tIdx++) {
    const tile = tiles[tIdx];
    const getter = createResilientRangeGetter(tile.url);

    onProgress?.(`Lecture en-tête COPC (${tIdx + 1}/${tiles.length})...`);
    const copc = await getCachedCopc(tile.url, getter);
    const rootPage = await getCachedHierarchyPage(tile.url, getter, copc.info.rootHierarchyPage);

    // Collect intersecting nodes & recursively load intersecting hierarchy pages
    const candidates: Array<{ depth: number; node: Hierarchy.Node }> = [];
    const pageQueue: Hierarchy.Subtree[] = [rootPage];

    while (pageQueue.length > 0) {
      const subtree = pageQueue.shift()!;
      for (const [keyStr, node] of Object.entries(subtree.nodes)) {
        if (!node || node.pointCount <= 0) continue;
        if (nodeIntersectsBBox2D(copc.info.cube, keyStr, minX, minY, maxX, maxY)) {
          const [d] = parseVoxelKey(keyStr);
          candidates.push({ depth: d, node });
        }
      }
      for (const [keyStr, page] of Object.entries(subtree.pages)) {
        if (!page) continue;
        if (nodeIntersectsBBox2D(copc.info.cube, keyStr, minX, minY, maxX, maxY)) {
          const sub = await getCachedHierarchyPage(tile.url, getter, page);
          pageQueue.push(sub);
        }
      }
    }

    // Traverse by increasing depth so coarse structure loads first, then detail
    candidates.sort((a, b) => a.depth - b.depth);

    let tileFilteredCount = 0;
    for (let nIdx = 0; nIdx < candidates.length; nIdx++) {
      if (tileFilteredCount >= perTileBudget || rawX.length >= maxPoints) break;

      const { node } = candidates[nIdx];
      onProgress?.(
        `Décodage LiDAR (${rawX.length.toLocaleString('fr-FR')} pts dans la parcelle)...`
      );

      let view;
      try {
        const lazPerf = await getLazPerf();
        view = await Copc.loadPointDataView(getter, copc, node, {
          lazPerf,
          include: ['X', 'Y', 'Z', 'Intensity', 'Classification'],
        });
      } catch (err) {
        // Reset WASM instance if decompression threw
        resetLazPerf();
        throw err;
      }

      const getX = view.getter('X');
      const getY = view.getter('Y');
      const getZ = view.getter('Z');
      const hasIntensity = Boolean(view.dimensions['Intensity']);
      const hasClass = Boolean(view.dimensions['Classification']);
      const getI = hasIntensity ? view.getter('Intensity') : null;
      const getC = hasClass ? view.getter('Classification') : null;

      for (let i = 0; i < node.pointCount; i++) {
        const px = getX(i);
        const py = getY(i);
        if (px < minX || px > maxX || py < minY || py > maxY) continue;

        const pz = getZ(i);
        rawX.push(px);
        rawY.push(py);
        rawZ.push(pz);
        rawI.push(getI ? getI(i) : 32768);
        rawC.push(getC ? getC(i) : 5);

        tileFilteredCount++;
        if (tileFilteredCount >= perTileBudget || rawX.length >= maxPoints) break;
      }
    }
  }

  if (rawX.length < 30) {
    throw new Error(
      'Trop peu de points LiDAR trouvés dans cette zone (vérifiez la couverture LiDAR HD).'
    );
  }

  let rMinZ = Infinity;
  for (let i = 0; i < rawZ.length; i++) {
    if (rawZ[i] < rMinZ) rMinZ = rawZ[i];
  }

  const count = rawX.length;
  const positions = new Float32Array(count * 3);
  const classifications = new Uint8Array(count);
  const intensities = new Float32Array(count);

  let bMinX = Infinity,
    bMaxX = -Infinity,
    bMinY = Infinity,
    bMaxY = -Infinity,
    bMinZ = Infinity,
    bMaxZ = -Infinity;

  for (let i = 0; i < count; i++) {
    // Float64 -> Float32 recentered around parcel center (Z-up IGN -> Y-up Three.js, North = -Z)
    const lx = rawX[i] - centerX;
    const ly = rawZ[i] - rMinZ;
    const lz = -(rawY[i] - centerY);

    positions[i * 3] = lx;
    positions[i * 3 + 1] = ly;
    positions[i * 3 + 2] = lz;
    classifications[i] = rawC[i];
    intensities[i] = Math.min(1, Math.max(0.05, rawI[i] / 65535));

    if (lx < bMinX) bMinX = lx;
    if (lx > bMaxX) bMaxX = lx;
    if (ly < bMinY) bMinY = ly;
    if (ly > bMaxY) bMaxY = ly;
    if (lz < bMinZ) bMinZ = lz;
    if (lz > bMaxZ) bMaxZ = lz;
  }

  const areaHa = Math.max(0.01, (sizeMeters * sizeMeters) / 10000);

  return {
    name: label,
    sourceLabel: `IGN LiDAR HD COPC (${count.toLocaleString('fr-FR')} pts · ${sizeMeters}×${sizeMeters} m)`,
    pointCount: count,
    positions,
    classifications,
    intensities,
    bounds: {
      minX: bMinX,
      maxX: bMaxX,
      minY: bMinY,
      maxY: bMaxY,
      minZ: bMinZ,
      maxZ: bMaxZ,
    },
    areaHa,
    speciesPreset: SPECIES_PRESETS.oak_beech,
  };
}
