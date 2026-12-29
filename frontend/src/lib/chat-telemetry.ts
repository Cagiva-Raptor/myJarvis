const CLOUD_PREFIXES = [
  'gpt-',
  'o1-',
  'o3-',
  'o4-',
  'claude-',
  'gemini-',
  'openrouter/',
  'MiniMax-',
  'chatgpt-',
];

export type AgentKind = 'cloud' | 'guardian';

const CLOUD_ENGINES = new Set([
  'cloud',
  'uzu',
  'copilot',
  'litellm',
  'openai',
  'anthropic',
  'azure',
  'google',
  'openrouter',
  'minimax',
  'atlascloud',
]);

const LOCAL_ENGINES = new Set([
  'ollama',
  'guardian',
  'local',
  'openjarvis',
  'jarvis',
  'mlx',
  'vllm',
  'llamacpp',
  'apple_fm',
  'gemma_cpp',
]);

const LOCAL_MODEL_PATTERN =
  /(^|\/)(qwen|medgemma|nemotron|bonsai|razoring|phonon|llama|mistral|gemma|phi|deepseek-r1-distill)/i;

export function classifyAgent({
  engine,
  model,
}: {
  engine?: string;
  model?: string;
}): AgentKind | null {
  const e = (engine || '').trim().toLowerCase();
  // "multi" only says the server wraps several engines; do not let it mask
  // the real route.
  if (e && e !== 'multi') {
    if (LOCAL_ENGINES.has(e)) return 'guardian';
    if (CLOUD_ENGINES.has(e)) return 'cloud';
    if (e.includes('ollama') || e.includes('local') || e.includes('guardian') || e.includes('jarvis')) {
      return 'guardian';
    }
    if (e.includes('cloud') || e.includes('claude') || e.includes('openai') || e.includes('copilot') || e.includes('azure')) {
      return 'cloud';
    }
  }
  const m = (model || '').trim().toLowerCase();
  if (m) {
    if (/^razoring\/|bonsai/.test(m)) return 'guardian';
    if (LOCAL_MODEL_PATTERN.test(m) || m.includes(':latest')) return 'guardian';
    if (CLOUD_PREFIXES.some((prefix) => m.startsWith(prefix.toLowerCase()))) {
      return 'cloud';
    }
    if (m.startsWith('atlascloud/')) return 'cloud';
  }
  return null;
}

export function agentLabel(kind: AgentKind): string {
  return kind === 'guardian' ? 'Guardian agent' : 'Cloud agent';
}

export function agentColor(kind: AgentKind): string {
  return kind === 'guardian' ? '#84cc16' : '#c55a11';
}

export function engineFromCompletionChunk(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const telemetry = (data as { telemetry?: unknown }).telemetry;
  if (!telemetry || typeof telemetry !== 'object') return undefined;
  const engine = (telemetry as { engine?: unknown }).engine;
  if (typeof engine !== 'string' || !engine.trim()) return undefined;
  return engine.trim();
}

export function resolveChatEngine({
  routedEngine,
  serverEngine,
  selectedModel,
  selectedOwner,
}: {
  routedEngine?: string;
  serverEngine?: string;
  selectedModel: string;
  selectedOwner?: string;
}): string {
  // The finish chunk describes the backend that handled this exact request.
  // /v1/info describes only the server's configured wrapper (often "multi").
  if (routedEngine?.trim() && routedEngine.trim() !== 'multi') return routedEngine.trim();
  if (serverEngine?.trim() && serverEngine.trim() !== 'multi') return serverEngine.trim();
  if (selectedOwner === 'litellm') return 'litellm';
  const kind = classifyAgent({ model: selectedModel });
  if (kind === 'cloud') return 'cloud';
  return 'ollama';
}
