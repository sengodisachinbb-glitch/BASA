import { useEffect, useMemo, useRef, useState } from 'react';
import { SlidersHorizontal, Waves } from 'lucide-react';
import { PageHeader } from '@/components/PageHeader';
import { dspEngine } from '@/playback/audio/dspChain';
import {
  EQUALIZER_PRESETS,
  MANUAL_BANDS_HZ,
  MANUAL_RANGE_DB,
  TONE_STEPS,
  computeFrequencyResponse,
  formatHz,
  manualCurve,
  matchingPreset,
  toneCurve,
} from '@/playback/audio/equalizerPresets';
import { useNerdStats } from '@/playback/audio/nerdStats';
import { useAppSettings, type AutomixMode, type EqBands7, type EqPresetId } from '@/state/appSettings';
import { settingsUi } from './settingsStyles';

const SPEEDS = [0.5, 0.75, 1.0, 1.25, 1.5, 2.0];

export default function EqualizerPage() {
  const s = useAppSettings();
  const nerd = useNerdStats();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const padRef = useRef<HTMLDivElement>(null);
  const [draggingPad, setDraggingPad] = useState(false);

  const curve = useMemo(() => {
    if (!s.equalizerEnabled) return manualCurve([0, 0, 0, 0, 0, 0, 0]);
    return s.equalizerMode === 'DYNAMIC'
      ? toneCurve(s.equalizerToneX, s.equalizerToneY, s.equalizerFocused)
      : manualCurve(s.equalizerBands);
  }, [s.equalizerEnabled, s.equalizerMode, s.equalizerToneX, s.equalizerToneY, s.equalizerFocused, s.equalizerBands]);

  const svgPath = useMemo(() => {
    const pts = computeFrequencyResponse(curve, 64);
    const W = 600;
    const H = 130;
    return pts
      .map((pt, i) => {
        const x = (i / (pts.length - 1)) * W;
        const clampedDb = Math.max(-14, Math.min(14, pt.db));
        const y = H / 2 - (clampedDb / 14) * (H * 0.42);
        return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');
  }, [curve]);

  // Live spectrum visualizer fed directly by Web Audio AnalyserNode
  useEffect(() => {
    let raf = 0;
    const draw = () => {
      const canvas = canvasRef.current;
      const analyser = dspEngine.getAnalyser();
      if (canvas) {
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          if (analyser) {
            const bins = new Uint8Array(analyser.frequencyBinCount);
            analyser.getByteFrequencyData(bins);
            const bars = 48;
            const barW = canvas.width / bars;
            ctx.fillStyle = 'rgba(250, 45, 72, 0.28)';
            for (let i = 0; i < bars; i++) {
              const binIdx = Math.min(bins.length - 1, Math.floor(1.12 ** i * 2));
              const v = (bins[binIdx] ?? 0) / 255;
              const h = Math.max(2, v * canvas.height * 0.85);
              ctx.fillRect(i * barW + 2, canvas.height - h, Math.max(2, barW - 4), h);
            }
          }
        }
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);

  function updatePadFromPointer(clientX: number, clientY: number) {
    const el = padRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const nx = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
    const toneX = Math.round((nx - 0.5) * 2 * TONE_STEPS);
    const toneY = Math.round((0.5 - ny) * 2 * TONE_STEPS);
    s.patchSettings({ equalizerEnabled: true, equalizerMode: 'DYNAMIC', equalizerToneX: toneX, equalizerToneY: toneY });
  }

  function selectPreset(id: EqPresetId) {
    const found = EQUALIZER_PRESETS.find((p) => p.id === id);
    if (!found) return;
    s.patchSettings({
      equalizerEnabled: true,
      equalizerMode: 'MANUAL',
      equalizerPreset: id,
      equalizerBands: [...found.bands] as EqBands7,
    });
  }

  function updateBand(idx: number, val: number) {
    const next = [...s.equalizerBands] as EqBands7;
    next[idx] = val;
    s.patchSettings({
      equalizerEnabled: true,
      equalizerMode: 'MANUAL',
      equalizerBands: next,
      equalizerPreset: matchingPreset(next),
    });
  }

  const puckLeftPct = 50 + (s.equalizerToneX / TONE_STEPS) * 44;
  const puckTopPct = 50 - (s.equalizerToneY / TONE_STEPS) * 44;

  return (
    <div className={settingsUi.centered}>
      <PageHeader title="Audio Equalizer & DSP" />
      <div className={settingsUi.body}>
        <section className={settingsUi.group}>
          <div className={settingsUi.controlRow}>
            <div className="flex items-center gap-2.5">
              <SlidersHorizontal size={18} className="text-key" />
              <div>
                <div className="type-body-emphasized text-primary">Enable Web Audio Equalizer</div>
                <div className="type-callout text-secondary">
                  10-filter SVF/Biquad graph with auto make-up gain & real-time glide
                </div>
              </div>
            </div>
            <input
              type="checkbox"
              className="h-5 w-5 accent-[#fa2d48]"
              checked={s.equalizerEnabled}
              onChange={(e) => s.setSetting('equalizerEnabled', e.currentTarget.checked)}
            />
          </div>

          <div className="relative h-[136px] w-full overflow-hidden border-t border-separator bg-black/25">
            <canvas ref={canvasRef} width={600} height={136} className="absolute inset-0 h-full w-full" />
            <svg viewBox="0 0 600 130" preserveAspectRatio="none" className="relative z-10 h-full w-full">
              <line x1="0" y1="65" x2="600" y2="65" stroke="rgba(255,255,255,0.14)" strokeDasharray="4 4" />
              <path
                d={svgPath}
                fill="none"
                stroke={s.equalizerEnabled ? '#FA2D48' : 'rgba(255,255,255,0.35)'}
                strokeWidth="2.8"
                strokeLinecap="round"
              />
            </svg>
            <div className="absolute bottom-2 left-3 z-20 type-footnote text-tertiary">
              Pre-amp make-up: {curve.preampDb.toFixed(1)} dB
            </div>
          </div>

          <div className="flex items-center justify-between border-t border-separator px-4 py-2.5">
            <div className="flex gap-1.5 rounded-[10px] bg-quinary p-1">
              {(['DYNAMIC', 'MANUAL'] as const).map((mode) => (
                <button
                  key={mode}
                  onClick={() => s.setSetting('equalizerMode', mode)}
                  className="rounded-[7px] px-3 py-1 type-callout-emphasized text-secondary data-[active=true]:bg-surface data-[active=true]:text-primary"
                  data-active={s.equalizerMode === mode}
                >
                  {mode === 'DYNAMIC' ? 'Dynamic TonePad' : 'Manual 7-Band'}
                </button>
              ))}
            </div>
            <button
              onClick={() => s.patchSettings({ equalizerBands: [0, 0, 0, 0, 0, 0, 0], equalizerPreset: 'FLAT', equalizerToneX: 0, equalizerToneY: 0, equalizerBalance: 0 })}
              className="type-callout-emphasized text-key"
            >
              Reset Flat
            </button>
          </div>
        </section>

        {s.equalizerMode === 'DYNAMIC' ? (
          <section className={`${settingsUi.group} mt-3 p-4`}>
            <div className="mb-3 flex items-center justify-between">
              <span className="type-callout text-secondary">Drag the puck to shape Warm / Bright & Mid Contour</span>
              <button
                onClick={() => s.setSetting('equalizerFocused', !s.equalizerFocused)}
                className="rounded-pill bg-quinary px-3 py-1 type-callout-emphasized text-primary"
              >
                {s.equalizerFocused ? 'Focused Q' : 'Broad Q'}
              </button>
            </div>
            <div
              ref={padRef}
              onPointerDown={(e) => {
                setDraggingPad(true);
                updatePadFromPointer(e.clientX, e.clientY);
              }}
              onPointerMove={(e) => {
                if (draggingPad) updatePadFromPointer(e.clientX, e.clientY);
              }}
              onPointerUp={() => setDraggingPad(false)}
              onPointerLeave={() => setDraggingPad(false)}
              className="relative mx-auto h-56 max-w-[420px] touch-none select-none rounded-[16px] border border-separator bg-gradient-to-br from-orange-500/10 via-transparent to-rose-500/15"
            >
              <span className="absolute top-2 left-1/2 -translate-x-1/2 type-footnote text-tertiary">Vocal Forward (+6dB)</span>
              <span className="absolute bottom-2 left-1/2 -translate-x-1/2 type-footnote text-tertiary">V-Contour (-6dB)</span>
              <span className="absolute top-1/2 left-2.5 -translate-y-1/2 type-footnote text-tertiary">Warm</span>
              <span className="absolute top-1/2 right-2.5 -translate-y-1/2 type-footnote text-tertiary">Bright</span>
              <div className="absolute inset-x-0 top-1/2 h-px bg-separator" />
              <div className="absolute inset-y-0 left-1/2 w-px bg-separator" />
              <div
                className="absolute size-7 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-key-bg shadow-lg"
                style={{ left: `${puckLeftPct}%`, top: `${puckTopPct}%` }}
              />
            </div>
          </section>
        ) : (
          <>
            <section className={`${settingsUi.group} mt-3 p-4`}>
              <div className="mb-4 grid grid-cols-7 gap-2">
                {MANUAL_BANDS_HZ.map((hz, idx) => {
                  const val = s.equalizerBands[idx] ?? 0;
                  return (
                    <div key={hz} className="flex flex-col items-center gap-2">
                      <span className="type-footnote tabular-nums text-key">{val > 0 ? `+${val.toFixed(1)}` : val.toFixed(1)}</span>
                      <input
                        type="range"
                        min={-MANUAL_RANGE_DB}
                        max={MANUAL_RANGE_DB}
                        step={0.5}
                        value={val}
                        onChange={(e) => updateBand(idx, Number(e.currentTarget.value))}
                        aria-label={`${formatHz(hz)} band`}
                        className="h-32 w-2 cursor-pointer accent-[#fa2d48] [writing-mode:vertical-lr] [direction:rtl]"
                      />
                      <span className="type-footnote text-secondary">{formatHz(hz)}</span>
                    </div>
                  );
                })}
              </div>

              <div className="flex flex-wrap gap-1.5 border-t border-separator pt-3">
                {EQUALIZER_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    onClick={() => selectPreset(preset.id)}
                    className="rounded-pill border border-separator px-3 py-1 type-callout text-secondary data-[active=true]:border-key data-[active=true]:bg-key/15 data-[active=true]:text-key"
                    data-active={s.equalizerPreset === preset.id}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </section>
          </>
        )}

        <h2 className={settingsUi.sectionHeader}>DSP Enhancements & Playback</h2>
        <section className={settingsUi.group}>
          <div className={settingsUi.controlRow}>
            <div>
              <div className="type-body text-primary">Spatial Audio Crossfeed</div>
              <div className="type-callout text-secondary">Natural acoustic soundstage matrix for headphones</div>
            </div>
            <input type="checkbox" className="h-5 w-5 accent-[#fa2d48]" checked={s.spatialAudio} onChange={(e) => s.setSetting('spatialAudio', e.currentTarget.checked)} />
          </div>
          <div className={settingsUi.controlRow}>
            <div>
              <div className="type-body text-primary">Loudness Normalization (-14 LUFS)</div>
              <div className="type-callout text-secondary">Balances volume differences across tracks</div>
            </div>
            <input type="checkbox" className="h-5 w-5 accent-[#fa2d48]" checked={s.loudnessNormalization} onChange={(e) => s.setSetting('loudnessNormalization', e.currentTarget.checked)} />
          </div>
          <div className={settingsUi.controlRow}>
            <div>
              <div className="type-body text-primary">Peak Limiter</div>
              <div className="type-callout text-secondary">Prevents digital clipping when boosting bass or treble</div>
            </div>
            <input type="checkbox" className="h-5 w-5 accent-[#fa2d48]" checked={s.peakLimiterEnabled} onChange={(e) => s.setSetting('peakLimiterEnabled', e.currentTarget.checked)} />
          </div>
          <div className={settingsUi.controlRow}>
            <div>
              <div className="type-body text-primary">Skip Silence</div>
              <div className="type-callout text-secondary">Accelerates cleanly over quiet intros and breaks (&lt;-50 dB)</div>
            </div>
            <input type="checkbox" className="h-5 w-5 accent-[#fa2d48]" checked={s.skipSilence} onChange={(e) => s.setSetting('skipSilence', e.currentTarget.checked)} />
          </div>
          <label className={settingsUi.controlRow}>
            <span>Playback Speed</span>
            <select
              className={settingsUi.select}
              value={s.playbackSpeed}
              onChange={(e) => s.setSetting('playbackSpeed', Number(e.currentTarget.value))}
            >
              {SPEEDS.map((sp) => (
                <option key={sp} value={sp}>{sp.toFixed(2).replace(/\.00$/, '.0')}×</option>
              ))}
            </select>
          </label>
          <div className={settingsUi.controlRow}>
            <span className="shrink-0">L / R Balance ({Math.round(s.equalizerBalance * 100)}%)</span>
            <input
              type="range"
              min={-1}
              max={1}
              step={0.05}
              value={s.equalizerBalance}
              onChange={(e) => s.setSetting('equalizerBalance', Number(e.currentTarget.value))}
              className="w-44 accent-[#fa2d48]"
            />
          </div>
        </section>

        <h2 className={settingsUi.sectionHeader}>Smart Automix Transitions</h2>
        <section className={settingsUi.group}>
          <div className={settingsUi.controlRow}>
            <div className="flex items-center gap-2">
              <Waves size={17} className="text-key" />
              <div>
                <div className="type-body text-primary">Smart Automix Crossfade</div>
                <div className="type-callout text-secondary">Beat/filter/echo handoffs matching album pacing & tempo</div>
              </div>
            </div>
            <input type="checkbox" className="h-5 w-5 accent-[#fa2d48]" checked={s.smartFadeEnabled} onChange={(e) => s.setSetting('smartFadeEnabled', e.currentTarget.checked)} />
          </div>
          <label className={settingsUi.controlRow}>
            <span>Automix Precision Mode</span>
            <select
              className={settingsUi.select}
              value={s.automixPerformanceMode}
              onChange={(e) => s.setSetting('automixPerformanceMode', e.currentTarget.value as AutomixMode)}
            >
              <option value="FAST">Fast (8 beats)</option>
              <option value="BALANCED">Balanced (12 beats)</option>
              <option value="ACCURATE">Accurate (16 beats)</option>
            </select>
          </label>
          <div className={settingsUi.controlRow}>
            <span className="type-callout text-secondary">Next planned transition</span>
            <span className="type-callout text-primary">{nerd.automixStatus}</span>
          </div>
        </section>
      </div>
    </div>
  );
}
