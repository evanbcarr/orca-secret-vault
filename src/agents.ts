/** The agents the plugin can connect. Plain data, so the panel can use it too. */
export type AgentInfo = {
  label: string
  /** The program that tells us the agent is installed. */
  bin: string
  /** Whether a hook that runs before a prompt is sent, and can stop it, is known to exist. */
  guard: boolean
  /** Verified against a real install. Anything else is built from the agent's documentation only. */
  tested: boolean
}

export const AGENT_INFO = {
  claude: { label: 'Claude Code', bin: 'claude', guard: true, tested: true },
  codex: { label: 'Codex', bin: 'codex', guard: true, tested: true },
  grok: { label: 'Grok', bin: 'grok', guard: true, tested: true },
  gemini: { label: 'Gemini CLI', bin: 'gemini', guard: true, tested: false },
  qwen: { label: 'Qwen Code', bin: 'qwen', guard: true, tested: false },
  cursor: { label: 'Cursor', bin: 'cursor-agent', guard: true, tested: false },
  droid: { label: 'Droid', bin: 'droid', guard: true, tested: false },
  copilot: { label: 'Copilot CLI', bin: 'copilot', guard: false, tested: false },
  kimi: { label: 'Kimi CLI', bin: 'kimi', guard: false, tested: false }
} satisfies Record<string, AgentInfo>

export type AgentName = keyof typeof AGENT_INFO
export const AGENTS = Object.keys(AGENT_INFO) as AgentName[]
export const isAgent = (value: unknown): value is AgentName => typeof value === 'string' && Object.hasOwn(AGENT_INFO, value)
export const agentLabel = (name: string): string => (isAgent(name) ? AGENT_INFO[name].label : name)
/** The agents "Set up everything" covers: every installed one. Untested ones are marked as such wherever they are offered. */
export const AUTO_AGENTS = AGENTS

/** The names the known agents give when they connect to the tool, as a person would say them. */
const CLIENT_NAMES: Record<string, string> = { 'claude-code': 'Claude Code', 'codex-mcp-client': 'Codex', codex: 'Codex', grok: 'Grok', 'gemini-cli-mcp-client': 'Gemini CLI', cli: 'A command-line call' }

/**
 * How an agent is named in a dialog. The name is whatever the agent says it is, so only the known names are used as they are; anything else
 * is called unverified, with a plain-letters version of what it said so the person can still tell calls apart.
 */
export function clientLabel(name: string): string {
  if (Object.hasOwn(CLIENT_NAMES, name)) return CLIENT_NAMES[name]
  if (isAgent(name)) return AGENT_INFO[name].label
  const plain = name.replace(/[^A-Za-z0-9 ._-]/g, '').trim().slice(0, 24)
  return plain ? `An unverified agent (“${plain}”)` : 'An unverified agent'
}
