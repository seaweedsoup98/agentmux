// session/new result shapes captured from installed ACP agents (sanitized:
// session IDs removed, model names replaced). Shared by the fake ACP agent and
// the catalog tests so both exercise the same real-world shapes.

/** agy 1.5.21 `agy acp` */
export function agySessionNew() {
  return {
    configOptions: [
      {
        id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gemini-4-neon',
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
          { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
          { value: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
          { value: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
        ],
      },
      {
        id: 'thought_level', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Extra' },
        ],
      },
      {
        id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'default',
        options: [
          { value: 'default', name: 'Default' },
          { value: 'accept-edits', name: 'Accept edits' },
          { value: 'auto', name: 'Auto' },
          { value: 'plan', name: 'Plan' },
        ],
      },
    ],
    models: {
      currentModelId: 'gemini-4-neon-high',
      availableModels: [
        { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
        { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
        { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
        { modelId: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      ],
    },
    modes: {
      currentModeId: 'default',
      availableModes: [
        { id: 'default', name: 'Default' },
        { id: 'accept-edits', name: 'Accept edits' },
        { id: 'auto', name: 'Auto' },
        { id: 'plan', name: 'Plan' },
      ],
    },
  };
}

/** codex-acp 2.13.0 */
export function codexSessionNew() {
  return {
    configOptions: [
      {
        id: 'mode', name: 'Approval Preset', category: 'mode', type: 'select', currentValue: 'agent',
        options: [
          { value: 'read-only', name: 'Read only', description: 'Read files; ask before edits or commands' },
          { value: 'workspace-write', name: 'Workspace access', description: 'Edit files and run commands in the workspace' },
          { value: 'agent', name: 'Auto review', description: 'Automatically review risky actions' },
          { value: 'agent-full-access', name: 'Full access', description: 'Edit anything and use the network without asking' },
        ],
      },
      {
        id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gpt-6.2-astra',
        options: [
          { value: 'gpt-6.2-astra', name: '6.2 Astra' },
          { value: 'gpt-6-luna', name: '6 Luna' },
          { value: 'gpt-5.6-luna', name: '5.6 Luna' },
        ],
      },
      {
        id: 'collaboration_mode', name: 'Collaboration mode', type: 'select', currentValue: 'default',
        options: [
          { value: 'default', name: 'Default' },
          { value: 'plan', name: 'Plan' },
        ],
      },
    ],
    models: {
      currentModelId: 'gpt-6.2-astra[medium]',
      availableModels: [
        { modelId: 'gpt-6.2-astra[medium]', name: '6.2 Astra (medium)' },
        { modelId: 'gpt-6.2-astra[high]', name: '6.2 Astra (high)' },
        { modelId: 'gpt-6-luna[medium]', name: '6 Luna (medium)' },
        { modelId: 'gpt-6-luna[high]', name: '6 Luna (high)' },
        { modelId: 'gpt-5.6-luna[high]', name: '5.6 Luna (high)' },
      ],
    },
    modes: {
      currentModeId: 'agent',
      availableModes: [
        { id: 'read-only', name: 'Read only' },
        { id: 'workspace-write', name: 'Workspace access' },
        { id: 'agent', name: 'Auto review' },
        { id: 'agent-full-access', name: 'Full access' },
      ],
    },
  };
}

/** An agent that only exposes the legacy model and mode state (session/set_model, session/set_mode). */
export function legacySessionNew() {
  const codex = codexSessionNew();
  return { models: codex.models, modes: codex.modes };
}

/** An agent with no configuration at all. */
export function bareSessionNew() {
  return {};
}

export const CATALOGS = {
  agy: agySessionNew,
  codex: codexSessionNew,
  legacy: legacySessionNew,
  bare: bareSessionNew,
};
