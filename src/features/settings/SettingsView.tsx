import { useState, useCallback, useEffect, useRef, useMemo } from 'react'
import {
  Search,
  X,
  Bot,
  Palette,
  Terminal,
  Cpu,
  RotateCcw,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Plus,
  Download,
  Upload,
  Server,
} from 'lucide-react'
import { useT } from '@/i18n'
import { CloseButton } from '@/components/CloseButton'
import { useSettingsStore } from '@/stores/settingsStore'
import type { ProtocolType, ModelPreset } from '@/stores/settingsStore'
import { BUILTIN_BASEMAPS } from '@/services/geo'
import { useMapStore } from '@/stores/mapStore'
import { mapEngine } from '@/features/map/engine/MapEngine'
import { pythonClient } from '@/services/pythonClient'
import { iconMap } from './providerMap'
import { ProviderSetup } from './ProviderSetup'
import { matchProvider, normalizeConnection, sameConnection, sameEndpoint,
  validateConnection, type ConnectionDraft, type ConnectionIssue, type ModelConnection } from './modelConnection'
import { requestModelConnectionTest } from './testModelConnection'
import {
  SettingItem,
  SettingInput,
  SettingNumber,
  SettingSelect,
  SettingCheckbox,
  SettingSlider,
  SettingTextArea,
  SettingSection,
} from './components/SettingItem'

// ─── Protocol options ──────────────────────────────────────────

// Protocol options are now generated inside the component to use translations

// ─── Navigation sections ───────────────────────────────────────

interface NavSection {
  id: string
  label: string
  icon: React.ElementType
  keywords: string[]
}

// ─── SettingsView ──────────────────────────────────────────────

