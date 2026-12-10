export interface GeocodingResult {
  label: string;
  context: string;
  type: string;
  /** Lambert-93 Easting (EPSG:2154) */
  x: number;
  /** Lambert-93 Northing (EPSG:2154) */
  y: number;
}

export interface IgnCopcTile {
  name: string;
  url: string;
}

const wfsBboxCache = new Map<string, IgnCopcTile[]>();

/**
 * Search French addresses, places, or forests using IGN Géoplateforme Geocoding API.
 * Returns coordinates directly in Lambert-93 (EPSG:2154) via properties.x / properties.y.
 */
export async function searchAddressOrForest(
  query: string,
  signal?: AbortSignal
): Promise<GeocodingResult[]> {
  const clean = query
    .replace(/[^\p{L}\p{N}\s,'-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (clean.length < 3) return [];

  const url = `https://data.geopf.fr/geocodage/search?q=${encodeURIComponent(
    clean
  )}&limit=5`;

  const res = await fetch(url, { signal });
  if (!res.ok) {
    throw new Error(`Erreur géocodage IGN (${res.status})`);
  }

  const json = (await res.json()) as {
    features?: Array<{
      properties?: {
        label?: string;
        context?: string;
        type?: string;
        x?: number;
        y?: number;
      };
    }>;
  };

  const results: GeocodingResult[] = [];
  for (const feat of json.features ?? []) {
    const p = feat.properties;
    if (
      p &&
      typeof p.x === 'number' &&
      typeof p.y === 'number' &&
      Number.isFinite(p.x) &&
      Number.isFinite(p.y)
    ) {
      results.push({
        label: p.label ?? 'Lieu sans nom',
        context: p.context ?? '',
        type: p.type ?? '',
        x: p.x,
        y: p.y,
      });
    }
  }

  return results;
}

/**
 * Query IGN LiDAR HD WFS metadata to find all .copc.laz tiles intersecting a Lambert-93 BBOX.
 * Uses a 1 km² grid cache to avoid redundant WFS requests.
 */
export async function findIgnCopcTilesInBBox(
  minX: number,
  minY: number,
  maxX: number,
  maxY: number
): Promise<IgnCopcTile[]> {
  const kx0 = Math.floor(minX / 1000);
  const ky0 = Math.floor(minY / 1000);
  const kx1 = Math.floor(maxX / 1000);
  const ky1 = Math.floor(maxY / 1000);
  const cacheKey = `${kx0}_${ky0}_${kx1}_${ky1}`;

  const cached = wfsBboxCache.get(cacheKey);
  if (cached) return cached;

  const params = new URLSearchParams({
    SERVICE: 'WFS',
    VERSION: '2.0.0',
    REQUEST: 'GetFeature',
    TYPENAMES: 'IGNF_LIDAR-HD_METADONNEE:metadata',
    OUTPUTFORMAT: 'application/json',
    COUNT: '4',
    BBOX: `${minX},${minY},${maxX},${maxY},EPSG:2154`,
  });

  const url = `https://data.geopf.fr/wfs/ows?${params.toString()}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Erreur WFS IGN LiDAR HD (${res.status})`);
  }

  const json = (await res.json()) as {
    features?: Array<{
      properties?: {
        nom_dalle?: string;
        name?: string;
        url_npl?: string;
      };
    }>;
  };

  const tiles: IgnCopcTile[] = [];
  const seenUrls = new Set<string>();

  for (const feat of json.features ?? []) {
    const p = feat.properties;
    const tileUrl = p?.url_npl;
    if (tileUrl && typeof tileUrl === 'string' && !seenUrls.has(tileUrl)) {
      seenUrls.add(tileUrl);
      tiles.push({
        name: p?.nom_dalle ?? p?.name ?? tileUrl.split('/').pop() ?? 'Dalle IGN',
        url: tileUrl,
      });
    }
  }

  wfsBboxCache.set(cacheKey, tiles);
  return tiles;
}

export interface ForestStandInfo {
  tfv: string;
  essence: string;
  speciesPresetId: 'oak_beech' | 'maritime_pine' | 'mixed_tls';
}

/**
 * Query IGN BD Forêt® v2 (WFS Géoplateforme) to detect the real forest stand / species
 * at a Lambert-93 bounding box and map it to an allometry preset.
 */
export async function findForestStandInBBox(
  minX: number,
  minY: number,
  maxX: number,
  maxY: number
): Promise<ForestStandInfo | null> {
  try {
    const params = new URLSearchParams({
      SERVICE: 'WFS',
      VERSION: '2.0.0',
      REQUEST: 'GetFeature',
      TYPENAMES: 'LANDCOVER.FORESTINVENTORY.V2:formation_vegetale',
      OUTPUTFORMAT: 'application/json',
      COUNT: '1',
      BBOX: `${minX},${minY},${maxX},${maxY},EPSG:2154`,
    });

    const res = await fetch(`https://data.geopf.fr/wfs/ows?${params.toString()}`);
    if (!res.ok) return null;

    const json = (await res.json()) as {
      features?: Array<{
        properties?: {
          tfv?: string;
          essence?: string;
        };
      }>;
    };

    const props = json.features?.[0]?.properties;
    if (!props?.tfv && !props?.essence) return null;

    const tfv = props.tfv ?? '';
    const essence = props.essence ?? '';
    const combined = `${tfv} ${essence}`.toLowerCase();

    let speciesPresetId: ForestStandInfo['speciesPresetId'] = 'oak_beech';
    if (
      combined.includes('mélange') ||
      combined.includes('mixte') ||
      (combined.includes('feuillu') && combined.includes('conif'))
    ) {
      speciesPresetId = 'mixed_tls';
    } else if (
      combined.includes('conif') ||
      combined.includes('résineux') ||
      combined.includes('pin') ||
      combined.includes('sapin') ||
      combined.includes('épicéa') ||
      combined.includes('douglas') ||
      combined.includes('mélèze')
    ) {
      speciesPresetId = 'maritime_pine';
    }

    return {
      tfv: tfv || essence,
      essence,
      speciesPresetId,
    };
  } catch {
    return null;
  }
}
