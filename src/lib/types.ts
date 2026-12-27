import type { Timestamp } from 'firebase/firestore';
import type { NovaLanguage, NovaModelId, NovaThinkingLevel } from './constants';

export interface UserProfile {
  ownerId: string;
  email: string;
  displayName: string;
  preferredLanguage: NovaLanguage;
  defaultModel: NovaModelId;
  defaultThinkingLevel?: NovaThinkingLevel;
  voiceName?: 'Kore' | 'Zephyr' | 'Puck' | 'Charon' | 'Fenrir';
  memoryInjectionEnabled?: boolean;
  confirmSensitiveActions?: boolean;
  starterSeeded?: boolean;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface Conversation {
  id: string;
  ownerId: string;
  title: string;
  model: NovaModelId;
  thinkingLevel?: NovaThinkingLevel;
  language: NovaLanguage;
  agentId?: string;
  agentName?: string;
  messageCount: number;
  lastMessagePreview?: string;
  pinned?: boolean;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface ChatMessage {
  id: string;
  ownerId: string;
  conversationId: string;
  role: 'user' | 'assistant';
  content: string;
  model?: string;
  language?: NovaLanguage;
  source?: 'chat' | 'voice' | 'skill' | 'agent';
  attachmentNames?: string[];
  createdAt?: Timestamp;
}

export interface MemoryItem {
  id: string;
  ownerId: string;
  title: string;
  content: string;
  category: 'preference' | 'instruction' | 'profile' | 'project' | 'fact';
  active: boolean;
  approvedByOwner: boolean;
  source?: 'manual' | 'chat_suggestion' | 'voice';
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface SkillItem {
  id: string;
  ownerId: string;
  name: string;
  description: string;
  category: string;
  installed: boolean;
  isCustom?: boolean;
  instructions: string;
  permissions?: string[];
  executionCount: number;
  lastRunAt?: string;
  lastOutputPreview?: string;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface AgentItem {
  id: string;
  ownerId: string;
  name: string;
  role: 'assistant' | 'research' | 'coding' | 'writing' | 'document' | 'automation' | 'custom';
  description: string;
  systemPrompt: string;
  model: NovaModelId;
  language?: NovaLanguage;
  permissions?: string[];
  enabled: boolean;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface PromptTemplateItem {
  id: string;
  ownerId: string;
  title: string;
  category: string;
  template: string;
  description?: string;
  favorite: boolean;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface WorkflowStep {
  id: string;
  title: string;
  type: 'trigger' | 'ai_prompt' | 'condition' | 'action';
  config: string;
}

export interface WorkflowItem {
  id: string;
  ownerId: string;
  name: string;
  description?: string;
  triggerType: 'manual' | 'schedule' | 'webhook' | 'event';
  scheduleLabel?: string;
  enabled: boolean;
  steps: WorkflowStep[];
  runCount: number;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface WorkflowExecutionItem {
  id: string;
  ownerId: string;
  workflowId: string;
  workflowName: string;
  status: 'completed' | 'failed';
  inputText?: string;
  finalOutput: string;
  stepCount: number;
  durationMs?: number;
  createdAt?: Timestamp;
}

export interface IntegrationItem {
  id: string;
  ownerId: string;
  provider: 'gmail' | 'google_calendar' | 'google_drive' | 'telegram' | 'webhook' | 'custom_api';
  label: string;
  status: 'not_configured' | 'connected' | 'error' | 'paused';
  endpointUrl?: string;
  scopes?: string[];
  notes?: string;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface McpToolDef {
  name: string;
  description: string;
}

export interface McpServerItem {
  id: string;
  ownerId: string;
  name: string;
  url: string;
  transport: 'sse' | 'streamable_http';
  status: 'unchecked' | 'reachable' | 'unreachable';
  requireApproval: boolean;
  permissions?: string[];
  discoveredTools?: McpToolDef[];
  lastCheckedAt?: string;
  lastError?: string;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface DocumentItem {
  id: string;
  ownerId: string;
  title: string;
  kind: 'note' | 'pdf' | 'text' | 'markdown' | 'json';
  content: string;
  summary: string;
  fileSizeBytes?: number;
  mimeType?: string;
  storagePath?: string;
  tags?: string[];
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface TaskItem {
  id: string;
  ownerId: string;
  title: string;
  notes?: string;
  priority: 'low' | 'medium' | 'high';
  status: 'todo' | 'in_progress' | 'done';
  dueDate?: string;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface ReminderItem {
  id: string;
  ownerId: string;
  title: string;
  remindAt: string;
  repeat?: 'none' | 'daily' | 'weekly';
  completed: boolean;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface NotificationItem {
  id: string;
  ownerId: string;
  title: string;
  body: string;
  kind: 'info' | 'reminder' | 'workflow' | 'security';
  read: boolean;
  createdAt?: Timestamp;
}

export interface AuditLogItem {
  id: string;
  ownerId: string;
  action: string;
  module: string;
  detail: string;
  severity: 'info' | 'warning' | 'sensitive';
  createdAt?: Timestamp;
}

export interface PendingAttachment {
  name: string;
  mimeType: string;
  size: number;
  data: string; // base64
}

// --- Real-Time Computer Use AI Agent Types ---
export type ComputerPlatform = 'web' | 'desktop_bridge' | 'android_companion';

export type ComputerSessionStatus =
  | 'idle'
  | 'observing'
  | 'planning'
  | 'awaiting_confirmation'
  | 'executing'
  | 'verifying'
  | 'paused'
  | 'completed'
  | 'stopped'
  | 'blocked';

export type ComputerActionType =
  | 'mouse_move'
  | 'click'
  | 'double_click'
  | 'type'
  | 'shortcut'
  | 'scroll'
  | 'select'
  | 'copy'
  | 'paste'
  | 'open_app'
  | 'switch_window'
  | 'navigate_url'
  | 'wait'
  | 'ask_user'
  | 'complete';

export type ComputerActionStatus =
  | 'planned'
  | 'awaiting_approval'
  | 'approved'
  | 'executed'
  | 'verified'
  | 'rejected'
  | 'blocked_safety'
  | 'failed'
  | 'guided';

export interface UiBoundingBox {
  ymin: number; // 0..1000
  xmin: number; // 0..1000
  ymax: number; // 0..1000
  xmax: number; // 0..1000
}

export interface DetectedUiElement {
  id: string;
  label: string;
  role: 'button' | 'input' | 'menu' | 'link' | 'tab' | 'window' | 'icon' | 'text' | 'checkbox';
  box: UiBoundingBox;
  isTarget?: boolean;
  hint?: string;
}

export interface OverlayArrow {
  fromX: number; // 0..1000
  fromY: number; // 0..1000
  toX: number;   // 0..1000
  toY: number;   // 0..1000
  label?: string;
}

export interface ProposedComputerAction {
  type: ComputerActionType;
  targetLabel: string;
  targetBox?: UiBoundingBox;
  value?: string;
  shortcut?: string;
  scrollDirection?: 'up' | 'down' | 'left' | 'right';
  url?: string;
  appName?: string;
  reasoning: string;
  spokenUpdate: string;
  requiresConfirmation: boolean;
  confirmationCategory?: 'email' | 'message' | 'purchase' | 'delete' | 'publish' | 'sensitive_form' | 'financial' | 'system';
  confirmationReason?: string;
}

export interface ScreenObservationResult {
  screenSummary: string;
  activeApp: string;
  status: ComputerSessionStatus;
  progress: number; // 0..100
  planSteps: string[];
  elements: DetectedUiElement[];
  arrow?: OverlayArrow | null;
  nextAction: ProposedComputerAction;
  verificationPassed?: boolean;
  verificationNote?: string;
  safetyWarning?: string | null;
  modelUsed: string;
}

export interface ComputerSessionItem {
  id: string;
  ownerId: string;
  goal: string;
  platform: ComputerPlatform;
  language: NovaLanguage;
  status: ComputerSessionStatus;
  progress: number;
  activeApp?: string;
  summary?: string;
  stepCount: number;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface ComputerActionItem {
  id: string;
  ownerId: string;
  sessionId: string;
  sequence: number;
  actionType: ComputerActionType;
  targetLabel: string;
  status: ComputerActionStatus;
  valuePreview?: string;
  reasoning?: string;
  requiresConfirmation: boolean;
  verified: boolean;
  verificationNote?: string;
  safetyFlag?: string;
  createdAt?: Timestamp;
}

export interface SteeringNote {
  id: string;
  text: string;
  source: 'voice' | 'text' | 'quick';
  timestamp: string;
}
