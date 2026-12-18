import type { KeyOverride, AuditEvent, ProjectPolicy } from './model'
import type { ImportResult, ProjectView } from './vault'

export type SaveResult = { ok: boolean; error?: string; declined?: boolean; existed?: boolean }
export type AgentStatus = { agent: string; state: 'registered' | 'missing' | 'notinstalled' | 'unknown' }
export type SetupResult = { agent: string; ok: boolean; detail: string }

declare module 'orca' {
  interface PluginPanelEvents {
    /** A key was saved from outside the panel (a chat message), so the panel can show the project that received it. */
    'vault.saved': { projectId: string; name: string }
    /** The workspace in focus belongs to this project, so the selector follows it. */
    'vault.focus': { projectId: string }
  }
  interface PluginRequests {
    'vault.overview': { output: ProjectView[] }
    'vault.current': { output: { projectId: string | null } }
    'vault.setProjectPolicy': { input: { projectId: string; policy: ProjectPolicy }; output: { ok: true } }
    'vault.setKeyOverride': { input: { projectId: string; name: string; override: KeyOverride }; output: { ok: true } }
    'vault.setKeyHosts': { input: { projectId: string; name: string; hosts: string[] }; output: { ok: true } }
    'vault.setExpiry': { input: { projectId: string; name: string; expiresAt: number | null }; output: { ok: true } }
    'vault.save': { input: { projectId: string; projectName: string; name: string; replace: boolean }; output: SaveResult }
    'vault.import': { input: { projectId: string; projectName: string }; output: ImportResult }
    'vault.create': { input: { projectId: string; projectName: string }; output: SaveResult }
    'vault.copy': { input: { projectId: string; name: string }; output: { ok: true; what: 'name' | 'value' } | { ok: false; error: string } }
    'vault.remove': { input: { projectId: string; name: string }; output: { ok: true } }
    'vault.audit': { input: { projectId: string }; output: AuditEvent[] }
    'vault.rebind': { input: { from: string; to: string }; output: { moved: number } }
    'setup.status': { output: AgentStatus[] }
    'setup.all': { output: { agents: string[]; problems: string[] } }
    'setup.state': { output: { installed: Record<string, boolean>; desired: Record<string, { tool: boolean; guard: boolean }> } }
    'guard.status': { output: Record<string, boolean> }
    'guard.set': { input: { agent: string; enabled: boolean }; output: { ok: boolean; error?: string } }
    'setup.set': { input: { agent: string; enabled: boolean }; output: SetupResult }
  }
}
