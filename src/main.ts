import './style.css';
import { loadCopcParcel } from './lidar/copcLoader';
import {
  findForestStandInBBox,
  findIgnCopcTilesInBBox,
  GeocodingResult,
  searchAddressOrForest,
} from './lidar/geocoding';
import { SPECIES_PRESETS } from './lidar/species';
import { parseLasBuffer, parsePointCloudFile } from './lidar/parser';
import {
  DEFAULT_RECONSTRUCTION_PARAMS,
  reconstructForestParcel,
} from './reconstruction/pipeline';
import { ForestScene } from './scene/ForestScene';
import {
  ColorMode,
  CrownMode,
  ParcelReconstruction,
  PointCloudData,
  ReconstructionParams,
  RenderMode,
  TreeCluster,
} from './types/forest';

const app = document.querySelector<HTMLDivElement>('#app')!;

app.innerHTML = `
  <div class="viewport">
    <div id="canvas-host" class="canvas-host"></div>

    <header class="topbar panel">
      <div class="brand">
        <div class="brand-icon" title="SylvaScan 3D">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 22v-7"/>
            <path d="M17 15H7l5-11z"/>
            <path d="M19 19H5l3.5-4h7z"/>
          </svg>
        </div>
        <div>
          <h1>SylvaScan 3D · Biomasse & Carbone</h1>
          <p id="source-subtitle">Chargement du nuage de points...</p>
        </div>
      </div>

      <div class="topbar-controls">
        <div class="search-wrap">
          <svg class="search-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="11" cy="11" r="8"/>
            <line x1="21" y1="21" x2="16.65" y2="16.65"/>
          </svg>
          <input
            id="address-search"
            class="search-input"
            type="text"
            placeholder="Forêt, adresse en France (IGN)..."
            autocomplete="off"
          />
          <select id="parcel-size-select" class="select-input" title="Taille de la parcelle extraite">
            <option value="60">60×60 m</option>
            <option value="80" selected>80×80 m</option>
            <option value="100">100×100 m</option>
          </select>
          <div id="search-dropdown" class="search-dropdown"></div>
        </div>

        <label class="btn btn-primary" for="file-input" title="Importer un fichier .las, .xyz ou .csv">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
            <polyline points="17 8 12 3 7 8"/>
            <line x1="12" y1="3" x2="12" y2="15"/>
          </svg>
          Importer LiDAR (.las/.xyz)
        </label>
        <input id="file-input" type="file" accept=".las,.xyz,.txt,.csv,.laz" hidden />

        <div class="segmented" id="render-mode-toggle" title="Raccourci : touche Espace">
          <button data-mode="points">Nuage brut</button>
          <button data-mode="hybrid" class="active">Hybride</button>
          <button data-mode="reconstructed">Géométrie 3D</button>
        </div>
      </div>
    </header>

    <aside class="sidebar-left">
      <section class="panel card">
        <div class="card-title">
          <span>Bilan Carbone Parcelle (MRV)</span>
          <span id="proc-time" style="font-family: var(--font-mono); color: var(--accent-bright);">-- ms</span>
        </div>

        <div class="hero-kpi">
          <div class="hero-kpi-label">Stockage CO₂ équivalent</div>
          <div class="hero-kpi-value" id="kpi-co2">-- t CO₂e</div>
          <div class="hero-kpi-sub" id="kpi-carbon-sub">-- t Carbone · -- t Biomasse sèche</div>
        </div>

        <div class="kpi-grid">
          <div class="kpi-box">
            <div class="label">Arbres détectés</div>
            <div class="value" id="kpi-trees">--</div>
          </div>
          <div class="kpi-box">
            <div class="label">Volume bois total</div>
            <div class="value" id="kpi-volume">-- m³</div>
          </div>
          <div class="kpi-box">
            <div class="label">Hauteur moyenne</div>
            <div class="value" id="kpi-height">-- m</div>
          </div>
          <div class="kpi-box">
            <div class="label">DBH moyen (1.30m)</div>
            <div class="value" id="kpi-dbh">-- cm</div>
          </div>
          <div class="kpi-box">
            <div class="label">Surface terrière</div>
            <div class="value" id="kpi-basal">-- m²/ha</div>
          </div>
          <div class="kpi-box">
            <div class="label">Densité</div>
            <div class="value" id="kpi-stems">-- tiges/ha</div>
          </div>
        </div>
      </section>

      <section class="panel card">
        <div class="card-title"><span>Affichage & Reconstruction</span></div>

        <div class="control-row">
          <div class="control-label"><span>Allométrie essence</span></div>
          <select id="species-select" class="select-input">
            ${Object.values(SPECIES_PRESETS)
              .map((s) => `<option value="${s.id}">${s.label}</option>`)
              .join('')}
          </select>
          <div id="bd-foret-badge" style="font-size: 11px; color: var(--accent-bright); display: none; margin-top: 2px;"></div>
        </div>

        <div class="control-row">
          <div class="control-label"><span>Coloration nuage de points</span></div>
          <select id="color-select" class="select-input">
            <option value="cluster">Par arbre segmenté (Cluster)</option>
            <option value="elevation">Altitude normalisée (H)</option>
            <option value="classification">Classification ASPRS</option>
            <option value="intensity">Intensité retour LiDAR</option>
          </select>
        </div>

        <div class="control-row">
          <div class="control-label"><span>Modèle de houppier</span></div>
          <select id="crown-select" class="select-input">
            <option value="convex">Enveloppe convexe (ConvexGeometry)</option>
            <option value="organic">Sphère déformée (Organique)</option>
          </select>
        </div>

        <div class="control-row">
          <div class="control-label">
            <span>Taille des points</span>
            <span id="val-ptsize">0.22 m</span>
          </div>
          <input id="range-ptsize" type="range" min="0.08" max="0.55" step="0.02" value="0.22" />
        </div>

        <div class="control-row">
          <div class="control-label">
            <span>Opacité houppier</span>
            <span id="val-opacity">72%</span>
          </div>
          <input id="range-opacity" type="range" min="0.2" max="1" step="0.04" value="0.72" />
        </div>

        <div class="control-row">
          <div class="control-label">
            <span>Espacement min. arbres</span>
            <span id="val-spacing">3.4 m</span>
          </div>
          <input id="range-spacing" type="range" min="2.2" max="7.0" step="0.2" value="3.4" />
        </div>

        <label class="checkbox-row">
          <span>Arêtes enveloppe convexe</span>
          <input id="check-wireframe" type="checkbox" checked />
        </label>
      </section>
    </aside>

    <aside class="inspector-right panel" id="tree-inspector">
      <div class="inspector-empty">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0; color: var(--accent-bright);">
          <circle cx="12" cy="12" r="10"/>
          <line x1="12" y1="16" x2="12" y2="12"/>
          <line x1="12" y1="8" x2="12.01" y2="8"/>
        </svg>
        <span>Cliquez sur un arbre dans la scène 3D (Raycaster) pour inspecter son diamètre, volume et CO₂ stocké.</span>
      </div>
    </aside>

    <div id="drop-overlay" class="drop-overlay">
      <div>Déposez votre nuage de points (.las, .xyz, .csv)</div>
    </div>

    <div id="progress-pill" class="progress-pill">
      <span id="progress-text">Chargement...</span>
    </div>

    <div id="toast" class="toast"></div>
  </div>
`;

