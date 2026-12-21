import type { LayerStyle, ParsedVectorData } from '@/services/geo/types';
import { supportsDeckScatter } from '../engine/DeckLayerManager';

// Initial routing heuristic, pending Electron performance benchmarks.
const AUTO_DECK_MIN_POINTS = 100_000;

export async function selectPointRenderer(
  preference: 'auto' | 'maplibre' | 'deck-scatter' | undefined,
  data: ParsedVectorData,
  baseline: LayerStyle,
): Promise<{ style: LayerStyle; reason?: string }> {
  preference ??= 'auto';
  if (preference === 'maplibre') return { style: baseline };
  if (data.geometryType !== 'Point' || (preference === 'auto' && data.featureCount < AUTO_DECK_MIN_POINTS)) {
    return { style: baseline, reason: data.geometryType === 'Point' ? 'small_point_layer' : 'non_point_geometry' };
  }
  if (!supportsDeckScatter(data)) return { style: baseline, reason: 'unsupported_point_data' };
  try {
    const { mapEngine } = await import('../engine/MapEngine');
    await mapEngine.prepareDeck();
  } catch {
    return { style: baseline, reason: 'deck_unavailable' };
  }
  return {
    style: { ...baseline, renderType: 'deck-scatter', deckPreviousStyle: baseline },
    reason: preference === 'auto' ? 'large_point_layer' : 'requested_deck',
  };
}
