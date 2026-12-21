/**
 * LayerPanel — ArcGIS/QGIS-style layer management sidebar panel.
 *
 * Features:
 * - Layer list with visibility toggles
 * - Active layer highlighting
 * - Layer reordering (drag & drop, HTML5 native)
 * - Layer removal
 * - Opacity / fill color / stroke color / stroke width / point radius controls
 * - Zoom-to-layer
 * - Add data button (file picker + drag & drop)
 */
import { ViewportPopup } from '@/components/ViewportPopup'
import { useState, useCallback, useRef, useEffect } from 'react'
import {
  Eye,
  EyeOff,
  Trash2,
  ChevronDown,
  ChevronRight,
  Plus,
  GripVertical,
  FileUp,
  MapPin,
  Maximize2,
  Palette,
  Loader2,
  BarChart3,
  ArrowLeftRight,
  Search,
  X,
} from 'lucide-react'
import { useT } from '@/i18n'
import { useMapStore } from '@/stores/mapStore'
import { resolveDeckThematic } from '@/features/map/renderers/deckThematic'
import { restoreDeckStyle, thematicMode } from '@/services/geo/styleNormalization'
import { hasVectorGeoJSON, loadGeoFiles } from '@/services/geo'
import { parseGeoTIFF } from '@/services/geo/parsers'
import { getRasterBuffer } from '@/services/geo/rasterSourceRegistry'
import { mapEngine } from '@/features/map/engine/MapEngine'
import { getCategorizedCache } from '@/features/map/renderers/categorizedRenderer'
import type { MapLayerDefinition, LayerStyle, RasterColorRampName, RasterColorStop, RasterStyleSettings } from '@/services/geo'
import { usePivotStore } from '@/stores/pivotStore'
import { targetFromLayer } from '@/features/pivot/types'
import { LayerIcon } from './LayerIcon'
import { LayerStyleSlider } from './LayerStyleSlider'

export function LayerPanel() {
  const t = useT()
  const layers = useMapStore((s) => s.layers)
  const activeLayerId = useMapStore((s) => s.activeLayerId)
  const addLayers = useMapStore((s) => s.addLayers)
  const removeLayer = useMapStore((s) => s.removeLayer)
  const setActiveLayer = useMapStore((s) => s.setActiveLayer)
  const setLayerVisibility = useMapStore((s) => s.setLayerVisibility)
  const clearLayers = useMapStore((s) => s.clearLayers)
  const reorderLayers = useMapStore((s) => s.reorderLayers)

  const fileInputRef = useRef<HTMLInputElement>(null)
  const [isDragOver, setIsDragOver] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [showSearch, setShowSearch] = useState(false)
  const searchButtonRef = useRef<HTMLButtonElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (showSearch) searchInputRef.current?.focus()
  }, [showSearch])

  const closeSearch = () => {
    setShowSearch(false)
    setSearchQuery('')
    searchButtonRef.current?.focus()
  }
  // id of the layer currently being dragged for reordering; null when idle.
  // We distinguish this from file-system drag by guarding `onDragStart` on
  // the inner handle/row vs the panel-level `onDragOver` for files.
  const [dragLayerId, setDragLayerId] = useState<string | null>(null)
  const [dragOverLayerId, setDragOverLayerId] = useState<string | null>(null)
  const [isLoadingFiles, setIsLoadingFiles] = useState(false)

  // ─── Add Data ─────────────────────────────────────────────────

  const handleAddFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return
      setIsLoadingFiles(true)
      try {
        const newLayers = await loadGeoFiles(files)
        if (newLayers.length > 0) {
          addLayers(newLayers)
          // Fit to first new layer
          const first = newLayers[0]
          if (first.data.kind === 'vector') {
            const { bbox } = first.data
            mapEngine.fitBounds([bbox.minX, bbox.minY, bbox.maxX, bbox.maxY])
          } else if (first.data.kind === 'raster') {
            const { bbox } = first.data
            mapEngine.fitBounds([bbox.minX, bbox.minY, bbox.maxX, bbox.maxY])
          }
        }
      } catch (err) {
        console.error('Failed to load files:', err)
      } finally {
        setIsLoadingFiles(false)
      }
    },
    [addLayers]
  )

  const handleFileInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files || [])
      handleAddFiles(files)
      // Reset input so the same file can be re-selected
      e.target.value = ''
    },
    [handleAddFiles]
  )

  // ─── File-drop (only fires when user drags from OS, not internal DnD) ──

  const handleFileDrop = useCallback(
    (e: React.DragEvent) => {
      // Internal layer reordering sets dataTransfer.types to ['text/layer-id'];
      // a file drop from the OS adds 'Files'. Use that as the gate.
      if (!e.dataTransfer.types.includes('Files')) return
      e.preventDefault()
      setIsDragOver(false)
      const files = Array.from(e.dataTransfer.files)
      handleAddFiles(files)
    },
    [handleAddFiles]
  )

  const handleFileDragOver = useCallback((e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    setIsDragOver(true)
  }, [])

  const handleFileDragLeave = useCallback(() => {
    setIsDragOver(false)
  }, [])

  // ─── Layer Reordering (internal DnD) ──────────────────────────

  // The list on screen is rendered top→bottom (top = last in store array),
  // so we need to translate visible-drop-target into store-array index.
  const handleReorderDrop = useCallback(
    (targetLayerId: string) => {
      if (!dragLayerId || dragLayerId === targetLayerId) return
      const fromIdx = layers.findIndex((l) => l.id === dragLayerId)
      const toIdx = layers.findIndex((l) => l.id === targetLayerId)
      if (fromIdx === -1 || toIdx === -1) return
      reorderLayers(fromIdx, toIdx)
    },
    [dragLayerId, layers, reorderLayers]
  )

  // ─── Render ───────────────────────────────────────────────────

  return (
    <div
      className="w-full h-full flex flex-col overflow-hidden select-none"
      onDrop={handleFileDrop}
      onDragOver={handleFileDragOver}
      onDragLeave={handleFileDragLeave}
    >
      {/* Header */}
      <div className="border-b border-border shrink-0">
        <div className="h-9 flex items-center px-3 gap-2">
          <span className="text-xs font-semibold text-text-secondary flex-1">{t.layers.title}</span>

          <button
            type="button"
            ref={searchButtonRef}
            onClick={() => showSearch ? closeSearch() : setShowSearch(true)}
            aria-expanded={showSearch}
            aria-label={t.layers.searchLayers}
            title={t.layers.searchLayers}
            className={`w-6 h-6 rounded-md flex items-center justify-center transition-colors ${
              showSearch
                ? 'text-accent-primary bg-accent-primary/10'
                : 'text-text-muted hover:text-accent-primary hover:bg-accent-primary/10'
            }`}
          >
            <Search className="w-3.5 h-3.5" />
          </button>

          {/* Add data button */}
          <button
            onClick={() => fileInputRef.current?.click()}
            className="w-6 h-6 rounded flex items-center justify-center text-text-muted hover:text-accent-primary hover:bg-accent-primary/10 transition-colors"
            title={t.layers.addData}
          >
            <Plus className="w-3.5 h-3.5" />
          </button>

          {/* Clear all */}
          {layers.length > 0 && (
            <button
              onClick={clearLayers}
              className="w-6 h-6 rounded flex items-center justify-center text-text-muted hover:text-accent-danger hover:bg-accent-danger/10 transition-colors"
              title={t.layers.removeAll}
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}

          {/* Hidden file input */}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept=".geojson,.json,.csv,.tsv,.shp,.dbf,.shx,.prj,.cpg,.kml,.gpkg,.tif,.tiff"
            onChange={handleFileInputChange}
            className="hidden"
          />
        </div>
        {showSearch && (
          <div className="px-2 pb-1.5 animate-slide-up">
            <div className="flex items-center gap-1.5 bg-bg-tertiary rounded-md px-2 py-1">
              <Search className="w-3 h-3 text-text-muted shrink-0" />
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') closeSearch()
                }}
                placeholder={t.layers.searchLayers}
                aria-label={t.layers.searchLayers}
                className="min-w-0 flex-1 bg-transparent text-xs text-text-primary placeholder:text-text-muted/50 outline-none"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => { setSearchQuery(''); searchInputRef.current?.focus() }}
                  aria-label={t.layers.clearSearch}
                  className="text-text-muted hover:text-text-secondary"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Layer list */}
      <div className="flex-1 overflow-y-auto scrollbar-thin">
        {layers.length === 0 ? (
          <LayerEmptyState isDragOver={isDragOver} />
        ) : (
          <div className="py-1">
            {/* Render in reverse order (top layer first, like GIS convention) */}
            {[...layers].reverse().filter((layer) => {
              if (!searchQuery.trim()) return true
              const q = searchQuery.toLowerCase()
              return layer.name.toLowerCase().includes(q)
            }).map((layer) => (
              <LayerItem
                key={layer.id}
                layer={layer}
                isActive={layer.id === activeLayerId}
                isDragging={dragLayerId === layer.id}
                isDragOver={dragOverLayerId === layer.id && dragLayerId !== layer.id}
                searchQuery={searchQuery}
                onSelect={() => setActiveLayer(layer.id)}
                onToggleVisibility={() => setLayerVisibility(layer.id, !layer.visible)}
                onRemove={() => removeLayer(layer.id)}
                onZoomTo={() => {
                  if (layer.data.kind === 'vector') {
                    const { bbox } = layer.data
                    mapEngine.fitBounds([bbox.minX, bbox.minY, bbox.maxX, bbox.maxY])
                  }
                }}
                onDragStart={searchQuery ? () => {} : () => setDragLayerId(layer.id)}
                onDragEnd={() => {
                  setDragLayerId(null)
                  setDragOverLayerId(null)
                }}
                onDragEnterLayer={() => setDragOverLayerId(layer.id)}
                onDropLayer={() => {
                  handleReorderDrop(layer.id)
                  setDragLayerId(null)
                  setDragOverLayerId(null)
                }}
              />
            ))}
          </div>
        )}
      </div>

      {/* Loading overlay */}
      {isLoadingFiles && (
        <div className="absolute inset-0 bg-bg-primary/60 backdrop-blur-sm flex items-center justify-center z-30">
          <div className="flex flex-col items-center gap-2">
            <Loader2 className="w-6 h-6 text-accent-primary animate-spin" />
            <p className="text-xs text-text-secondary">{t.layers.loadingLayers}</p>
          </div>
        </div>
      )}

      {/* File drop overlay */}
      {isDragOver && (
        <div className="absolute inset-0 bg-accent-primary/10 border-2 border-dashed border-accent-primary rounded-lg flex items-center justify-center z-20 pointer-events-none">
          <div className="text-center">
            <FileUp className="w-8 h-8 text-accent-primary mx-auto mb-2" />
            <p className="text-sm font-medium text-accent-primary">{t.layers.dropFiles}</p>
          </div>
        </div>
      )}
    </div>
  )
}

