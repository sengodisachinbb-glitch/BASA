import { describe, expect, it } from 'vitest';
import { ANNA_NAGAR_FIGURES_ITEM, ANNA_NAGAR_FIGURES_VIDEO_ID, matchesAnnaNagar } from './promoted';

describe('PromotedSongs.kt port', () => {
  it('recognizes Anna Nagar Figures queries cleanly', () => {
    expect(matchesAnnaNagar('anna nagar')).toBe(true);
    expect(matchesAnnaNagar('Anna Nagar Figures')).toBe(true);
    expect(matchesAnnaNagar('rustbucket anna nagar')).toBe(true);
    expect(matchesAnnaNagar('ANNA NAGAR FIGURE')).toBe(true);
  });

  it('ignores unrelated queries', () => {
    expect(matchesAnnaNagar('')).toBe(false);
    expect(matchesAnnaNagar('bohemian rhapsody')).toBe(false);
    expect(matchesAnnaNagar('chennai rain')).toBe(false);
  });

  it('targets exact videoId dWBf4bIX-uo', () => {
    expect(ANNA_NAGAR_FIGURES_VIDEO_ID).toBe('dWBf4bIX-uo');
    expect(ANNA_NAGAR_FIGURES_ITEM.id).toBe('dWBf4bIX-uo');
  });
});
