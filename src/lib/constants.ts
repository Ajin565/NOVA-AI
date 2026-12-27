export const NOVA_OWNER_EMAIL = 'ajingd31@gmail.com';

export const NOVA_ASSETS = {
  backdrop: '/src/assets/images/nova_core_backdrop_1798278560730.jpg',
  orbEmblem: '/src/assets/images/nova_orb_emblem_1798278560604.jpg',
} as const;

export const VALIDATION_LIMITS = {
  idMax: 128,
  titleMax: 200,
  shortTextMax: 120,
  descriptionMax: 1000,
  contentMax: 50000,
  messageMax: 32000,
  systemPromptMax: 8000,
  urlMax: 1000,
  tagsMax: 10,
  stepsMax: 20,
  attachmentsMax: 8,
} as const;

export const ID_PATTERN = '^[a-zA-Z0-9_\\-]+$';

export const NOVA_MODELS = [
  {
    id: 'gemini-3.5-flash-lite',
    label: 'Gemini Flash Lite',
    description: 'Fast, reliable bilingual reasoning, tool calling, and streaming.',
    supportsThinking: true,
    thinkingLevels: ['minimal', 'low'] as const,
  },
  {
    id: 'gemini-helium',
    label: 'Gemini Helium',
    description: 'Balanced bilingual reasoning and multimodal chat (20/day free-tier limit).',
    supportsThinking: true,
    thinkingLevels: ['minimal', 'low', 'medium', 'high'] as const,
  },
] as const;

export type NovaModelId = (typeof NOVA_MODELS)[number]['id'];
export type NovaThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';
export type NovaLanguage = 'en' | 'ta' | 'bilingual';