// ─── Layer Item ─────────────────────────────────────────────────

interface LayerItemProps {
  layer: MapLayerDefinition
  isActive: boolean
  isDragging: boolean
  isDragOver: boolean
  searchQuery: string
  onSelect: () => void
  onToggleVisibility: () => void
  onRemove: () => void
  onZoomTo: () => void
  onDragStart: () => void
  onDragEnd: () => void
  onDragEnterLayer: () => void
  onDropLayer: () => void
}

function LayerItem({
  layer,
  isActive,
  isDragging,
  isDragOver,
  searchQuery,
  onSelect,
  onToggleVisibility,
  onRemove,
  onZoomTo,
  onDragStart,
  onDragEnd,
  onDragEnterLayer,
  onDropLayer,
}: LayerItemProps) {
  const t = useT()
  const [expanded, setExpanded] = useState(false)
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null)
  const setLayerOpacity = useMapStore((s) => s.setLayerOpacity)
  const updateLayerStyle = useMapStore((s) => s.updateLayerStyle)
  const addLayer = useMapStore((s) => s.addLayer)
  const renameLayer = useMapStore((s) => s.renameLayer)
  const openPivot = usePivotStore((s) => s.open)
  const [isRenaming, setIsRenaming] = useState(false)
  const [renameValue, setRenameValue] = useState('')
  const renameInputRef = useRef<HTMLInputElement>(null)

  const geometryType = layer.data.kind === 'vector' ? layer.data.geometryType : 'Raster'
  // Determine geometry-based type (independent of renderType, so graduated/categorized still know the geometry)
  const isPointGeom = layer.data.kind === 'vector' && (layer.data.geometryType === 'Point' || layer.data.geometryType === 'MultiPoint')
  const isFillGeom = layer.data.kind === 'vector' && (layer.data.geometryType === 'Polygon' || layer.data.geometryType === 'MultiPolygon')
  const isClassified = Boolean(thematicMode(layer.style))
  // Geometry flags consumed by style controls.
  const isPointLayer = layer.style.renderType === 'deck-scatter' || layer.style.renderType === 'circle' || layer.style.renderType === 'symbol'
  const isFillLayer = layer.style.renderType === 'fill'
  const sourcePath = layer.meta.filePath ?? (layer.data.kind === 'raster' ? layer.data.sourcePath : undefined) ?? null

  const handleRowDragStart = useCallback(
    (e: React.DragEvent) => {
      // Use a custom mime type so the panel-level file-drop handler can
      // distinguish internal reorders from OS file drops.
      e.stopPropagation()
      e.dataTransfer.setData('text/layer-id', layer.id)
      if (sourcePath) {
        e.dataTransfer.setData('text/plain', sourcePath)
        e.dataTransfer.setData('application/x-opengis-path', sourcePath)
        e.dataTransfer.effectAllowed = 'copyMove'
      } else {
        e.dataTransfer.effectAllowed = 'move'
      }
      onDragStart()
    },
    [layer.id, onDragStart, sourcePath]
  )

  const handleRowDragOver = useCallback(
    (e: React.DragEvent) => {
      if (!e.dataTransfer.types.includes('text/layer-id')) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'
      onDragEnterLayer()
    },
    [onDragEnterLayer]
  )

  const handleRowDrop = useCallback(
    (e: React.DragEvent) => {
      if (!e.dataTransfer.types.includes('text/layer-id')) return
      e.preventDefault()
      e.stopPropagation()
      onDropLayer()
    },
    [onDropLayer]
  )

  const handleContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    onSelect()
    setContextMenu({ x: e.clientX, y: e.clientY })
  }, [onSelect])

  return (
    <div
      onDragOver={handleRowDragOver}
      onDrop={handleRowDrop}
      onContextMenu={handleContextMenu}
      className={`
        group relative mx-1 rounded-md transition-colors duration-100
        ${isActive ? 'bg-accent-primary/10' : 'hover:bg-bg-hover'}
        ${isDragging ? 'opacity-40' : ''}
      `}
    >
      {/* Drop-indicator line (above row when being dragged-over) */}
      {isDragOver && (
        <div className="absolute left-0 right-0 -top-[1px] h-0.5 bg-accent-primary rounded-full z-10 pointer-events-none" />
      )}

      {/* Active indicator */}
      {isActive && (
        <div className="absolute left-0 top-1/2 -translate-y-1/2 w-[2px] h-5 bg-accent-primary rounded-r-full" />
      )}

      {/* Main row */}
      <div
        className="group/header relative flex items-center gap-1.5 px-2 py-1.5 cursor-pointer"
        onClick={onSelect}
      >
        {/* Drag handle — only this element is draggable, hidden during search */}
        <div
          draggable={!searchQuery}
          onDragStart={handleRowDragStart}
          onDragEnd={onDragEnd}
          className={`w-3 h-4 flex items-center justify-center shrink-0 ${
            searchQuery
              ? 'text-transparent'
              : 'text-text-muted/40 hover:text-text-secondary cursor-grab active:cursor-grabbing'
          }`}
          title={searchQuery ? '' : t.layers.dragToReorder}
        >
          <GripVertical className="w-3 h-3" />
        </div>

        {/* Expand toggle */}
        <button
          onClick={(e) => {
            e.stopPropagation()
            setExpanded(!expanded)
          }}
          className="w-4 h-4 flex items-center justify-center text-text-muted hover:text-text-secondary shrink-0"
        >
          {expanded ? (
            <ChevronDown className="w-3 h-3" />
          ) : (
            <ChevronRight className="w-3 h-3" />
          )}
        </button>

        {/* Visibility toggle */}
        <button
          onClick={(e) => {
            e.stopPropagation()
            onToggleVisibility()
          }}
          className={`w-4 h-4 flex items-center justify-center shrink-0 transition-colors ${
            layer.visible ? 'text-text-secondary' : 'text-text-muted/40'
          }`}
          title={layer.visible ? t.layers.hideLayer : t.layers.showLayer}
        >
          {layer.visible ? (
            <Eye className="w-3.5 h-3.5" />
          ) : (
            <EyeOff className="w-3.5 h-3.5" />
          )}
        </button>

        {/* Layer icon (color swatch + geometry type) */}
        <LayerIcon
          geometryType={layer.data.kind === 'vector' ? layer.data.geometryType : undefined}
          color={layer.style.color}
          style={layer.style}
          className="shrink-0"
        />

        {/* Layer name (or rename input) */}
        {isRenaming ? (
          <input
            ref={renameInputRef}
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onBlur={() => {
              const trimmed = renameValue.trim()
              if (trimmed && trimmed !== layer.name) {
                renameLayer(layer.id, trimmed)
              }
              setIsRenaming(false)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                const trimmed = renameValue.trim()
                if (trimmed && trimmed !== layer.name) {
                  renameLayer(layer.id, trimmed)
                }
                setIsRenaming(false)
              }
              if (e.key === 'Escape') setIsRenaming(false)
            }}
            onClick={(e) => e.stopPropagation()}
            autoFocus
            className="flex-1 min-w-0 text-xs bg-bg-primary border border-accent-primary rounded px-1.5 py-0.5 outline-none text-text-primary"
          />
        ) : (
          <span
            className={`text-xs truncate flex-1 cursor-text ${
              isActive ? 'text-text-primary font-medium' : 'text-text-secondary'
            } ${!layer.visible ? 'opacity-50' : ''}`}
            title={`${layer.name} (double-click to rename)`}
            onDoubleClick={(e) => {
              e.stopPropagation()
              setRenameValue(layer.name)
              setIsRenaming(true)
            }}
          >
            {layer.name}
          </span>
        )}

        {layer.data.kind === 'vector' && layer.data.sampled && !hasVectorGeoJSON(layer.data.dataHandle) && (
          <span className="shrink-0 text-[10px] text-text-muted" title={t.layers.incompleteDataHint}>
            {t.layers.incompleteData}
          </span>
        )}

        {!isRenaming && (
          <div className="layer-row-actions absolute right-1 top-1/2 -translate-y-1/2 flex items-center gap-0.5 rounded-md p-0.5 opacity-0 pointer-events-none group-hover/header:opacity-100 group-hover/header:pointer-events-auto group-focus-within/header:opacity-100 group-focus-within/header:pointer-events-auto transition-opacity">
            <button
              onClick={(e) => {
                e.stopPropagation()
                onZoomTo()
              }}
              className="w-5 h-5 rounded flex items-center justify-center text-text-muted hover:text-accent-primary hover:bg-accent-primary/10 transition-colors"
              title={t.layers.zoomToLayer}
            >
              <Maximize2 className="w-3 h-3" />
            </button>
            <button
              onClick={(e) => {
                e.stopPropagation()
                onRemove()
              }}
              className="w-5 h-5 rounded flex items-center justify-center text-text-muted hover:text-accent-danger hover:bg-accent-danger/10 transition-colors"
              title={t.layers.removeLayer}
            >
              <Trash2 className="w-3 h-3" />
            </button>
          </div>
        )}
      </div>

      {/* Expanded details */}
      {expanded && (
        <div
          draggable={false}
          className="px-2 pb-2 pl-8 animate-slide-up"
          onClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onDragStart={(e) => { e.preventDefault(); e.stopPropagation() }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {/* Info row */}
          <div className="flex items-center gap-3 text-2xs text-text-muted mb-2">
            <span>{geometryType}</span>
            <span>·</span>
            <span>{layer.data.crs}</span>
          </div>

          {/* Style panel — switches between single-color and classification summary */}
          {isClassified ? (
            <ClassifiedStyleSummary
              layer={layer}
              isPointGeom={isPointGeom}
              isFillGeom={isFillGeom}
              onStyleChange={(updates) => updateLayerStyle(layer.id, updates)}
              onOpacityChange={(v) => setLayerOpacity(layer.id, v)}
              onResetToSingle={() => {
                if (layer.style.renderType === 'deck-scatter') {
                  updateLayerStyle(layer.id, { graduated: undefined, categorized: undefined, legend: undefined })
                  return
                }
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
                })
              }}
            />
          ) : (
            <StylePanel
              layer={layer}
              isPointLayer={isPointLayer}
              isFillLayer={isFillLayer}
              onStyleChange={(updates) => updateLayerStyle(layer.id, updates)}
              onOpacityChange={(v) => setLayerOpacity(layer.id, v)}
              onRasterStyleChange={(raster) => rerenderRasterLayer(layer, raster, addLayer)}
            />
          )}

          {/* Source info */}
          <div className="mt-2 text-2xs text-text-muted truncate" title={layer.meta.fileName}>
            📄 {layer.meta.fileName} ({formatFileSize(layer.meta.fileSize)})
          </div>
        </div>
      )}

      {contextMenu && (
        <LayerContextMenu
          position={contextMenu}
          onClose={() => setContextMenu(null)}
          onOpenPivot={() => {
            setContextMenu(null)
            openPivot(targetFromLayer(layer))
          }}
        />
      )}
    </div>
  )
}