// DOM references
const canvasHost = document.getElementById('canvas-host')!;
const sourceSubtitle = document.getElementById('source-subtitle')!;
const fileInput = document.getElementById('file-input') as HTMLInputElement;
const bdForetBadge = document.getElementById('bd-foret-badge')!;
const renderModeToggle = document.getElementById('render-mode-toggle')!;
const speciesSelect = document.getElementById('species-select') as HTMLSelectElement;
const colorSelect = document.getElementById('color-select') as HTMLSelectElement;
const crownSelect = document.getElementById('crown-select') as HTMLSelectElement;
const rangePtSize = document.getElementById('range-ptsize') as HTMLInputElement;
const rangeOpacity = document.getElementById('range-opacity') as HTMLInputElement;
const rangeSpacing = document.getElementById('range-spacing') as HTMLInputElement;
const checkWireframe = document.getElementById('check-wireframe') as HTMLInputElement;
const inspectorEl = document.getElementById('tree-inspector')!;
const dropOverlay = document.getElementById('drop-overlay')!;
const toastEl = document.getElementById('toast')!;
const addressInput = document.getElementById('address-search') as HTMLInputElement;
const parcelSizeSelect = document.getElementById('parcel-size-select') as HTMLSelectElement;
const searchDropdown = document.getElementById('search-dropdown')!;
const progressPill = document.getElementById('progress-pill')!;
const progressText = document.getElementById('progress-text')!;

let currentData: PointCloudData | null = null;
let currentRecon: ParcelReconstruction | null = null;
let reconParams: ReconstructionParams = { ...DEFAULT_RECONSTRUCTION_PARAMS };

