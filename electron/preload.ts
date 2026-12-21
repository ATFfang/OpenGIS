import { openMapChannel } from './agent/mapChannel'
import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { readBufferChunk } from './ipc/bufferReader'

type ChunkResult = Awaited<ReturnType<typeof readBufferChunk>> | { success: false; error: string }

function readFileChunk(path: string, offset: number, version?: string): Promise<ChunkResult> {
  return ipcRenderer.invoke('file:read-chunk', path, offset, version)
}

async function readFileAsBuffer(path: string) {
  try {
    const first = await readFileChunk(path, 0)
    if (!first.success) return first
    if (first.size === first.buffer.byteLength) return { success: true, buffer: first.buffer }
    const data = new Uint8Array(first.size)
    data.set(new Uint8Array(first.buffer))
    let offset = first.buffer.byteLength
    while (offset < data.length) {
      const chunk = await readFileChunk(path, offset, first.version)
      if (!chunk.success) return chunk
      data.set(new Uint8Array(chunk.buffer), offset)
      offset += chunk.buffer.byteLength
    }
    return { success: true, buffer: data.buffer }
  } catch (error) {
    return { success: false, error: String(error) }
  }
}

/**
 * Preload script — exposes safe APIs to the renderer process via contextBridge.
 * The renderer accesses these through `window.electronAPI`.
 */