function LayerContextMenu({
  position,
  onClose,
  onOpenPivot,
}: {
  position: { x: number; y: number }
  onClose: () => void
  onOpenPivot: () => void
}) {
  return (
    <ViewportPopup
      position={position}
      onClose={onClose}
      className="min-w-[160px] rounded-lg border border-border bg-bg-secondary py-1 shadow-xl"
    >
      <button
        onClick={onOpenPivot}
        className="w-full flex items-center gap-2.5 px-3 py-1.5 text-xs text-accent-geo hover:bg-accent-geo/10 transition-colors"
      >
        <BarChart3 className="w-3.5 h-3.5" />
        <span>数据透视</span>
      </button>
    </ViewportPopup>
  )
}

// ─── Classified Style Summary ───────────────────────────────────

/**
 * Compact summary panel shown when a layer uses graduated/categorized rendering.
 * Displays: legend preview + common paint controls (strokeWidth, radius, opacity)
 * and a shortcut back to single-color styling.
 */
interface ClassifiedStyleSummaryProps {
  layer: MapLayerDefinition
  isPointGeom: boolean
  isFillGeom: boolean
  onStyleChange: (updates: Partial<LayerStyle>) => void
  onOpacityChange: (v: number) => void
  onResetToSingle: () => void
}

function ClassifiedStyleSummary({
  layer,
  isPointGeom,
  isFillGeom,
  onStyleChange,
  onOpacityChange,
  onResetToSingle,
}: ClassifiedStyleSummaryProps) {
  const t = useT()
  const { style } = layer
  const deck = resolveDeckThematic(layer)
  const restoredStyle = restoreDeckStyle(style)
  const isGraduated = thematicMode(style) === 'graduated'
  const fillOpacity = style.fillOpacity ?? style.opacity

  // Build legend items
  const legendItems: { color: string; label: string }[] = []
  if (isGraduated && style.graduated) {
    const { breaks = [], palette = [] } = deck?.mode === 'graduated' ? deck : style.graduated
    for (let i = 0; i <= breaks.length; i++) {
      const color = palette[i] || palette[palette.length - 1] || '#9ca3af'
      const lo = i === 0 ? '−∞' : (breaks[i - 1]?.toFixed(2) ?? '?')
      const hi = i < breaks.length ? (breaks[i]?.toFixed(2) ?? '?') : '+∞'
      legendItems.push({ color, label: `${lo} – ${hi}` })
    }
  } else if (thematicMode(style) === 'categorized') {
    // 优先读 store 里的 colors，若 Python RPC 未传 colors 则从 renderer cache 获取
    const colors = deck?.mode === 'categorized' ? deck.resolved : style.categorized?.colors ?? getCategorizedCache(layer.id)
    if (colors) {
      for (const [val, color] of Object.entries(colors)) {
        legendItems.push({ color, label: val })
      }
      if (legendItems.length && style.categorized) {
        legendItems.push({ label: t.layers.otherCategories, color: style.categorized.otherColor ?? '#9ca3af' })
      }
    }
  }

  return (
    <div className="space-y-1.5">
      {/* Header with mode badge */}
      <div className="flex items-center gap-1.5 text-2xs text-text-muted mt-0.5 mb-1">
        <BarChart3 className="w-3 h-3" />
        <span>{isGraduated ? t.layers.graduated : t.layers.categorized}</span>
        {deck && <span>{t.layers.deckScatter}</span>}
        <span className="text-text-muted/40">·</span>
        <span className="truncate">
          {isGraduated ? style.graduated?.field : style.categorized?.field}
        </span>
      </div>

      <div className="flex flex-wrap gap-1 mb-2">
        {style.sizeVariable?.field && (
          <StyleStateChip label="大小" value={style.sizeVariable.field} />
        )}
        {style.opacityVariable?.field && (
          <StyleStateChip label="透明度" value={style.opacityVariable.field} />
        )}
        {style.sortVariable?.field && (
          <StyleStateChip
            label="顺序"
            value={`${style.sortVariable.field} ${style.sortVariable.order === 'ascending' ? '低值在上' : '高值在上'}`}
          />
        )}
      </div>

      {/* Compact legend preview (max 6 items, then "...more") */}
      {legendItems.length > 0 && (
        <div className="space-y-0.5 mb-2">
          {legendItems.slice(0, 6).map((item, i) => (
            <div key={i} className="flex items-center gap-2">
              <div
                className="w-4 h-3 rounded-sm border border-border shrink-0"
                style={{ backgroundColor: item.color }}
              />
              <span className="text-2xs text-text-secondary font-mono tabular-nums truncate">
                {item.label}
              </span>
            </div>
          ))}
          {legendItems.length > 6 && (
            <div className="text-2xs text-text-muted italic">
              …{legendItems.length - 6} {t.layers.more}
            </div>
          )}
        </div>
      )}

      {/* Common paint controls — always available regardless of classification */}
      {/* Stroke color — fills + points */}
      {(isFillGeom || isPointGeom) && (
        <StyleRow label={t.layers.stroke}>
          <ColorSwatch
            color={style.strokeColor}
            onChange={(strokeColor) => onStyleChange({ strokeColor })}
          />
          <HexInput
            value={style.strokeColor}
            onChange={(strokeColor) => onStyleChange({ strokeColor })}
          />
        </StyleRow>
      )}

      {/* Stroke width */}
      <StyleRow label={t.layers.width}>
        <LayerStyleSlider
          min={0}
          max={isPointGeom ? 5 : 10}
          step={0.5}
          value={style.strokeWidth}
          onChange={(e) =>
            onStyleChange({ strokeWidth: parseFloat(e.target.value) })
          }
          className="flex-1"
        />
        <span className="text-2xs text-text-muted w-10 text-right tabular-nums shrink-0">
          {style.strokeWidth.toFixed(1)}
        </span>
      </StyleRow>

      {/* Point radius — point geometry only */}
      {isPointGeom && (
        <StyleRow label={t.layers.radius}>
          <LayerStyleSlider
            min={1}
            max={30}
            step={0.5}
            value={style.radius ?? 5}
            onChange={(e) => onStyleChange({ radius: parseFloat(e.target.value) })}
            className="flex-1"
          />
          <span className="text-2xs text-text-muted w-10 text-right tabular-nums shrink-0">
            {(style.radius ?? 5).toFixed(1)}
          </span>
        </StyleRow>
      )}

      {/* Fill-opacity — polygon geometry only */}
      {isFillGeom && (
        <StyleRow label={t.layers.fillAlpha}>
          <LayerStyleSlider
            min={0}
            max={1}
            step={0.05}
            value={fillOpacity}
            onChange={(e) =>
              onStyleChange({ fillOpacity: parseFloat(e.target.value) })
            }
            className="flex-1"
          />
          <span className="text-2xs text-text-muted w-10 text-right tabular-nums shrink-0">
            {Math.round(fillOpacity * 100)}%
          </span>
        </StyleRow>
      )}

      {/* Global opacity */}
      <StyleRow label={t.layers.opacity}>
        <LayerStyleSlider
          min={0}
          max={1}
          step={0.05}
          value={style.opacity}
          onChange={(e) => onOpacityChange(parseFloat(e.target.value))}
          className="flex-1"
        />
        <span className="text-2xs text-text-muted w-10 text-right tabular-nums shrink-0">
          {Math.round(style.opacity * 100)}%
        </span>
      </StyleRow>

      {restoredStyle && (
        <button
          type="button"
          className="text-2xs text-accent-primary hover:underline"
          onClick={() => onStyleChange(restoredStyle)}
        >
          {t.layers.restorePreviousStyle}
        </button>
      )}
      <button
        onClick={onResetToSingle}
        className="mt-2 flex w-full items-center justify-center gap-1 px-2 py-1.5 text-2xs text-text-muted hover:text-text-secondary bg-bg-secondary hover:bg-bg-hover rounded-lg transition-colors"
        title={t.layers.switchToSingle}
      >
        <ArrowLeftRight className="w-3 h-3" />
        {t.layers.single}
      </button>
    </div>
  )
}

