import { useCallback, useEffect, useState } from 'react'
import { ChevronRight, RefreshCw, Search } from 'lucide-react'
import { pythonClient } from '@/services/pythonClient'
import { useAssetStore } from '@/stores/assetStore'
import { useT } from '@/i18n'
import { ToolboxToolDialog } from './ToolboxToolDialog'
import { ToolboxFolderIcon, ToolboxToolIcon } from './ToolboxIcons'

interface ToolSummary {
  id: string
  name?: string
  description?: string
  toolbox?: { category: string; subcategory: string }
}

export function OperationsPanel() {
  const t = useT().operations
  const workspacePath = useAssetStore((state) => state.workspacePath)
  const [query, setQuery] = useState('')
  const [tools, setTools] = useState<ToolSummary[]>([])
  const [selected, setSelected] = useState<ToolSummary>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const groups = [
    { id: 'spatial', title: t.spatial, folders: [
      { id: 'projection', title: t.projection }, { id: 'geometry', title: t.geometry }, { id: 'overlay', title: t.overlay },
      { id: 'proximity', title: t.proximity }, { id: 'filter', title: t.filter }, { id: 'join', title: t.join },
      { id: 'statistics', title: t.statistics }, { id: 'conversion', title: t.conversion },
    ] },
    { id: 'raster', title: t.raster, folders: [
      { id: 'projection', title: t.projection }, { id: 'processing', title: t.processing },
      { id: 'statistics', title: t.statistics }, { id: 'terrain', title: t.terrain },
    ] },
    { id: 'custom', title: t.custom, folders: [
      { id: 'density', title: t.density }, { id: 'clustering', title: t.clustering },
      { id: 'conversion', title: t.conversion }, { id: 'other', title: t.other },
    ] },
  ]

  const refresh = useCallback(async () => {
    if (!workspacePath) return
    setLoading(true)
    setError('')
    try {
      const result = await pythonClient.send<{ operations?: ToolSummary[] }>('rpc.operations.list', {
        workspace_path: workspacePath, limit: 200,
      }, 20000)
      if (useAssetStore.getState().workspacePath === workspacePath) setTools(result.operations ?? [])
    } catch (cause) {
      if (useAssetStore.getState().workspacePath === workspacePath) setError(String(cause))
    } finally {
      if (useAssetStore.getState().workspacePath === workspacePath) setLoading(false)
    }
  }, [workspacePath])

  useEffect(() => {
    setTools([])
    setSelected(undefined)
    void refresh()
  }, [refresh])

  const queryText = query.trim().toLocaleLowerCase()
  const visibleTools = tools.filter(tool => [tool.name, tool.id, tool.description]
    .some(value => value?.toLocaleLowerCase().includes(queryText)))
  const groupOf = (tool: ToolSummary) => groups.find(group => group.id === tool.toolbox?.category) ?? groups[2]
  const folderOf = (tool: ToolSummary) => {
    const group = groupOf(tool)
    return group.folders.find(folder => folder.id === tool.toolbox?.subcategory)?.id ?? group.folders[group.folders.length - 1].id
  }

  return (
    <div className="flex h-full flex-col overflow-hidden select-none">
      <header className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-3">
        <ToolboxFolderIcon size={14} className="shrink-0 text-text-muted" />
        <span className="flex-1 text-xs font-semibold text-text-secondary">{t.title}</span>
        <button type="button" onClick={() => void refresh()} title={t.refresh} aria-label={t.refresh}
          className="rounded p-1 text-text-muted hover:bg-bg-hover hover:text-text-primary">
          <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
        </button>
      </header>
      <div className="flex items-center gap-1.5 px-3 py-1.5">
        <Search size={13} className="shrink-0 text-text-muted" />
        <input value={query} onChange={event => setQuery(event.target.value)} placeholder={t.searchPlaceholder}
          aria-label={t.searchPlaceholder} className="min-w-0 flex-1 bg-transparent text-xs outline-none" />
      </div>
      {!workspacePath ? <p className="p-3 text-xs text-text-muted">{t.noWorkspaceHint}</p> : (
        <div className="min-h-0 flex-1 overflow-auto px-1">
          {error && <p role="alert" className="px-2 py-1 text-xs text-accent-danger">{error}</p>}
          {groups.map(group => {
            const groupTools = visibleTools.filter(tool => groupOf(tool).id === group.id)
            if (queryText && !groupTools.length) return null
            return (
              <details key={`${group.id}:${Boolean(queryText)}`} open={Boolean(queryText) || group.id === 'custom'}>
                <summary className="toolbox-row list-none gap-1.5 px-2 font-medium">
                  <ChevronRight size={12} className="toolbox-chevron shrink-0 text-text-muted" />
                  <ToolboxFolderIcon size={14} className="shrink-0 text-accent-primary" />
                  <span className="truncate">{group.title}</span>
                </summary>
                {group.folders.map(folder => {
                  const rows = groupTools.filter(tool => folderOf(tool) === folder.id)
                  if (queryText && !rows.length) return null
                  return (
                    <details key={folder.id} open={Boolean(queryText) || rows.length > 0}>
                      <summary className="toolbox-row list-none gap-1.5 pl-6 pr-2">
                        <ChevronRight size={12} className="toolbox-chevron shrink-0 text-text-muted" />
                        <ToolboxFolderIcon size={14} className="shrink-0 text-text-muted" />
                        <span className="truncate">{folder.title}</span>
                      </summary>
                      {rows.map(tool => (
                        <button key={tool.id} type="button" onClick={() => setSelected(tool)}
                          title={tool.description || tool.name} className="toolbox-row gap-2 pl-12 pr-2 text-left">
                          <ToolboxToolIcon size={14} className="shrink-0 text-text-muted" />
                          <span className="truncate">{tool.name || tool.id}</span>
                        </button>
                      ))}
                    </details>
                  )
                })}
              </details>
            )
          })}
          {queryText && !visibleTools.length && !loading && <p className="px-2 py-1 text-xs text-text-muted">{t.empty}</p>}
        </div>
      )}
      {selected && workspacePath && <ToolboxToolDialog key={`${workspacePath}:${selected.id}`} id={selected.id} description={selected.description}
        name={selected.name || selected.id} workspacePath={workspacePath} onClose={() => setSelected(undefined)} />}
    </div>
  )
}