export function SettingsView({ onClose }: { onClose: () => void }) {
  const t = useT()

  const PROTOCOL_OPTIONS: { value: ProtocolType; label: string; description: string }[] = [
    { value: 'openai', label: t.settings.openaiProtocol, description: t.settings.openaiProtocolDesc },
    { value: 'anthropic', label: t.settings.anthropicProtocol, description: t.settings.anthropicProtocolDesc },
  ]

  const NAV_SECTIONS: NavSection[] = [
    { id: 'model', label: t.settings.model, icon: Bot, keywords: ['llm', 'api', 'key', 'protocol', 'model', 'token'] },
    { id: 'agent', label: t.settings.agent, icon: Cpu, keywords: ['agent', 'iteration', 'confirmation', 'timeout', 'instructions'] },
    { id: 'appearance', label: t.settings.appearance, icon: Palette, keywords: ['theme', 'font', 'language', 'map', 'dark', 'light'] },
    { id: 'python', label: t.settings.python, icon: Terminal, keywords: ['python', 'path', 'environment', 'interpreter'] },
  ]
  const [searchQuery, setSearchQuery] = useState('')
  const [activeSection, setActiveSection] = useState('model')
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')
  const [connectionTest, setConnectionTest] = useState<{
    connection: ModelConnection
    status: 'testing' | 'success' | 'error'
    issue?: ConnectionIssue
  }>()
  const [pythonBackendStatus, setPythonBackendStatus] = useState<'stopped' | 'starting' | 'ready' | 'error'>('stopped')
  const [pythonBackendError, setPythonBackendError] = useState<string>('')
  const [pythonRestarting, setPythonRestarting] = useState(false)
  const [addingProvider, setAddingProvider] = useState(false)
  const contentRef = useRef<HTMLDivElement>(null)
  const sectionRefs = useRef<Record<string, HTMLDivElement | null>>({})

  const {
    model, appearance, agent,
    updateModel, updateAppearance, updateAgent, saveToElectron,
  } = useSettingsStore()

  // Load user instructions from backend (source of truth)
  useEffect(() => {
    let cancelled = false
    pythonClient.send('user_instructions.get', {})
      .then((res: any) => {
        if (!cancelled && res?.content) {
          useSettingsStore.getState().updateAgent({ customInstructions: res.content })
        }
      })
      .catch(() => { /* backend may not be ready yet */ })
    return () => { cancelled = true }
  }, [])

  // Monitor Python backend status
  useEffect(() => {
    // Fetch initial status
    window.electronAPI?.getPythonStatus().then((status) => {
      if (status) {
        setPythonBackendStatus(status.status)
        setPythonBackendError(status.error || '')
      }
    }).catch(() => {})

    // Listen for status changes
    const unsubscribe = window.electronAPI?.onPythonStatusChanged((status) => {
      setPythonBackendStatus(status.status)
      setPythonBackendError(status.error || '')
      if (status.status === 'ready' || status.status === 'error') {
        setPythonRestarting(false)
      }
    })

    return unsubscribe ?? (() => {})
  }, [])

  // Restart Python backend
  const handleRestartPython = useCallback(async () => {
    if (!window.electronAPI) return
    setPythonRestarting(true)
    setPythonBackendError('')
    try {
      // Flush any pending debounced save so the restart reads the latest settings
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current)
        saveTimeoutRef.current = undefined
      }
      await saveToElectron()

      const status = await window.electronAPI.restartPython()
      if (status) {
        setPythonBackendStatus(status.status)
        setPythonBackendError(status.error || '')
        if (status.status === 'ready' || status.status === 'error') {
          setPythonRestarting(false)
        }
      }
    } catch (err: any) {
      setPythonBackendStatus('error')
      setPythonBackendError(err.message || String(err))
      setPythonRestarting(false)
    }
  }, [saveToElectron])

  // Auto-save with debounce
  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => {
    if (!saveTimeoutRef.current) return
    clearTimeout(saveTimeoutRef.current)
    saveTimeoutRef.current = undefined
    void saveToElectron()
  }, [saveToElectron])

  const handleSave = useCallback(() => {
    if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current)
    setSaveStatus('saving')
    saveTimeoutRef.current = setTimeout(async () => {
      saveTimeoutRef.current = undefined
      try {
        await saveToElectron()
        setSaveStatus('saved')
        setTimeout(() => setSaveStatus('idle'), 2000)
      } catch {
        setSaveStatus('error')
        setTimeout(() => setSaveStatus('idle'), 3000)
      }
    }, 500)
  }, [saveToElectron])

  // Wrap update functions to auto-save
  const setModel = useCallback(
    (updates: Partial<typeof model>) => {
      updateModel(updates)
      handleSave()
    },
    [updateModel, handleSave]
  )

  const setAgent = useCallback(
    (updates: Partial<typeof agent>) => {
      updateAgent(updates)
      handleSave()
    },
    [updateAgent, handleSave]
  )

  const setAppearance = useCallback(
    (updates: Partial<typeof appearance>) => {
      updateAppearance(updates)
      handleSave()
    },
    [updateAppearance, handleSave]
  )

  const presets = model.presets
  const activePreset = presets.find(preset => preset.id === model.activePresetId)
    ?? presets.find(preset => sameConnection(preset, model))
  const edited = activePreset && !sameConnection(activePreset, model)
  const provider = matchProvider(model)
  const currentTest = connectionTest && sameConnection(connectionTest.connection, model) ? connectionTest : undefined
  const displayedTestStatus = currentTest?.status ?? 'idle'

  const loadPreset = (preset: ModelPreset) => {
    setModel({ ...normalizeConnection(preset), activePresetId: preset.id })
    setAddingProvider(false)
  }

  const saveProvider = (draft: ConnectionDraft) => {
    const connection = normalizeConnection(draft)
    const preset: ModelPreset = {
      ...connection,
      id: crypto.randomUUID(),
      name: draft.name.trim(),
      provider: matchProvider(connection)?.id ?? '',
    }
    setModel({ ...connection, presets: [...presets, preset], activePresetId: preset.id })
    setAddingProvider(false)
  }

  const updateActivePreset = () => {
    if (!activePreset || validateConnection(model)) return
    const connection = normalizeConnection(model)
    setModel({
      ...connection,
      activePresetId: activePreset.id,
      presets: presets.map(preset => preset.id === activePreset.id
        ? { ...preset, ...connection, provider: matchProvider(connection)?.id ?? '' }
        : preset),
    })
  }

  const deletePreset = (id: string) => {
    setModel({ presets: presets.filter(preset => preset.id !== id),
      ...(activePreset?.id === id ? { activePresetId: null, apiKey: '' } : {}) })
  }

  const updateEndpoint = (patch: Pick<Partial<ModelConnection>, 'baseURL' | 'protocol'>) => {
    const next = { ...model, ...patch }
    setModel({ ...patch, ...(!sameEndpoint(model, next) ? { apiKey: '' } : {}) })
  }

  // ─── Import / Export model config as JSON ───────────────────────
  const exportModelConfig = useCallback(() => {
    const config = {
      protocol: model.protocol,
      modelName: model.modelName,
      apiKey: model.apiKey,
      baseURL: model.baseURL,
      maxTokens: model.maxTokens,
      reasoningEffort: model.reasoningEffort,
    }
    const json = JSON.stringify(config, null, 2)
    const blob = new Blob([json], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `model-config-${model.modelName || 'default'}.json`
    a.click()
    URL.revokeObjectURL(url)
  }, [model])

  const exportPreset = useCallback((preset: ModelPreset) => {
    const config = {
      name: preset.name,
      protocol: preset.protocol,
      modelName: preset.modelName,
      apiKey: preset.apiKey,
      baseURL: preset.baseURL,
    }
    const json = JSON.stringify(config, null, 2)
    const blob = new Blob([json], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `preset-${preset.name || 'config'}.json`
    a.click()
    URL.revokeObjectURL(url)
  }, [])

  const importModelConfig = useCallback(() => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.json'
    input.onchange = async (e) => {
      const file = (e.target as HTMLInputElement).files?.[0]
      if (!file) return
      try {
        const text = await file.text()
        const config = JSON.parse(text)
        const updates: Partial<typeof model> = {}
        if (config.protocol && (config.protocol === 'openai' || config.protocol === 'anthropic')) {
          updates.protocol = config.protocol
        }
        if (typeof config.modelName === 'string') updates.modelName = config.modelName
        if (typeof config.apiKey === 'string') updates.apiKey = config.apiKey
        if (typeof config.baseURL === 'string') updates.baseURL = config.baseURL
        if (typeof config.maxTokens === 'number') updates.maxTokens = config.maxTokens
        if (config.reasoningEffort && ['low', 'medium', 'high'].includes(config.reasoningEffort)) {
          updates.reasoningEffort = config.reasoningEffort
        }
        const current = useSettingsStore.getState().model
        const next = { ...current, ...updates }
        if (!sameEndpoint(current, next) && updates.apiKey === undefined) updates.apiKey = ''
        setModel({ ...updates, activePresetId: null })
      } catch (err) {
        console.error('[Settings] Failed to import model config:', err)
      }
    }
    input.click()
  }, [setModel])

  // Scroll to section
  const scrollToSection = useCallback((sectionId: string) => {
    setActiveSection(sectionId)
    const el = sectionRefs.current[sectionId]
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  }, [])

  // Intersection observer for active section tracking
  useEffect(() => {
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setActiveSection(entry.target.id.replace('section-', ''))
          }
        }
      },
      { root: contentRef.current, rootMargin: '-20% 0px -70% 0px', threshold: 0 }
    )

    for (const section of NAV_SECTIONS) {
      const el = sectionRefs.current[section.id]
      if (el) observer.observe(el)
    }

    return () => observer.disconnect()
  }, [])

  // Filter sections by search
  const filteredSections = useMemo(() => {
    if (!searchQuery.trim()) return NAV_SECTIONS
    const q = searchQuery.toLowerCase()
    return NAV_SECTIONS.filter(
      (s) =>
        s.label.toLowerCase().includes(q) ||
        s.keywords.some((k) => k.includes(q))
    )
  }, [searchQuery])

  // Test a snapshot of the active connection so results follow the connection that was tested.
  const handleTestConnection = async () => {
    const connection = normalizeConnection(model)
    const issue = validateConnection(connection)
    if (issue) {
      setConnectionTest({ connection, status: 'error', issue })
      return
    }
    setConnectionTest({ connection, status: 'testing' })
    try {
      const ok = await requestModelConnectionTest(connection)
      setConnectionTest(current => current?.connection === connection
        ? { connection, status: ok ? 'success' : 'error' } : current)
    } catch {
      setConnectionTest(current => current?.connection === connection
        ? { connection, status: 'error' } : current)
    }
  }

  return (
    <div className="flex h-full w-full flex-col overflow-hidden">
      {/* === Header: Title + Search === */}
      <div className="shrink-0 border-b border-[color:var(--settings-line)]">
        {/* Title bar */}
        <div className="flex h-14 items-center gap-3 px-5">
          <span className="text-sm font-medium text-text-primary">{t.settings.title}</span>
          <div className="flex-1" />
          {/* Save status indicator */}
          <div className="flex items-center gap-1.5 text-xs">
            {saveStatus === 'saving' && (
              <>
                <Loader2 className="w-3 h-3 text-text-muted animate-spin" />
                <span className="text-text-muted">{t.settings.saving}</span>
              </>
            )}
            {saveStatus === 'saved' && (
              <>
                <CheckCircle2 className="w-3 h-3 text-accent-success" />
                <span className="text-accent-success">{t.settings.saved}</span>
              </>
            )}
            {saveStatus === 'error' && (
              <>
                <AlertCircle className="w-3 h-3 text-accent-danger" />
                <span className="text-accent-danger">{t.settings.saveFailed}</span>
              </>
            )}
          </div>
          <CloseButton size="large" onClick={onClose} autoFocus />
        </div>

        {/* Search bar — mirrors VSCode's settings search */}
        <div className="px-5 pb-3">
          <div className="relative max-w-[600px]">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-text-muted" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t.settings.searchPlaceholder}
              className="
                w-full h-[30px] pl-8 pr-8 text-sm
                bg-bg-tertiary text-text-primary
                border border-[color:var(--settings-line)] rounded-md
                outline-none
                focus:border-accent-primary
                placeholder:text-text-muted
                transition-colors
              "
              spellCheck={false}
            />
            {searchQuery && (
              <button
                onClick={() => setSearchQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 text-text-muted hover:text-text-secondary transition-colors"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* === Body: Nav + Content === */}
      <div className="flex-1 flex overflow-hidden">
        {/* Left navigation — VSCode's Table of Contents */}
        <nav className="w-[144px] shrink-0 overflow-y-auto border-r border-[color:var(--settings-line)] px-2 py-3 sm:w-[180px]">
          {filteredSections.map((section) => {
            const isActive = activeSection === section.id
            const Icon = section.icon
            return (
              <button
                key={section.id}
                onClick={() => scrollToSection(section.id)}
                className={`
                  w-full flex items-center gap-2.5 px-2.5 py-2 rounded-md text-left
                  transition-all duration-100 group relative
                  ${isActive
                    ? 'bg-accent-primary/10 text-accent-primary'
                    : 'text-text-secondary hover:text-text-primary hover:bg-bg-hover'
                  }
                `}
              >
                {isActive && (
                  <div className="absolute left-0 top-1/2 -translate-y-1/2 w-[2px] h-4 bg-accent-primary rounded-r-full" />
                )}
                <Icon className="w-4 h-4 shrink-0" strokeWidth={isActive ? 2 : 1.5} />
                <span className="text-[13px] font-medium">{(t.settings as any)[section.id] ?? section.label}</span>
              </button>
            )
          })}
        </nav>

        {/* Right content — scrollable settings list */}
        <div
          ref={contentRef}
          className="flex-1 overflow-y-auto px-6 py-4"
          style={{ scrollbarWidth: 'thin', scrollbarColor: 'var(--text-muted) transparent' }}
        >
          <div className="max-w-[700px]">
            {/* 模型配置 */}
            {filteredSections.some((s) => s.id === 'model') && (
              <div
                id="section-model"
                ref={(el) => { sectionRefs.current['model'] = el }}
              >
                <SettingSection title={t.settings.modelConfig}>
                  <div className="mb-3 space-y-2 py-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-sm font-medium">{t.settings.savedProviders}</h3>
                      <button type="button" onClick={() => setAddingProvider(value => !value)}
                        aria-expanded={addingProvider}
                        aria-controls={addingProvider ? 'provider-setup' : undefined}
                        className="flex h-8 items-center gap-1.5 rounded-lg bg-accent-primary/15 px-3 text-xs font-medium text-accent-primary hover:bg-accent-primary/25">
                        <Plus className="size-4" aria-hidden="true" />{t.settings.addProvider}
                      </button>
                    </div>
                    {presets.length === 0 && !addingProvider && (
                      <p className="text-xs text-text-muted">{t.settings.noSavedProviders}</p>
                    )}
                    {addingProvider && <ProviderSetup onSave={saveProvider} onClose={() => setAddingProvider(false)} />}
                    <div className="space-y-1.5">
                      {presets.map(preset => {
                        const provider = matchProvider(preset)
                        const icon = provider ? iconMap[provider.id] : null
                        const active = activePreset?.id === preset.id
                        return (
                          <div key={preset.id} className={`flex min-h-11 items-center gap-1 rounded-lg border px-2 ${active ? 'border-[color:var(--settings-active-line)] bg-accent-primary/10' : 'border-[color:var(--settings-line)] bg-bg-secondary/45'}`}>
                            <button type="button" onClick={() => loadPreset(preset)} aria-pressed={active}
                              className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-2 text-left hover:bg-bg-hover/60">
                              {icon ? <span className="size-5 shrink-0 [&>svg]:w-full [&>svg]:h-full"
                                aria-hidden="true" dangerouslySetInnerHTML={{ __html: icon }} />
                                : <Server className="size-5 shrink-0 text-text-muted" aria-hidden="true" />}
                              <span className="min-w-0 flex-1">
                                <span className="block truncate text-sm font-medium">{preset.name}</span>
                                <span className="block truncate text-xs text-text-muted">{preset.modelName}</span>
                              </span>
                              {active && <span className="shrink-0 text-xs text-accent-primary">
                                {edited ? t.settings.providerEdited : t.settings.providerActive}
                              </span>}
                            </button>
                            <button type="button" onClick={() => exportPreset(preset)}
                              aria-label={t.settings.exportConfig} title={t.settings.exportConfig}
                              className="grid size-7 shrink-0 place-items-center rounded-full text-text-muted hover:bg-bg-hover hover:text-text-primary">
                              <Download className="size-3.5" aria-hidden="true" />
                            </button>
                            <CloseButton size="compact" aria-label={t.settings.deletePreset}
                              onClick={() => deletePreset(preset.id)} />
                          </div>
                        )
                      })}
                    </div>
                  </div>
                  <h3 className="border-y border-[color:var(--settings-line)] py-2 text-sm font-medium">
                    {t.settings.activeConnection}
                    <span className="ml-2 text-xs font-normal text-text-muted">{provider?.label ?? t.settings.custom}</span>
                  </h3>

                  {/* Protocol Type */}
                  <SettingItem
                    id="model-protocol"
                    label={t.settings.protocol}
                    description={t.settings.protocolDesc}
                  >
                    <SettingSelect
                      id="model-protocol"
                      value={model.protocol}
                      onChange={(v) => updateEndpoint({ protocol: v as ProtocolType })}
                      options={PROTOCOL_OPTIONS.map((p) => ({
                        value: p.value,
                        label: p.label,
                      }))}
                      className="w-full sm:min-w-[240px]"
                    />
                  </SettingItem>

                  {/* Base URL */}
                  <SettingItem
                    id="model-baseurl"
                    label={t.settings.baseURL}
                    description={t.settings.baseURLDesc}
                  >
                    <SettingInput
                      id="model-baseurl"
                      value={model.baseURL}
                      onChange={(v) => updateEndpoint({ baseURL: v })}
                      placeholder={
                        model.protocol === 'openai' ? 'https://api.openai.com/v1' : 'https://api.anthropic.com/v1'
                      }
                    />
                  </SettingItem>

                  {/* API Key */}
                  <SettingItem
                    id="model-apikey"
                    label={t.settings.apiKey}
                    description={t.settings.apiKeyDesc}
                  >
                    <SettingInput
                      id="model-apikey"
                      type="password"
                      value={model.apiKey}
                      onChange={(v) => setModel({ apiKey: v })}
                      placeholder="sk-..."
                    />
                  </SettingItem>

                  {/* Model Name */}
                  <SettingItem
                    id="model-name"
                    label={t.settings.modelName}
                    description={t.settings.modelNameDesc}
                  >
                    <SettingInput
                      id="model-name"
                      value={model.modelName}
                      onChange={(v) => setModel({ modelName: v })}
                      placeholder={model.protocol === 'openai' ? 'e.g., gpt-4o, deepseek-v4-flash' : 'e.g., claude-3-5-sonnet, MiniMax-M2.7'}
                    />
                  </SettingItem>

                  {/* Test Connection */}
                  <SettingItem
                    id="model-test"
                    label={t.settings.testConnection}
                    description={t.settings.testConnectionDesc}
                  >
                    <button
                      onClick={handleTestConnection}
                      disabled={displayedTestStatus === 'testing'}
                      className="
                        h-[30px] px-4 text-sm font-medium rounded
                        bg-accent-primary/15 text-accent-primary
                        hover:bg-accent-primary/25
                        disabled:opacity-50 disabled:cursor-not-allowed
                        transition-colors
                        flex items-center gap-2
                      "
                    >
                      {displayedTestStatus === 'testing' && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                      {displayedTestStatus === 'success' && <CheckCircle2 className="w-3.5 h-3.5 text-accent-success" />}
                      {displayedTestStatus === 'error' && <AlertCircle className="w-3.5 h-3.5 text-accent-danger" />}
                      {displayedTestStatus === 'idle' && t.settings.testConnection}
                      {displayedTestStatus === 'testing' && t.settings.testing}
                      {displayedTestStatus === 'success' && t.settings.connected}
                      {displayedTestStatus === 'error' && (currentTest?.issue ? t.settings[currentTest.issue] : t.settings.testFailed)}
                    </button>
                  </SettingItem>

                  <div className="flex flex-wrap items-center gap-2 py-3">
                    {edited && (
                      <button type="button" onClick={updateActivePreset} disabled={!!validateConnection(model)}
                        className="flex h-8 items-center gap-1.5 rounded-lg bg-accent-primary/15 px-3 text-xs font-medium text-accent-primary hover:bg-accent-primary/25 disabled:opacity-45">
                        <CheckCircle2 className="size-3.5" />{t.settings.updatePreset}
                      </button>
                    )}
                    <div className="ml-auto flex gap-2">
                      <button type="button" onClick={importModelConfig}
                        className="flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs text-text-secondary hover:bg-bg-hover">
                        <Upload className="size-3.5" />{t.settings.importConfig}
                      </button>
                      <button type="button" onClick={exportModelConfig}
                        className="flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs text-text-secondary hover:bg-bg-hover">
                        <Download className="size-3.5" />{t.settings.exportConfig}
                      </button>
                    </div>
                  </div>
                </SettingSection>

                <SettingSection title={t.settings.modelParams}>
                  {/* Max Tokens */}
                  <SettingItem
                    id="model-maxtokens"
                    label={t.settings.maxTokens}
                    description={t.settings.maxTokensDesc}
                  >
                    <SettingNumber
                      id="model-maxtokens"
                      value={model.maxTokens}
                      onChange={(v) => setModel({ maxTokens: v })}
                      min={256}
                      max={200000}
                      step={256}
                    />
                  </SettingItem>

                  {/* Reasoning Effort */}
                  <SettingItem
                    id="model-reasoning"
                    label={t.settings.reasoningEffort}
                    description={t.settings.reasoningEffortDesc}
                  >
                    <SettingSelect
                      id="model-reasoning"
                      value={model.reasoningEffort}
                      onChange={(v) => setModel({ reasoningEffort: v as 'low' | 'medium' | 'high' })}
                      options={[
                        { value: 'low', label: t.settings.reasoningLow },
                        { value: 'medium', label: t.settings.reasoningMedium },
                        { value: 'high', label: t.settings.reasoningHigh },
                      ]}
                    />
                  </SettingItem>
                </SettingSection>
              </div>
            )}

            {/* Agent 配置 */}
            {filteredSections.some((s) => s.id === 'agent') && (
              <div
                id="section-agent"
                ref={(el) => { sectionRefs.current['agent'] = el }}
              >
                <SettingSection title={t.settings.agentBehavior}>
                  {/* Max Consecutive Mistakes */}
                  <SettingItem
                    id="agent-maxmistakes"
                    label={t.settings.maxConsecutiveMistakes}
                    description={t.settings.maxConsecutiveMistakesDesc}
                  >
                    <SettingSlider
                      id="agent-maxmistakes"
                      value={agent.maxConsecutiveMistakes}
                      onChange={(v) => setAgent({ maxConsecutiveMistakes: v })}
                      min={1}
                      max={10}
                      step={1}
                    />
                  </SettingItem>

                  {/* Code Execution Timeout */}
                  <SettingItem
                    id="agent-timeout"
                    label={t.settings.timeout}
                    description={t.settings.timeoutDesc}
                  >
                    <SettingNumber
                      id="agent-timeout"
                      value={agent.codeExecutionTimeout}
                      onChange={(v) => setAgent({ codeExecutionTimeout: v })}
                      min={10}
                      max={600}
                      step={10}
                    />
                  </SettingItem>

                  {/* Require Confirmation */}
                  <SettingItem
                    id="agent-confirm"
                    label={t.settings.requireConfirmation}
                    description={t.settings.requireConfirmationDesc}
                  >
                    <SettingCheckbox
                      id="agent-confirm"
                      checked={agent.requireConfirmation}
                      onChange={(v) => setAgent({ requireConfirmation: v })}
                    />
                  </SettingItem>

                  {/* Auto Render Results */}
                  <SettingItem
                    id="agent-autorender"
                    label={t.settings.autoRenderResults}
                    description={t.settings.autoRenderResultsDesc}
                  >
                    <SettingCheckbox
                      id="agent-autorender"
                      checked={agent.autoRenderResults}
                      onChange={(v) => setAgent({ autoRenderResults: v })}
                    />
                  </SettingItem>

                  {/* Auto Condense */}
                  <SettingItem
                    id="agent-condense"
                    label={t.settings.autoCondenseContext}
                    description={t.settings.autoCondenseContextDesc}
                  >
                    <SettingCheckbox
                      id="agent-condense"
                      checked={agent.useAutoCondense}
                      onChange={(v) => setAgent({ useAutoCondense: v })}
                    />
                  </SettingItem>

                </SettingSection>

                <SettingSection title={t.settings.customInstructions}>
                  {/* Custom Instructions */}
                  <SettingItem
                    id="agent-instructions"
                    label={t.settings.customInstructions}
                    description={t.settings.customInstructionsDesc}
                  >
                    <SettingTextArea
                      id="agent-instructions"
                      value={agent.customInstructions}
                      onChange={async (v) => {
                        const trimmed = v.slice(0, 2000)
                        setAgent({ customInstructions: trimmed })
                        try {
                          await pythonClient.send('user_instructions.set', { content: trimmed })
                        } catch (e) {
                          console.warn('[Settings] user_instructions.set failed:', e)
                        }
                      }}
                      placeholder="[user] Default to Chinese.&#10;[user] Use CGCS2000 (EPSG:4490).&#10;[agent] User prefers seaborn for charts."
                      rows={8}
                    />
                    <div className="text-[10px] text-text-muted mt-1 text-right">
                      {agent.customInstructions.length} / 2000
                    </div>
                  </SettingItem>
                </SettingSection>
              </div>
            )}

            {/* 外观设置 */}
            {filteredSections.some((s) => s.id === 'appearance') && (
              <div
                id="section-appearance"
                ref={(el) => { sectionRefs.current['appearance'] = el }}
              >
                <SettingSection title={t.settings.appearance}>
                  {/* Theme */}
                  <SettingItem
                    id="appearance-theme"
                    label={t.settings.theme}
                    description={t.settings.themeDesc}
                  >
                    <SettingSelect
                      id="appearance-theme"
                      value={appearance.theme}
                      onChange={(v) => setAppearance({ theme: v as 'dark' | 'light' | 'system' })}
                      options={[
                        { value: 'dark', label: t.settings.themeDark },
                        { value: 'light', label: t.settings.themeLight },
                        { value: 'system', label: t.settings.themeSystem },
                      ]}
                    />
                  </SettingItem>

                  {/* Language */}
                  <SettingItem
                    id="appearance-language"
                    label={t.settings.language}
                    description={t.settings.languageDesc}
                  >
                    <SettingSelect
                      id="appearance-language"
                      value={appearance.language}
                      onChange={(v) => setAppearance({ language: v as 'en' | 'zh' })}
                      options={[
                        { value: 'en', label: 'English' },
                        { value: 'zh', label: '中文' },
                      ]}
                    />
                  </SettingItem>

                  {/* Basemap Source */}
                  <SettingItem
                    id="appearance-basemap"
                    label={t.settings.basemap}
                    description={t.settings.basemapDesc}
                  >
                    <SettingSelect
                      id="appearance-basemap"
                      value={appearance.basemapId}
                      onChange={(v) => {
                        setAppearance({ basemapId: v })
                        // Also update the live map basemap
                        const basemap = BUILTIN_BASEMAPS.find((b) => b.id === v)
                        if (basemap) {
                          useMapStore.getState().setBasemap(basemap)
                        }
                      }}
                      options={BUILTIN_BASEMAPS.map((b) => ({
                        value: b.id,
                        label: b.name,
                      }))}
                      className="w-full sm:min-w-[240px]"
                    />
                  </SettingItem>

                  {/* Map Labels */}
                  <SettingItem
                    id="appearance-map-labels"
                    label={t.settings.showMapLabels}
                    description={t.settings.showMapLabelsDesc}
                  >
                    <SettingCheckbox
                      id="appearance-map-labels"
                      checked={appearance.showMapLabels}
                      onChange={(checked) => {
                        // 1. Persist to settingsStore
                        setAppearance({ showMapLabels: checked })

                        // 2. Update map immediately
                        const store = useMapStore.getState()
                        store.setLabelsVisible(checked)
                        const currentBasemap = store.basemap
                        if (currentBasemap.type === 'raster-tiles') {
                          const targetId = checked ? 'carto-voyager' : 'carto-voyager-nolabels'
                          const target = BUILTIN_BASEMAPS.find((b) => b.id === targetId)
                          if (target && target.id !== currentBasemap.id) {
                            store.setBasemap(target)
                          }
                          return
                        }
                        const currentId = currentBasemap.id
                        if (!checked) {
                          const noLabelsId = currentId + '-nolabels'
                          const noLabelsBasemap = BUILTIN_BASEMAPS.find((b) => b.id === noLabelsId)
                          if (noLabelsBasemap) {
                            store.setBasemap(noLabelsBasemap)
                            return
                          }
                        } else if (currentId.endsWith('-nolabels')) {
                          const withLabelsId = currentId.replace('-nolabels', '')
                          const withLabelsBasemap = BUILTIN_BASEMAPS.find((b) => b.id === withLabelsId)
                          if (withLabelsBasemap) {
                            store.setBasemap(withLabelsBasemap)
                            return
                          }
                        }
                        // Fallback: toggle symbol layers directly via MapEngine
                        const map = mapEngine.getMap()
                        if (map) {
                          if (map.isStyleLoaded()) {
                            mapEngine.setLabelsVisible(checked)
                          } else {
                            map.once('style.load', () => {
                              mapEngine.setLabelsVisible(checked)
                            })
                          }
                        }
                      }}
                      label={t.settings.showMapLabels}
                    />
                  </SettingItem>

                  {/* Custom Tile URL */}
                  <SettingItem
                    id="appearance-custom-tile"
                    label={t.settings.customTileUrl}
                    description={t.settings.customTileUrlDesc}
                  >
                    <SettingInput
                      id="appearance-custom-tile"
                      value={appearance.customTileUrl}
                      onChange={(v) => {
                        setAppearance({ customTileUrl: v })
                        if (v.trim()) {
                          useMapStore.getState().setBasemap({
                            id: 'custom',
                            name: 'Custom Tiles',
                            type: 'raster-tiles',
                            url: v.trim(),
                          })
                        }
                      }}
                      placeholder="https://tile.example.com/{z}/{x}/{y}.png"
                    />
                  </SettingItem>
                </SettingSection>
              </div>
            )}

            {/* Python 环境 */}
            {filteredSections.some((s) => s.id === 'python') && (
              <div
                id="section-python"
                ref={(el) => { sectionRefs.current['python'] = el }}
              >
                <SettingSection title={t.settings.pythonEnv}>
                  {/* Backend Status */}
                  <SettingItem
                    id="python-backend-status"
                    label={t.settings.pythonStatus}
                    description={t.settings.pythonStatusDesc}
                  >
                    <div className="flex items-center gap-3">
                      <div className="flex items-center gap-1.5">
                        {pythonBackendStatus === 'ready' && (
                          <>
                            <CheckCircle2 className="w-3.5 h-3.5 text-accent-success" />
                            <span className="text-sm text-accent-success">{t.settings.statusReady}</span>
                          </>
                        )}
                        {pythonBackendStatus === 'starting' && (
                          <>
                            <Loader2 className="w-3.5 h-3.5 text-accent-warning animate-spin" />
                            <span className="text-sm text-accent-warning">{t.settings.statusStarting}</span>
                          </>
                        )}
                        {pythonBackendStatus === 'stopped' && (
                          <>
                            <div className="w-2 h-2 rounded-full bg-text-muted" />
                            <span className="text-sm text-text-muted">{t.settings.statusStopped}</span>
                          </>
                        )}
                        {pythonBackendStatus === 'error' && (
                          <>
                            <AlertCircle className="w-3.5 h-3.5 text-accent-danger" />
                            <span className="text-sm text-accent-danger">{t.settings.statusError}</span>
                          </>
                        )}
                      </div>
                      <button
                        onClick={handleRestartPython}
                        disabled={pythonRestarting || pythonBackendStatus === 'starting'}
                        className="
                          h-[30px] px-3 text-sm font-medium rounded
                          bg-accent-primary/15 text-accent-primary
                          hover:bg-accent-primary/25
                          disabled:opacity-50 disabled:cursor-not-allowed
                          transition-colors
                          flex items-center gap-1.5
                        "
                      >
                        {pythonRestarting ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <RotateCcw className="w-3.5 h-3.5" />
                        )}
                        {pythonRestarting ? t.settings.restarting : t.settings.restart}
                      </button>
                    </div>
                  </SettingItem>

                  {/* Error message */}
                  {pythonBackendStatus === 'error' && pythonBackendError && (
                    <div className="ml-0 mb-2 px-3 py-2 rounded bg-accent-danger/10 text-xs text-accent-danger break-all">
                      {pythonBackendError}
                    </div>
                  )}
                </SettingSection>
              </div>
            )}

            {/* Bottom spacer */}
            <div className="h-20" />
          </div>
        </div>
      </div>
    </div>
  )
}
