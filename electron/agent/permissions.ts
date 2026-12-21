/**
 * TypeScript port of the Python PermissionRuntime (governance/permission.py).
 * Writes / approvals / external paths all use this single authority; the
 * dispatcher never infers permission from an outer consolidated tool name.
 */
import { existsSync, readFileSync } from 'node:fs'
import { resolve, isAbsolute, sep } from 'node:path'

export type PermissionAction = 'allow' | 'ask' | 'deny'
export type PermissionLevel = 'read_only' | 'safe_write' | 'full_access'

export interface PermissionDecision {
  action: PermissionAction
  reason: string
  rule: string
}

export interface PermissionPolicy {
  default: PermissionAction
  toolOverrides: Record<string, PermissionAction>
  wildcardRules: Array<{ tool: string; action: PermissionAction; reason?: string; rule?: string }>
  askOnExternalPaths: boolean
  workspacePath: string | null
  enforce: boolean
}

export interface ProfileLike {
  name: string
  permissionLevel?: PermissionLevel
  permission_level?: PermissionLevel
  metadata?: Record<string, unknown>
}

export type ApprovalCallback = (
  toolName: string,
  args: Record<string, unknown>,
  decision: PermissionDecision,
) => Promise<PermissionDecision>

export function decision(action: PermissionAction, reason = '', rule = ''): PermissionDecision {
  return { action, reason, rule }
}

function parseAction(value: unknown): PermissionAction | null {
  return value === 'allow' || value === 'ask' || value === 'deny' ? value : null
}

function normalizeLevel(profile: ProfileLike): PermissionLevel {
  return (
    profile.permissionLevel ??
    profile.permission_level ??
    'safe_write'
  )
}

export class PermissionRuntime {
  readonly profile: ProfileLike
  policy: PermissionPolicy
  approvalCallback: ApprovalCallback | null = null

  constructor(profile: ProfileLike, policy?: PermissionPolicy) {
    this.profile = profile
    this.policy = policy ?? PermissionRuntime.policyFromProfile(profile)
  }

  static fromProfile(profile: ProfileLike, workspacePath: string | null = null): PermissionRuntime {
    const policy = PermissionRuntime.policyFromProfile(profile)
    policy.workspacePath = workspacePath
    return new PermissionRuntime(profile, policy)
  }

  static policyFromProfile(profile: ProfileLike): PermissionPolicy {
    const metadata = profile.metadata ?? {}
    const enforce = metadata.permission_enforce === undefined ? true : Boolean(metadata.permission_enforce)
    const level = normalizeLevel(profile)
    let policy: PermissionPolicy
    if (level === 'read_only') {
      policy = {
        default: 'allow',
        toolOverrides: {
          execute_code: 'ask',
          bash: 'ask',
          write_file: 'deny',
          map_capture: 'deny',
          map_compose: 'deny',
          edit_file: 'deny',
          delete_file: 'deny',
          move_file: 'deny',
          copy_file: 'deny',
          add_layer: 'ask',
          remove_layer: 'deny',
          update_layer_style: 'ask',
        },
        wildcardRules: [],
        askOnExternalPaths: true,
        workspacePath: null,
        enforce,
      }
    } else if (level === 'full_access') {
      policy = {
        default: 'allow',
        toolOverrides: {},
        wildcardRules: [],
        askOnExternalPaths: true,
        workspacePath: null,
        enforce,
      }
    } else {
      policy = {
        default: 'allow',
        toolOverrides: { delete_file: 'ask', bash: 'allow', execute_code: 'allow' },
        wildcardRules: [],
        askOnExternalPaths: true,
        workspacePath: null,
        enforce,
      }
    }
    // metadata overrides (mirrors _apply_profile_metadata)
    const def = parseAction(metadata.permission_default)
    if (def) policy.default = def
    const overrides = metadata.permission_tool_overrides
    if (overrides && typeof overrides === 'object') {
      for (const [tool, action] of Object.entries(overrides as Record<string, unknown>)) {
        const parsed = parseAction(action)
        if (parsed) policy.toolOverrides[tool] = parsed
      }
    }
    const rules = metadata.permission_rules
    if (Array.isArray(rules)) {
      for (const rule of rules) {
        if (!rule || typeof rule !== 'object') continue
        const r = rule as Record<string, unknown>
        const pattern = String(r.tool ?? r.pattern ?? '').trim()
        const action = parseAction(r.action)
        if (pattern && action) {
          policy.wildcardRules.push({
            tool: pattern,
            action,
            reason: String(r.reason ?? ''),
            rule: String(r.rule ?? `profile:${pattern}`),
          })
        }
      }
    }
    if (typeof metadata.permission_ask_on_external_paths === 'boolean') {
      policy.askOnExternalPaths = metadata.permission_ask_on_external_paths
    }
    return policy
  }