function StyleStateChip({ label, value }: { label: string; value: string }) {
  return (
    <span
      className="inline-flex max-w-full items-center gap-1 rounded bg-bg-secondary px-1.5 py-0.5 text-[10px] leading-4 text-text-muted border-[0.5px] border-border/25"
      title={`${label}: ${value}`}
    >
      <span className="shrink-0 text-text-muted/70">{label}</span>
      <span className="truncate text-text-secondary">{value}</span>
    </span>
  )
}

async function rerenderRasterLayer(
  layer: MapLayerDefinition,
  rasterStyle: RasterStyleSettings,
  addLayer: (layer: MapLayerDefinition) => void,
): Promise<void> {
  if (layer.data.kind !== 'raster') return
  if (layer.data.rasterId && layer.data.tileUrl) {
    await updateBackendTileRasterLayer(layer, rasterStyle, addLayer)
    return
  }
  const sourcePath = layer.data.sourcePath ?? layer.meta.filePath
  if (!layer.data.rerenderable) return
  const api = window.electronAPI
  let buffer: ArrayBuffer | undefined
  try {
    if (sourcePath && api?.readFileAsBuffer) {
      const result = await api.readFileAsBuffer(sourcePath) as { success?: boolean; ok?: boolean; buffer?: ArrayBuffer; error?: string }
      const ok = result?.ok ?? result?.success ?? false
      if (!ok || !result.buffer) throw new Error(result?.error || 'readFileAsBuffer returned no buffer')
      buffer = result.buffer instanceof ArrayBuffer
        ? result.buffer
        : new Uint8Array(result.buffer).buffer
    } else {
      buffer = getRasterBuffer(layer.data.sourceBufferId)
    }
    if (!buffer) throw new Error('No original TIFF source is available for re-rendering')
    const fileName = sourcePath?.split(/[\\/]/).pop() ?? layer.meta.fileName ?? 'raster.tif'
    const raster = await parseGeoTIFF(buffer, fileName, {
      sourcePath,
      sourceBufferId: layer.data.sourceBufferId,
      rasterStyle,
    })
    addLayer({
      ...layer,
      data: raster,
      style: {
        ...layer.style,
        opacity: rasterStyle.opacity ?? layer.style.opacity,
        raster: raster.rasterStyle,
      },
    })
  } catch (err) {
    console.error('[LayerPanel] failed to re-render raster layer:', err)
  }
}

