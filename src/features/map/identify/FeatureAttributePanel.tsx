import { CloseButton } from '@/components/CloseButton'
/**
 * FeatureAttributePanel — A floating panel that displays feature attributes
 * when the user clicks on map features in identify mode.
 *
 * Design:
 * - Dark glass aesthetic matching the project's design language
 * - Floating panel anchored to bottom-right of the map
 * - Supports multi-feature pagination
 * - Smooth animations and transitions
 * - Responsive scrollable attribute table
 */
import { useState, useEffect, useMemo } from 'react'
import {
  ChevronLeft,
  ChevronRight,
  MapPin,
  Copy,
  Check,
} from 'lucide-react'
import { useT } from '@/i18n'

// ─── Types ──────────────────────────────────────────────────────────

export interface FeatureInfo {
  /** Layer display name */
  layerName: string
  /** Geometry type (Point, LineString, Polygon, etc.) */
  geometryType: string
  /** Feature properties (key-value pairs) */
  properties: Record<string, any>
  /** Optional coordinates for point features */
  coordinates?: [number, number]
}

interface FeatureAttributePanelProps {
  /** Array of identified features */
  features: FeatureInfo[]
  /** Callback when panel is closed */
  onClose: () => void
  /** Whether the panel is visible */
  visible: boolean
}

// ─── Geometry type badge colors ─────────────────────────────────────

const GEOM_COLORS: Record<string, string> = {
  Point: 'bg-accent-primary/20 text-blue-400',
  MultiPoint: 'bg-accent-primary/20 text-blue-400',
  LineString: 'bg-accent-success/20 text-green-400',
  MultiLineString: 'bg-accent-success/20 text-green-400',
  Polygon: 'bg-accent-warning/20 text-amber-400',
  MultiPolygon: 'bg-accent-warning/20 text-amber-400',
}

// ─── Value formatting ───────────────────────────────────────────────

function formatValue(v: any): string {
  if (v === null || v === undefined) return '—'
  if (typeof v === 'number') {
    if (Number.isInteger(v)) return String(v)
    return v.toFixed(6).replace(/\.?0+$/, '')
  }
  if (typeof v === 'boolean') return v ? 'true' : 'false'
  if (typeof v === 'string') {
    return v.length > 120 ? v.slice(0, 117) + '…' : v
  }
  try {
    const s = JSON.stringify(v)
    return s.length > 120 ? s.slice(0, 117) + '…' : s
  } catch {
    return String(v)
  }
}

// ─── Component ──────────────────────────────────────────────────────

export function FeatureAttributePanel({
  features,
  onClose,
  visible,
}: FeatureAttributePanelProps) {
  const t = useT()
  const [currentIndex, setCurrentIndex] = useState(0)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  // Reset index when features change
  useEffect(() => {
    setCurrentIndex(0)
  }, [features])

  // Current feature
  const feature = features[currentIndex] ?? null

  // Filter out internal/cluster properties
  const filteredProps = useMemo(() => {
    if (!feature) return []
    return Object.entries(feature.properties).filter(
      ([k]) =>
        !k.startsWith('_') &&
        k !== 'cluster' &&
        k !== 'cluster_id' &&
        k !== 'point_count' &&
        k !== 'point_count_abbreviated',
    )
  }, [feature])

  // Copy value to clipboard
  const handleCopy = (key: string, value: any) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    navigator.clipboard.writeText(text).then(() => {
      setCopiedKey(key)
      setTimeout(() => setCopiedKey(null), 1500)
    })
  }

  if (!visible || !feature) return null

  const geomColorClass =
    GEOM_COLORS[feature.geometryType] ?? 'bg-bg-tertiary text-text-muted'

  return (
    <section aria-label={feature.layerName} className="pointer-events-auto flex min-h-0 w-full max-w-[340px] max-h-[420px] flex-col animate-slide-up">
      <div className="map-selection-glass flex min-h-0 flex-col overflow-hidden rounded-xl">
        <header className="flex shrink-0 items-center gap-2 px-3 py-2">
          <MapPin className="h-3.5 w-3.5 shrink-0 text-text-muted" aria-hidden />
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-xs font-semibold text-text-primary">{feature.layerName}</h3>
            <div className="flex min-w-0 items-center gap-1.5 text-[10px]">
              <span className={`shrink-0 rounded px-1 ${geomColorClass}`}>{feature.geometryType}</span>
              {feature.coordinates && (
                <span className="truncate font-mono text-text-muted">
                  {feature.coordinates[1].toFixed(4)}, {feature.coordinates[0].toFixed(4)}
                </span>
              )}
            </div>
          </div>

          {features.length > 1 && (
            <div className="flex shrink-0 items-center gap-0.5 text-[10px] text-text-muted">
              <button
                type="button"
                onClick={() => setCurrentIndex((i) => (i - 1 + features.length) % features.length)}
                className="flex h-5 w-5 items-center justify-center rounded hover:bg-bg-hover hover:text-text-primary"
                title={t.map.previousFeature}
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <span className="whitespace-nowrap">{currentIndex + 1}/{features.length}</span>
              <button
                type="button"
                onClick={() => setCurrentIndex((i) => (i + 1) % features.length)}
                className="flex h-5 w-5 items-center justify-center rounded hover:bg-bg-hover hover:text-text-primary"
                title={t.map.nextFeature}
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
          <CloseButton
            type="button"
            onClick={onClose}
            title={t.map.close}
          />
        </header>

        {/* ─── Attribute Table ────────────────────────────────── */}
        <div className="min-h-0 flex-1 overflow-auto scrollbar-thin">
          {filteredProps.length === 0 ? (
            <p className="px-3 pb-3 text-xs text-text-muted">{t.map.noAttributes}</p>
          ) : (
            <table className="w-full table-fixed text-xs">
              <colgroup>
                <col className="w-[38%]" />
                <col />
                <col className="w-7" />
              </colgroup>
              <tbody>
                {filteredProps.map(([key, value], idx) => (
                  <tr
                    key={key}
                    className={`
                      group transition-colors hover:bg-bg-hover/50
                      ${idx % 2 === 0 ? 'bg-transparent' : 'bg-bg-tertiary/30'}
                    `}
                  >
                    <th scope="row" className="break-all px-3 py-1.5 text-left align-top font-medium text-text-secondary">
                      {key}
                    </th>
                    <td className="px-3 py-1.5 text-text-primary break-words align-top font-mono text-[11px]">
                      {formatValue(value)}
                    </td>
                    <td className="pr-2 align-top pt-1.5">
                      <button
                        onClick={() => handleCopy(key, value)}
                        className="w-5 h-5 rounded flex items-center justify-center text-text-muted/0 group-hover:text-text-muted hover:!text-accent-primary hover:bg-accent-primary/10 transition-all"
                        title={t.map.copyValue}
                      >
                        {copiedKey === key ? (
                          <Check className="w-3 h-3 text-accent-success" />
                        ) : (
                          <Copy className="w-3 h-3" />
                        )}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </section>
  )
}
