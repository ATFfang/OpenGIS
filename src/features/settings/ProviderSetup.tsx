import { useState } from 'react'
import { Check, ChevronDown, CircleAlert, KeyRound, Loader2, Server } from 'lucide-react'
import { CloseButton } from '@/components/CloseButton'
import { useT } from '@/i18n'
import { PROVIDERS, iconMap } from './providerMap'
import {
  isLocalConnection, newConnectionDraft, sameConnection, sameEndpoint, validateConnection, type ConnectionDraft,
} from './modelConnection'
import { requestModelConnectionTest } from './testModelConnection'

export function ProviderSetup({ onSave, onClose }: {
  onSave: (connection: ConnectionDraft) => void
  onClose: () => void
}) {
  const t = useT().settings
  const [draft, setDraft] = useState<ConnectionDraft>(() => newConnectionDraft())
  const [connectionExpanded, setConnectionExpanded] = useState(true)
  const [showErrors, setShowErrors] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const [test, setTest] = useState<{ draft: ConnectionDraft; status: 'testing' | 'success' | 'error' }>()
  const template = PROVIDERS.find(provider => provider.id === draft.templateId)
  const icon = template && iconMap[template.id]
  const local = isLocalConnection(draft.baseURL.trim())
  const issue = showErrors ? validateConnection(draft, true) : undefined
  const nameMissing = submitted && !draft.name.trim()
  const testStatus = test && sameConnection(test.draft, draft) ? test.status : undefined
  const connectionLabel = draft.protocol === 'anthropic' ? t.anthropicProtocol : t.openaiProtocol
  const update = (patch: Partial<ConnectionDraft>) => setDraft(current => {
    const next = { ...current, ...patch }
    return sameEndpoint(current, next) ? next : { ...next, apiKey: '' }
  })

  const selectTemplate = (id: string) => {
    if (id === draft.templateId) return
    const provider = PROVIDERS.find(item => item.id === id)
    setDraft(newConnectionDraft(provider))
    setConnectionExpanded(!provider?.baseURL)
    setShowErrors(false)
    setSubmitted(false)
    setTest(undefined)
  }

  const validate = () => {
    setShowErrors(true)
    const problem = validateConnection(draft, true)
    if (problem === 'invalidEndpoint') setConnectionExpanded(true)
    return !problem
  }

  const testDraft = async () => {
    if (!validate()) return
    const snapshot = draft
    setTest({ draft: snapshot, status: 'testing' })
    let ok = false
    try { ok = await requestModelConnectionTest(snapshot) } catch { /* Show the failure below. */ }
    setTest(current => current?.draft === snapshot ? { draft: snapshot, status: ok ? 'success' : 'error' } : current)
  }

  return (
    <form id="provider-setup" className="provider-setup"
      onSubmit={event => {
        event.preventDefault()
        setSubmitted(true)
        if (validate() && draft.name.trim()) onSave(draft)
      }}>
      <header className="provider-setup-header">
        <span className="provider-setup-mark" aria-hidden="true">
          {icon ? <span className="block size-4 [&>svg]:size-full" dangerouslySetInnerHTML={{ __html: icon }} />
            : <Server className="size-4" />}
        </span>
        <h3 className="min-w-0 flex-1 truncate text-sm font-semibold text-text-primary">{t.addProvider}</h3>
        <CloseButton size="compact" onClick={onClose} />
      </header>

      <div className="provider-setup-body">
        <label className="provider-setup-field">
          <span>{t.providerTemplate}</span>
          <span className="provider-setup-select">
            <select id="provider-template" value={draft.templateId} onChange={event => selectTemplate(event.target.value)}>
              <option value="custom">{t.custom}</option>
              {PROVIDERS.map(provider => <option key={provider.id} value={provider.id}>{provider.label}</option>)}
            </select>
            <ChevronDown className="size-3.5" aria-hidden="true" />
          </span>
        </label>

        <div className="provider-setup-fields">
          <label className="provider-setup-field">
            <span>{t.presetName}</span>
            <input value={draft.name} aria-invalid={nameMissing}
              onChange={event => update({ name: event.target.value })} />
          </label>
          <label className="provider-setup-field">
            <span>{t.modelName}</span>
            <input value={draft.modelName} aria-invalid={issue === 'modelRequired'} spellCheck={false}
              onChange={event => update({ modelName: event.target.value })} />
          </label>
        </div>

        <label className="provider-setup-field">
          <span className="flex items-center justify-between gap-2">
            <span>{t.apiKey}</span>
            {local && <span className="text-text-muted">{t.providerLocalKeyOptional}</span>}
          </span>
          <span className="provider-setup-key">
            <KeyRound className="size-3.5" aria-hidden="true" />
            <input type="password" autoComplete="off" value={draft.apiKey}
              aria-invalid={issue === 'keyRequired'} onChange={event => update({ apiKey: event.target.value })} />
          </span>
        </label>

        <div className="provider-setup-connection">
          <button type="button" aria-expanded={connectionExpanded} aria-controls="provider-connection-fields"
            className="provider-setup-disclosure" onClick={() => setConnectionExpanded(open => !open)}>
            <span>{t.providerConnectionDetails}</span>
            {!connectionExpanded && <span className="min-w-0 flex-1 truncate text-right text-text-muted"
              title={connectionLabel}>{connectionLabel}</span>}
            <ChevronDown className={`ml-auto size-3.5 shrink-0 transition-transform ${connectionExpanded ? 'rotate-180' : ''}`}
              aria-hidden="true" />
          </button>
          <div id="provider-connection-fields" hidden={!connectionExpanded}>
            <div className="provider-setup-fields provider-setup-advanced">
              <label className="provider-setup-field">
                <span>{t.protocol}</span>
                <span className="provider-setup-select">
                  <select id="provider-protocol" value={draft.protocol}
                    onChange={event => update({ protocol: event.target.value === 'anthropic' ? 'anthropic' : 'openai' })}>
                    <option value="openai">{t.openaiProtocol}</option>
                    <option value="anthropic">{t.anthropicProtocol}</option>
                  </select>
                  <ChevronDown className="size-3.5" aria-hidden="true" />
                </span>
              </label>
              <label className="provider-setup-field">
                <span>{t.baseURL}</span>
                <input value={draft.baseURL} inputMode="url" spellCheck={false}
                  aria-invalid={issue === 'invalidEndpoint'} placeholder="https://…"
                  onChange={event => update({ baseURL: event.target.value })} />
              </label>
            </div>
          </div>
        </div>
      </div>

      <footer className="provider-setup-footer">
        {nameMissing || issue ? (
          <p role="alert" className="provider-setup-feedback text-accent-danger">
            <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />
            {nameMissing ? t.providerNameRequired : issue && t[issue]}
          </p>
        ) : testStatus && (
          <p role="status" className={`provider-setup-feedback ${testStatus === 'success'
            ? 'text-accent-success' : testStatus === 'error' ? 'text-accent-danger' : 'text-text-muted'}`}>
            {testStatus === 'testing' ? <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
              : testStatus === 'success' ? <Check className="size-3.5 shrink-0" aria-hidden="true" />
                : <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />}
            {testStatus === 'testing' ? t.testing : testStatus === 'success' ? t.testSuccess : t.testFailed}
          </p>
        )}
        <div className="provider-setup-actions">
          <button type="button" className="provider-setup-test" onClick={() => void testDraft()}
            disabled={testStatus === 'testing'}>
            {t.testConnection}
          </button>
          <button type="submit" className="provider-setup-save">
            <Check className="size-3.5" aria-hidden="true" />{t.saveAndUseProvider}
          </button>
        </div>
      </footer>
    </form>
  )
}