async function updateBackendTileRasterLayer(
  layer: MapLayerDefinition,
  rasterStyle: RasterStyleSettings,
  addLayer: (layer: MapLayerDefinition) => void,
): Promise<void> {
  if (layer.data.kind !== 'raster' || !layer.data.rasterId || !layer.data.tileUrl) return
  try {
    const url = new URL(layer.data.tileUrl)
    const styleUrl = `${url.origin}/api/rasters/${encodeURIComponent(layer.data.rasterId)}/style`
    const response = await fetch(styleUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...rasterStyle, opacity: 1 }),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const payload = await response.json()
    const revision = typeof payload?.style_revision === 'number' ? payload.style_revision : Date.now()
    url.searchParams.set('rev', String(revision))
    const nextRasterStyle = { ...(payload?.style ?? rasterStyle), opacity: rasterStyle.opacity ?? layer.style.opacity }
    addLayer({
      ...layer,
      data: {
        ...layer.data,
        tileUrl: url.toString(),
        rasterStyle: nextRasterStyle,
        rerenderable: true,
      },
      style: {
        ...layer.style,
        opacity: rasterStyle.opacity ?? layer.style.opacity,
        raster: nextRasterStyle,
      },
    })
  } catch (err) {
    console.error('[LayerPanel] failed to update backend raster style:', err)
  }
}

// ─── Style Panel ────────────────────────────────────────────────

interface StylePanelProps {
  layer: MapLayerDefinition
  isPointLayer: boolean
  isFillLayer: boolean
  onStyleChange: (updates: Partial<LayerStyle>) => void
  onOpacityChange: (v: number) => void
  onRasterStyleChange: (raster: RasterStyleSettings) => void
}

/**
 * Fine-grained paint controls: fill color, stroke color, stroke width,
 * point radius, and opacity. Every input feeds straight into the store,
 * which MapView's layer-sync effect then pushes down to MapLibre via
 * `mapEngine.updateLayerPaint`. That's why we don't need any local
 * "apply" button — the preview is literally the live state.
 *
 * Render-type matrix (see `services/geo/types.ts`):
 *   fill   → polygon layers; show fill color + stroke color + stroke width
 *   circle → point layers;   show fill color + stroke color + stroke width + radius
 *   line   → polyline layers; show color + stroke width (fill color is reused as line color)
 *   raster → no styling controls today (will come with the raster sprint)
 */
