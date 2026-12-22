export type RenderMode = 'points' | 'hybrid' | 'reconstructed';
export type ColorMode = 'cluster' | 'elevation' | 'classification' | 'intensity';
export type CrownMode = 'convex' | 'organic';

export interface PointCloudData {
  name: string;
  sourceLabel: string;
  pointCount: number;
  /** Interleaved XYZ coordinates in local meters (Y-up in Three.js, Z-up converted on load) */
  positions: Float32Array;
  /** ASPRS classification: 1=Unclassified, 2=Ground, 3=LowVeg, 4=MedVeg, 5=HighVeg/Tree, 6=Building, 9=Water */
  classifications: Uint8Array;
  /** Normalized intensity [0..1] */
  intensities: Float32Array;
  /** Bounding box in local meters (x, z horizontal; y vertical) */
  bounds: {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    minZ: number;
    maxZ: number;
  };
  /** Area of the parcel in hectares */
  areaHa: number;
  /** Default wood density (t/m3) & BEF for species preset */
  speciesPreset: SpeciesAllometry;
}

export interface SpeciesAllometry {
  id: string;
  label: string;
  /** Wood basic density in kg/m3 (e.g. 560 for Oak/Beech, 440 for Maritime Pine) */
  woodDensityKgM3: number;
  /** Biomass Expansion Factor (stem volume -> total above-ground biomass) */
  bef: number;
  /** Carbon fraction of dry biomass (IPCC default ~0.47) */
  carbonFraction: number;
  /** Form factor f for cylinder-to-stem taper (typically 0.45 - 0.55) */
  stemFormFactor: number;
}

export interface ReconstructionParams {
  /** Grid cell size for DTM ground estimation (meters) */
  dtmCellSize: number;
  /** Minimum height above ground to consider vegetation (meters) */
  minTreeHeight: number;
  /** Minimum distance between local canopy maxima (meters) */
  clusterMinSpacing: number;
  /** Maximum horizontal radius to assign points to a tree (meters) */
  maxCrownRadius: number;
}

export interface TrunkCylinder {
  baseX: number;
  baseY: number;
  baseZ: number;
  topX: number;
  topY: number;
  topZ: number;
  /** Radius at base (meters) */
  radiusBottom: number;
  /** Radius at crown base / top of trunk (meters) */
  radiusTop: number;
  /** Diameter at Breast Height (1.30m) in cm */
  dbhCm: number;
  /** Fit confidence [0..1] */
  fitConfidence: number;
}

export interface TreeCluster {
  id: number;
  label: string;
  /** Base ground position (x, y, z) */
  basePos: { x: number; y: number; z: number };
  /** Total height above ground (meters) */
  heightM: number;
  /** Crown base height above ground (meters) */
  crownBaseM: number;
  /** Crown radius (meters) */
  crownRadiusM: number;
  /** Fitted trunk cylinder */
  trunk: TrunkCylinder;
  /** Point indices belonging to this tree */
  pointIndices: Uint32Array;
  /** Crown point positions (flat Float32Array x,y,z) for ConvexGeometry */
  crownPoints: Float32Array;
  /** Estimated stem volume (m3) */
  stemVolumeM3: number;
  /** Estimated crown/branch volume (m3) from convex hull */
  crownHullVolumeM3: number;
  /** Above-ground dry biomass (kg) */
  biomassKg: number;
  /** Carbon mass stored (kg C) */
  carbonKg: number;
  /** CO2 equivalent stored (kg CO2e) */
  co2Kg: number;
}

export interface GroundGrid {
  minX: number;
  minZ: number;
  cellSize: number;
  cols: number;
  rows: number;
  elevations: Float32Array;
}

export interface ParcelReconstruction {
  trees: TreeCluster[];
  /** Per-point tree ID (-1 = ground/unassigned, >=0 = tree index) */
  pointTreeIds: Int32Array;
  /** Per-point height above ground */
  pointHeights: Float32Array;
  groundGrid: GroundGrid;
  summary: {
    treeCount: number;
    areaHa: number;
    stemsPerHa: number;
    meanHeightM: number;
    meanDbhCm: number;
    basalAreaM2Ha: number;
    totalVolumeM3: number;
    totalBiomassTonnes: number;
    totalCarbonTonnes: number;
    totalCo2Tonnes: number;
    processingMs: number;
  };
}