const scene = new ForestScene(canvasHost, (tree) => {
  renderTreeInspector(tree);
});

function showToast(msg: string): void {
  toastEl.textContent = msg;
  toastEl.classList.add('visible');
  setTimeout(() => toastEl.classList.remove('visible'), 4500);
}

function setProgress(msg: string | null): void {
  if (!msg) {
    progressPill.classList.remove('visible');
    return;
  }
  progressText.textContent = msg;
  progressPill.classList.add('visible');
}

function updateSummaryUI(data: PointCloudData, recon: ParcelReconstruction): void {
  const s = recon.summary;
  sourceSubtitle.textContent = `${data.sourceLabel} · ${data.pointCount.toLocaleString(
    'fr-FR'
  )} pts · ${s.areaHa.toFixed(2)} ha`;

  document.getElementById('proc-time')!.textContent = `${s.processingMs} ms`;
  document.getElementById('kpi-co2')!.textContent = `${s.totalCo2Tonnes.toFixed(2)} t CO₂e`;
  document.getElementById('kpi-carbon-sub')!.textContent =
    `${s.totalCarbonTonnes.toFixed(2)} t C · ${s.totalBiomassTonnes.toFixed(2)} t biomasse sèche`;
  document.getElementById('kpi-trees')!.textContent = `${s.treeCount}`;
  document.getElementById('kpi-volume')!.textContent = `${s.totalVolumeM3.toFixed(1)} m³`;
  document.getElementById('kpi-height')!.textContent = `${s.meanHeightM.toFixed(1)} m`;
  document.getElementById('kpi-dbh')!.textContent = `${s.meanDbhCm.toFixed(1)} cm`;
  document.getElementById('kpi-basal')!.textContent = `${s.basalAreaM2Ha.toFixed(1)} m²/ha`;
  document.getElementById('kpi-stems')!.textContent = `${s.stemsPerHa}/ha`;
}

function renderTreeInspector(tree: TreeCluster | null): void {
  if (!tree) {
    inspectorEl.innerHTML = `
      <div class="inspector-empty">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0; color: var(--accent-bright);">
          <circle cx="12" cy="12" r="10"/>
          <line x1="12" y1="16" x2="12" y2="12"/>
          <line x1="12" y1="8" x2="12.01" y2="8"/>
        </svg>
        <span>Cliquez sur un arbre dans la scène 3D (Raycaster) pour inspecter son diamètre, volume et CO₂ stocké.</span>
      </div>
    `;
    return;
  }

  const confPct = Math.round(tree.trunk.fitConfidence * 100);
  const fitLabel =
    confPct >= 65
      ? `Cylindre ajusté (${confPct}%)`
      : `Allométrie assistée (${confPct}%)`;

  inspectorEl.innerHTML = `
    <div class="card">
      <div class="tree-header">
        <div>
          <div style="font-size: 15px; font-weight: 700;">${tree.label}</div>
          <div style="font-size: 11px; color: var(--text-muted);">${tree.pointIndices.length.toLocaleString(
            'fr-FR'
          )} points LiDAR</div>
        </div>
        <button class="close-btn" id="close-inspector" title="Désélectionner">✕</button>
      </div>

      <div style="margin-bottom: 10px;">
        <span class="tree-badge">${fitLabel}</span>
      </div>

      <div class="co2-banner">
        <div class="label">Masse de CO₂ stockée</div>
        <div class="val">${tree.co2Kg.toFixed(0)} kg CO₂e</div>
        <div style="font-size: 11px; color: var(--text-muted); margin-top: 2px;">
          ${tree.carbonKg.toFixed(0)} kg C · ${tree.biomassKg.toFixed(0)} kg biomasse sèche
        </div>
      </div>

      <div class="kpi-grid">
        <div class="kpi-box">
          <div class="label">Hauteur totale</div>
          <div class="value">${tree.heightM.toFixed(2)} m</div>
        </div>
        <div class="kpi-box">
          <div class="label">Diamètre (DBH)</div>
          <div class="value">${tree.trunk.dbhCm.toFixed(1)} cm</div>
        </div>
        <div class="kpi-box">
          <div class="label">Volume bois tronc</div>
          <div class="value">${tree.stemVolumeM3.toFixed(2)} m³</div>
        </div>
        <div class="kpi-box">
          <div class="label">Volume houppier</div>
          <div class="value">${tree.crownHullVolumeM3.toFixed(1)} m³</div>
        </div>
        <div class="kpi-box">
          <div class="label">Base houppier</div>
          <div class="value">${tree.crownBaseM.toFixed(1)} m</div>
        </div>
        <div class="kpi-box">
          <div class="label">Rayon houppier</div>
          <div class="value">${tree.crownRadiusM.toFixed(1)} m</div>
        </div>
      </div>

      <div class="meta-note">
        Modèle : cylindre ajusté par moindres carrés (Kåsa) sur le tronc + enveloppe convexe sur le houppier. Volume bois = G × H × f, converti en CO₂e (× BEF × ρ × 0.47 × 44/12).
      </div>
    </div>
  `;

  document.getElementById('close-inspector')?.addEventListener('click', () => {
    scene.selectTree(null);
  });
}