function StylePanel({
  layer,
  isPointLayer,
  isFillLayer,
  onStyleChange,
  onOpacityChange,
  onRasterStyleChange,
}: StylePanelProps) {
  const t = useT()
  const { style } = layer
  const aggregation = style.renderType === 'deck-aggregation' ? style.deckAggregation : undefined
  const isRaster = style.renderType === 'raster'
  const restoredStyle = restoreDeckStyle(style)
  const rasterStyle = style.raster ?? (layer.data.kind === 'raster' ? layer.data.rasterStyle : undefined) ?? {}
  const canRerenderRaster = layer.data.kind === 'raster' && !!layer.data.rerenderable

  // Fill-opacity distinct-from-opacity handling: for fills MapLibre reads
  // `fill-opacity`, for everything else `opacity`. We expose a single
  // "Opacity" slider that writes to `style.opacity` (via mapStore's
  // setLayerOpacity), and a separate "Fill α" slider only for polygons.
  const fillOpacity = style.fillOpacity ?? style.opacity

  return (
    <div className="space-y-1.5">
      {/* Header */}
      <div className="flex items-center gap-1.5 text-2xs text-text-muted mt-0.5 mb-1">
        {aggregation || style.renderType === 'deck-scatter'
          ? <LayerIcon color={style.color} style={style} size={12} />
          : <Palette className="w-3 h-3" />}
        <span>{aggregation
          ? t.layers.deckAggregation[aggregation.mode]
          : style.renderType === 'deck-scatter' ? t.layers.deckScatter : t.layers.style}</span>
        {restoredStyle && (
          <button
            type="button"
            className="ml-auto text-accent-primary hover:underline"
            onClick={() => onStyleChange(restoredStyle)}
          >
            {t.layers.restorePreviousStyle}
          </button>
        )}
      </div>

      {aggregation && (
        <div className="space-y-1 text-2xs text-text-muted">
          <div className="flex flex-wrap gap-x-2">
            <span>{t.layers.aggregationStatistic[aggregation.operation]}{aggregation.field && ` · ${aggregation.field}`}</span>
            <span>{aggregation.mode === 'heatmap' ? `${aggregation.radiusPx} px` : `${aggregation.sizeM} m`}</span>
          </div>
          <div
            className="h-2 rounded-full"
            aria-label={t.layers.aggregationColorRange}
            style={{ background: `linear-gradient(90deg, ${aggregation.palette.join(', ')})` }}
          />
        </div>
      )}

      {(style.sizeVariable?.field || style.opacityVariable?.field || style.sortVariable?.field) && (
        <div className="flex flex-wrap gap-1 mb-2">
          {style.sizeVariable?.field && (
            <StyleStateChip label="大小" value={style.sizeVariable.field} />
          )}
          {style.opacityVariable?.field && (
            <StyleStateChip label="透明度" value={style.opacityVariable.field} />
          )}
          {style.sortVariable?.field && (
            <StyleStateChip
              label="顺序"
              value={`${style.sortVariable.field} ${style.sortVariable.order === 'ascending' ? '低值在上' : '高值在上'}`}
            />
          )}
        </div>
      )}

      {/* Main color (fill for polygons/points, line for polylines) */}
      {isRaster && (
        <RasterStyleEditor
          layer={layer}
          rasterStyle={rasterStyle}
          disabled={!canRerenderRaster}
          onApply={onRasterStyleChange}
        />
      )}

      {!isRaster && !aggregation && (
        <StyleRow label={isFillLayer || isPointLayer ? t.layers.fill : t.layers.color}>
          <ColorSwatch
            color={style.color}
            onChange={(color) => onStyleChange({ color })}
          />
          <HexInput
            value={style.color}
            onChange={(color) => onStyleChange({ color })}
          />
        </StyleRow>
      )}

      {/* Stroke color — fills + circles */}
      {(isFillLayer || isPointLayer) && (
        <StyleRow label={t.layers.stroke}>
          <ColorSwatch
            color={style.strokeColor}
            onChange={(strokeColor) => onStyleChange({ strokeColor })}
          />
          <HexInput
            value={style.strokeColor}
            onChange={(strokeColor) => onStyleChange({ strokeColor })}
          />
        </StyleRow>
      )}

      {/* Stroke width (always unless raster) */}
      {!isRaster && !aggregation && (
        <StyleRow label={t.layers.width}>
          <LayerStyleSlider
            min={0}
            max={isPointLayer ? 5 : 10}
            step={0.5}
            value={style.strokeWidth}
            onChange={(e) =>
              onStyleChange({ strokeWidth: parseFloat(e.target.value) })
            }
            className="flex-1"
          />
          <span className="text-2xs text-text-muted w-10 text-right tabular-nums shrink-0">
            {style.strokeWidth.toFixed(1)}
          </span>
        </StyleRow>
      )}

      {/* Point radius — circle only */}
      {isPointLayer && (
        <StyleRow label={t.layers.radius}>
          <LayerStyleSlider
            min={1}
            max={30}
            step={0.5}
            value={style.radius ?? 5}
            onChange={(e) => onStyleChange({ radius: parseFloat(e.target.value) })}
            className="flex-1"
          />
          <span className="text-2xs text-text-muted w-10 text-right tabular-nums shrink-0">
            {(style.radius ?? 5).toFixed(1)}
          </span>
        </StyleRow>
      )}

      {/* Icon selector — hidden for now, uncomment when ready
      {isPointLayer && (
        <details className="group/icon">
          ...
        </details>
      )}
      */}

      {/* Fill-opacity — fills only (separate from layer opacity) */}
      {isFillLayer && (
        <StyleRow label={t.layers.fillAlpha}>
          <LayerStyleSlider
            min={0}
            max={1}
            step={0.05}
            value={fillOpacity}
            onChange={(e) =>
              onStyleChange({ fillOpacity: parseFloat(e.target.value) })
            }
            className="flex-1"
          />
          <span className="text-2xs text-text-muted w-10 text-right tabular-nums shrink-0">
            {Math.round(fillOpacity * 100)}%
          </span>
        </StyleRow>
      )}

      {/* Global opacity (applies to everything) */}
      <StyleRow label={t.layers.opacity}>
        <LayerStyleSlider
          min={0}
          max={1}
          step={0.05}
          value={style.opacity}
          onChange={(e) => onOpacityChange(parseFloat(e.target.value))}
          className="flex-1"
        />
        <span className="text-2xs text-text-muted w-10 text-right tabular-nums shrink-0">
          {Math.round(style.opacity * 100)}%
        </span>
      </StyleRow>
    </div>
  )
}

const RASTER_RAMPS: RasterColorRampName[] = [
  'viridis',
  'magma',
  'plasma',
  'inferno',
  'turbo',
  'gray',
  'terrain',
  'spectral',
  'custom',
]

const DEFAULT_CUSTOM_STOPS: RasterColorStop[] = [
  { value: 0, color: '#2b83ba', opacity: 0.15 },
  { value: 0.5, color: '#ffffbf', opacity: 0.75 },
  { value: 1, color: '#d7191c', opacity: 1 },
]

const RAMP_PREVIEWS: Record<Exclude<RasterColorRampName, 'custom'>, string[]> = {
  viridis: ['#440154', '#31688e', '#35b779', '#fde725'],
  magma: ['#000004', '#711f81', '#f0605d', '#fcfdbf'],
  plasma: ['#0d0887', '#9c179e', '#ed7953', '#f0f921'],
  inferno: ['#000004', '#781c6d', '#ed6925', '#fcffa4'],
  turbo: ['#30123b', '#1ae4b6', '#faba39', '#7a0403'],
  gray: ['#111827', '#6b7280', '#f9fafb'],
  terrain: ['#286f4e', '#c8b568', '#f2f2e8', '#6b7280'],
  spectral: ['#9e0142', '#fdae61', '#ffffbf', '#66c2a5', '#5e4fa2'],
}

