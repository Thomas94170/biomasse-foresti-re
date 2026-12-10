import { PointCloudData } from '../types/forest';
import { SPECIES_PRESETS } from './species';

const MAX_RENDER_POINTS = 180_000;

/**
 * Parse an uploaded .las, .xyz, .txt, or .csv point cloud file.
 * Automatically centers horizontal coordinates (important for Lambert-93 / UTM)
 * and converts Z-up LiDAR coordinates to Three.js Y-up.
 */
export async function parsePointCloudFile(file: File): Promise<PointCloudData> {
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.las')) {
    const buffer = await file.arrayBuffer();
    return parseLasBuffer(buffer, file.name);
  }
  if (lower.endsWith('.laz')) {
    throw new Error(
      'Le format compressé .laz nécessite une décompression préalable (ex: `las2las` ou `pdal translate parcelle.laz parcelle.las`). Importez un fichier .las, .xyz ou .csv.'
    );
  }
  const text = await file.text();
  return parseAsciiPointCloud(text, file.name);
}

/**
 * Pure-JS LAS 1.0 - 1.4 uncompressed binary parser.
 */
export function parseLasBuffer(buffer: ArrayBuffer, fileName: string): PointCloudData {
  if (buffer.byteLength < 227) {
    throw new Error('Fichier LAS invalide (en-tête trop court).');
  }
  const view = new DataView(buffer);
  const sig = String.fromCharCode(
    view.getUint8(0),
    view.getUint8(1),
    view.getUint8(2),
    view.getUint8(3)
  );
  if (sig !== 'LASF') {
    throw new Error('Signature LASF manquante : ce fichier ne semble pas être un LAS valide.');
  }

  const versionMajor = view.getUint8(24);
  const versionMinor = view.getUint8(25);
  const offsetToPointData = view.getUint32(96, true);
  const pointDataFormat = view.getUint8(104) & 0x3f;
  const pointDataRecordLength = view.getUint16(105, true);

  // LAS 1.4 uses 64-bit point count at offset 247 if legacy count at 107 is 0
  let totalPoints = view.getUint32(107, true);
  if (totalPoints === 0 && versionMajor >= 1 && versionMinor >= 4 && buffer.byteLength >= 255) {
    const low = view.getUint32(247, true);
    const high = view.getUint32(251, true);
    totalPoints = high * 4294967296 + low;
  }

  if (totalPoints <= 0 || pointDataRecordLength < 20) {
    throw new Error('Aucun point lisible dans le fichier LAS.');
  }

  const xScale = view.getFloat64(131, true);
  const yScale = view.getFloat64(139, true);
  const zScale = view.getFloat64(147, true);
  const xOffset = view.getFloat64(155, true);
  const yOffset = view.getFloat64(163, true);
  const zOffset = view.getFloat64(171, true);

  const maxXRaw = view.getFloat64(179, true);
  const minXRaw = view.getFloat64(187, true);
  const maxYRaw = view.getFloat64(195, true);
  const minYRaw = view.getFloat64(203, true);
  const minZRaw = view.getFloat64(219, true);

  const centerX = (minXRaw + maxXRaw) * 0.5;
  const centerY = (minYRaw + maxYRaw) * 0.5;

  const stride = Math.max(1, Math.ceil(totalPoints / MAX_RENDER_POINTS));
  const outCount = Math.floor(totalPoints / stride);

  const positions = new Float32Array(outCount * 3);
  const classifications = new Uint8Array(outCount);
  const intensities = new Float32Array(outCount);

  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity,
    minZ = Infinity,
    maxZ = -Infinity;

  let written = 0;
  // Classification byte offset differs between formats 0-5 (byte 15) and 6-10 (byte 16)
  const classByteOffset = pointDataFormat >= 6 ? 16 : 15;

  for (let i = 0; i < totalPoints && written < outCount; i += stride) {
    const pos = offsetToPointData + i * pointDataRecordLength;
    if (pos + 20 > buffer.byteLength) break;

    const xi = view.getInt32(pos, true);
    const yi = view.getInt32(pos + 4, true);
    const zi = view.getInt32(pos + 8, true);
    const intensity = view.getUint16(pos + 12, true);
    const rawClass =
      pos + classByteOffset < buffer.byteLength ? view.getUint8(pos + classByteOffset) : 5;
    const cls = pointDataFormat >= 6 ? rawClass : rawClass & 0x1f;

    // Convert Z-up (X, Y, Z) -> Three.js Y-up (X - cx, Z - minZ, -(Y - cy))
    const lx = xi * xScale + xOffset - centerX;
    const ly = zi * zScale + zOffset - minZRaw;
    const lz = -(yi * yScale + yOffset - centerY);

    positions[written * 3] = lx;
    positions[written * 3 + 1] = ly;
    positions[written * 3 + 2] = lz;
    classifications[written] = cls || 5;
    intensities[written] = Math.min(1, intensity / 65535 || 0.5);

    if (lx < minX) minX = lx;
    if (lx > maxX) maxX = lx;
    if (ly < minY) minY = ly;
    if (ly > maxY) maxY = ly;
    if (lz < minZ) minZ = lz;
    if (lz > maxZ) maxZ = lz;

    written++;
  }

  const areaHa = Math.max(0.01, ((maxX - minX) * (maxZ - minZ)) / 10000);

  return {
    name: fileName,
    sourceLabel: `LAS ${versionMajor}.${versionMinor} (${totalPoints.toLocaleString('fr-FR')} pts${
      stride > 1 ? `, sous-échantillonné 1/${stride}` : ''
    })`,
    pointCount: written,
    positions: positions.subarray(0, written * 3),
    classifications: classifications.subarray(0, written),
    intensities: intensities.subarray(0, written),
    bounds: { minX, maxX, minY, maxY, minZ, maxZ },
    areaHa,
    speciesPreset: SPECIES_PRESETS.oak_beech,
  };
}

