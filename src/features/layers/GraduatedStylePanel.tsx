import { CloseButton } from '@/components/CloseButton'
import { LayerStyleSlider } from './LayerStyleSlider'
/**
 * GraduatedStylePanel — Classification rendering UI panel.
 *
 * Provides ArcGIS Pro / QGIS-style graduated & categorized rendering controls:
 * - Render mode selection (graduated / categorized)
 * - Attribute field picker
 * - Classification method (quantile / equal-interval / jenks)
 * - Number of classes (2–10)
 * - Color ramp presets + individual color editing
 * - Live preview legend
 *
 * This component is intentionally decoupled from LayerPanel to avoid bloating
 * the main layer list code. It is rendered as a modal/popover when the user
 * clicks the "Classification" button on a layer.
 */
import { useState, useMemo, useCallback, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { GlassLayer } from '@/components/liquid-glass/glass-layer'
import {
  ChevronDown,
  Palette,
  BarChart3,
  Tag,
  Check,
  ArrowUp,
  ArrowDown,
  ChevronsUp,
  ChevronsDown,
} from 'lucide-react'
import { useT } from '@/i18n'
import type { TranslationKeys } from '@/i18n'
import type {
  MapLayerDefinition,
  LayerStyle,
  FieldDescriptor,
  GeoJSONFeatureCollection,
  ClassificationMethod,
  NumericVisualVariable,
  SortVisualVariable,
} from '@/services/geo'
import { useMapStore } from '@/stores/mapStore'

/** Soft liquid glass for the classification dialog (same tuning as the chat composer). */
const CLASSIFICATION_OPTICS = { inner: 0.2, bevel: 0.35, reflection: 0.45, caustic: 0.3, rim: 0.25, fresnel: 0.7, shadowSoftness: 1.2 }
/** Glass buttons inside the classification dialog (a touch more lift than the dialog itself). */
const DIALOG_BUTTON_OPTICS = { inner: 0.25, bevel: 0.5, reflection: 0.55, caustic: 0.4 }

// ─── Color Ramp Presets ─────────────────────────────────────────

export interface ColorRamp {
  id: string
  name: string
  colors: (n: number) => string[]
}

/** Interpolate between two hex colors */
function lerpColor(a: string, b: string, t: number): string {
  const parse = (hex: string) => {
    const h = hex.replace('#', '')
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
  }
  const [r1, g1, b1] = parse(a)
  const [r2, g2, b2] = parse(b)
  const r = Math.round(r1 + (r2 - r1) * t)
  const g = Math.round(g1 + (g2 - g1) * t)
  const bl = Math.round(b1 + (b2 - b1) * t)
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${bl.toString(16).padStart(2, '0')}`
}

/** Generate n colors by interpolating through a list of stops */
function interpolateRamp(stops: string[], n: number): string[] {
  if (n <= 1) return [stops[0]]
  if (n === stops.length) return [...stops]
  const out: string[] = []
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1)
    const pos = t * (stops.length - 1)
    const lo = Math.floor(pos)
    const hi = Math.min(lo + 1, stops.length - 1)
    const frac = pos - lo
    out.push(lerpColor(stops[lo], stops[hi], frac))
  }
  return out
}

export const COLOR_RAMPS: ColorRamp[] = [
  {
    id: 'viridis',
    name: 'Viridis',
    colors: (n) => interpolateRamp(['#440154', '#3b528b', '#21918c', '#5ec962', '#fde725'], n),
  },
  {
    id: 'plasma',
    name: 'Plasma',
    colors: (n) => interpolateRamp(['#0d0887', '#7e03a8', '#cc4778', '#f89540', '#f0f921'], n),
  },
  {
    id: 'inferno',
    name: 'Inferno',
    colors: (n) => interpolateRamp(['#000004', '#420a68', '#932667', '#dd513a', '#fcffa4'], n),
  },
  {
    id: 'magma',
    name: 'Magma',
    colors: (n) => interpolateRamp(['#000004', '#3b0f70', '#8c2981', '#de4968', '#fcfdbf'], n),
  },
  {
    id: 'reds',
    name: 'Reds',
    colors: (n) => interpolateRamp(['#fff5f0', '#fb6a4a', '#a50f15'], n),
  },
  {
    id: 'blues',
    name: 'Blues',
    colors: (n) => interpolateRamp(['#f7fbff', '#6baed6', '#08306b'], n),
  },
  {
    id: 'greens',
    name: 'Greens',
    colors: (n) => interpolateRamp(['#f7fcf5', '#74c476', '#00441b'], n),
  },
  {
    id: 'oranges',
    name: 'Oranges',
    colors: (n) => interpolateRamp(['#fff5eb', '#fd8d3c', '#7f2704'], n),
  },
  {
    id: 'rdylgn',
    name: 'Red-Yellow-Green',
    colors: (n) => interpolateRamp(['#d73027', '#fee08b', '#1a9850'], n),
  },
  {
    id: 'rdylbu',
    name: 'Red-Yellow-Blue',
    colors: (n) => interpolateRamp(['#d73027', '#fee090', '#4575b4'], n),
  },
  {
    id: 'spectral',
    name: 'Spectral',
    colors: (n) => interpolateRamp(['#9e0142', '#f46d43', '#fee08b', '#abdda4', '#5e4fa2'], n),
  },
  {
    id: 'tableau10',
    name: 'Tableau 10',
    colors: (n) => {
      const base = ['#4e79a7', '#f28e2b', '#e15759', '#76b7b2', '#59a14f', '#edc949', '#af7aa1', '#ff9da7', '#9c755f', '#bab0ab']
      const out: string[] = []
      for (let i = 0; i < n; i++) out.push(base[i % base.length])
      return out
    },
  },
]

// ─── Helpers ────────────────────────────────────────────────────

function getNumericFields(layer: MapLayerDefinition): FieldDescriptor[] {
  if (layer.data.kind !== 'vector') return []
  return layer.data.fields.filter((f) => f.type === 'number')
}

function getAllFields(layer: MapLayerDefinition): FieldDescriptor[] {
  if (layer.data.kind !== 'vector') return []
  return layer.data.fields
}

function sampleNumericValues(layer: MapLayerDefinition, field: string): number[] {
  if (layer.data.kind !== 'vector') return []
  const fc = layer.data.geojson as GeoJSONFeatureCollection
  const out: number[] = []
  for (const f of fc.features) {
    const v = (f.properties ?? {})[field]
    const n = typeof v === 'number' ? v : Number(v)
    if (Number.isFinite(n)) out.push(n)
  }
  return out.sort((a, b) => a - b)
}

function sampleUniqueValues(layer: MapLayerDefinition, field: string): string[] {
  if (layer.data.kind !== 'vector') return []
  const fc = layer.data.geojson as GeoJSONFeatureCollection
  const counts = new Map<string, number>()
  for (const f of fc.features) {
    const raw = (f.properties ?? {})[field]
    if (raw === null || raw === undefined) continue
    const key = String(raw)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([k]) => k)
}

function quantileBreaks(sorted: number[], classes: number): number[] {
  const breaks: number[] = []
  for (let i = 1; i < classes; i++) {
    const idx = Math.floor((i / classes) * sorted.length)
    breaks.push(sorted[Math.min(idx, sorted.length - 1)])
  }
  return stabilizeBreaks(sorted, breaks, classes)
}

function equalIntervalBreaks(sorted: number[], classes: number): number[] {
  const min = sorted[0]
  const max = sorted[sorted.length - 1]
  const step = (max - min) / classes
  const breaks: number[] = []
  for (let i = 1; i < classes; i++) {
    breaks.push(min + step * i)
  }
  return stabilizeBreaks(sorted, breaks, classes)
}

function dedupe(arr: number[]): number[] {
  const out: number[] = []
  for (const v of arr) {
    if (out.length === 0 || v > out[out.length - 1]) out.push(v)
  }
  return out
}

function stabilizeBreaks(sorted: number[], breaks: number[], classes: number): number[] {
  const target = Math.max(0, classes - 1)
  const deduped = dedupe(breaks)
  if (deduped.length === target) return deduped
  const unique = dedupe(sorted)
  if (unique.length <= 1) return []
  const effectiveClasses = Math.min(classes, unique.length)
  const fallback: number[] = []
  for (let i = 1; i < effectiveClasses; i++) {
    const pos = (i / effectiveClasses) * (unique.length - 1)
    const lo = Math.floor(pos)
    const hi = Math.min(lo + 1, unique.length - 1)
    fallback.push((unique[lo] + unique[hi]) / 2)
  }
  return dedupe(fallback)
}

// ─── Component Props ────────────────────────────────────────────

interface GraduatedStylePanelProps {
  layer: MapLayerDefinition
  onClose: () => void
}

type RenderMode = 'graduated' | 'categorized'
type LayerTranslations = TranslationKeys['layers']

interface VisualVariableDraft {
  enabled: boolean
  field: string
  method: ClassificationMethod
  classes: number
  min: number
  max: number
}

interface SortVariableDraft {
  enabled: boolean
  field: string
  order: 'ascending' | 'descending'
}

function draftFromVariable(
  variable: NumericVisualVariable | undefined,
  fallbackField: string,
  fallbackRange: [number, number],
): VisualVariableDraft {
  return {
    enabled: Boolean(variable?.field),
    field: variable?.field || fallbackField,
    method: variable?.method || 'quantile',
    classes: variable?.classes || variable?.values?.length || 5,
    min: variable?.range?.[0] ?? variable?.values?.[0] ?? fallbackRange[0],
    max: variable?.range?.[1] ?? variable?.values?.[variable.values.length - 1] ?? fallbackRange[1],
  }
}

function variableFromDraft(draft: VisualVariableDraft): NumericVisualVariable | undefined {
  if (!draft.enabled || !draft.field) return undefined
  return {
    field: draft.field,
    method: draft.method,
    classes: draft.classes,
    range: [draft.min, draft.max],
  }
}

function sortDraftFromVariable(
  variable: SortVisualVariable | undefined,
  fallbackField: string,
): SortVariableDraft {
  return {
    enabled: Boolean(variable?.field),
    field: variable?.field || fallbackField,
    order: variable?.order || 'descending',
  }
}

function sortVariableFromDraft(draft: SortVariableDraft): SortVisualVariable | undefined {
  if (!draft.enabled || !draft.field) return undefined
  return {
    field: draft.field,
    order: draft.order,
  }
}

// ─── Main Component ─────────────────────────────────────────────

export function GraduatedStylePanel({ layer, onClose }: GraduatedStylePanelProps) {
  const t = useT()
  const updateLayerStyle = useMapStore((s) => s.updateLayerStyle)
  const layers = useMapStore((s) => s.layers)
  const reorderLayers = useMapStore((s) => s.reorderLayers)

  // Determine initial mode from current style
  const initialMode: RenderMode =
    layer.style.renderType === 'categorized' ? 'categorized' : 'graduated'

  const [mode, setMode] = useState<RenderMode>(initialMode)
  const [selectedRampId, setSelectedRampId] = useState('viridis')
  const [showRampPicker, setShowRampPicker] = useState(false)

  // ── Graduated state ──
  const numericFields = useMemo(() => getNumericFields(layer), [layer])
  const [gradField, setGradField] = useState<string>(
    layer.style.graduated?.field || numericFields[0]?.name || ''
  )
  const [gradMethod, setGradMethod] = useState<ClassificationMethod>(
    layer.style.graduated?.method || 'quantile'
  )
  const [gradClasses, setGradClasses] = useState<number>(
    layer.style.graduated?.classes || 5
  )
  const [gradPalette, setGradPalette] = useState<string[]>(
    () => layer.style.graduated?.palette || COLOR_RAMPS[0].colors(gradClasses)
  )

  // ── Categorized state ──
  const allFields = useMemo(() => getAllFields(layer), [layer])
  const [catField, setCatField] = useState<string>(
    layer.style.categorized?.field || allFields[0]?.name || ''
  )
  const [catMaxCategories, setCatMaxCategories] = useState<number>(
    layer.style.categorized?.maxCategories || 10
  )
  const [catColors, setCatColors] = useState<Record<string, string>>(
    () => layer.style.categorized?.colors || {}
  )

  // ── Common style state (shared by both modes) ──
  const isPointGeom = layer.data.kind === 'vector' && (layer.data.geometryType === 'Point' || layer.data.geometryType === 'MultiPoint')
  const isFillGeom = layer.data.kind === 'vector' && (layer.data.geometryType === 'Polygon' || layer.data.geometryType === 'MultiPolygon')
  const [strokeWidth, setStrokeWidth] = useState(layer.style.strokeWidth)
  const [radius, setRadius] = useState(layer.style.radius ?? 5)
  const [strokeColor, setStrokeColor] = useState(layer.style.strokeColor)
  const [fillOpacity, setFillOpacity] = useState(layer.style.fillOpacity ?? layer.style.opacity)
  const [sizeVariable, setSizeVariable] = useState<VisualVariableDraft>(() =>
    draftFromVariable(layer.style.sizeVariable, numericFields[0]?.name || '', isPointGeom ? [3, 14] : [1, 8])
  )
  const [opacityVariable, setOpacityVariable] = useState<VisualVariableDraft>(() =>
    draftFromVariable(layer.style.opacityVariable, numericFields[0]?.name || '', [0.25, layer.style.opacity])
  )
  const [sortVariable, setSortVariable] = useState<SortVariableDraft>(() =>
    sortDraftFromVariable(layer.style.sortVariable, numericFields[0]?.name || '')
  )

  useEffect(() => {
    setSizeVariable(draftFromVariable(layer.style.sizeVariable, numericFields[0]?.name || '', isPointGeom ? [3, 14] : [1, 8]))
    setOpacityVariable(draftFromVariable(layer.style.opacityVariable, numericFields[0]?.name || '', [0.25, layer.style.opacity]))
    setSortVariable(sortDraftFromVariable(layer.style.sortVariable, numericFields[0]?.name || ''))
  }, [
    layer.style.sizeVariable,
    layer.style.opacityVariable,
    layer.style.sortVariable,
    layer.style.opacity,
    numericFields,
    isPointGeom,
  ])

  const currentLayerIndex = layers.findIndex((item) => item.id === layer.id)
  const canMoveDown = currentLayerIndex > 0
  const canMoveUp = currentLayerIndex >= 0 && currentLayerIndex < layers.length - 1
  const moveLayerTo = useCallback((toIndex: number) => {
    if (currentLayerIndex < 0 || toIndex === currentLayerIndex) return
    reorderLayers(currentLayerIndex, Math.max(0, Math.min(layers.length - 1, toIndex)))
  }, [currentLayerIndex, layers.length, reorderLayers])

  // ── Computed breaks for graduated ──
  const gradBreaks = useMemo(() => {
    if (!gradField) return []
    const values = sampleNumericValues(layer, gradField)
    if (values.length === 0) return []
    if (gradMethod === 'equal-interval') return equalIntervalBreaks(values, gradClasses)
    return quantileBreaks(values, gradClasses) // quantile / jenks fallback
  }, [layer, gradField, gradMethod, gradClasses])

  // ── Computed unique values for categorized ──
  const catUniqueValues = useMemo(() => {
    if (!catField) return []
    return sampleUniqueValues(layer, catField).slice(0, catMaxCategories)
  }, [layer, catField, catMaxCategories])

  // ── Sync palette when ramp or class count changes ──
  useEffect(() => {
    const ramp = COLOR_RAMPS.find((r) => r.id === selectedRampId) || COLOR_RAMPS[0]
    if (mode === 'graduated') {
      setGradPalette(ramp.colors(gradClasses))
    }
    if (mode === 'categorized') {
      const colors = ramp.colors(catUniqueValues.length || catMaxCategories)
      const newCatColors: Record<string, string> = {}
      catUniqueValues.forEach((v, i) => {
        newCatColors[v] = colors[i % colors.length]
      })
      setCatColors(newCatColors)
    }
  }, [selectedRampId, gradClasses, mode, catUniqueValues, catMaxCategories])

  // ── Apply ──
  const handleApply = useCallback(() => {
    const commonUpdates: Partial<LayerStyle> = {
      strokeWidth,
      strokeColor,
      ...(isPointGeom ? { radius } : {}),
      ...(isFillGeom ? { fillOpacity } : {}),
      sizeVariable: variableFromDraft(sizeVariable),
      opacityVariable: variableFromDraft(opacityVariable),
      sortVariable: sortVariableFromDraft(sortVariable),
    }
    if (mode === 'graduated') {
      const updates: Partial<LayerStyle> = {
        ...commonUpdates,
        renderType: 'graduated',
        graduated: {
          field: gradField,
          method: gradMethod,
          classes: gradClasses,
          breaks: gradBreaks,
          palette: gradPalette,
        },
      }
      updateLayerStyle(layer.id, updates)
    } else {
      const updates: Partial<LayerStyle> = {
        ...commonUpdates,
        renderType: 'categorized',
        categorized: {
          field: catField,
          maxCategories: catMaxCategories,
          colors: catColors,
        },
      }
      updateLayerStyle(layer.id, updates)
    }
    onClose()
  }, [
    mode, gradField, gradMethod, gradClasses, gradBreaks, gradPalette,
    catField, catMaxCategories, catColors, layer.id, updateLayerStyle, onClose,
    strokeWidth, strokeColor, radius, fillOpacity, isPointGeom, isFillGeom,
    sizeVariable, opacityVariable,
    sortVariable,
  ])

  // ── Reset to single-color ──
  const handleReset = useCallback(() => {
    // Determine the default renderType based on geometry
    let defaultType: LayerStyle['renderType'] = 'fill'
    if (layer.data.kind === 'vector') {
      const gt = layer.data.geometryType
      if (gt === 'Point' || gt === 'MultiPoint') defaultType = 'circle'
      else if (gt === 'LineString' || gt === 'MultiLineString') defaultType = 'line'
    }
    updateLayerStyle(layer.id, {
      renderType: defaultType,
      graduated: undefined,
      categorized: undefined,
      sizeVariable: undefined,
      opacityVariable: undefined,
      sortVariable: undefined,
    })
    onClose()
  }, [layer, updateLayerStyle, onClose])

  const selectedRamp = COLOR_RAMPS.find((r) => r.id === selectedRampId) || COLOR_RAMPS[0]

  const dialogRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    dialogRef.current?.focus()
    return () => { previous?.focus?.() }
  }, [])

  // Cmd/Ctrl+Enter applies the classification and closes the dialog.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault()
        handleApply()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [handleApply])

  // Close on Escape while the dialog is mounted.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  return createPortal(
    <div
      className="fixed inset-0 z-[10000] flex items-start justify-center overflow-y-auto bg-black/45 px-4 pb-6 pt-[6vh] backdrop-blur-md"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={t.layers.classificationRenderer}
        tabIndex={-1}
        data-glass-host=""
        className="relative flex max-h-[calc(100vh-12vh)] w-[min(560px,calc(100vw-2rem))] flex-col overflow-hidden rounded-2xl border border-border bg-bg-secondary shadow-2xl outline-none animate-fade-in"
      >
        <GlassLayer material="tinted" swell={false} pull={false} optics={CLASSIFICATION_OPTICS} />

        {/* Header */}
        <div className="relative flex items-start justify-between gap-3 px-5 pt-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <Palette className="w-4 h-4 text-accent-primary" />
              <h2 className="text-sm font-semibold text-text-primary">
                {t.layers.classificationRenderer}
              </h2>
            </div>
            <div className="mt-1 truncate text-2xs text-text-muted" title={layer.name}>
              {layer.name}
            </div>
          </div>
          <CloseButton
            onClick={onClose}
            aria-label={t.common.close}
          />
        </div>

        {/* Mode tabs — segmented control */}
        <div className="relative px-5 pb-2 pt-3">
          <div className="flex gap-1 rounded-xl border border-border/50 bg-bg-primary/40 p-1">
            <button
              onClick={() => setMode('graduated')}
              aria-pressed={mode === 'graduated'}
              className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-all ${
                mode === 'graduated'
                  ? 'bg-accent-primary/15 text-accent-primary shadow-sm ring-1 ring-inset ring-accent-primary/30'
                  : 'text-text-muted hover:bg-bg-hover/60 hover:text-text-secondary'
              }`}
            >
              <BarChart3 className="w-3.5 h-3.5" />
              {t.layers.graduated}
            </button>
            <button
              onClick={() => setMode('categorized')}
              aria-pressed={mode === 'categorized'}
              className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-all ${
                mode === 'categorized'
                  ? 'bg-accent-primary/15 text-accent-primary shadow-sm ring-1 ring-inset ring-accent-primary/30'
                  : 'text-text-muted hover:bg-bg-hover/60 hover:text-text-secondary'
              }`}
            >
              <Tag className="w-3.5 h-3.5" />
              {t.layers.categorized}
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="og-scroll relative flex-1 space-y-4 overflow-y-auto px-5 py-3">
        <div className="flex-1 overflow-y-auto px-4 py-3 space-y-4" style={{ scrollbarWidth: 'thin' }}>
          {mode === 'graduated' ? (
            <GraduatedControls
              numericFields={numericFields}
              field={gradField}
              onFieldChange={setGradField}
              method={gradMethod}
              onMethodChange={setGradMethod}
              classes={gradClasses}
              onClassesChange={setGradClasses}
              palette={gradPalette}
              onPaletteChange={setGradPalette}
              breaks={gradBreaks}
              selectedRamp={selectedRamp}
              showRampPicker={showRampPicker}
              onToggleRampPicker={() => setShowRampPicker(!showRampPicker)}
              onSelectRamp={(id) => { setSelectedRampId(id); setShowRampPicker(false) }}
              t={t.layers}
            />
          ) : (
            <CategorizedControls
              allFields={allFields}
              field={catField}
              onFieldChange={setCatField}
              maxCategories={catMaxCategories}
              onMaxCategoriesChange={setCatMaxCategories}
              uniqueValues={catUniqueValues}
              colors={catColors}
              onColorsChange={setCatColors}
              selectedRamp={selectedRamp}
              showRampPicker={showRampPicker}
              onToggleRampPicker={() => setShowRampPicker(!showRampPicker)}
              onSelectRamp={(id) => { setSelectedRampId(id); setShowRampPicker(false) }}
              t={t.layers}
            />
          )}

          {/* Common style controls — shared by both modes */}
          <div className="border-t-[0.5px] border-border/20 pt-3 mt-1 space-y-2.5">
            <div className="text-2xs text-text-muted font-semibold uppercase tracking-wider mb-2">
              {t.layers.commonStyle}
            </div>

            {/* Stroke color */}
            {(isFillGeom || isPointGeom) && (
              <ControlRow label={t.layers.strokeColor}>
                <div className="flex items-center gap-2 flex-1">
                  <label
                    className="w-5 h-5 rounded border-[0.5px] border-border/35 shrink-0 cursor-pointer relative overflow-hidden"
                    style={{ backgroundColor: strokeColor }}
                  >
                    <input
                      type="color"
                      value={strokeColor}
                      onChange={(e) => setStrokeColor(e.target.value)}
                      className="absolute inset-0 opacity-0 cursor-pointer"
                    />
                  </label>
                  <span className="text-2xs text-text-secondary font-mono">{strokeColor}</span>
                </div>
              </ControlRow>
            )}

            {/* Stroke width */}
            <ControlRow label={t.layers.strokeWidth}>
              <div className="flex items-center gap-2 flex-1">
                <RangeSlider
                  min={0}
                  max={isPointGeom ? 5 : 10}
                  step={0.5}
                  value={strokeWidth}
                  onChange={setStrokeWidth}
                />
                <span className="text-xs text-text-primary font-mono w-8 text-right tabular-nums">
                  {strokeWidth.toFixed(1)}
                </span>
              </div>
            </ControlRow>

            {/* Point radius */}
            {isPointGeom && (
              <ControlRow label={t.layers.pointRadius}>
                <div className="flex items-center gap-2 flex-1">
                  <RangeSlider
                    min={1}
                    max={30}
                    step={0.5}
                    value={radius}
                    onChange={setRadius}
                  />
                  <span className="text-xs text-text-primary font-mono w-8 text-right tabular-nums">
                    {radius.toFixed(1)}
                  </span>
                </div>
              </ControlRow>
            )}

            {/* Fill opacity */}
            {isFillGeom && (
              <ControlRow label={t.layers.fillOpacity}>
                <div className="flex items-center gap-2 flex-1">
                  <RangeSlider
                    min={0}
                    max={1}
                    step={0.05}
                    value={fillOpacity}
                    onChange={setFillOpacity}
                  />
                  <span className="text-xs text-text-primary font-mono w-8 text-right tabular-nums">
                    {Math.round(fillOpacity * 100)}%
                  </span>
                </div>
              </ControlRow>
            )}
          </div>

          <VisualVariableControls
            numericFields={numericFields}
            geometryLabel={isPointGeom ? t.layers.pointSize : isFillGeom ? t.layers.borderWidth : t.layers.lineWidth}
            sizeVariable={sizeVariable}
            onSizeVariableChange={setSizeVariable}
            opacityVariable={opacityVariable}
            onOpacityVariableChange={setOpacityVariable}
            sortVariable={sortVariable}
            onSortVariableChange={setSortVariable}
            t={t.layers}
          />

          <div className="border-t-[0.5px] border-border/20 pt-3 mt-1 space-y-2.5">
            <div className="text-2xs text-text-muted font-semibold uppercase tracking-wider mb-2">
              {t.layers.layerOrder}
            </div>
            <div className="grid grid-cols-4 gap-1.5">
              <OrderButton label={t.layers.bottom} disabled={!canMoveDown} onClick={() => moveLayerTo(0)}>
                <ChevronsDown className="w-3.5 h-3.5" />
              </OrderButton>
              <OrderButton label={t.layers.down} disabled={!canMoveDown} onClick={() => moveLayerTo(currentLayerIndex - 1)}>
                <ArrowDown className="w-3.5 h-3.5" />
              </OrderButton>
              <OrderButton label={t.layers.up} disabled={!canMoveUp} onClick={() => moveLayerTo(currentLayerIndex + 1)}>
                <ArrowUp className="w-3.5 h-3.5" />
              </OrderButton>
              <OrderButton label={t.layers.top} disabled={!canMoveUp} onClick={() => moveLayerTo(layers.length - 1)}>
                <ChevronsUp className="w-3.5 h-3.5" />
              </OrderButton>
            </div>
            <div className="text-2xs text-text-muted">
              {t.layers.currentPosition
                .replace('{current}', currentLayerIndex >= 0 ? String(currentLayerIndex + 1) : '-')
                .replace('{total}', String(layers.length))}
            </div>
          </div>
        </div>
        </div>

        {/* Footer */}
        <div className="relative flex shrink-0 items-center justify-between gap-2 border-t border-border/30 px-5 py-3">
          <DialogGlassButton
            tone="danger"
            onClick={handleReset}
            className="h-8 px-3 text-xs"
          >
            {t.layers.resetToSingleColor}
          </DialogGlassButton>
          <div className="flex items-center gap-2">
            <DialogGlassButton
              onClick={onClose}
              className="h-8 px-4 text-xs"
            >
              {t.common.cancel}
            </DialogGlassButton>
            <DialogGlassButton
              tone="primary"
              onClick={handleApply}
              className="h-8 px-4 text-xs font-semibold"
            >
              <Check className="w-3.5 h-3.5" />
              {t.common.confirm}
            </DialogGlassButton>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}


// ─── Graduated Controls ─────────────────────────────────────────

interface GraduatedControlsProps {
  t: LayerTranslations
  numericFields: FieldDescriptor[]
  field: string
  onFieldChange: (f: string) => void
  method: ClassificationMethod
  onMethodChange: (m: ClassificationMethod) => void
  classes: number
  onClassesChange: (n: number) => void
  palette: string[]
  onPaletteChange: (p: string[]) => void
  breaks: number[]
  selectedRamp: ColorRamp
  showRampPicker: boolean
  onToggleRampPicker: () => void
  onSelectRamp: (id: string) => void
}

function GraduatedControls({
  t,
  numericFields,
  field,
  onFieldChange,
  method,
  onMethodChange,
  classes,
  onClassesChange,
  palette,
  onPaletteChange,
  breaks,
  selectedRamp,
  showRampPicker,
  onToggleRampPicker,
  onSelectRamp,
}: GraduatedControlsProps) {
  return (
    <>
      {/* Field selector */}
      <ControlRow label={t.valueField}>
        <select
          value={field}
          onChange={(e) => onFieldChange(e.target.value)}
          className="flex-1 bg-bg-secondary text-xs text-text-primary px-2 py-1.5 rounded-lg border-[0.5px] border-border/35 focus:border-accent-primary/60 outline-none"
        >
          {numericFields.length === 0 && (
            <option value="">{t.noNumericFields}</option>
          )}
          {numericFields.map((f) => (
            <option key={f.name} value={f.name}>
              {f.name}
            </option>
          ))}
        </select>
      </ControlRow>

      {/* Method */}
      <ControlRow label={t.method}>
        <select
          value={method}
          onChange={(e) => onMethodChange(e.target.value as ClassificationMethod)}
          className="flex-1 bg-bg-secondary text-xs text-text-primary px-2 py-1.5 rounded-lg border-[0.5px] border-border/35 focus:border-accent-primary/60 outline-none"
        >
          <option value="quantile">{t.quantile}</option>
          <option value="equal-interval">{t.equalInterval}</option>
          <option value="jenks">{t.naturalBreaks}</option>
        </select>
      </ControlRow>

      {/* Classes */}
      <ControlRow label={t.classes}>
        <div className="flex items-center gap-2 flex-1">
          <RangeSlider
            min={2}
            max={10}
            step={1}
            value={classes}
            onChange={onClassesChange}
          />
          <span className="text-xs text-text-primary font-mono w-6 text-center tabular-nums">
            {classes}
          </span>
        </div>
      </ControlRow>

      {/* Color ramp */}
      <ControlRow label={t.colorRamp}>
        <div className="flex-1 relative">
          <button
            onClick={onToggleRampPicker}
            className="w-full flex items-center gap-2 px-2 py-1.5 bg-bg-secondary border-[0.5px] border-border/35 rounded-lg hover:border-accent-primary/60 transition-colors"
          >
            <RampPreview colors={selectedRamp.colors(classes)} className="flex-1 h-4 rounded" />
            <ChevronDown className="w-3 h-3 text-text-muted shrink-0" />
          </button>
          {showRampPicker && (
            <div className="absolute left-0 right-0 top-full mt-1 bg-bg-primary border-[0.5px] border-border/35 rounded-lg shadow-xl z-50 max-h-48 overflow-y-auto" style={{ scrollbarWidth: 'thin' }}>
              {COLOR_RAMPS.map((ramp) => (
                <button
                  key={ramp.id}
                  onClick={() => onSelectRamp(ramp.id)}
                  className={`w-full flex items-center gap-2 px-2 py-1.5 hover:bg-bg-hover transition-colors ${
                    ramp.id === selectedRamp.id ? 'bg-accent-primary/10' : ''
                  }`}
                >
                  <RampPreview colors={ramp.colors(classes)} className="flex-1 h-3.5 rounded-sm" />
                  <span className="text-2xs text-text-muted w-20 text-right shrink-0 truncate">{ramp.name}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </ControlRow>

      {/* Legend preview */}
      {field && breaks.length > 0 && (
        <div className="mt-2">
          <div className="text-2xs text-text-muted font-semibold uppercase tracking-wider mb-2">
            {t.classification}
          </div>
          <div className="space-y-0.5">
            {Array.from({ length: breaks.length + 1 }, (_, i) => {
              const color = palette[i] || palette[palette.length - 1] || '#9ca3af'
              const lo = i === 0 ? '−∞' : breaks[i - 1].toFixed(2)
              const hi = i < breaks.length ? breaks[i].toFixed(2) : '+∞'
              return (
                <div key={i} className="flex items-center gap-2">
                  <label className="relative w-5 h-4 rounded-sm border-[0.5px] border-border/35 shrink-0 cursor-pointer overflow-hidden" style={{ backgroundColor: color }}>
                    <input
                      type="color"
                      value={color}
                      onChange={(e) => {
                        const newPalette = [...palette]
                        newPalette[i] = e.target.value
                        onPaletteChange(newPalette)
                      }}
                      className="absolute inset-0 opacity-0 cursor-pointer"
                    />
                  </label>
                  <span className="text-2xs text-text-secondary font-mono tabular-nums">
                    {lo} – {hi}
                  </span>
                </div>
              )
            })}
          </div>
        </div>
      )}
    </>
  )
}

// ─── Categorized Controls ───────────────────────────────────────

interface CategorizedControlsProps {
  t: LayerTranslations
  allFields: FieldDescriptor[]
  field: string
  onFieldChange: (f: string) => void
  maxCategories: number
  onMaxCategoriesChange: (n: number) => void
  uniqueValues: string[]
  colors: Record<string, string>
  onColorsChange: (c: Record<string, string>) => void
  selectedRamp: ColorRamp
  showRampPicker: boolean
  onToggleRampPicker: () => void
  onSelectRamp: (id: string) => void
}

function CategorizedControls({
  t,
  allFields,
  field,
  onFieldChange,
  maxCategories,
  onMaxCategoriesChange,
  uniqueValues,
  colors,
  onColorsChange,
  selectedRamp,
  showRampPicker,
  onToggleRampPicker,
  onSelectRamp,
}: CategorizedControlsProps) {
  return (
    <>
      {/* Field selector */}
      <ControlRow label={t.categoryField}>
        <select
          value={field}
          onChange={(e) => onFieldChange(e.target.value)}
          className="flex-1 bg-bg-secondary text-xs text-text-primary px-2 py-1.5 rounded-lg border-[0.5px] border-border/35 focus:border-accent-primary/60 outline-none"
        >
          {allFields.length === 0 && (
            <option value="">{t.noFields}</option>
          )}
          {allFields.map((f) => (
            <option key={f.name} value={f.name}>
              {f.name} ({f.type})
            </option>
          ))}
        </select>
      </ControlRow>

      {/* Max categories */}
      <ControlRow label={t.maxCategories}>
        <div className="flex items-center gap-2 flex-1">
          <RangeSlider
            min={2}
            max={20}
            step={1}
            value={maxCategories}
            onChange={onMaxCategoriesChange}
          />
          <span className="text-xs text-text-primary font-mono w-6 text-center tabular-nums">
            {maxCategories}
          </span>
        </div>
      </ControlRow>

      {/* Color ramp */}
      <ControlRow label={t.colorRamp}>
        <div className="flex-1 relative">
          <button
            onClick={onToggleRampPicker}
            className="w-full flex items-center gap-2 px-2 py-1.5 bg-bg-secondary border-[0.5px] border-border/35 rounded-lg hover:border-accent-primary/60 transition-colors"
          >
            <RampPreview colors={selectedRamp.colors(Math.min(uniqueValues.length || maxCategories, 12))} className="flex-1 h-4 rounded" />
            <ChevronDown className="w-3 h-3 text-text-muted shrink-0" />
          </button>
          {showRampPicker && (
            <div className="absolute left-0 right-0 top-full mt-1 bg-bg-primary border-[0.5px] border-border/35 rounded-lg shadow-xl z-50 max-h-48 overflow-y-auto" style={{ scrollbarWidth: 'thin' }}>
              {COLOR_RAMPS.map((ramp) => (
                <button
                  key={ramp.id}
                  onClick={() => onSelectRamp(ramp.id)}
                  className={`w-full flex items-center gap-2 px-2 py-1.5 hover:bg-bg-hover transition-colors ${
                    ramp.id === selectedRamp.id ? 'bg-accent-primary/10' : ''
                  }`}
                >
                  <RampPreview colors={ramp.colors(Math.min(uniqueValues.length || maxCategories, 12))} className="flex-1 h-3.5 rounded-sm" />
                  <span className="text-2xs text-text-muted w-20 text-right shrink-0 truncate">{ramp.name}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </ControlRow>

      {/* Category legend */}
      {field && uniqueValues.length > 0 && (
        <div className="mt-2">
          <div className="text-2xs text-text-muted font-semibold uppercase tracking-wider mb-2">
            {t.categorized} ({uniqueValues.length})
          </div>
          <div className="og-scroll space-y-0.5 max-h-48 overflow-y-auto">
            {uniqueValues.map((val) => (
              <div key={val} className="flex items-center gap-2">
                <label
                  className="relative w-5 h-4 rounded-sm border-[0.5px] border-border/35 shrink-0 cursor-pointer overflow-hidden"
                  style={{ backgroundColor: colors[val] || '#9ca3af' }}
                >
                  <input
                    type="color"
                    value={colors[val] || '#9ca3af'}
                    onChange={(e) => {
                      onColorsChange({ ...colors, [val]: e.target.value })
                    }}
                    className="absolute inset-0 opacity-0 cursor-pointer"
                  />
                </label>
                <span className="text-2xs text-text-secondary truncate" title={val}>
                  {val}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  )
}

// ─── Visual Variables ───────────────────────────────────────────

interface VisualVariableControlsProps {
  t: LayerTranslations
  numericFields: FieldDescriptor[]
  geometryLabel: string
  sizeVariable: VisualVariableDraft
  onSizeVariableChange: (next: VisualVariableDraft) => void
  opacityVariable: VisualVariableDraft
  onOpacityVariableChange: (next: VisualVariableDraft) => void
  sortVariable: SortVariableDraft
  onSortVariableChange: (next: SortVariableDraft) => void
}

function VisualVariableControls({
  t,
  numericFields,
  geometryLabel,
  sizeVariable,
  onSizeVariableChange,
  opacityVariable,
  onOpacityVariableChange,
  sortVariable,
  onSortVariableChange,
}: VisualVariableControlsProps) {
  return (
    <div className="border-t-[0.5px] border-border/20 pt-3 mt-1 space-y-3">
      <div className="text-2xs text-text-muted font-semibold uppercase tracking-wider">
        {t.visualVariables}
      </div>
      <VariableEditor
        title={geometryLabel}
        fields={numericFields}
        draft={sizeVariable}
        onChange={onSizeVariableChange}
        min={0.5}
        max={32}
        step={0.5}
        suffix="px"
        t={t}
      />
      <VariableEditor
        title={t.opacity}
        fields={numericFields}
        draft={opacityVariable}
        onChange={onOpacityVariableChange}
        min={0}
        max={1}
        step={0.05}
        suffix="%"
        format={(value) => String(Math.round(value * 100))}
        t={t}
      />
      <SortVariableEditor
        fields={numericFields}
        draft={sortVariable}
        onChange={onSortVariableChange}
      />
    </div>
  )
}

function SortVariableEditor({
  fields,
  draft,
  onChange,
}: {
  fields: FieldDescriptor[]
  draft: SortVariableDraft
  onChange: (next: SortVariableDraft) => void
}) {
  const patch = (updates: Partial<SortVariableDraft>) => onChange({ ...draft, ...updates })
  return (
    <div className="rounded-lg bg-bg-secondary/70 border-[0.5px] border-border/25 px-2.5 py-2 space-y-2">
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={draft.enabled}
          onChange={(e) => patch({ enabled: e.target.checked })}
          className="w-3.5 h-3.5 accent-accent-primary"
        />
        <span className="text-xs font-medium text-text-secondary">绘制顺序</span>
      </label>
      {draft.enabled && (
        <div className="space-y-2">
          <ControlRow label="字段">
            <select
              value={draft.field}
              onChange={(e) => patch({ field: e.target.value })}
              className="flex-1 bg-bg-primary text-xs text-text-primary px-2 py-1.5 rounded-lg border-[0.5px] border-border/35 focus:border-accent-primary/60 outline-none"
            >
              {fields.length === 0 && <option value="">无数值字段</option>}
              {fields.map((field) => (
                <option key={field.name} value={field.name}>
                  {field.name}
                </option>
              ))}
            </select>
          </ControlRow>
          <ControlRow label="方式">
            <select
              value={draft.order}
              onChange={(e) => patch({ order: e.target.value as SortVariableDraft['order'] })}
              className="flex-1 bg-bg-primary text-xs text-text-primary px-2 py-1.5 rounded-lg border-[0.5px] border-border/35 focus:border-accent-primary/60 outline-none"
            >
              <option value="descending">高值在上</option>
              <option value="ascending">低值在上</option>
            </select>
          </ControlRow>
        </div>
      )}
    </div>
  )
}

interface VariableEditorProps {
  t: LayerTranslations
  title: string
  fields: FieldDescriptor[]
  draft: VisualVariableDraft
  onChange: (next: VisualVariableDraft) => void
  min: number
  max: number
  step: number
  suffix: string
  format?: (value: number) => string
}

function VariableEditor({
  t,
  title,
  fields,
  draft,
  onChange,
  min,
  max,
  step,
  suffix,
  format = (value) => value.toFixed(step < 1 ? 2 : 1),
}: VariableEditorProps) {
  const patch = (updates: Partial<VisualVariableDraft>) => onChange({ ...draft, ...updates })
  return (
    <div className="rounded-lg bg-bg-secondary/70 border-[0.5px] border-border/25 px-2.5 py-2 space-y-2">
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={draft.enabled}
          onChange={(e) => patch({ enabled: e.target.checked })}
          className="w-3.5 h-3.5 accent-accent-primary"
        />
        <span className="text-xs font-medium text-text-secondary">{title}</span>
      </label>
      {draft.enabled && (
        <div className="space-y-2">
          <ControlRow label={t.field}>
            <select
              value={draft.field}
              onChange={(e) => patch({ field: e.target.value })}
              className="flex-1 bg-bg-primary text-xs text-text-primary px-2 py-1.5 rounded-lg border-[0.5px] border-border/35 focus:border-accent-primary/60 outline-none"
            >
              {fields.length === 0 && <option value="">{t.noNumericFields}</option>}
              {fields.map((field) => (
                <option key={field.name} value={field.name}>
                  {field.name}
                </option>
              ))}
            </select>
          </ControlRow>
          <ControlRow label={t.method}>
            <select
              value={draft.method}
              onChange={(e) => patch({ method: e.target.value as ClassificationMethod })}
              className="flex-1 bg-bg-primary text-xs text-text-primary px-2 py-1.5 rounded-lg border-[0.5px] border-border/35 focus:border-accent-primary/60 outline-none"
            >
              <option value="quantile">{t.quantile}</option>
              <option value="equal-interval">{t.equalInterval}</option>
              <option value="jenks">{t.naturalBreaks}</option>
            </select>
          </ControlRow>
          <ControlRow label={t.classes}>
            <div className="flex items-center gap-2 flex-1">
              <RangeSlider min={2} max={12} step={1} value={draft.classes} onChange={(v) => patch({ classes: v })} />
              <span className="text-xs text-text-primary font-mono w-6 text-center tabular-nums">
                {draft.classes}
              </span>
            </div>
          </ControlRow>
          <div className="grid grid-cols-2 gap-2">
            <NumberControl
              label={t.min}
              value={draft.min}
              onChange={(value) => patch({ min: Math.min(value, draft.max) })}
              min={min}
              max={max}
              step={step}
              suffix={suffix}
              format={format}
            />
            <NumberControl
              label={t.max}
              value={draft.max}
              onChange={(value) => patch({ max: Math.max(value, draft.min) })}
              min={min}
              max={max}
              step={step}
              suffix={suffix}
              format={format}
            />
          </div>
        </div>
      )}
    </div>
  )
}

function NumberControl({
  label,
  value,
  onChange,
  min,
  max,
  step,
  suffix,
  format,
}: {
  label: string
  value: number
  onChange: (value: number) => void
  min: number
  max: number
  step: number
  suffix: string
  format: (value: number) => string
}) {
  return (
    <label className="flex items-center gap-1.5 text-2xs text-text-muted">
      <span className="w-7">{label}</span>
      <RangeSlider
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={onChange}
      />
      <span className="w-10 text-right text-text-secondary font-mono tabular-nums">
        {format(value)}{suffix}
      </span>
    </label>
  )
}

function RangeSlider({
  min,
  max,
  step,
  value,
  onChange,
}: {
  min: number
  max: number
  step: number
  value: number
  onChange: (value: number) => void
}) {
  return (
    <LayerStyleSlider
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={(e) => onChange(parseFloat(e.target.value))}
      className="flex-1"
    />
  )
}

type DialogGlassButtonTone = 'primary' | 'neutral' | 'danger'

function DialogGlassButton({
  tone = 'neutral',
  className = '',
  children,
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { tone?: DialogGlassButtonTone }) {
  const tones: Record<DialogGlassButtonTone, string> = {
    primary: 'bg-accent-primary text-white',
    neutral: 'bg-bg-tertiary text-text-secondary',
    danger: 'bg-bg-tertiary text-accent-danger',
  }
  return (
    <button
      type="button"
      data-glass-host=""
      {...rest}
      className={`relative inline-flex shrink-0 items-center justify-center gap-1.5 rounded-full outline-none transition-opacity disabled:cursor-not-allowed disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-accent-primary/40 ${tones[tone]} ${className}`}
    >
      <GlassLayer material="tinted" pull={false} optics={DIALOG_BUTTON_OPTICS} />
      <span className="relative z-[1] inline-flex items-center gap-1.5">{children}</span>
    </button>
  )
}

function OrderButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string
  disabled: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <DialogGlassButton
      onClick={onClick}
      disabled={disabled}
      title={label}
      className="h-8 w-full gap-1 px-2 text-2xs"
    >
      {children}
      <span className="text-2xs">{label}</span>
    </DialogGlassButton>
  )
}

// ─── Shared UI Components ───────────────────────────────────────

function ControlRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-3">
      <span className="text-xs text-text-muted w-24 shrink-0">{label}</span>
      {children}
    </div>
  )
}

function RampPreview({ colors, className }: { colors: string[]; className?: string }) {
  return (
    <div className={`flex overflow-hidden ${className || ''}`}>
      {colors.map((c, i) => (
        <div
          key={i}
          className="flex-1 h-full"
          style={{ backgroundColor: c }}
        />
      ))}
    </div>
  )
}