const electronAPI = {
  openMapChannel,
  // ---- File System ----
  openFileDialog: (filters?: Electron.FileFilter[]) =>
    ipcRenderer.invoke('file:open-dialog', filters),

  saveFileDialog: (defaultPath?: string) =>
    ipcRenderer.invoke('file:save-dialog', defaultPath),

  readFile: (path: string) =>
    ipcRenderer.invoke('file:read', path),

  readFileAsBuffer,
  readFileChunk,
  registerRaster: (path: string, style: unknown) => ipcRenderer.invoke('file:register-raster', path, style),

  writeFile: (path: string, content: string, atomic?: boolean) =>
    ipcRenderer.invoke('file:write', path, content, atomic),

  /** Write binary data (ArrayBuffer) to a file. Used for image exports. */
  writeFileBinary: (path: string, buffer: ArrayBuffer) =>
    ipcRenderer.invoke('file:write-binary', path, buffer),
  writeMapCapture: (workspace: string, id: string, buffer: ArrayBuffer) =>
    ipcRenderer.invoke('file:write-map-capture', workspace, id, buffer),

  getFileInfo: (path: string) =>
    ipcRenderer.invoke('file:info', path),

  readDirectory: (path: string) =>
    ipcRenderer.invoke('file:read-dir', path),

  getPathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file)
    } catch {
      return (file as any).path || ''
    }
  },

  importPaths: (sources: string[], destinationDir: string, workspaceRoot: string) =>
    ipcRenderer.invoke('file:import-paths', { sources, destinationDir, workspaceRoot }),

  onFileImportProgress: (callback: (progress: any) => void) => {
    const handler = (_event: any, progress: any) => callback(progress)
    ipcRenderer.on('file:import-progress', handler)
    return () => ipcRenderer.removeListener('file:import-progress', handler)
  },

  openFolderDialog: () =>
    ipcRenderer.invoke('file:open-folder-dialog'),

  deleteFile: (path: string) =>
    ipcRenderer.invoke('file:delete', path),

  renameFile: (oldPath: string, newPath: string) =>
    ipcRenderer.invoke('file:rename', oldPath, newPath),

  /** Show a file or folder in the OS file manager (Finder / Explorer). */
  showItemInFolder: (filePath: string) =>
    ipcRenderer.invoke('file:show-in-folder', filePath),

  /**
   * Ensure a directory exists (creates intermediate parents as needed).
   */
  ensureDirectory: (path: string) =>
    ipcRenderer.invoke('file:mkdir', path),

  // ---- Python Backend ----
  getPythonStatus: () =>
    ipcRenderer.invoke('python:status'),

  restartPython: () =>
    ipcRenderer.invoke('python:restart'),

  getPythonPort: () =>
    ipcRenderer.invoke('python:get-port'),

  getPythonWsToken: () =>
    ipcRenderer.invoke('python:get-ws-token'),

  onPythonStatusChanged: (callback: (status: any) => void) => {
    const handler = (_event: any, status: any) => callback(status)
    ipcRenderer.on('python:status-changed', handler)
    return () => ipcRenderer.removeListener('python:status-changed', handler)
  },

  onPythonWsToken: (callback: (token: string) => void) => {
    const handler = (_event: any, token: string) => callback(token)
    ipcRenderer.on('python:ws-token', handler)
    return () => ipcRenderer.removeListener('python:ws-token', handler)
  },

  // ---- Settings ----
  getSettings: () =>
    ipcRenderer.invoke('settings:get'),

  setSetting: (key: string, value: any) =>
    ipcRenderer.invoke('settings:set', key, value),

  // ---- Projects ----
  getProjects: () =>
    ipcRenderer.invoke('projects:list'),

  createProject: (name: string, path: string) =>
    ipcRenderer.invoke('projects:create', name, path),

  openProject: (id: string) =>
    ipcRenderer.invoke('projects:open', id),

  renameProject: (id: string, newName: string) =>
    ipcRenderer.invoke('projects:rename', id, newName),

  deleteProject: (id: string) =>
    ipcRenderer.invoke('projects:delete', id),

  browseProjectFolder: () =>
    ipcRenderer.invoke('projects:browse-folder'),

  switchProject: () =>
    ipcRenderer.invoke('app:switch-project'),

  onProjectSelected: (callback: (project: any) => void) => {
    const handler = (_event: any, project: any) => callback(project)
    ipcRenderer.on('project:selected', handler)
    return () => ipcRenderer.removeListener('project:selected', handler)
  },

  onSaveMapState: (callback: () => Promise<void>) => {
    const handler = () => {
      void Promise.resolve().then(callback).catch(console.error).finally(() => ipcRenderer.send('project:map-state-saved'))
    }
    ipcRenderer.on('project:save-map-state', handler)
    return () => ipcRenderer.removeListener('project:save-map-state', handler)
  },

  // ---- System ----
  getLogDir: () =>
    ipcRenderer.invoke('system:get-log-dir') as Promise<string | null>,

  openLogDir: () =>
    ipcRenderer.invoke('system:open-log-dir') as Promise<{ success: boolean; path?: string; error?: string }>,

  // ---- App Info ----
  getAppVersion: () =>
    ipcRenderer.invoke('app:version'),

  getPlatform: () => process.platform,

  // ---- Lifecycle ----
  signalRendererReady: () => ipcRenderer.send('renderer:ready'),

  // ---- Window ----
  setTitleBarTheme: (isDark: boolean) => ipcRenderer.send('window:set-titlebar-theme', isDark),

  // ---- TS agent host / persistent Pi runtime (Main-owned) ----
  piStartRun: (request: any) => ipcRenderer.invoke('pi:start-run', request),
  piCancel: (conversationId?: string, runId?: string) =>
    ipcRenderer.invoke('pi:cancel', conversationId ? { conversationId, runId } : undefined),
  piSteer: (inputId: string, text: string, conversationId?: string, runId?: string) =>
    ipcRenderer.invoke('pi:steer', { inputId, text, conversationId, runId }),
  piFollowUp: (inputId: string, text: string, conversationId?: string, runId?: string) =>
    ipcRenderer.invoke('pi:follow-up', { inputId, text, conversationId, runId }),
  piWithdraw: (inputId: string, conversationId?: string, runId?: string) =>
    ipcRenderer.invoke('pi:withdraw', { inputId, conversationId, runId }),
  piStatus: () => ipcRenderer.invoke('pi:status'),
  piTestConnection: (config: any) => ipcRenderer.invoke('pi:test-connection', config),
  onPiNotification: (callback: (method: string, params: any) => void) => {
    const handler = (_event: any, notification: { method: string; params: any }) =>
      callback(notification.method, notification.params)
    ipcRenderer.on('pi:notification', handler)
    return () => ipcRenderer.removeListener('pi:notification', handler)
  },
  onPiRequest: (handler: (method: string, params: any) => Promise<any>) => {
    const listener = async (_event: any, request: { id: string; method: string; params: any }) => {
      try {
        const result = await handler(request.method, request.params)
        ipcRenderer.send('pi:response', { id: request.id, ok: true, result })
      } catch (error: any) {
        ipcRenderer.send('pi:response', {
          id: request.id,
          ok: false,
          error: String(error?.message ?? error),
        })
      }
    }
    ipcRenderer.on('pi:request', listener)
    return () => ipcRenderer.removeListener('pi:request', listener)
  },
}

// Expose to renderer
contextBridge.exposeInMainWorld('electronAPI', electronAPI)

// Type declaration for renderer
export type ElectronAPI = typeof electronAPI
