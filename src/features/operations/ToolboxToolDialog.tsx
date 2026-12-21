import { CloseButton } from '@/components/CloseButton'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { pythonClient } from '@/services/pythonClient'
import { useT } from '@/i18n'
import { ToolboxToolIcon } from './ToolboxIcons'

interface ToolDetail {
  description?: string
  preference_fields?: Record<string, string[]>
  user_preferences?: { choices: Record<string, string>; prompt: string }
}

const OPTION_LABELS: Record<string, string> = {
  dbscan: 'DBSCAN',
  hdbscan: 'HDBSCAN',
  kmeans: 'K-Means',
  optics: 'OPTICS',
  geojson: 'GeoJSON',
  shp: 'Shapefile',
  gpkg: 'GeoPackage',
}

export function ToolboxToolDialog({ id, name, description, workspacePath, onClose }: {
  id: string
  name: string
  description?: string
  workspacePath: string
  onClose: () => void
}) {
  const t = useT().operations
  const dialog = useRef<HTMLDialogElement>(null)
  const [details, setDetails] = useState<ToolDetail>()
  const [choices, setChoices] = useState<Record<string, string>>({})
  const [prompt, setPrompt] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const fields = Object.entries(details?.preference_fields ?? {})
  const labels: Record<string, string> = {
    method: t.preferredAlgorithm,
    kernel: t.preferredKernel,
    output_format: t.preferredFormat,
  }

  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => element?.close()
  }, [])

  useEffect(() => {
    setDetails(undefined)
    setError('')
    let active = true
    void pythonClient.send<{ operation: ToolDetail }>('rpc.operations.get', {
      operation_id: id, workspace_path: workspacePath, include_readme: false,
    }, 20000).then(({ operation }) => {
      if (!active) return
      setDetails(operation)
      setChoices(operation.user_preferences?.choices ?? {})
      setPrompt(operation.user_preferences?.prompt ?? '')
    }).catch(cause => { if (active) setError(String(cause)) })
    return () => { active = false }
  }, [id, workspacePath])

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const element = dialog.current
    setError('')
    setSaving(true)
    try {
      await pythonClient.send('rpc.operations.preferences.set', {
        operation_id: id,
        workspace_path: workspacePath,
        choices: Object.fromEntries(Object.entries(choices).filter(([, value]) => value !== '')),
        prompt,
      }, 20000)
      if (element?.open) onClose()
    } catch (cause) {
      if (element?.open) setError(String(cause))
    } finally {
      if (element?.open) setSaving(false)
    }
  }

  const fieldClass = 'w-full rounded-lg border border-border/60 bg-bg-primary/40 px-2.5 py-1.5 text-xs outline-none focus:border-accent-primary'
  const introduction = details?.description || description

  return createPortal(
    <dialog ref={dialog} aria-label={name} onCancel={(event) => { event.preventDefault(); onClose() }}
      className="toolbox-dialog scrollbar-none app-region-no-drag m-auto max-h-[min(90dvh,480px)] w-[min(92vw,480px)] overflow-y-auto rounded-2xl p-0 text-text-primary">
      <header className="flex items-center gap-2 border-b border-border/60 px-4 py-3">
        <ToolboxToolIcon size={17} className="shrink-0 text-accent-primary" />
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{name}</h2>
        <CloseButton autoFocus type="button" onClick={onClose} aria-label={t.close} />
      </header>
      <form onSubmit={(event) => void save(event)} className="space-y-3 p-4">
        {introduction && <p className="break-words text-xs leading-relaxed text-text-secondary">{introduction}</p>}
        {details && (
          <fieldset disabled={saving} className="space-y-2">
            {fields.map(([key, options]) => (
              <label key={key} className="block space-y-1 text-xs">
                <span>{labels[key] ?? key}</span>
                <select className={fieldClass} value={choices[key] ?? ''}
                  onChange={event => setChoices(previous => ({ ...previous, [key]: event.target.value }))}>
                  <option value="">{t.noPreference}</option>
                  {options.map(option => <option key={option} value={option}>{OPTION_LABELS[option] ?? option}</option>)}
                </select>
              </label>
            ))}
            <label className="block space-y-1 text-xs">
              <span>{t.customPrompt}</span>
              <textarea className={`${fieldClass} scrollbar-none resize-none`} rows={3} maxLength={2000}
                value={prompt} placeholder={t.customPromptPlaceholder}
                onChange={event => setPrompt(event.target.value)} />
            </label>
          </fieldset>
        )}
        {error && <p role="alert" className="break-words text-xs text-accent-danger">{error}</p>}
        {details && <footer className="flex justify-end">
          <button type="submit" disabled={saving}
            className="rounded-lg bg-accent-primary/15 px-4 py-1.5 text-xs font-medium text-accent-primary hover:bg-accent-primary/25 disabled:opacity-50">
            {saving ? t.savingPreferences : t.savePreferences}
          </button>
        </footer>}
      </form>
    </dialog>,
    document.body,
  )
}
