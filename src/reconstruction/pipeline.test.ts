import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseAsciiPointCloud, parseLasBuffer } from '../lidar/parser';
import { reconstructForestParcel } from './pipeline';

describe('Forest 3D Reconstruction Pipeline', () => {
  it('parses real IGN LiDAR HD LAS 1.4 parcel and reconstructs trees & CO2', () => {
    const lasPath = path.resolve(
      process.cwd(),
      'public/samples/parcelle_ign_0663_6861.las'
    );
    const nodeBuf = fs.readFileSync(lasPath);
    const arrayBuf = nodeBuf.buffer.slice(
      nodeBuf.byteOffset,
      nodeBuf.byteOffset + nodeBuf.byteLength
    );

    const data = parseLasBuffer(arrayBuf, 'parcelle_ign_0663_6861.las');
    const recon = reconstructForestParcel(data);

    expect(data.pointCount).toBeGreaterThan(50000);
    expect(recon.trees.length).toBeGreaterThan(5);
    expect(recon.summary.totalCo2Tonnes).toBeGreaterThan(1);
    expect(recon.summary.meanHeightM).toBeGreaterThan(5);

    for (const tree of recon.trees) {
      expect(tree.trunk.dbhCm).toBeGreaterThan(10);
      expect(tree.stemVolumeM3).toBeGreaterThan(0);
      expect(tree.co2Kg).toBeGreaterThan(tree.carbonKg);
      expect(tree.crownPoints.length).toBeGreaterThan(0);
    }
  });

  it('parses ASCII XYZ point clouds and reconstructs trees', () => {
    const lines: string[] = [];
    // Ground points
    for (let x = -5; x <= 5; x += 1) {
      for (let y = -5; y <= 5; y += 1) {
        lines.push(`${x} ${y} 0 0.3 2`);
      }
    }
    // Synthetic tree trunk & crown at (0,0)
    for (let z = 0.5; z <= 3.0; z += 0.2) {
      for (let a = 0; a < 8; a++) {
        const ang = (a / 8) * Math.PI * 2;
        lines.push(`${(Math.cos(ang) * 0.2).toFixed(3)} ${(Math.sin(ang) * 0.2).toFixed(3)} ${z} 0.6 5`);
      }
    }
    for (let i = 0; i < 60; i++) {
      const ang = i * 0.4;
      const r = (i % 5) * 0.45;
      const z = 4 + (i / 60) * 6;
      lines.push(`${(Math.cos(ang) * r).toFixed(3)} ${(Math.sin(ang) * r).toFixed(3)} ${z.toFixed(2)} 0.8 5`);
    }

    const parsed = parseAsciiPointCloud(lines.join('\n'), 'test.xyz');
    const recon = reconstructForestParcel(parsed);

    expect(recon.trees.length).toBe(1);
    expect(recon.trees[0].heightM).toBeGreaterThan(8);
    expect(recon.trees[0].trunk.dbhCm).toBeCloseTo(40, -1);
  });

  it('excludes buildings (class 6) and unclassified/vehicles (class 1) from tree reconstruction', () => {
    const lines: string[] = [];
    // Ground points
    for (let x = -12; x <= 12; x += 1) {
      for (let y = -12; y <= 12; y += 1) {
        lines.push(`${x} ${y} 0 0.3 2`);
      }
    }
    // Tall building (class 6, height 12m) at (-6, 0)
    for (let dx = -2; dx <= 2; dx += 0.5) {
      for (let dy = -2; dy <= 2; dy += 0.5) {
        lines.push(`${(-6 + dx).toFixed(2)} ${dy.toFixed(2)} 12 0.5 6`);
      }
    }
    // Tall vehicle / truck (class 1, height 4m) at (6, 0)
    for (let dx = -1; dx <= 1; dx += 0.5) {
      for (let dy = -1; dy <= 1; dy += 0.5) {
        lines.push(`${(6 + dx).toFixed(2)} ${dy.toFixed(2)} 4 0.5 1`);
      }
    }
    // One real tree (class 5) at (0, 0)
    for (let z = 0.5; z <= 3.0; z += 0.2) {
      for (let a = 0; a < 8; a++) {
        const ang = (a / 8) * Math.PI * 2;
        lines.push(`${(Math.cos(ang) * 0.2).toFixed(3)} ${(Math.sin(ang) * 0.2).toFixed(3)} ${z} 0.6 5`);
      }
    }
    for (let i = 0; i < 60; i++) {
      const ang = i * 0.4;
      const r = (i % 5) * 0.45;
      const z = 4 + (i / 60) * 6;
      lines.push(`${(Math.cos(ang) * r).toFixed(3)} ${(Math.sin(ang) * r).toFixed(3)} ${z.toFixed(2)} 0.8 5`);
    }

    const parsed = parseAsciiPointCloud(lines.join('\n'), 'urban_forest.xyz');
    const recon = reconstructForestParcel(parsed);

    expect(recon.trees.length).toBe(1);
    for (let i = 0; i < parsed.pointCount; i++) {
      if (parsed.classifications[i] === 6 || parsed.classifications[i] === 1) {
        expect(recon.pointTreeIds[i]).toBe(-1);
      }
    }
  });
});
