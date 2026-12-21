import { z } from 'zod'
import { captureCurrentMap, CaptureError } from '@/features/map/cartography/capture'
import { useAssetStore } from '@/stores/assetStore'
import type { RpcHandler } from '../../registry'
import { parseParams } from '../_util'

const CaptureSchema = z.object({
  staging_id: z.string().regex(/^[a-f0-9]{32}$/),
  width_px: z.number().int().positive(),
  height_px: z.number().int().positive(),
  bounds: z.tuple([z.number().finite(), z.number().min(-85.051129).max(85.051129),
    z.number().finite(), z.number().min(-85.051129).max(85.051129)])
    .refine(([west, south, east, north]) => east > west && east - west <= 360 && north > south).optional(),
  visible_layers: z.array(z.string()).optional(),
  extent_layer_id: z.string().optional(),
  hide_basemap: z.boolean().optional(),
  basemap_id: z.string().optional(),
  bearing: z.number().finite().optional(),
  pitch: z.number().min(0).max(60).optional(),
})
const activeCaptures = new Map<string, AbortController>()

export const cartographyHandlers: Record<string, RpcHandler> = {
  'rpc.ui.map.cancel_layout_capture': (params) => {
    const input = parseParams(z.object({ staging_id: CaptureSchema.shape.staging_id }),
      params, 'rpc.ui.map.cancel_layout_capture')
    activeCaptures.get(input.staging_id)?.abort()
    return { success: true }
  },
  'rpc.ui.map.capture_for_layout': async (params) => {
    const input = parseParams(CaptureSchema, params, 'rpc.ui.map.capture_for_layout')
    const workspace = useAssetStore.getState().workspacePath
    if (!workspace || !window.electronAPI?.writeMapCapture) {
      return { success: false, error: 'WORKSPACE_REQUIRED', message: 'Open a project before exporting a map' }
    }
    const controller = new AbortController()
    if (activeCaptures.has(input.staging_id)) return { success: false, error: 'RENDER_BUSY' }
    activeCaptures.set(input.staging_id, controller)
    const unsubscribe = useAssetStore.subscribe(state => {
      if (state.workspacePath !== workspace) controller.abort()
    })
    try {
      const result = await captureCurrentMap({
        widthPx: input.width_px, heightPx: input.height_px, bounds: input.bounds,
        extentLayerId: input.extent_layer_id,
        bearing: input.bearing, pitch: input.pitch, visibleLayerIds: input.visible_layers,
        hideBasemap: input.hide_basemap, basemapId: input.basemap_id, signal: controller.signal,
      })
      const buffer = await result.image.arrayBuffer()
      if (controller.signal.aborted) return { success: false, error: 'CANCELLED' }
      const saved = await window.electronAPI.writeMapCapture(workspace, input.staging_id, buffer)
      if (!saved.success) return { success: false, error: 'WRITE_FAILED', message: saved.error }
      return { success: true, metadata: result.metadata }
    } catch (error) {
      return {
        success: false, error: error instanceof CaptureError ? error.code : 'RENDER_FAILED',
        message: error instanceof Error ? error.message : String(error),
      }
    } finally {
      unsubscribe()
      activeCaptures.delete(input.staging_id)
    }
  },
}