  private persistedRule(toolName: string): PermissionDecision | null {
    const ws = this.policy.workspacePath
    if (!ws) return null
    const path = resolve(ws, '.opengis', 'permissions.json')
    if (!existsSync(path)) return null
    try {
      const data = JSON.parse(readFileSync(path, 'utf-8'))
      const rules = Array.isArray(data?.rules) ? data.rules : []
      for (let i = rules.length - 1; i >= 0; i--) {
        const rule = rules[i]
        if (!rule || typeof rule !== 'object') continue
        const pattern = String(rule.tool ?? '')
        if (!pattern || !globMatch(toolName, pattern)) continue
        if (rule.profile_name && this.profile.name && String(rule.profile_name) !== this.profile.name) continue
        const action = parseAction(rule.action)
        if (!action) continue
        return decision(action, String(rule.reason || 'Matched persisted permission rule.'), `persisted:${rule.id ?? pattern}`)
      }
    } catch {
      /* unreadable rule store behaves like empty */
    }
    return null
  }

  private profileRule(toolName: string): PermissionDecision {
    const override = this.policy.toolOverrides[toolName]
    if (override) return decision(override, '', `tool:${toolName}`)
    for (const rule of this.policy.wildcardRules) {
      if (globMatch(toolName, rule.tool)) {
        return decision(rule.action, rule.reason ?? '', rule.rule ?? `profile:${rule.tool}`)
      }
    }
    return decision(this.policy.default, '', 'policy:default')
  }

  /** Pure policy evaluation (no UI wait). May return 'ask'. */
  evaluate(toolName: string, args: Record<string, unknown> | null | undefined): PermissionDecision {
    const a = (args ?? {}) as Record<string, unknown>
    const persisted = this.persistedRule(toolName)
    if (persisted) return persisted
    let d = this.profileRule(toolName)
    if (d.action === 'allow') {
      const risk = this.riskDecision(toolName, a)
      if (risk) d = risk
    }
    return d
  }

  /** Evaluate + ask the approval callback when needed. */
  async authorize(toolName: string, args: Record<string, unknown> | null | undefined): Promise<PermissionDecision> {
    const d = this.evaluate(toolName, args)
    if (d.action === 'ask' && this.approvalCallback && this.policy.enforce) {
      return this.approvalCallback(toolName, (args ?? {}) as Record<string, unknown>, d)
    }
    return d
  }

  private riskDecision(toolName: string, args: Record<string, unknown>): PermissionDecision | null {
    const level = normalizeLevel(this.profile)
    if (toolName === 'execute_code') {
      const code = String(args.code ?? '')
      if (level === 'read_only' && looksMutatingCode(code)) {
        return decision('deny', 'Read-only agent attempted mutating Python code.', 'profile:read_only')
      }
      if (looksPackageInstall(code)) {
        return decision('ask', 'Python code appears to install packages.', 'risk:pip_install')
      }
      if (looksDestructiveCode(code)) {
        return decision('ask', 'Python code appears to delete or destructively modify files.', 'risk:destructive_python')
      }
    }
    if (toolName === 'bash') {
      const command = String(args.command ?? args.cmd ?? '')
      if (looksDestructiveShell(command)) {
        return decision('ask', 'Shell command appears destructive.', 'risk:destructive_shell')
      }
    }
    const pathArg = extractPathArg(args)
    if (pathArg && this.policy.askOnExternalPaths && this.isExternalPath(pathArg)) {
      return decision('ask', `Tool targets a path outside the workspace: ${pathArg}`, 'risk:external_path')
    }
    return null
  }

  private isExternalPath(rawPath: string): boolean {
    const ws = this.policy.workspacePath
    if (!ws) return false
    try {
      if (!isAbsolute(rawPath.replace(/^~(?=$|[/\\])/, ''))) return false
      const expanded = rawPath.startsWith('~') ? resolve(process.env.HOME ?? '', rawPath.slice(1)) : rawPath
      const resolved = resolve(expanded)
      const root = resolve(ws)
      return resolved !== root && !resolved.startsWith(root + sep)
    } catch {
      return false
    }
  }
}

function extractPathArg(args: Record<string, unknown>): string | null {
  for (const key of ['path', 'file_path', 'src', 'dst', 'input_path', 'output_path', 'save_path']) {
    const value = args[key]
    if (typeof value === 'string' && value) return value
  }
  return null
}

function looksPackageInstall(code: string): boolean {
  return /\b(pip\s+install|python\s+-m\s+pip|subprocess\..*pip)/.test(code)
}
function looksMutatingCode(code: string): boolean {
  return [
    /\.to_file\s*\(/,
    /\.to_csv\s*\(/,
    /\.write_text\s*\(/,
    /\.write_bytes\s*\(/,
    /\bopen\s*\([^)]*[\"'](?:w|a|x|\+)/,
    /\bos\.(remove|unlink|rename|replace)\s*\(/,
    /\bshutil\.(rmtree|move|copy|copytree)\s*\(/,
  ].some((r) => r.test(code))
}
function looksDestructiveCode(code: string): boolean {
  return [
    /\bdelete_file\s*\(/,
    /\bos\.(remove|unlink|rename|replace)\s*\(/,
    /\bPath\s*\([^)]*\)\.unlink\s*\(/,
    /\.unlink\s*\(/,
    /\bshutil\.(rmtree|move)\s*\(/,
    /\bbash\s*\([^)]*\brm\s+/,
  ].some((r) => r.test(code))
}
function looksDestructiveShell(command: string): boolean {
  return /\b(rm\s+-|rm\s+|mv\s+|chmod\s+|chown\s+|dd\s+)/.test(command)
}

/** fnmatch-style glob (supports * and ?; sufficient for tool name patterns). */
export function globMatch(value: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`).test(value)
}
