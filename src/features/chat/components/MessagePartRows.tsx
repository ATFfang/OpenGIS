import { AlertTriangle } from 'lucide-react'
import { useT } from '@/i18n'
import { GlassLayer } from '@/components/liquid-glass/glass-layer'
import { useIsDarkTheme } from '@/lib/useIsDarkTheme'
export function dirname(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  const idx = normalized.lastIndexOf('/')
  return idx > 0 ? normalized.slice(0, idx) : ''
}

export function markdownBaseDirFor(baseDir?: string, files?: string[]): string | undefined {
  if (baseDir) return baseDir
  const mdFile = files?.find((file) => /\.md$/i.test(file))
  if (mdFile) return dirname(mdFile)
  return undefined
}

/** Subtle glass for the user bubble: keep it close to the old translucent bubble. */
const USER_BUBBLE_OPTICS = { inner: 0.18, bevel: 0.3, reflection: 0.24, caustic: 0.22, rim: 0.3, rimWidth: 0.5 }

export function UserMessageRow({
  text,
  files,
  images,
}: {
  text: string
  files?: string[]
  images?: string[]
}) {
  const isDark = useIsDarkTheme()
  return (
    <div
      data-glass-host={isDark ? undefined : ''}
      className="user-bubble-glass relative px-4 py-2.5 rounded-2xl rounded-tr-sm text-[13px] shadow-sm"
      style={{
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        overflowWrap: 'break-word',
        maxWidth: '100%',
      }}
    >
      {!isDark && <GlassLayer material="tinted" swell={false} pull={false} optics={USER_BUBBLE_OPTICS} />}
      <span className="block text-text-primary leading-relaxed">{text}</span>
      {files && files.length > 0 && (
        <div className="flex gap-1.5 mt-2 flex-wrap">
          {files.map((file, index) => (
            <span
              key={index}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-bg-tertiary/80 border border-border text-[10px] text-text-muted"
            >
              📎 {file}
            </span>
          ))}
        </div>
      )}
      {images && images.length > 0 && (
        <div className="flex gap-2 mt-2.5 flex-wrap">
          {images.map((image, index) => (
            <img
              key={index}
              src={image}
              alt=""
              className="w-16 h-16 object-cover rounded-lg border border-border shadow-sm"
            />
          ))}
        </div>
      )}
    </div>
  )
}

export function ErrorRow({ text }: { text?: string }) {
  const errorText = text || 'Unknown error'
  const mainText = errorText.startsWith('⚠️') ? errorText : `⚠️ ${errorText}`
  const isTimeout = /timeout|timed out|超时/i.test(errorText)

  return (
    <div className={`${isTimeout ? 'max-w-[520px] px-3 py-2 text-xs' : 'px-4 py-3 text-[13px]'} bg-accent-danger/5 border border-accent-danger/15 rounded-lg shadow-sm`}>
      <div className="flex items-start gap-2">
        <AlertTriangle className={`${isTimeout ? 'w-3.5 h-3.5' : 'w-4 h-4'} shrink-0 mt-0.5 text-accent-danger`} />
        <div className="flex-1 min-w-0">
          <span className="whitespace-pre-wrap break-words leading-relaxed text-text-primary">
            {mainText}
          </span>
          {isTimeout && (
            <span className="mt-1 block text-[11px] leading-snug text-text-muted">
              后台可能仍在运行。请等待底部状态恢复，或点击停止后重试。
            </span>
          )}
        </div>
      </div>
    </div>
  )
}

export function ProgressRow({
  stage = 'processing',
  detail,
  status,
}: {
  stage?: string
  detail?: string
  status?: 'pending' | 'running' | 'streaming' | 'completed' | 'failed' | 'cancelled'
}) {
  const labels = useProgressLabels()
  const label = labels[stage] || labels.processing
  const isOpen = status === 'pending' || status === 'running' || status === 'streaming'
  const displayDetail = stage === 'calling_llm' || stage === 'thinking_next_step'
    ? label
    : detail || label

  return (
    <div className="flex items-center gap-2.5 py-1.5 animate-fade-in">
      {isOpen ? (
        <div className="relative w-4 h-4">
          <div className="absolute inset-0 rounded-full border-2 border-accent-primary/20" />
          <div className="absolute inset-0 rounded-full border-2 border-accent-primary border-t-transparent animate-spin" />
        </div>
      ) : (
        <div className="w-4 h-4 rounded-full bg-text-muted/30" />
      )}
      <span className="text-[12px] text-text-muted font-medium">
        {displayDetail}
      </span>
    </div>
  )
}

function useProgressLabels(): Record<string, string> {
  const t = useT()
  return {
    calling_llm: t.chat.thinking,
    thinking_next_step: t.chat.thinking,
    tool_intent: t.chat.progressProcessing,
    installing_packages: `📦 ${t.chat.progressInstalling}`,
    loading_geodata: `🗺️ ${t.chat.progressLoadingGeodata}`,
    loading_raster: `🛰️ ${t.chat.progressLoadingRaster}`,
    loading_data: `📊 ${t.chat.progressLoadingData}`,
    spatial_analysis: `📐 ${t.chat.progressSpatialAnalysis}`,
    generating_visualization: `🎨 ${t.chat.progressVisualization}`,
    rendering_map: `🗺️ ${t.chat.progressRendering}`,
    saving_results: `💾 ${t.chat.progressSaving}`,
    executing_code: `⚙️ ${t.chat.progressExecuting}`,
    processing: `⏳ ${t.chat.progressProcessing}`,
  }
}