function loadPointCloud(data: PointCloudData): void {
  currentData = data;
  speciesSelect.value = data.speciesPreset.id;
  currentRecon = reconstructForestParcel(data, reconParams);
  scene.setData(data, currentRecon);
  updateSummaryUI(data, currentRecon);
  renderTreeInspector(null);
}

function rerunReconstruction(): void {
  if (!currentData) return;
  currentRecon = reconstructForestParcel(currentData, reconParams);
  scene.updateReconstruction(currentRecon);
  updateSummaryUI(currentData, currentRecon);
  renderTreeInspector(null);
}

async function loadDefaultIgnParcel(): Promise<void> {
  try {
    sourceSubtitle.textContent = 'Chargement de la dalle IGN 0663_6861...';
    const res = await fetch(`${import.meta.env.BASE_URL}samples/parcelle_ign_0663_6861.las`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = await res.arrayBuffer();
    const data = parseLasBuffer(buf, 'IGN LiDAR HD · 0663_6861 (60×60 m)');
    data.sourceLabel = `IGN LiDAR HD Réel · Dalle 0663_6861 (${data.pointCount.toLocaleString(
      'fr-FR'
    )} pts)`;
    loadPointCloud(data);
  } catch (err) {
    showToast(
      err instanceof Error
        ? `Impossible de charger la dalle IGN : ${err.message}`
        : 'Impossible de charger la dalle IGN.'
    );
  }
}

// Address / Forest Search with 280ms debounce
let searchTimer: number | null = null;
let searchAbort: AbortController | null = null;
let lastGeocodingResult: GeocodingResult | null = null;

async function selectGeocodingResult(item: GeocodingResult): Promise<void> {
  lastGeocodingResult = item;
  searchDropdown.classList.remove('visible');
  addressInput.value = item.label;
  const sizeMeters = Number(parcelSizeSelect.value) || 80;
  const half = sizeMeters * 0.5;
  const minX = item.x - half;
  const minY = item.y - half;
  const maxX = item.x + half;
  const maxY = item.y + half;

  try {
    setProgress(`Recherche des dalles IGN LiDAR HD & BD Forêt® (${item.label})...`);
    const [tiles, standInfo] = await Promise.all([
      findIgnCopcTilesInBBox(minX, minY, maxX, maxY),
      findForestStandInBBox(minX, minY, maxX, maxY),
    ]);

    if (tiles.length === 0) {
      setProgress(null);
      showToast('Aucune dalle LiDAR HD IGN disponible pour cette localisation.');
      return;
    }

    const data = await loadCopcParcel({
      label: item.label,
      centerX: item.x,
      centerY: item.y,
      sizeMeters,
      tiles,
      maxPoints: 95_000,
      onProgress: (msg) => setProgress(msg),
    });

    if (standInfo) {
      data.speciesPreset = SPECIES_PRESETS[standInfo.speciesPresetId];
      bdForetBadge.textContent = `BD Forêt® IGN : ${standInfo.tfv}${
        standInfo.essence ? ` (${standInfo.essence})` : ''
      }`;
      bdForetBadge.style.display = 'block';
    } else {
      bdForetBadge.style.display = 'none';
    }

    setProgress('Reconstruction 3D et estimation carbone...');
    loadPointCloud(data);
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Erreur lors du chargement COPC IGN.');
  } finally {
    setProgress(null);
  }
}

function renderSearchResults(items: GeocodingResult[]): void {
  if (items.length === 0) {
    searchDropdown.classList.remove('visible');
    return;
  }

  searchDropdown.innerHTML = items
    .map(
      (item, idx) => `
      <button class="search-item" data-idx="${idx}">
        <span class="search-item-title">${item.label}</span>
        <span class="search-item-sub">${item.context || item.type} · X=${Math.round(
          item.x
        )} Y=${Math.round(item.y)}</span>
      </button>
    `
    )
    .join('');

  searchDropdown.querySelectorAll<HTMLButtonElement>('.search-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.idx);
      const chosen = items[idx];
      if (chosen) void selectGeocodingResult(chosen);
    });
  });

  searchDropdown.classList.add('visible');
}