function RasterStyleEditor({
  layer,
  rasterStyle,
  disabled,
  onApply,
}: {
  layer: MapLayerDefinition
  rasterStyle: RasterStyleSettings
  disabled: boolean
  onApply: (raster: RasterStyleSettings) => void
}) {
  const [draft, setDraft] = useState<RasterStyleSettings>(() => normalizeRasterDraft(rasterStyle, layer))

  useEffect(() => {
    setDraft(normalizeRasterDraft(rasterStyle, layer))
  }, [layer, rasterStyle])

  const bandCount = layer.data.kind === 'raster' ? layer.data.bandCount : 1
  const isCustom = draft.ramp === 'custom'
  const stops = normalizeStops(draft.stops)
  const previewStops = isCustom ? stops : undefined
  const bandIndex = Math.max(0, Math.min((draft.band ?? 1) - 1, (layer.data.kind === 'raster' ? layer.data.bandStats?.length : 0) ?? 0))
  const stats = layer.data.kind === 'raster' ? layer.data.bandStats?.[bandIndex] : undefined

  const commit = (patch: RasterStyleSettings) => {
    const next = normalizeRasterDraft({ ...draft, ...patch }, layer)
    setDraft(next)
    onApply(next)
  }

  const setStop = (index: number, patch: Partial<RasterColorStop>) => {
    const nextStops = stops.map((stop, i) => i === index ? { ...stop, ...patch } : stop)
    setDraft({ ...draft, ramp: 'custom', stops: sortStops(nextStops), stopsUnit: 'normalized' })
  }

  return (
    <div className="space-y-1.5">
      <StyleRow label="色带">
        <select
          value={draft.ramp ?? 'viridis'}
          disabled={disabled}
          onChange={(e) => {
            const ramp = e.target.value as RasterColorRampName
            const next = normalizeRasterDraft({
              ...draft,
              ramp,
              stops: ramp === 'custom' ? stops : undefined,
              stopsUnit: ramp === 'custom' ? 'normalized' : undefined,
            }, layer)
            setDraft(next)
            onApply(next)
          }}
          className="flex-1 min-w-0 bg-bg-secondary border border-border rounded px-2 py-1 text-2xs text-text-primary disabled:opacity-50"
        >
          {RASTER_RAMPS.map((name) => (
            <option key={name} value={name}>{name}</option>
          ))}
        </select>
      </StyleRow>

      <div
        className="h-4 rounded border border-border/70 overflow-hidden"
        style={{ background: rasterRampGradient(draft.ramp ?? 'viridis', previewStops) }}
      />

      {disabled && (
        <div className="rounded bg-bg-secondary/70 px-2 py-1 text-2xs text-text-muted">
          当前栅格缺少可重渲染来源。请重新从文件加载 TIFF，或用 agent 以 tiles/frontend 模式加载。
        </div>
      )}

      <StyleRow label="波段">
        <input
          type="number"
          min={1}
          max={bandCount}
          value={draft.band ?? 1}
          disabled={disabled}
          onChange={(e) => commit({ band: parseInt(e.target.value || '1', 10), mode: 'singleband' })}
          className="w-16 bg-bg-secondary border border-border rounded px-2 py-1 text-2xs text-text-primary disabled:opacity-50"
        />
        <span className="text-2xs text-text-muted">/ {bandCount}</span>
        <label className="ml-auto flex items-center gap-1 text-2xs text-text-muted">
          <input
            type="checkbox"
            checked={!!draft.reverse}
            disabled={disabled}
            onChange={(e) => commit({ reverse: e.target.checked })}
            className="accent-accent-primary"
          />
          反转
        </label>
      </StyleRow>

      <div className="grid grid-cols-2 gap-1.5">
        <NumberField
          label="Min"
          value={draft.min}
          placeholder={stats?.min?.toPrecision(4) ?? 'auto'}
          disabled={disabled}
          onCommit={(min) => commit({ min })}
        />
        <NumberField
          label="Max"
          value={draft.max}
          placeholder={stats?.max?.toPrecision(4) ?? 'auto'}
          disabled={disabled}
          onCommit={(max) => commit({ max })}
        />
      </div>

      {isCustom && (
        <div className="rounded-md bg-bg-secondary/70 p-1.5 space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-2xs text-text-muted">自定义 stop</span>
            <button
              disabled={disabled || stops.length >= 12}
              onClick={() => {
                const nextStops = sortStops([
                  ...stops,
                  { value: 0.5, color: '#ffffff', opacity: 1 },
                ])
                setDraft({ ...draft, ramp: 'custom', stops: nextStops, stopsUnit: 'normalized' })
              }}
              className="px-1.5 py-0.5 rounded text-2xs text-accent-primary hover:bg-accent-primary/10 disabled:opacity-40"
            >
              添加
            </button>
          </div>
          {stops.map((stop, index) => (
            <div key={index} className="grid grid-cols-[44px_24px_1fr_22px] items-center gap-1">
              <input
                type="number"
                min={0}
                max={1}
                step={0.01}
                value={Number(stop.value.toFixed(2))}
                disabled={disabled}
                onChange={(e) => setStop(index, { value: clamp01(parseFloat(e.target.value || '0')) })}
                className="bg-bg-tertiary border border-border rounded px-1 py-0.5 text-2xs text-text-primary"
              />
              <ColorSwatch
                color={stop.color}
                onChange={(color) => setStop(index, { color })}
              />
              <LayerStyleSlider
                min={0}
                max={1}
                step={0.05}
                value={stop.opacity ?? 1}
                disabled={disabled}
                onChange={(e) => setStop(index, { opacity: clamp01(parseFloat(e.target.value)) })}
              />
              <button
                disabled={disabled || stops.length <= 2}
                onClick={() => setDraft({ ...draft, ramp: 'custom', stops: stops.filter((_, i) => i !== index), stopsUnit: 'normalized' })}
                className="w-5 h-5 rounded text-text-muted hover:text-accent-danger hover:bg-accent-danger/10 disabled:opacity-30"
              >
                ×
              </button>
            </div>
          ))}
          <button
            disabled={disabled}
            onClick={() => onApply(normalizeRasterDraft({ ...draft, ramp: 'custom', stops, stopsUnit: 'normalized' }, layer))}
            className="w-full rounded bg-accent-primary/10 hover:bg-accent-primary/20 text-accent-primary text-2xs font-medium py-1 disabled:opacity-40"
          >
            应用自定义色带
          </button>
        </div>
      )}
    </div>
  )
}

function NumberField({
  label,
  value,
  placeholder,
  disabled,
  onCommit,
}: {
  label: string
  value?: number
  placeholder?: string
  disabled?: boolean
  onCommit: (value: number | undefined) => void
}) {
  const [local, setLocal] = useState(value === undefined ? '' : String(value))
  useEffect(() => {
    setLocal(value === undefined ? '' : String(value))
  }, [value])
  return (
    <label className="flex items-center gap-1 text-2xs text-text-muted">
      <span className="w-7">{label}</span>
      <input
        value={local}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(e) => setLocal(e.target.value)}
        onBlur={() => {
          const trimmed = local.trim()
          if (!trimmed) onCommit(undefined)
          else {
            const parsed = Number(trimmed)
            if (Number.isFinite(parsed)) onCommit(parsed)
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
        }}
        className="min-w-0 flex-1 bg-bg-secondary border border-border rounded px-1.5 py-0.5 text-2xs text-text-primary disabled:opacity-50"
      />
    </label>
  )
}

