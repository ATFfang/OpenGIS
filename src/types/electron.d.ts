/**
 * Type declarations for packages without built-in TypeScript types.
 */

// shapefile — https://github.com/mbostock/shapefile
declare module 'shapefile' {
  export function read(
    shp: ArrayBuffer | string,
    dbf?: ArrayBuffer | string,
    options?: Record<string, any>
  ): Promise<GeoJSON.FeatureCollection>

  export function open(
    shp: ArrayBuffer | string,
    dbf?: ArrayBuffer | string,
    options?: Record<string, any>
  ): Promise<{
    read(): Promise<{ done: boolean; value: GeoJSON.Feature }>
    bbox: [number, number, number, number]
  }>
}

// @tmcw/togeojson — https://github.com/tmcw/togeojson
declare module '@tmcw/togeojson' {
  export function kml(doc: Document): GeoJSON.FeatureCollection
  export function gpx(doc: Document): GeoJSON.FeatureCollection
}

// Electron API bridge — must match electron/preload.ts exactly
interface Window {
  electronAPI?: {
    openMapChannel: (dispatch: (method: string, params: unknown) => Promise<unknown>) =>
      Promise<{ path: string; token: string }>
    // File system
    openFileDialog: (filters?: any[]) => Promise<string[] | null>
    saveFileDialog: (defaultPath?: string) => Promise<string | null>
    readFile: (path: string) => Promise<{ success: boolean; content?: string; error?: string }>
    readFileAsBuffer: (path: string) => Promise<{ success: boolean; buffer?: ArrayBuffer; error?: string }>
    registerRaster: (path: string, style: import('@/services/geo/types').RasterStyleSettings) => Promise<{
      raster_id: string
      tileUrl: string
      style: import('@/services/geo/types').RasterStyleSettings
      info: {
        bbox: [number, number, number, number]
        width: number
        height: number
        band_count: number
        crs: string
        nodata: number | null
        band_stats: import('@/services/geo/types').ParsedRasterData['bandStats']
      }
    }>
    readFileChunk: (path: string, offset: number, version?: string) => Promise<
      | { success: true; buffer: ArrayBuffer; size: number; version: string }
      | { success: false; error: string }
    >
    writeFile: (path: string, content: string, atomic?: boolean) => Promise<{ success: boolean; error?: string }>
    writeFileBinary: (path: string, buffer: ArrayBuffer) => Promise<{ success: boolean; error?: string }>
    writeMapCapture: (workspace: string, id: string, buffer: ArrayBuffer) => Promise<{ success: boolean; error?: string }>
    getFileInfo: (path: string) => Promise<{ success: boolean; info?: any; error?: string }>
    readDirectory: (path: string) => Promise<{ success: boolean; entries?: any[]; error?: string }>
    getPathForFile: (file: File) => string
    importPaths: (sources: string[], destinationDir: string, workspaceRoot: string) => Promise<{
      success: boolean
      id?: string
      imported?: Array<{ source: string; destination: string; isDirectory: boolean }>
      totalBytes?: number
      copiedBytes?: number
      totalFiles?: number
      copiedFiles?: number
      errors?: string[]
      error?: string
    }>
    onFileImportProgress: (callback: (progress: {
      id: string
      phase: 'scanning' | 'copying' | 'done' | 'error'
      currentName?: string
      copiedBytes: number
      totalBytes: number
      copiedFiles: number
      totalFiles: number
      errors?: string[]
    }) => void) => () => void
    openFolderDialog: () => Promise<string | null>
    deleteFile: (path: string) => Promise<{ success: boolean; error?: string }>
    renameFile: (oldPath: string, newPath: string) => Promise<{ success: boolean; error?: string }>
    showItemInFolder: (path: string) => Promise<{ success: boolean; error?: string }>
    ensureDirectory: (path: string) => Promise<{ success: boolean; error?: string }>
    // Python
    getPythonStatus: () => Promise<{ status: 'stopped' | 'starting' | 'ready' | 'error'; port?: number; error?: string; pythonPath?: string }>
    restartPython: () => Promise<{ status: 'stopped' | 'starting' | 'ready' | 'error'; port?: number; error?: string; pythonPath?: string }>
    getPythonPort: () => Promise<number | null>
    onPythonStatusChanged: (callback: (status: { status: 'stopped' | 'starting' | 'ready' | 'error'; port?: number; error?: string; pythonPath?: string }) => void) => () => void
    // Settings
    getSettings: () => Promise<any>
    setSetting: (key: string, value: any) => Promise<void>
    // Projects
    getProjects: () => Promise<{ projects: any[]; lastProjectId?: string }>
    createProject: (name: string, path: string) => Promise<any>
    openProject: (id: string) => Promise<any>
    renameProject: (id: string, newName: string) => Promise<any>
    deleteProject: (id: string) => Promise<{ success: boolean }>
    browseProjectFolder: () => Promise<{ canceled?: boolean; path?: string }>
    switchProject: () => Promise<{ success: boolean }>
    onSaveMapState: (callback: () => Promise<void>) => () => void
    onProjectSelected: (callback: (project: any) => void) => () => void
    // App info
    getAppVersion: () => Promise<string>
    getPlatform: () => string
    // Python WebSocket auth
    getPythonWsToken: () => Promise<string>
    onPythonWsToken: (callback: (token: string) => void) => () => void
    // Logging
    getLogDir: () => Promise<string | null>
    openLogDir: () => void
    // Lifecycle
    signalRendererReady: () => void
    // TS agent host / persistent Pi runtime (Main-owned)
    piStartRun: (request: any) => Promise<{ accepted: boolean; runId?: string; error?: string }>
    piCancel: (conversationId?: string, runId?: string) => Promise<{ cancelled: boolean }>
    piSteer: (inputId: string, text: string, conversationId?: string, runId?: string) => Promise<any>
    piFollowUp: (inputId: string, text: string, conversationId?: string, runId?: string) => Promise<any>
    piWithdraw: (inputId: string, conversationId?: string, runId?: string) => Promise<any>
    piStatus: () => Promise<{ state: string; pid: number | null; generation: number; active_run_id: string | null }>
    piTestConnection: (config: { protocol: string; model: string; base_url: string; api_key: string }) => Promise<{ ok: boolean; error?: string }>
    onPiNotification: (callback: (method: string, params: any) => void) => () => void
    onPiRequest: (handler: (method: string, params: any) => Promise<any>) => () => void
  }
}