addressInput.addEventListener('input', () => {
  if (searchTimer !== null) window.clearTimeout(searchTimer);
  const q = addressInput.value.trim();
  if (q.length < 3) {
    searchDropdown.classList.remove('visible');
    return;
  }

  searchTimer = window.setTimeout(async () => {
    searchAbort?.abort();
    searchAbort = new AbortController();
    try {
      const results = await searchAddressOrForest(q, searchAbort.signal);
      renderSearchResults(results);
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        searchDropdown.classList.remove('visible');
      }
    }
  }, 280);
});

document.addEventListener('click', (e) => {
  if (!addressInput.contains(e.target as Node) && !searchDropdown.contains(e.target as Node)) {
    searchDropdown.classList.remove('visible');
  }
});

// Event Listeners
parcelSizeSelect.addEventListener('change', () => {
  if (lastGeocodingResult) {
    void selectGeocodingResult(lastGeocodingResult);
  }
});

speciesSelect.addEventListener('change', () => {
  if (!currentData) return;
  const spec = SPECIES_PRESETS[speciesSelect.value];
  if (spec) {
    currentData.speciesPreset = spec;
    rerunReconstruction();
  }
});

fileInput.addEventListener('change', async () => {
  const file = fileInput.files?.[0];
  if (!file) return;
  try {
    const data = await parsePointCloudFile(file);
    loadPointCloud(data);
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Erreur de lecture du fichier.');
  } finally {
    fileInput.value = '';
  }
});

// Drag & Drop support
window.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropOverlay.classList.add('visible');
});

window.addEventListener('dragleave', (e) => {
  if (e.relatedTarget === null) {
    dropOverlay.classList.remove('visible');
  }
});

window.addEventListener('drop', async (e) => {
  e.preventDefault();
  dropOverlay.classList.remove('visible');
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  try {
    const data = await parsePointCloudFile(file);
    loadPointCloud(data);
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Erreur de lecture du fichier.');
  }
});

// Render Mode Segmented Toggle
const modeButtons = Array.from(
  renderModeToggle.querySelectorAll<HTMLButtonElement>('button')
);

function setRenderMode(mode: RenderMode): void {
  modeButtons.forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  scene.setRenderMode(mode);
}

modeButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const mode = btn.dataset.mode as RenderMode;
    setRenderMode(mode);
  });
});

// Keyboard shortcut Space to cycle modes
window.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && document.activeElement === document.body) {
    e.preventDefault();
    const order: RenderMode[] = ['points', 'hybrid', 'reconstructed'];
    const currentIdx = modeButtons.findIndex((b) => b.classList.contains('active'));
    const nextMode = order[(currentIdx + 1) % order.length];
    setRenderMode(nextMode);
  }
});

colorSelect.addEventListener('change', () => {
  scene.setColorMode(colorSelect.value as ColorMode);
});

crownSelect.addEventListener('change', () => {
  scene.setCrownMode(crownSelect.value as CrownMode);
});

rangePtSize.addEventListener('input', () => {
  const val = Number(rangePtSize.value);
  document.getElementById('val-ptsize')!.textContent = `${val.toFixed(2)} m`;
  scene.setPointSize(val);
});

rangeOpacity.addEventListener('input', () => {
  const val = Number(rangeOpacity.value);
  document.getElementById('val-opacity')!.textContent = `${Math.round(val * 100)}%`;
  scene.setCrownOpacity(val);
});

rangeSpacing.addEventListener('change', () => {
  const val = Number(rangeSpacing.value);
  document.getElementById('val-spacing')!.textContent = `${val.toFixed(1)} m`;
  reconParams = { ...reconParams, clusterMinSpacing: val };
  rerunReconstruction();
});

rangeSpacing.addEventListener('input', () => {
  const val = Number(rangeSpacing.value);
  document.getElementById('val-spacing')!.textContent = `${val.toFixed(1)} m`;
});

checkWireframe.addEventListener('change', () => {
  scene.setShowWireframe(checkWireframe.checked);
});

// Initial load: real IGN parcel extracted from data/
void loadDefaultIgnParcel();
