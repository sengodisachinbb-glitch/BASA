import type { EqBands7, EqPresetId } from '@/state/appSettings';

export type FilterKind = 'lowshelf' | 'peaking' | 'highshelf';

export interface FilterSlot {
  index: number;
  kind: FilterKind;
  frequencyHz: number;
}

export const MANUAL_BANDS_HZ = [60, 150, 400, 1000, 2500, 6000, 14000] as const;
export const TONE_TILT_HZ = [250, 1000, 4000] as const;
export const MANUAL_Q = 1.0;
export const MANUAL_RANGE_DB = 12;
export const TONE_STEPS = 5;
export const TONE_DB_PER_STEP = 1.2;
export const MAKEUP_FRACTION = 0.5;
export const RESPONSE_POINTS = 96;

export const EQ_SLOTS: FilterSlot[] = [
  ...MANUAL_BANDS_HZ.map((hz, index) => ({
    index,
    kind: (index === 0 ? 'lowshelf' : index === MANUAL_BANDS_HZ.length - 1 ? 'highshelf' : 'peaking') as FilterKind,
    frequencyHz: hz,
  })),
  { index: 7, kind: 'lowshelf', frequencyHz: 250 },
  { index: 8, kind: 'peaking', frequencyHz: 1000 },
  { index: 9, kind: 'highshelf', frequencyHz: 4000 },
];

export interface EqPresetMeta {
  id: Exclude<EqPresetId, 'CUSTOM'>;
  label: string;
  bands: EqBands7;
}

/** Exact port of BASA shared/playback/EqualizerPreset.kt */
export const EQUALIZER_PRESETS: EqPresetMeta[] = [
  { id: 'FLAT', label: 'Flat', bands: [0, 0, 0, 0, 0, 0, 0] },
  { id: 'ACOUSTIC', label: 'Acoustic', bands: [3, 1.5, 0, 1.5, 2.5, 2, 1] },
  { id: 'BASS_BOOST', label: 'Bass Boost', bands: [6, 4, 1.5, 0, 0, 0, 0] },
  { id: 'BASS_CUT', label: 'Bass Cut', bands: [-6, -4, -1.5, 0, 0, 0, 0] },
  { id: 'VOCAL', label: 'Vocal', bands: [-3, -1.5, 1, 3.5, 3, 1, -1] },
  { id: 'TREBLE_BOOST', label: 'Treble Boost', bands: [0, 0, 0, 0, 1.5, 3.5, 5] },
  { id: 'TREBLE_CUT', label: 'Treble Cut', bands: [0, 0, 0, 0, -1.5, -3.5, -5] },
  { id: 'LOUDNESS', label: 'Loudness', bands: [6, 3.5, 0, -1.5, -1, 2, 5] },
  { id: 'SPOKEN_WORD', label: 'Spoken Word', bands: [-5, -2.5, 1.5, 4, 3.5, 1.5, -2] },
  { id: 'ELECTRONIC', label: 'Electronic', bands: [5, 3, -1, 0, 1, 3, 4] },
  { id: 'ROCK', label: 'Rock', bands: [4, 2.5, -1, -1.5, 1, 3, 3.5] },
  { id: 'HIP_HOP', label: 'Hip-Hop', bands: [6, 4, 0.5, -1, 0.5, 2, 2.5] },
  { id: 'JAZZ', label: 'Jazz', bands: [3, 1.5, 0, 1, 1.5, 2, 2.5] },
  { id: 'CLASSICAL', label: 'Classical', bands: [3, 2, 0, 0, 1, 2.5, 3] },
  { id: 'SMALL_SPEAKERS', label: 'Small Speakers', bands: [5, 4, 2, 0.5, 0, -1, -2] },
  { id: 'LATE_NIGHT', label: 'Late Night', bands: [3, 1, 0, 1.5, 1, -1, -3] },
];

export const FLAT_CURVE: EqCurve = {
  gainsDb: new Array(EQ_SLOTS.length).fill(0),
  qs: new Array(EQ_SLOTS.length).fill(0.707),
  preampDb: 0,
};

export interface EqCurve {
  gainsDb: number[];
  qs: number[];
  preampDb: number;
}

export function matchingPreset(bands: number[]): EqPresetId {
  const found = EQUALIZER_PRESETS.find(
    (p) => p.bands.length === bands.length && p.bands.every((g, i) => Math.abs(g - (bands[i] ?? 0)) < 0.05),
  );
  return found ? found.id : 'CUSTOM';
}

