import { parseGeoTIFF } from './parsers/geotiffParser'
import type { ParsedRasterData, RasterStyleSettings } from './types'

const FRONTEND_MAX_FILE_BYTES = 40 * 1024 * 1024
const LOCAL_RASTER_EXTENSIONS = /\.(?:tiff?|nc|hdf5|h5|img|asc|jp2)$/i

export function isLocalRasterFile(path: string): boolean {
  return LOCAL_RASTER_EXTENSIONS.test(path)
}

/** Load a desktop raster by path. Large rasters never cross the IPC bridge as bytes. */
export async function loadRasterPath(
  path: string,
  style: RasterStyleSettings = {},
  mode: 'auto' | 'frontend' | 'tiles' = 'auto',
): Promise<{ data: ParsedRasterData; size: number }> {
  const api = globalThis.window?.electronAPI
  if (!api) throw new Error('Local raster loading requires the desktop application')
  if (!style.mode && (style.band !== undefined || style.ramp !== undefined || style.stops?.length)) {
    style = { ...style, mode: 'singleband' }
  }
  const name = path.split(/[\\/]/).pop() ?? path
  const fileInfo = await api.getFileInfo?.(path)
  const size = fileInfo?.success ? fileInfo.info?.size : undefined

  if (mode === 'frontend' || (mode === 'auto' && /\.tiff?$/i.test(name) && (size ?? Infinity) <= FRONTEND_MAX_FILE_BYTES)) {
    if (typeof size === 'number' && size > FRONTEND_MAX_FILE_BYTES) {
      throw new Error('This raster exceeds the frontend file limit. Use tiled rendering.')
    }
    const result = await api.readFileAsBuffer(path)
    if (!(result.success ?? (result as { ok?: boolean }).ok) || !result.buffer) {
      throw new Error(result.error || 'Unable to read raster file')
    }
    try {
      const data = await parseGeoTIFF(result.buffer, name, { sourcePath: path, rasterStyle: style })
      return { data, size: result.buffer.byteLength }
    } catch (error) {
      if (mode === 'frontend' || !api.registerRaster) throw error
      // Tiled rendering also handles projected or high-resolution TIFFs.
    }
  }

  // Leave overall opacity to MapLibre so it is applied only once.
  const registered = await api.registerRaster(path, { mode: 'auto', ...style, opacity: 1 })
  const { info } = registered
  const [minX, minY, maxX, maxY] = info.bbox
  return {
    size: size ?? 0,
    data: {
      kind: 'raster',
      source: 'tile-xyz',
      sourcePath: path,
      rasterId: registered.raster_id,
      tileUrl: registered.tileUrl,
      width: info.width,
      height: info.height,
      bandCount: info.band_count,
      crs: info.crs,
      bbox: { minX, minY, maxX, maxY },
      noDataValue: info.nodata,
      bandStats: info.band_stats,
      rasterStyle: { ...registered.style, opacity: style.opacity ?? 1 },
      rerenderable: true,
    },
  }
}
