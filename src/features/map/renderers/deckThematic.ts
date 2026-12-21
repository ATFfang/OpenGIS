import type { MapLayerDefinition } from '@/services/geo'
import { thematicMode } from '@/services/geo/styleNormalization'
import { buildCategorized } from './categorizedRenderer'
import { buildGraduated } from './graduatedRenderer'

type Theme =
  | ({ mode: 'categorized' } & ReturnType<typeof buildCategorized>)
  | ({ mode: 'graduated' } & ReturnType<typeof buildGraduated>)

const cache = new WeakMap<MapLayerDefinition['data'], {
  config: NonNullable<MapLayerDefinition['style']['categorized' | 'graduated']>
  color: string
  theme: Theme
}>()

/** Keep legend and scatter colors on the same resolved palette and breakpoints. */
export function resolveDeckThematic(layer: MapLayerDefinition): Theme | undefined {
  if (layer.style.renderType !== 'deck-scatter') return undefined
  const { style, data } = layer
  const mode = thematicMode(style)
  if (!mode) return undefined
  const config = style[mode]
  if (!config) return undefined
  const cached = cache.get(data)
  if (cached?.config === config && cached.color === style.color) return cached.theme
  const theme: Theme = mode === 'graduated'
    ? { mode, ...buildGraduated(layer) }
    : { mode, ...buildCategorized(layer) }
  cache.set(data, { config, color: style.color, theme })
  return theme
}
