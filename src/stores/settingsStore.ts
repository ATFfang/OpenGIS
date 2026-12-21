import { create } from 'zustand'

// Supported protocol types — only openai and anthropic
export type ProtocolType = 'openai' | 'anthropic'

export interface ModelPreset {
  id: string
  name: string
  provider: string
  protocol: ProtocolType
  modelName: string
  apiKey: string
  baseURL: string
}

interface SettingsState {
  model: {
    protocol: ProtocolType
    modelName: string
    apiKey: string
    baseURL: string
    maxTokens: number
    /** Explicit context window for custom endpoints; 0 means auto. */
    contextWindow: number
    reasoningEffort: 'low' | 'medium' | 'high'
    presets: ModelPreset[]
    activePresetId: string | null
  }
  python: {
    mode: 'auto' | 'manual'
    path: string
  }
  appearance: {
    theme: 'dark' | 'light' | 'system'
    language: 'en' | 'zh'
    fontSize: number
    basemapId: string
    customTileUrl: string
    showMapLabels: boolean
  }
  agent: {
    maxConsecutiveMistakes: number
    codeExecutionTimeout: number
    requireConfirmation: boolean
    autoRenderResults: boolean
    useAutoCondense: boolean
    customInstructions: string
  }

  // 操作方法
  updateModel: (updates: Partial<SettingsState['model']>) => void
  updatePython: (updates: Partial<SettingsState['python']>) => void
  updateAppearance: (updates: Partial<SettingsState['appearance']>) => void
  updateAgent: (updates: Partial<SettingsState['agent']>) => void
  loadFromElectron: () => Promise<void>
  saveToElectron: () => Promise<void>
}

export const useSettingsStore = create<SettingsState>((set, get) => ({
  // 默认值
  model: {
    protocol: 'openai' as ProtocolType,
    modelName: 'gpt-4o',
    apiKey: '',
    baseURL: '',
    maxTokens: 4096,
    contextWindow: 0,
    reasoningEffort: 'medium' as const,
    presets: [] as ModelPreset[],
    activePresetId: null,
  },
  python: {
    mode: 'auto',
    path: '',
  },
  appearance: {
    theme: 'system',
    language: 'en',
    fontSize: 14,
    basemapId: 'osm-streets',
    customTileUrl: '',
    showMapLabels: false,
  },
  agent: {
    maxConsecutiveMistakes: 3,
    codeExecutionTimeout: 60,
    requireConfirmation: true,
    autoRenderResults: true,
    useAutoCondense: true,
    customInstructions: '',
  },

  // 操作方法
  updateModel: (updates) =>
    set((state) => ({
      model: { ...state.model, ...updates },
    })),

  updatePython: (updates) =>
    set((state) => ({
      python: { ...state.python, ...updates },
    })),

  updateAppearance: (updates) =>
    set((state) => {
      const newAppearance = { ...state.appearance, ...updates }
      // Auto-switch basemap when theme changes (but not vice versa)
      if (updates.theme !== undefined && updates.theme !== state.appearance.theme) {
        if (updates.theme === 'dark') {
          newAppearance.basemapId = 'carto-dark-nolabels'
        } else if (updates.theme === 'light') {
          newAppearance.basemapId = 'carto-light-nolabels'
        }
        // 'system' → detect OS theme
        if (updates.theme === 'system') {
          const isDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches
          newAppearance.basemapId = isDark ? 'carto-dark-nolabels' : 'carto-light-nolabels'
        }
      }
      return { appearance: newAppearance }
    }),

  updateAgent: (updates) =>
    set((state) => ({
      agent: { ...state.agent, ...updates },
    })),

  loadFromElectron: async () => {
    if (typeof window !== 'undefined' && window.electronAPI) {
      try {
        const settings = await window.electronAPI.getSettings()
        const appearanceSettings = { ...(settings.appearance || {}) }
        // The old release switch no longer controls 3D availability.
        delete appearanceSettings.enableMap3D
        delete appearanceSettings.enable3DMode
        const agentSettings = { ...(settings.agent || {}) }
        delete (agentSettings as { maxIterations?: unknown }).maxIterations
        delete (agentSettings as { debugMode?: unknown }).debugMode
        const modelSettings = { ...(settings.model || {}) }
        delete (modelSettings as { temperature?: unknown }).temperature
        set({
          model: { ...get().model, ...modelSettings },
          python: { ...get().python, ...settings.python },
          appearance: {
            ...get().appearance,
            ...appearanceSettings,
          },
          agent: { ...get().agent, ...agentSettings },
        })
      } catch (error) {
        console.error('[settingsStore] 加载设置失败:', error)
      }
    }
  },

  saveToElectron: async () => {
    if (typeof window !== 'undefined' && window.electronAPI) {
      const state = get()
      try {
        await window.electronAPI.setSetting('model', state.model)
        await window.electronAPI.setSetting('python', state.python)
        await window.electronAPI.setSetting('appearance', state.appearance)
        await window.electronAPI.setSetting('agent', state.agent)
      } catch (error) {
        console.error('[settingsStore] 保存设置失败:', error)
      }
    }
  },
}))
