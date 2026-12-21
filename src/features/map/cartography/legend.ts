import { resolveDeckThematic } from '@/features/map/renderers/deckThematic'
import type { MapLayerDefinition } from '@/services/geo'
import { buildCategorized } from '@/features/map/renderers/categorizedRenderer'
import { buildGraduated } from '@/features/map/renderers/graduatedRenderer'

export function buildLegendEntries(layer: MapLayerDefinition): Array<{ label: string; color: string }> {
  const applyLegendSpec = (entries: Array<{ label: string; color: string }>) => {
    const legend = layer.style.legend
    if (!legend) return entries
    let next = entries.map((entry) => ({
      ...entry,
      label: legend.labels?.[entry.label] ?? entry.label,
    }))
    if (legend.order?.length) {
      const rank = new Map(legend.order.map((label, index) => [label, index]))
      next = [...next].sort((a, b) => {
        const ar = rank.get(a.label) ?? rank.get(entries.find((entry) => legend.labels?.[entry.label] === a.label)?.label ?? '') ?? Number.MAX_SAFE_INTEGER
        const br = rank.get(b.label) ?? rank.get(entries.find((entry) => legend.labels?.[entry.label] === b.label)?.label ?? '') ?? Number.MAX_SAFE_INTEGER
        return ar - br
      })
    }
    return next
  }

  const deck = resolveDeckThematic(layer)
  if (layer.style.renderType === 'categorized' || deck?.mode === 'categorized') {
    const colors = (deck?.mode === 'categorized' ? deck.resolved
      : buildCategorized(layer).resolved)
      ?? layer.style.categorized?.colors ?? {}
    const entries = Object.entries(colors).map(([label, color]) => ({ label, color }))
    if (entries.length > 0) {
      if (layer.style.categorized) {
        entries.push({ label: 'Other', color: layer.style.categorized.otherColor ?? '#9ca3af' })
      }
      return applyLegendSpec(entries)
    }
  }

  if (layer.style.renderType === 'graduated' || deck?.mode === 'graduated') {
    const classification = deck?.mode === 'graduated' ? deck : buildGraduated(layer)
    const { breaks, palette } = classification
    if (breaks.length > 0 && palette.length > 0) {
      return applyLegendSpec(palette.slice(0, breaks.length + 1).map((color, index) => ({
        color,
        label: graduatedLabel(index, breaks),
      })))
    }
    if (typeof classification.colorExpr === 'string') {
      return applyLegendSpec([{ label: layer.name, color: classification.colorExpr }])
    }
  }

  const color = typeof deck?.colorExpr === 'string' ? deck.colorExpr : layer.style.color
  return applyLegendSpec([{ label: layer.name, color: color || layer.style.strokeColor || '#64748b' }])
}

function graduatedLabel(index: number, breaks: number[]): string {
  const format = (value: number) => Number.isInteger(value) ? String(value) : value.toFixed(2)
  if (index === 0) return `< ${format(breaks[0])}`
  if (index >= breaks.length) return `>= ${format(breaks[breaks.length - 1])}`
  return `${format(breaks[index - 1])} - ${format(breaks[index])}`
}