export function sectionGainDb(slot: FilterSlot, gainDb: number, q: number, hz: number): number {
  if (Math.abs(gainDb) < 0.01) return 0;
  const a = 10 ** (gainDb / 40);
  const a2 = a * a;
  const x = hz / slot.frequencyHz;
  const x2 = x * x;
  const qq = q * q;
  let magnitude = 1;

  if (slot.kind === 'peaking') {
    const flat = (1 - x2) * (1 - x2);
    magnitude = Math.sqrt((flat + (x2 * a2) / qq) / (flat + x2 / (a2 * qq)));
  } else if (slot.kind === 'lowshelf') {
    const common = (x2 * a) / qq;
    magnitude = a * Math.sqrt(((a - x2) ** 2 + common) / ((1 - a * x2) ** 2 + common));
  } else {
    const common = (x2 * a) / qq;
    magnitude = a * Math.sqrt(((1 - a * x2) ** 2 + common) / ((a - x2) ** 2 + common));
  }
  return 20 * Math.log10(Math.max(1e-6, magnitude));
}

export function responseFrequency(point: number, totalPoints = RESPONSE_POINTS): number {
  const fraction = point / Math.max(1, totalPoints - 1);
  return 20 * 1000 ** fraction;
}

export function computeFrequencyResponse(curve: EqCurve, totalPoints = RESPONSE_POINTS): { hz: number; db: number }[] {
  const out: { hz: number; db: number }[] = [];
  for (let i = 0; i < totalPoints; i++) {
    const hz = responseFrequency(i, totalPoints);
    let sum = 0;
    for (let s = 0; s < EQ_SLOTS.length; s++) {
      sum += sectionGainDb(EQ_SLOTS[s]!, curve.gainsDb[s] ?? 0, curve.qs[s] ?? 0.707, hz);
    }
    out.push({ hz, db: sum });
  }
  return out;
}

function buildPreampDb(gainsDb: number[], qs: number[]): number {
  let peak = 0;
  for (let point = 0; point < RESPONSE_POINTS; point++) {
    const hz = responseFrequency(point);
    let sum = 0;
    for (let slot = 0; slot < EQ_SLOTS.length; slot++) {
      sum += sectionGainDb(EQ_SLOTS[slot]!, gainsDb[slot] ?? 0, qs[slot] ?? 0.707, hz);
    }
    if (sum > peak) peak = sum;
  }
  return -peak * MAKEUP_FRACTION;
}

export function manualCurve(bands: number[]): EqCurve {
  const gainsDb = new Array<number>(EQ_SLOTS.length).fill(0);
  const qs = new Array<number>(EQ_SLOTS.length).fill(0.707);
  for (let i = 0; i < MANUAL_BANDS_HZ.length; i++) {
    const raw = bands[i] ?? 0;
    gainsDb[i] = Math.max(-MANUAL_RANGE_DB, Math.min(MANUAL_RANGE_DB, raw));
    qs[i] = MANUAL_Q;
  }
  return { gainsDb, qs, preampDb: buildPreampDb(gainsDb, qs) };
}

export function toneCurve(x: number, y: number, focused: boolean): EqCurve {
  const gainsDb = new Array<number>(EQ_SLOTS.length).fill(0);
  const qs = new Array<number>(EQ_SLOTS.length).fill(0.707);
  const clampedX = Math.max(-TONE_STEPS, Math.min(TONE_STEPS, x));
  const clampedY = Math.max(-TONE_STEPS, Math.min(TONE_STEPS, y));
  const tilt = clampedX * TONE_DB_PER_STEP;
  const contour = clampedY * TONE_DB_PER_STEP;

  gainsDb[7] = -tilt;
  gainsDb[8] = contour;
  gainsDb[9] = tilt;

  const shelfQ = focused ? 0.9 : 0.5;
  const bellQ = focused ? 2.2 : 0.7;
  qs[7] = shelfQ;
  qs[8] = bellQ;
  qs[9] = shelfQ;

  return { gainsDb, qs, preampDb: buildPreampDb(gainsDb, qs) };
}

export function formatHz(hz: number): string {
  return hz >= 1000 ? `${(hz / 1000).toFixed(hz % 1000 === 0 ? 0 : 1)}kHz` : `${hz}Hz`;
}