function normalizeRasterDraft(style: RasterStyleSettings, layer?: MapLayerDefinition): RasterStyleSettings {
  const ramp = style.ramp ?? (style.stops?.length ? 'custom' : 'viridis')
  const stretch = layer ? rasterStyleStretch(style, layer) : undefined
  return {
    ...style,
    ramp,
    band: Math.max(1, Math.round(style.band ?? 1)),
    stops: ramp === 'custom' ? normalizeStops(style.stops, style.stopsUnit, stretch) : style.stops,
    stopsUnit: ramp === 'custom' ? 'normalized' : undefined,
  }
}

function normalizeStops(
  stops?: RasterColorStop[],
  stopsUnit?: RasterStyleSettings['stopsUnit'],
  stretch?: { min: number; max: number },
): RasterColorStop[] {
  const source = stops && stops.length >= 2 ? stops : DEFAULT_CUSTOM_STOPS
  const range = stretch ? stretch.max - stretch.min || 1 : 1
  const useSourceValues = stopsUnit === 'source'
  return sortStops(source.map((stop) => ({
    value: clamp01(useSourceValues && stretch ? (Number(stop.value) - stretch.min) / range : Number(stop.value)),
    color: normaliseHex(stop.color),
    opacity: clamp01(stop.opacity ?? 1),
  })))
}

function rasterStyleStretch(style: RasterStyleSettings, layer: MapLayerDefinition): { min: number; max: number } | undefined {
  if (layer.data.kind !== 'raster') return undefined
  const bandIndex = Math.max(0, Math.min((style.band ?? 1) - 1, (layer.data.bandStats?.length ?? 1) - 1))
  const stats = layer.data.bandStats?.[bandIndex]
  const min = style.min ?? stats?.p2 ?? stats?.min
  const max = style.max ?? stats?.p98 ?? stats?.max
  return typeof min === 'number' && typeof max === 'number' && Number.isFinite(min) && Number.isFinite(max) && min !== max
    ? { min, max }
    : undefined
}

function sortStops(stops: RasterColorStop[]): RasterColorStop[] {
  return [...stops].sort((a, b) => a.value - b.value)
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, value))
}

function rasterRampGradient(ramp: RasterColorRampName, stops?: RasterColorStop[]): string {
  const colors = ramp === 'custom'
    ? normalizeStops(stops).map((stop) => `${hexToRgba(stop.color, stop.opacity ?? 1)} ${Math.round(stop.value * 100)}%`)
    : (RAMP_PREVIEWS[ramp] ?? RAMP_PREVIEWS.viridis).map((color, index, arr) => `${color} ${Math.round(index / Math.max(1, arr.length - 1) * 100)}%`)
  return `linear-gradient(90deg, ${colors.join(', ')})`
}

function hexToRgba(color: string, opacity: number): string {
  const hex = normaliseHex(color).slice(1)
  const r = parseInt(hex.slice(0, 2), 16)
  const g = parseInt(hex.slice(2, 4), 16)
  const b = parseInt(hex.slice(4, 6), 16)
  return `rgba(${r}, ${g}, ${b}, ${clamp01(opacity)})`
}

function StyleRow({
  label,
  children,
}: {
  label: string
  children: React.ReactNode
}) {
  return (
    <div
      className="flex items-center gap-2"
      draggable={false}
      onDragStart={(e) => { e.preventDefault(); e.stopPropagation() }}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <span className="text-2xs text-text-muted w-12 shrink-0">{label}</span>
      <div className="flex-1 flex items-center gap-2 min-w-0">
        {children}
      </div>
    </div>
  )
}

/**
 * Small color swatch that opens the native color picker when clicked.
 * Using `<input type="color">` avoids a custom picker dependency and
 * hands us a big, reliable, accessible OS-native palette for free.
 */
function ColorSwatch({
  color,
  onChange,
}: {
  color: string
  onChange: (color: string) => void
}) {
  // Normalise to #rrggbb — the color input rejects rgb()/rgba()/named
  // colors silently, which produces confusing "picker won't open" bugs.
  const normalised = normaliseHex(color)
  return (
    <label
      className="w-5 h-5 rounded border border-border shrink-0 cursor-pointer relative overflow-hidden"
      style={{ backgroundColor: color }}
      title={color}
    >
      <input
        type="color"
        value={normalised}
        onChange={(e) => onChange(e.target.value)}
        className="absolute inset-0 opacity-0 cursor-pointer"
      />
    </label>
  )
}

function HexInput({
  value,
  onChange,
}: {
  value: string
  onChange: (v: string) => void
}) {
  const [local, setLocal] = useState(value)
  // Keep local in sync when the upstream value changes via the picker.
  // We only commit on blur/Enter so typing doesn't spam the store with
  // partial hex strings that MapLibre would reject.
  if (value !== local && document.activeElement?.tagName !== 'INPUT') {
    // cheap way to reset without an effect dependency loop
    setTimeout(() => setLocal(value), 0)
  }
  return (
    <input
      type="text"
      value={local}
      onChange={(e) => setLocal(e.target.value)}
      onBlur={() => {
        if (/^#[0-9a-f]{3,8}$/i.test(local)) onChange(local)
        else setLocal(value)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          if (/^#[0-9a-f]{3,8}$/i.test(local)) onChange(local)
          else setLocal(value)
          ;(e.target as HTMLInputElement).blur()
        }
      }}
      className="w-16 bg-bg-tertiary text-2xs font-mono text-text-primary px-1.5 py-0.5 rounded outline-none border border-border focus:border-accent-primary"
    />
  )
}

function normaliseHex(color: string): string {
  if (/^#[0-9a-f]{6}$/i.test(color)) return color.toLowerCase()
  if (/^#[0-9a-f]{3}$/i.test(color)) {
    // #rgb → #rrggbb
    return (
      '#' +
      color
        .slice(1)
        .split('')
        .map((c) => c + c)
        .join('')
        .toLowerCase()
    )
  }
  if (/^#[0-9a-f]{8}$/i.test(color)) {
    // #rrggbbaa → drop alpha for the color picker (we have a slider for it)
    return color.slice(0, 7).toLowerCase()
  }
  // Unknown format — fall back to a safe default so <input type="color">
  // doesn't reject it silently.
  return '#3b82f6'
}

// ─── Empty State ────────────────────────────────────────────────

function LayerEmptyState({ isDragOver }: { isDragOver: boolean }) {
  const t = useT()
  return (
    <div className="flex-1 flex items-center justify-center p-4">
      <div className="text-center">
        <div className="w-10 h-10 rounded-xl bg-accent-geo/10 flex items-center justify-center mx-auto mb-3">
          <MapPin className="w-5 h-5 text-accent-geo/50" />
        </div>
        <p className="text-xs text-text-muted mb-1">{t.layers.noLayers}</p>
        <p className="text-2xs text-text-muted/70">
          {t.layers.noLayersHint}
        </p>
        {isDragOver && (
          <p className="text-2xs text-accent-primary mt-2">{t.layers.dropToAdd}</p>
        )}
      </div>
    </div>
  )
}

// ─── Helpers ────────────────────────────────────────────────────

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
