import { SpeciesAllometry } from '../types/forest';

export const SPECIES_PRESETS: Record<string, SpeciesAllometry> = {
  oak_beech: {
    id: 'oak_beech',
    label: 'Feuillus denses (560 kg/m³)',
    woodDensityKgM3: 560,
    bef: 1.34,
    carbonFraction: 0.47,
    stemFormFactor: 0.48,
  },
  maritime_pine: {
    id: 'maritime_pine',
    label: 'Résineux (440 kg/m³)',
    woodDensityKgM3: 440,
    bef: 1.25,
    carbonFraction: 0.48,
    stemFormFactor: 0.51,
  },
  mixed_tls: {
    id: 'mixed_tls',
    label: 'Peuplement mixte (510 kg/m³)',
    woodDensityKgM3: 510,
    bef: 1.30,
    carbonFraction: 0.47,
    stemFormFactor: 0.49,
  },
};