/**
 * Parse ASCII XYZ / CSV / TXT point clouds (columns: X Y Z [Intensity] [Classification]).
 */
export function parseAsciiPointCloud(text: string, fileName: string): PointCloudData {
  const lines = text.split(/\r?\n/);
  const rawX: number[] = [];
  const rawY: number[] = [];
  const rawZ: number[] = [];
  const rawI: number[] = [];
  const rawC: number[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const parts = line.split(/[\s,;]+/);
    if (parts.length < 3) continue;
    const x = Number(parts[0]);
    const y = Number(parts[1]);
    const z = Number(parts[2]);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;

    rawX.push(x);
    rawY.push(y);
    rawZ.push(z);
    rawI.push(parts.length >= 4 && Number.isFinite(Number(parts[3])) ? Number(parts[3]) : 0.6);
    rawC.push(parts.length >= 5 && Number.isFinite(Number(parts[4])) ? Number(parts[4]) : 5);
  }

  if (rawX.length < 20) {
    throw new Error('Le fichier ASCII contient trop peu de points valides (minimum 20).');
  }

  let rMinX = Infinity,
    rMaxX = -Infinity,
    rMinY = Infinity,
    rMaxY = -Infinity,
    rMinZ = Infinity;

  for (let i = 0; i < rawX.length; i++) {
    if (rawX[i] < rMinX) rMinX = rawX[i];
    if (rawX[i] > rMaxX) rMaxX = rawX[i];
    if (rawY[i] < rMinY) rMinY = rawY[i];
    if (rawY[i] > rMaxY) rMaxY = rawY[i];
    if (rawZ[i] < rMinZ) rMinZ = rawZ[i];
  }

  const cx = (rMinX + rMaxX) * 0.5;
  const cy = (rMinY + rMaxY) * 0.5;

  const stride = Math.max(1, Math.ceil(rawX.length / MAX_RENDER_POINTS));
  const outCount = Math.floor(rawX.length / stride);
  const positions = new Float32Array(outCount * 3);
  const classifications = new Uint8Array(outCount);
  const intensities = new Float32Array(outCount);

  // Normalize intensity if it looks like 0..255 or 0..65535
  let maxI = 1;
  for (let i = 0; i < rawI.length; i++) {
    if (rawI[i] > maxI) maxI = rawI[i];
  }
  const intDiv = maxI > 255 ? 65535 : maxI > 1 ? 255 : 1;

  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity,
    minZ = Infinity,
    maxZ = -Infinity;

  let written = 0;
  for (let i = 0; i < rawX.length && written < outCount; i += stride) {
    const lx = rawX[i] - cx;
    const ly = rawZ[i] - rMinZ;
    const lz = -(rawY[i] - cy);

    positions[written * 3] = lx;
    positions[written * 3 + 1] = ly;
    positions[written * 3 + 2] = lz;
    classifications[written] = rawC[i];
    intensities[written] = Math.min(1, Math.max(0.05, rawI[i] / intDiv));

    if (lx < minX) minX = lx;
    if (lx > maxX) maxX = lx;
    if (ly < minY) minY = ly;
    if (ly > maxY) maxY = ly;
    if (lz < minZ) minZ = lz;
    if (lz > maxZ) maxZ = lz;
    written++;
  }

  const areaHa = Math.max(0.01, ((maxX - minX) * (maxZ - minZ)) / 10000);

  return {
    name: fileName,
    sourceLabel: `ASCII XYZ (${rawX.length.toLocaleString('fr-FR')} pts)`,
    pointCount: written,
    positions: positions.subarray(0, written * 3),
    classifications: classifications.subarray(0, written),
    intensities: intensities.subarray(0, written),
    bounds: { minX, maxX, minY, maxY, minZ, maxZ },
    areaHa,
    speciesPreset: SPECIES_PRESETS.oak_beech,
  };
}
