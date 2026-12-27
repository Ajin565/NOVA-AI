import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  increment,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type QueryConstraint,
} from 'firebase/firestore';
import { ref, uploadBytes } from 'firebase/storage';
import { db, storage, handleFirestoreError, OperationType } from './firebase';
import { VALIDATION_LIMITS, type NovaLanguage, type NovaModelId, type NovaThinkingLevel } from './constants';
import type {
  AgentItem,
  AuditLogItem,
  ChatMessage,
  ComputerActionItem,
  ComputerSessionItem,
  Conversation,
  DocumentItem,
  IntegrationItem,
  McpServerItem,
  MemoryItem,
  NotificationItem,
  PromptTemplateItem,
  ReminderItem,
  SkillItem,
  TaskItem,
  UserProfile,
  WorkflowExecutionItem,
  WorkflowItem,
  WorkflowStep,
} from './types';

function clip(value: string, maxLen: number): string {
  return value.trim().slice(0, maxLen);
}

function sortByCreatedDesc<T extends { createdAt?: { seconds?: number; toMillis?: () => number } }>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const am = a.createdAt?.toMillis ? a.createdAt.toMillis() : (a.createdAt?.seconds || 0) * 1000;
    const bm = b.createdAt?.toMillis ? b.createdAt.toMillis() : (b.createdAt?.seconds || 0) * 1000;
    return bm - am;
  });
}

function sortByUpdatedDesc<T extends { updatedAt?: { seconds?: number; toMillis?: () => number }; createdAt?: { seconds?: number; toMillis?: () => number } }>(
  items: T[]
): T[] {
  return [...items].sort((a, b) => {
    const am = a.updatedAt?.toMillis
      ? a.updatedAt.toMillis()
      : (a.updatedAt?.seconds || a.createdAt?.seconds || 0) * 1000;
    const bm = b.updatedAt?.toMillis
      ? b.updatedAt.toMillis()
      : (b.updatedAt?.seconds || b.createdAt?.seconds || 0) * 1000;
    return bm - am;
  });
}

function sortByCreatedAsc<T extends { createdAt?: { seconds?: number; toMillis?: () => number } }>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const am = a.createdAt?.toMillis ? a.createdAt.toMillis() : (a.createdAt?.seconds || 0) * 1000;
    const bm = b.createdAt?.toMillis ? b.createdAt.toMillis() : (b.createdAt?.seconds || 0) * 1000;
    return am - bm;
  });
}

// Safe in-memory per-UID read cache (cleared on sign-out, never persisted to localStorage)
interface CacheRecord {
  data: unknown;
  expiresAt: number;
}
const CACHE_TTL_MS = 30_000;
const readCache = new Map<string, CacheRecord>();
const inFlightReads = new Map<string, Promise<unknown>>();

export function clearFirestoreCache(prefix?: string) {
  if (!prefix) {
    readCache.clear();
    inFlightReads.clear();
    return;
  }
  for (const key of readCache.keys()) {
    if (key.startsWith(prefix)) readCache.delete(key);
  }
  for (const key of inFlightReads.keys()) {
    if (key.startsWith(prefix)) inFlightReads.delete(key);
  }
}

function invalidateCollection(collectionName: string) {
  clearFirestoreCache(`${collectionName}:`);
}

async function listOwnerCollection<T>(
  collectionName: string,
  ownerId: string,
  maxItems = 50,
  extraConstraints: QueryConstraint[] = [],
  cacheSuffix = ''
): Promise<T[]> {
  const cacheKey = `${collectionName}:${ownerId}:${maxItems}:${cacheSuffix}`;
  const now = Date.now();
  const cached = readCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.data as T[];
  }

  const pending = inFlightReads.get(cacheKey);
  if (pending) {
    return pending as Promise<T[]>;
  }

  const promise = (async () => {
    try {
      const q = query(
        collection(db, collectionName),
        where('ownerId', '==', ownerId),
        ...extraConstraints,
        limit(maxItems)
      );
      const snap = await getDocs(q);
      const result = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Record<string, unknown>) }) as T);
      readCache.set(cacheKey, { data: result, expiresAt: Date.now() + CACHE_TTL_MS });
      return result;
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, collectionName);
    } finally {
      inFlightReads.delete(cacheKey);
    }
  })();

  inFlightReads.set(cacheKey, promise);
  return promise;
}

// --- Audit Log ---
export async function writeAuditLog(
  ownerId: string,
  action: string,
  module: string,
  detail: string,
  severity: 'info' | 'warning' | 'sensitive' = 'info'
): Promise<void> {
  try {
    await addDoc(collection(db, 'auditLogs'), {
      ownerId,
      action: clip(action, 120) || 'Action',
      module: clip(module, 80) || 'system',
      detail: clip(detail, 500) || '-',
      severity,
      createdAt: serverTimestamp(),
    });
    invalidateCollection('auditLogs');
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, 'auditLogs');
  }
}

export async function listAuditLogs(ownerId: string): Promise<AuditLogItem[]> {
  const rows = await listOwnerCollection<AuditLogItem>('auditLogs', ownerId, 80);
  return sortByCreatedDesc(rows);
}

// --- User Profile ---
export async function ensureOwnerProfile(
  uid: string,
  email: string,
  displayName: string
): Promise<UserProfile> {
  const refDoc = doc(db, 'users', uid);
  try {
    const snap = await getDoc(refDoc);
    if (snap.exists()) {
      return snap.data() as UserProfile;
    }
    const profilePayload = {
      ownerId: uid,
      email: clip(email.toLowerCase(), 200),
      displayName: clip(displayName || 'NOVA Owner', 120),
      preferredLanguage: 'bilingual' as NovaLanguage,
      defaultModel: 'gemini-helium' as NovaModelId,
      defaultThinkingLevel: 'medium' as NovaThinkingLevel,
      voiceName: 'Kore' as const,
      memoryInjectionEnabled: true,
      confirmSensitiveActions: true,
      starterSeeded: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    await setDoc(refDoc, profilePayload);
    await writeAuditLog(uid, 'Owner workspace initialized', 'auth', `Signed in as ${email}`, 'info');
    return {
      ...profilePayload,
      createdAt: undefined,
      updatedAt: undefined,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `users/${uid}`);
  }
}

export async function updateOwnerProfile(
  uid: string,
  patch: Partial<
    Pick<
      UserProfile,
      | 'displayName'
      | 'preferredLanguage'
      | 'defaultModel'
      | 'defaultThinkingLevel'
      | 'voiceName'
      | 'memoryInjectionEnabled'
      | 'confirmSensitiveActions'
      | 'starterSeeded'
    >
  >
): Promise<void> {
  try {
    await updateDoc(doc(db, 'users', uid), {
      ...patch,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${uid}`);
  }
}

// --- Conversations & Messages ---
export async function listConversations(ownerId: string): Promise<Conversation[]> {
  const rows = await listOwnerCollection<Conversation>('conversations', ownerId, 60);
  return sortByUpdatedDesc(rows);
}

export async function createConversation(
  ownerId: string,
  data: {
    title: string;
    model: NovaModelId;
    thinkingLevel?: NovaThinkingLevel;
    language: NovaLanguage;
    agentId?: string;
    agentName?: string;
  }
): Promise<string> {
  try {
    const payload: Record<string, unknown> = {
      ownerId,
      title: clip(data.title || 'New Conversation', VALIDATION_LIMITS.titleMax),
      model: data.model,
      thinkingLevel: data.thinkingLevel || 'medium',
      language: data.language,
      messageCount: 0,
      lastMessagePreview: '',
      pinned: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (data.agentId) payload.agentId = clip(data.agentId, 128);
    if (data.agentName) payload.agentName = clip(data.agentName, 120);
    const refDoc = await addDoc(collection(db, 'conversations'), payload);
    invalidateCollection('conversations');
    return refDoc.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, 'conversations');
  }
}

export async function updateConversation(
  conversationId: string,
  patch: Partial<
    Pick<
      Conversation,
      'title' | 'model' | 'thinkingLevel' | 'language' | 'agentId' | 'agentName' | 'lastMessagePreview' | 'pinned'
    >
  >
): Promise<void> {
  try {
    const clean: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (patch.title !== undefined) clean.title = clip(patch.title, VALIDATION_LIMITS.titleMax);
    if (patch.model !== undefined) clean.model = patch.model;
    if (patch.thinkingLevel !== undefined) clean.thinkingLevel = patch.thinkingLevel;
    if (patch.language !== undefined) clean.language = patch.language;
    if (patch.agentId !== undefined) clean.agentId = clip(patch.agentId, 128);
    if (patch.agentName !== undefined) clean.agentName = clip(patch.agentName, 120);
    if (patch.lastMessagePreview !== undefined) clean.lastMessagePreview = clip(patch.lastMessagePreview, 290);
    if (patch.pinned !== undefined) clean.pinned = patch.pinned;
    await updateDoc(doc(db, 'conversations', conversationId), clean);
    invalidateCollection('conversations');
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `conversations/${conversationId}`);
  }
}

export async function deleteConversation(ownerId: string, conversationId: string): Promise<void> {
  try {
    const msgs = await listMessages(ownerId, conversationId);
    const batch = writeBatch(db);
    for (const m of msgs) {
      batch.delete(doc(db, 'messages', m.id));
    }
    batch.delete(doc(db, 'conversations', conversationId));
    await batch.commit();
    invalidateCollection('messages');
    invalidateCollection('conversations');
    await writeAuditLog(ownerId, 'Deleted conversation', 'chat', `Conversation ${conversationId}`, 'sensitive');
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `conversations/${conversationId}`);
  }
}

export async function listMessages(ownerId: string, conversationId: string): Promise<ChatMessage[]> {
  const rows = await listOwnerCollection<ChatMessage>(
    'messages',
    ownerId,
    120,
    [where('conversationId', '==', conversationId)],
    conversationId
  );
  return sortByCreatedAsc(rows);
}

export async function addMessage(
  ownerId: string,
  conversationId: string,
  data: {
    role: 'user' | 'assistant';
    content: string;
    model?: string;
    language?: NovaLanguage;
    source?: 'chat' | 'voice' | 'skill' | 'agent';
    attachmentNames?: string[];
  }
): Promise<string> {
  try {
    const payload: Record<string, unknown> = {
      ownerId,
      conversationId,
      role: data.role,
      content: clip(data.content || ' ', VALIDATION_LIMITS.messageMax),
      source: data.source || 'chat',
      createdAt: serverTimestamp(),
    };
    if (data.model) payload.model = clip(data.model, 120);
    if (data.language) payload.language = data.language;
    if (data.attachmentNames && data.attachmentNames.length > 0) {
      payload.attachmentNames = data.attachmentNames.slice(0, 8).map((n) => clip(n, 110));
    }
    const refDoc = await addDoc(collection(db, 'messages'), payload);
    await updateDoc(doc(db, 'conversations', conversationId), {
      messageCount: increment(1),
      lastMessagePreview: clip(data.content, 240),
      updatedAt: serverTimestamp(),
    });
    invalidateCollection('messages');
    invalidateCollection('conversations');
    return refDoc.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, 'messages');
  }
}

// --- Memories ---
export async function listMemories(ownerId: string): Promise<MemoryItem[]> {
  const rows = await listOwnerCollection<MemoryItem>('memories', ownerId, 60);
  return sortByUpdatedDesc(rows);
}

export async function createMemory(
  ownerId: string,
  data: Pick<MemoryItem, 'title' | 'content' | 'category' | 'active' | 'source'>
): Promise<string> {
  try {
    const refDoc = await addDoc(collection(db, 'memories'), {
      ownerId,
      title: clip(data.title, 200),
      content: clip(data.content, 2000),
      category: data.category,
      active: data.active,
      approvedByOwner: true,
      source: data.source || 'manual',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    invalidateCollection('memories');
    await writeAuditLog(ownerId, 'Saved personal memory', 'memory', clip(data.title, 120), 'info');
    return refDoc.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, 'memories');
  }
}

export async function updateMemory(
  id: string,
  patch: Partial<Pick<MemoryItem, 'title' | 'content' | 'category' | 'active' | 'approvedByOwner'>>
): Promise<void> {
  try {
    const clean: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (patch.title !== undefined) clean.title = clip(patch.title, 200);
    if (patch.content !== undefined) clean.content = clip(patch.content, 2000);
    if (patch.category !== undefined) clean.category = patch.category;
    if (patch.active !== undefined) clean.active = patch.active;
    if (patch.approvedByOwner !== undefined) clean.approvedByOwner = patch.approvedByOwner;
    await updateDoc(doc(db, 'memories', id), clean);
    invalidateCollection('memories');
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `memories/${id}`);
  }
}

export async function deleteMemory(ownerId: string, id: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'memories', id));
    invalidateCollection('memories');
    await writeAuditLog(ownerId, 'Deleted memory', 'memory', `Memory ${id}`, 'sensitive');
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `memories/${id}`);
  }
}

// --- Skills ---
export async function listSkills(ownerId: string): Promise<SkillItem[]> {
  const rows = await listOwnerCollection<SkillItem>('skills', ownerId, 50);
  return sortByUpdatedDesc(rows);
}

export async function createSkill(
  ownerId: string,
  data: Pick<SkillItem, 'name' | 'description' | 'category' | 'installed' | 'isCustom' | 'instructions' | 'permissions'>
): Promise<string> {
  try {
    const refDoc = await addDoc(collection(db, 'skills'), {
      ownerId,
      name: clip(data.name, 120),
      description: clip(data.description, 1000),
      category: clip(data.category, 120),
      installed: data.installed,
      isCustom: Boolean(data.isCustom),
      instructions: clip(data.instructions, 8000),
      permissions: (data.permissions || []).slice(0, 10).map((p) => clip(p, 80)),
      executionCount: 0,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    invalidateCollection('skills');
    return refDoc.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, 'skills');
  }
}

export async function updateSkill(
  id: string,
  patch: Partial<
    Pick<
      SkillItem,
      | 'name'
      | 'description'
      | 'category'
      | 'installed'
      | 'instructions'
      | 'permissions'
      | 'lastRunAt'
      | 'lastOutputPreview'
    >
  > & { incrementRun?: boolean }
): Promise<void> {
  try {
    const clean: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (patch.name !== undefined) clean.name = clip(patch.name, 120);
    if (patch.description !== undefined) clean.description = clip(patch.description, 1000);
    if (patch.category !== undefined) clean.category = clip(patch.category, 120);
    if (patch.installed !== undefined) clean.installed = patch.installed;
    if (patch.instructions !== undefined) clean.instructions = clip(patch.instructions, 8000);
    if (patch.permissions !== undefined) clean.permissions = patch.permissions.slice(0, 10).map((p) => clip(p, 80));
    if (patch.lastRunAt !== undefined) clean.lastRunAt = clip(patch.lastRunAt, 120);
    if (patch.lastOutputPreview !== undefined) clean.lastOutputPreview = clip(patch.lastOutputPreview, 490);
    if (patch.incrementRun) clean.executionCount = increment(1);
    await updateDoc(doc(db, 'skills', id), clean);
    invalidateCollection('skills');
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `skills/${id}`);
  }
}

export async function deleteSkill(ownerId: string, id: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'skills', id));
    invalidateCollection('skills');
    await writeAuditLog(ownerId, 'Deleted skill', 'skills', `Skill ${id}`, 'sensitive');
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `skills/${id}`);
  }
}

// --- Agents ---
export async function listAgents(ownerId: string): Promise<AgentItem[]> {
  const rows = await listOwnerCollection<AgentItem>('agents', ownerId, 40);
  return sortByUpdatedDesc(rows);
}

export async function createAgent(
  ownerId: string,
  data: Omit<AgentItem, 'id' | 'ownerId' | 'createdAt' | 'updatedAt'>
): Promise<string> {
  try {
    const refDoc = await addDoc(collection(db, 'agents'), {
      ownerId,
      name: clip(data.name, 120),
      role: data.role,
      description: clip(data.description, 1000),
      systemPrompt: clip(data.systemPrompt, 8000),
      model: data.model,
      language: data.language || 'bilingual',
      permissions: (data.permissions || []).slice(0, 10).map((p) => clip(p, 80)),
      enabled: data.enabled,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    invalidateCollection('agents');
    return refDoc.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, 'agents');
  }
}

export async function updateAgent(
  id: string,
  patch: Partial<Omit<AgentItem, 'id' | 'ownerId' | 'createdAt' | 'updatedAt'>>
): Promise<void> {
  try {
    const clean: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (patch.name !== undefined) clean.name = clip(patch.name, 120);
    if (patch.role !== undefined) clean.role = patch.role;
    if (patch.description !== undefined) clean.description = clip(patch.description, 1000);
    if (patch.systemPrompt !== undefined) clean.systemPrompt = clip(patch.systemPrompt, 8000);
    if (patch.model !== undefined) clean.model = patch.model;
    if (patch.language !== undefined) clean.language = patch.language;
    if (patch.permissions !== undefined) clean.permissions = patch.permissions.slice(0, 10).map((p) => clip(p, 80));
    if (patch.enabled !== undefined) clean.enabled = patch.enabled;
    await updateDoc(doc(db, 'agents', id), clean);
    invalidateCollection('agents');
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `agents/${id}`);
  }
}

export async function deleteAgent(ownerId: string, id: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'agents', id));
    invalidateCollection('agents');
    await writeAuditLog(ownerId, 'Deleted agent', 'agents', `Agent ${id}`, 'sensitive');
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `agents/${id}`);
  }
}

// --- Prompts ---
export async function listPrompts(ownerId: string): Promise<PromptTemplateItem[]> {
  const rows = await listOwnerCollection<PromptTemplateItem>('prompts', ownerId, 60);
  return sortByUpdatedDesc(rows);
}

export async function createPrompt(
  ownerId: string,
  data: Pick<PromptTemplateItem, 'title' | 'category' | 'template' | 'description' | 'favorite'>
): Promise<string> {
  try {
    const refDoc = await addDoc(collection(db, 'prompts'), {
      ownerId,
      title: clip(data.title, 200),
      category: clip(data.category, 120),
      template: clip(data.template, 8000),
      description: clip(data.description || '', 1000),
      favorite: data.favorite,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    invalidateCollection('prompts');
    return refDoc.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, 'prompts');
  }
}

export async function updatePrompt(
  id: string,
  patch: Partial<Pick<PromptTemplateItem, 'title' | 'category' | 'template' | 'description' | 'favorite'>>
): Promise<void> {
  try {
    const clean: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (patch.title !== undefined) clean.title = clip(patch.title, 200);
    if (patch.category !== undefined) clean.category = clip(patch.category, 120);
    if (patch.template !== undefined) clean.template = clip(patch.template, 8000);
    if (patch.description !== undefined) clean.description = clip(patch.description, 1000);
    if (patch.favorite !== undefined) clean.favorite = patch.favorite;
    await updateDoc(doc(db, 'prompts', id), clean);
    invalidateCollection('prompts');
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `prompts/${id}`);
  }
}

export async function deletePrompt(id: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'prompts', id));
    invalidateCollection('prompts');
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `prompts/${id}`);
  }
}

// --- Workflows & Executions ---
export async function listWorkflows(ownerId: string): Promise<WorkflowItem[]> {
  const rows = await listOwnerCollection<WorkflowItem>('workflows', ownerId, 40);
  return sortByUpdatedDesc(rows);
}

export async function createWorkflow(
  ownerId: string,
  data: {
    name: string;
    description?: string;
    triggerType: WorkflowItem['triggerType'];
    scheduleLabel?: string;
    enabled: boolean;
    steps: WorkflowStep[];
  }
): Promise<string> {
  try {
    const refDoc = await addDoc(collection(db, 'workflows'), {
      ownerId,
      name: clip(data.name, 200),
      description: clip(data.description || '', 1000),
      triggerType: data.triggerType,
      scheduleLabel: clip(data.scheduleLabel || '', 120),
      enabled: data.enabled,
      steps: data.steps.slice(0, 20).map((s) => ({
        id: clip(s.id, 64),
        title: clip(s.title, 120),
        type: s.type,
        config: clip(s.config, 4000),
      })),
      runCount: 0,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    invalidateCollection('workflows');
    return refDoc.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, 'workflows');
  }
}

export async function updateWorkflow(
  id: string,
  patch: Partial<Pick<WorkflowItem, 'name' | 'description' | 'triggerType' | 'scheduleLabel' | 'enabled' | 'steps'>> & {
    incrementRun?: boolean;
  }
): Promise<void> {
  try {
    const clean: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (patch.name !== undefined) clean.name = clip(patch.name, 200);
    if (patch.description !== undefined) clean.description = clip(patch.description, 1000);
    if (patch.triggerType !== undefined) clean.triggerType = patch.triggerType;
    if (patch.scheduleLabel !== undefined) clean.scheduleLabel = clip(patch.scheduleLabel, 120);
    if (patch.enabled !== undefined) clean.enabled = patch.enabled;
    if (patch.steps !== undefined) {
      clean.steps = patch.steps.slice(0, 20).map((s) => ({
        id: clip(s.id, 64),
        title: clip(s.title, 120),
        type: s.type,
        config: clip(s.config, 4000),
      }));
    }
    if (patch.incrementRun) clean.runCount = increment(1);
    await updateDoc(doc(db, 'workflows', id), clean);
    invalidateCollection('workflows');
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `workflows/${id}`);
  }
}

export async function deleteWorkflow(ownerId: string, id: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'workflows', id));
    invalidateCollection('workflows');
    await writeAuditLog(ownerId, 'Deleted workflow', 'automation', `Workflow ${id}`, 'sensitive');
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `workflows/${id}`);
  }
}

export async function listWorkflowExecutions(ownerId: string): Promise<WorkflowExecutionItem[]> {
  const rows = await listOwnerCollection<WorkflowExecutionItem>('workflowExecutions', ownerId, 40);
  return sortByCreatedDesc(rows);
}

export async function logWorkflowExecution(
  ownerId: string,
  data: {
    workflowId: string;
    workflowName: string;
    status: 'completed' | 'failed';
    inputText: string;
    finalOutput: string;
    stepCount: number;
    durationMs: number;
  }
): Promise<string> {
  try {
    const refDoc = await addDoc(collection(db, 'workflowExecutions'), {
      ownerId,
      workflowId: data.workflowId,
      workflowName: clip(data.workflowName, 200),
      status: data.status,
      inputText: clip(data.inputText, 4000),
      finalOutput: clip(data.finalOutput, 15500),
      stepCount: data.stepCount,
      durationMs: Math.max(0, Math.round(data.durationMs)),
      createdAt: serverTimestamp(),
    });
    await updateDoc(doc(db, 'workflows', data.workflowId), {
      runCount: increment(1),
      updatedAt: serverTimestamp(),
    });
    invalidateCollection('workflowExecutions');
    invalidateCollection('workflows');
    return refDoc.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, 'workflowExecutions');
  }
}

// --- Knowledge Base Documents ---
export async function listDocuments(ownerId: string): Promise<DocumentItem[]> {
  const rows = await listOwnerCollection<DocumentItem>('documents', ownerId, 50);
  return sortByUpdatedDesc(rows);
}

export async function uploadDocumentFileToStorage(ownerId: string, file: File): Promise<string | undefined> {
  try {
    const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
    const storagePath = `owners/${ownerId}/documents/${Date.now()}_${safeName}`;
    const storageRef = ref(storage, storagePath);
    await uploadBytes(storageRef, file, { contentType: file.type || 'application/octet-stream' });
    return storagePath;
  } catch {
    // If Firebase Storage bucket isn't enabled yet in console, gracefully continue storing extracted text in Firestore
    return undefined;
  }
}

export async function createDocumentRecord(
  ownerId: string,
  data: {
    title: string;
    kind: DocumentItem['kind'];
    content: string;
    summary: string;
    fileSizeBytes?: number;
    mimeType?: string;
    storagePath?: string;
    tags?: string[];
  }
): Promise<string> {
  try {
    const payload: Record<string, unknown> = {
      ownerId,
      title: clip(data.title, 200),
      kind: data.kind,
      content: clip(data.content, 49500),
      summary: clip(data.summary, 3950),
      tags: (data.tags || []).slice(0, 10).map((t) => clip(t, 60)),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (data.fileSizeBytes !== undefined) payload.fileSizeBytes = Math.max(0, Math.round(data.fileSizeBytes));
    if (data.mimeType) payload.mimeType = clip(data.mimeType, 120);
    if (data.storagePath) payload.storagePath = clip(data.storagePath, 500);
    const refDoc = await addDoc(collection(db, 'documents'), payload);
    invalidateCollection('documents');
    await writeAuditLog(ownerId, 'Added knowledge document', 'knowledge', clip(data.title, 120), 'info');
    return refDoc.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, 'documents');
  }
}

export async function updateDocumentRecord(
  id: string,
  patch: Partial<Pick<DocumentItem, 'title' | 'content' | 'summary' | 'tags'>>
): Promise<void> {
  try {
    const clean: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (patch.title !== undefined) clean.title = clip(patch.title, 200);
    if (patch.content !== undefined) clean.content = clip(patch.content, 49500);
    if (patch.summary !== undefined) clean.summary = clip(patch.summary, 3950);
    if (patch.tags !== undefined) clean.tags = patch.tags.slice(0, 10).map((t) => clip(t, 60));
    await updateDoc(doc(db, 'documents', id), clean);
    invalidateCollection('documents');
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `documents/${id}`);
  }
}

export async function deleteDocumentRecord(ownerId: string, id: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'documents', id));
    invalidateCollection('documents');
    await writeAuditLog(ownerId, 'Deleted document', 'knowledge', `Document ${id}`, 'sensitive');
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `documents/${id}`);
  }
}

// --- Tasks, Reminders, Notifications ---
export async function listTasks(ownerId: string): Promise<TaskItem[]> {
  const rows = await listOwnerCollection<TaskItem>('tasks', ownerId, 60);
  return sortByUpdatedDesc(rows);
}

export async function createTask(
  ownerId: string,
  data: Pick<TaskItem, 'title' | 'notes' | 'priority' | 'status' | 'dueDate'>
): Promise<string> {
  try {
    const refDoc = await addDoc(collection(db, 'tasks'), {
      ownerId,
      title: clip(data.title, 200),
      notes: clip(data.notes || '', 2000),
      priority: data.priority,
      status: data.status,
      dueDate: clip(data.dueDate || '', 40),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    invalidateCollection('tasks');
    return refDoc.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, 'tasks');
  }
}

export async function updateTask(
  id: string,
  patch: Partial<Pick<TaskItem, 'title' | 'notes' | 'priority' | 'status' | 'dueDate'>>
): Promise<void> {
  try {
    const clean: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (patch.title !== undefined) clean.title = clip(patch.title, 200);
    if (patch.notes !== undefined) clean.notes = clip(patch.notes, 2000);
    if (patch.priority !== undefined) clean.priority = patch.priority;
    if (patch.status !== undefined) clean.status = patch.status;
    if (patch.dueDate !== undefined) clean.dueDate = clip(patch.dueDate, 40);
    await updateDoc(doc(db, 'tasks', id), clean);
    invalidateCollection('tasks');
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `tasks/${id}`);
  }
}

export async function deleteTask(id: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'tasks', id));
    invalidateCollection('tasks');
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `tasks/${id}`);
  }
}

export async function listReminders(ownerId: string): Promise<ReminderItem[]> {
  const rows = await listOwnerCollection<ReminderItem>('reminders', ownerId, 40);
  return sortByCreatedDesc(rows);
}

export async function createReminder(
  ownerId: string,
  data: Pick<ReminderItem, 'title' | 'remindAt' | 'repeat'>
): Promise<string> {
  try {
    const refDoc = await addDoc(collection(db, 'reminders'), {
      ownerId,
      title: clip(data.title, 200),
      remindAt: clip(data.remindAt, 60),
      repeat: data.repeat || 'none',
      completed: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    invalidateCollection('reminders');
    return refDoc.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, 'reminders');
  }
}

export async function updateReminder(
  id: string,
  patch: Partial<Pick<ReminderItem, 'title' | 'remindAt' | 'repeat' | 'completed'>>
): Promise<void> {
  try {
    const clean: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (patch.title !== undefined) clean.title = clip(patch.title, 200);
    if (patch.remindAt !== undefined) clean.remindAt = clip(patch.remindAt, 60);
    if (patch.repeat !== undefined) clean.repeat = patch.repeat;
    if (patch.completed !== undefined) clean.completed = patch.completed;
    await updateDoc(doc(db, 'reminders', id), clean);
    invalidateCollection('reminders');
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `reminders/${id}`);
  }
}

export async function deleteReminder(id: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'reminders', id));
    invalidateCollection('reminders');
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `reminders/${id}`);
  }
}

export async function listNotifications(ownerId: string): Promise<NotificationItem[]> {
  const rows = await listOwnerCollection<NotificationItem>('notifications', ownerId, 40);
  return sortByCreatedDesc(rows);
}

export async function createNotification(
  ownerId: string,
  data: Pick<NotificationItem, 'title' | 'body' | 'kind'>
): Promise<string> {
  try {
    const refDoc = await addDoc(collection(db, 'notifications'), {
      ownerId,
      title: clip(data.title, 200),
      body: clip(data.body, 1000),
      kind: data.kind,
      read: false,
      createdAt: serverTimestamp(),
    });
    invalidateCollection('notifications');
    return refDoc.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, 'notifications');
  }
}

export async function markNotificationRead(id: string, read = true): Promise<void> {
  try {
    await updateDoc(doc(db, 'notifications', id), { read });
    invalidateCollection('notifications');
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `notifications/${id}`);
  }
}

// --- Integrations & MCP Servers ---
export async function listIntegrations(ownerId: string): Promise<IntegrationItem[]> {
  const rows = await listOwnerCollection<IntegrationItem>('integrations', ownerId, 20);
  return sortByCreatedAsc(rows);
}

export async function createIntegration(
  ownerId: string,
  data: Pick<IntegrationItem, 'provider' | 'label' | 'status' | 'endpointUrl' | 'scopes' | 'notes'>
): Promise<string> {
  try {
    const refDoc = await addDoc(collection(db, 'integrations'), {
      ownerId,
      provider: data.provider,
      label: clip(data.label, 120),
      status: data.status,
      endpointUrl: clip(data.endpointUrl || '', 1000),
      scopes: (data.scopes || []).slice(0, 10).map((s) => clip(s, 80)),
      notes: clip(data.notes || '', 1000),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    invalidateCollection('integrations');
    await writeAuditLog(ownerId, 'Configured integration', 'integrations', clip(data.label, 120), 'sensitive');
    return refDoc.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, 'integrations');
  }
}

export async function updateIntegration(
  id: string,
  patch: Partial<Pick<IntegrationItem, 'label' | 'status' | 'endpointUrl' | 'scopes' | 'notes'>>
): Promise<void> {
  try {
    const clean: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (patch.label !== undefined) clean.label = clip(patch.label, 120);
    if (patch.status !== undefined) clean.status = patch.status;
    if (patch.endpointUrl !== undefined) clean.endpointUrl = clip(patch.endpointUrl, 1000);
    if (patch.scopes !== undefined) clean.scopes = patch.scopes.slice(0, 10).map((s) => clip(s, 80));
    if (patch.notes !== undefined) clean.notes = clip(patch.notes, 1000);
    await updateDoc(doc(db, 'integrations', id), clean);
    invalidateCollection('integrations');
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `integrations/${id}`);
  }
}

export async function listMcpServers(ownerId: string): Promise<McpServerItem[]> {
  const rows = await listOwnerCollection<McpServerItem>('mcpServers', ownerId, 20);
  return sortByUpdatedDesc(rows);
}

export async function createMcpServer(
  ownerId: string,
  data: Pick<McpServerItem, 'name' | 'url' | 'transport' | 'requireApproval' | 'permissions'>
): Promise<string> {
  try {
    const refDoc = await addDoc(collection(db, 'mcpServers'), {
      ownerId,
      name: clip(data.name, 120),
      url: clip(data.url, 1000),
      transport: data.transport,
      status: 'unchecked',
      requireApproval: data.requireApproval,
      permissions: (data.permissions || ['tools:read']).slice(0, 10).map((p) => clip(p, 80)),
      discoveredTools: [],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    invalidateCollection('mcpServers');
    await writeAuditLog(ownerId, 'Registered MCP server', 'mcp', clip(data.name, 120), 'sensitive');
    return refDoc.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, 'mcpServers');
  }
}

export async function updateMcpServer(
  id: string,
  patch: Partial<
    Pick<
      McpServerItem,
      | 'name'
      | 'url'
      | 'transport'
      | 'status'
      | 'requireApproval'
      | 'permissions'
      | 'discoveredTools'
      | 'lastCheckedAt'
      | 'lastError'
    >
  >
): Promise<void> {
  try {
    const clean: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (patch.name !== undefined) clean.name = clip(patch.name, 120);
    if (patch.url !== undefined) clean.url = clip(patch.url, 1000);
    if (patch.transport !== undefined) clean.transport = patch.transport;
    if (patch.status !== undefined) clean.status = patch.status;
    if (patch.requireApproval !== undefined) clean.requireApproval = patch.requireApproval;
    if (patch.permissions !== undefined) clean.permissions = patch.permissions.slice(0, 10).map((p) => clip(p, 80));
    if (patch.discoveredTools !== undefined) clean.discoveredTools = patch.discoveredTools.slice(0, 20);
    if (patch.lastCheckedAt !== undefined) clean.lastCheckedAt = clip(patch.lastCheckedAt, 120);
    if (patch.lastError !== undefined) clean.lastError = clip(patch.lastError, 500);
    await updateDoc(doc(db, 'mcpServers', id), clean);
    invalidateCollection('mcpServers');
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `mcpServers/${id}`);
  }
}

export async function deleteMcpServer(ownerId: string, id: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'mcpServers', id));
    invalidateCollection('mcpServers');
    await writeAuditLog(ownerId, 'Removed MCP server', 'mcp', `Server ${id}`, 'sensitive');
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `mcpServers/${id}`);
  }
}

// --- Explicit One-Time Starter Workspace Initializer (never runs on mount/empty snapshot) ---
export async function seedStarterWorkspace(ownerId: string): Promise<void> {
  const starterAgents: Array<Omit<AgentItem, 'id' | 'ownerId' | 'createdAt' | 'updatedAt'>> = [
    {
      name: 'Personal Assistant',
      role: 'assistant',
      description: 'Executive daily planning, Tamil/English communication, and clear next steps.',
      systemPrompt: 'Act as a sharp, warm personal executive assistant. Prioritize clarity, concise action items, and respectful bilingual Tamil/English fluency.',
      model: 'gemini-helium',
      language: 'bilingual',
      permissions: ['read_memory', 'create_task'],
      enabled: true,
    },
    {
      name: 'Research Agent',
      role: 'research',
      description: 'Structured synthesis, trade-off matrices, and deep topic breakdowns.',
      systemPrompt: 'Act as a thorough research analyst. Separate verified facts from assumptions, compare alternatives in clean tables, and end with concrete recommendations.',
      model: 'gemini-helium',
      language: 'en',
      permissions: ['read_memory', 'read_knowledge'],
      enabled: true,
    },
    {
      name: 'Coding Agent',
      role: 'coding',
      description: 'TypeScript, React, Node.js, Android Kotlin, debugging, and architecture reviews.',
      systemPrompt: 'Act as a senior full-stack software engineer. Write clean, secure, typed code. Explain edge cases and avoid deprecated APIs.',
      model: 'gemini-helium',
      language: 'en',
      permissions: ['read_memory'],
      enabled: true,
    },
    {
      name: 'Writing Agent',
      role: 'writing',
      description: 'Emails, essays, Tamil/English editing, tone adaptation, and executive summaries.',
      systemPrompt: 'Act as a precise editor and writer. Preserve the owner’s authentic voice while sharpening clarity, flow, and tone in Tamil or English.',
      model: 'gemini-helium',
      language: 'bilingual',
      permissions: ['read_memory'],
      enabled: true,
    },
    {
      name: 'Document Agent',
      role: 'document',
      description: 'Extracts structured decisions, risks, and action tables from PDFs and notes.',
      systemPrompt: 'Analyze long documents carefully. Output an executive summary, key facts, open questions, and owner action items.',
      model: 'gemini-helium',
      language: 'bilingual',
      permissions: ['read_knowledge'],
      enabled: true,
    },
    {
      name: 'Automation Agent',
      role: 'automation',
      description: 'Designs multi-step workflows, prompt chains, and webhook triggers.',
      systemPrompt: 'Help design reliable, safe multi-step automations with clear trigger conditions, validation gates, and owner approval before external actions.',
      model: 'gemini-3.5-flash-lite',
      language: 'en',
      permissions: ['read_memory', 'draft_workflow'],
      enabled: true,
    },
  ];

  const starterSkills = [
    {
      name: 'Tamil–English Translator',
      description: 'Natural contextual translation preserving nuance and technical terms.',
      category: 'Language',
      installed: true,
      isCustom: false,
      instructions: 'Translate the provided text naturally between Tamil (தமிழ்) and English. Preserve tone, formatting, and technical terms accurately.',
      permissions: ['read_input'],
    },
    {
      name: 'Daily Briefing Composer',
      description: 'Turns rough notes and pending tasks into a prioritized 1-minute morning brief.',
      category: 'Productivity',
      installed: true,
      isCustom: false,
      instructions: 'Organize the owner input into Top 3 Priorities, Quick Wins, and Suggested Focus Blocks.',
      permissions: ['read_memory'],
    },
    {
      name: 'Code Review Checklist',
      description: 'Audits a code snippet for correctness, security gaps, and readability.',
      category: 'Engineering',
      installed: true,
      isCustom: false,
      instructions: 'Review the pasted code for bugs, security risks, edge cases, and maintainability. Return prioritized fixes.',
      permissions: ['read_input'],
    },
    {
      name: 'Meeting Minutes Extractor',
      description: 'Converts raw call transcripts into decisions, owners, and deadlines.',
      category: 'Documents',
      installed: false,
      isCustom: false,
      instructions: 'Extract Key Decisions, Action Items with owners/dates, and Open Risks from the transcript.',
      permissions: ['read_knowledge'],
    },
  ];

  const starterPrompts = [
    {
      title: 'Executive Email Reply',
      category: 'Communication',
      description: 'Draft a crisp reply tailored to tone and language.',
      template: 'Draft a {{tone}} email reply in {{language}} responding to this message:\n\n{{message}}\n\nKey points to include: {{points}}',
      favorite: true,
    },
    {
      title: 'Architecture Trade-Off Review',
      category: 'Engineering',
      description: 'Compare two engineering designs objectively.',
      template: 'Compare Option A ({{option_a}}) vs Option B ({{option_b}}) for {{goal}}. Provide a concise table covering complexity, security, cost, and maintenance.',
      favorite: true,
    },
    {
      title: 'Tamil Voice Summary',
      category: 'Language',
      description: 'Summarize English text into crisp spoken Tamil.',
      template: 'Summarize the following content in clear, natural conversational Tamil suitable for voice playback:\n\n{{content}}',
      favorite: false,
    },
  ];

  const starterIntegrations: Array<Pick<IntegrationItem, 'provider' | 'label' | 'status' | 'notes' | 'scopes'>> = [
    {
      provider: 'gmail',
      label: 'Gmail',
      status: 'not_configured',
      scopes: ['gmail.readonly', 'gmail.send'],
      notes: 'Requires Google Workspace OAuth authorization before reading or drafting mail.',
    },
    {
      provider: 'google_calendar',
      label: 'Google Calendar',
      status: 'not_configured',
      scopes: ['calendar.events'],
      notes: 'Requires Google Workspace OAuth authorization before accessing schedule events.',
    },
    {
      provider: 'google_drive',
      label: 'Google Drive',
      status: 'not_configured',
      scopes: ['drive.readonly'],
      notes: 'Requires Google Workspace OAuth authorization to index Drive files.',
    },
    {
      provider: 'telegram',
      label: 'Telegram Bot',
      status: 'not_configured',
      scopes: ['webhook'],
      notes: 'Configure a server-side bot webhook token in Cloud Run secrets to enable live Telegram relays.',
    },
  ];

  const batch = writeBatch(db);
  for (const agent of starterAgents) {
    const refDoc = doc(collection(db, 'agents'));
    batch.set(refDoc, { ...agent, ownerId, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
  }
  for (const skill of starterSkills) {
    const refDoc = doc(collection(db, 'skills'));
    batch.set(refDoc, { ...skill, ownerId, executionCount: 0, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
  }
  for (const p of starterPrompts) {
    const refDoc = doc(collection(db, 'prompts'));
    batch.set(refDoc, { ...p, ownerId, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
  }
  for (const integ of starterIntegrations) {
    const refDoc = doc(collection(db, 'integrations'));
    batch.set(refDoc, { ...integ, ownerId, endpointUrl: '', createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
  }

  const wfRef = doc(collection(db, 'workflows'));
  batch.set(wfRef, {
    ownerId,
    name: 'Morning Focus Brief',
    description: 'Summarizes raw morning notes into prioritized English & Tamil action items.',
    triggerType: 'manual',
    scheduleLabel: 'Daily 08:00 AM',
    enabled: true,
    steps: [
      { id: 's1', title: 'Input Trigger', type: 'trigger', config: 'Owner morning notes and tasks' },
      { id: 's2', title: 'Prioritize Goals', type: 'ai_prompt', config: 'Extract the top 3 high-impact tasks for today and identify any blockers.' },
      { id: 's3', title: 'Bilingual Summary', type: 'ai_prompt', config: 'Produce a crisp 4-line summary in English followed by a concise 2-line Tamil encouragement.' },
    ],
    runCount: 0,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  batch.update(doc(db, 'users', ownerId), {
    starterSeeded: true,
    updatedAt: serverTimestamp(),
  });

  await batch.commit();
  clearFirestoreCache();
  await writeAuditLog(ownerId, 'Initialized starter library', 'system', 'Seeded agents, skills, prompts, workflow, and integration slots.', 'info');
}

// --- Real-Time Computer Use Agent Sessions & Actions ---
export async function listComputerSessions(ownerId: string): Promise<ComputerSessionItem[]> {
  const rows = await listOwnerCollection<ComputerSessionItem>('computerSessions', ownerId, 25);
  return sortByUpdatedDesc(rows);
}

export async function createComputerSession(
  ownerId: string,
  data: Pick<ComputerSessionItem, 'goal' | 'platform' | 'language' | 'status'>
): Promise<string> {
  try {
    const refDoc = await addDoc(collection(db, 'computerSessions'), {
      ownerId,
      goal: clip(data.goal, 1000),
      platform: data.platform,
      language: data.language,
      status: data.status,
      progress: 0,
      stepCount: 0,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    invalidateCollection('computerSessions');
    await writeAuditLog(ownerId, 'Started computer-use session', 'computer_use', clip(data.goal, 140), 'info');
    return refDoc.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, 'computerSessions');
  }
}

export async function updateComputerSession(
  id: string,
  patch: Partial<Pick<ComputerSessionItem, 'status' | 'progress' | 'activeApp' | 'summary' | 'stepCount'>>
): Promise<void> {
  try {
    const clean: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (patch.status !== undefined) clean.status = patch.status;
    if (patch.progress !== undefined) clean.progress = Math.max(0, Math.min(100, Math.round(patch.progress)));
    if (patch.activeApp !== undefined) clean.activeApp = clip(patch.activeApp, 160);
    if (patch.summary !== undefined) clean.summary = clip(patch.summary, 2000);
    if (patch.stepCount !== undefined) clean.stepCount = Math.max(0, Math.min(500, Math.round(patch.stepCount)));
    await updateDoc(doc(db, 'computerSessions', id), clean);
    invalidateCollection('computerSessions');
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `computerSessions/${id}`);
  }
}

export async function deleteComputerSession(ownerId: string, id: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'computerSessions', id));
    invalidateCollection('computerSessions');
    await writeAuditLog(ownerId, 'Deleted computer-use session', 'computer_use', `Session ${id}`, 'sensitive');
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `computerSessions/${id}`);
  }
}

export async function listComputerActions(ownerId: string, sessionId: string): Promise<ComputerActionItem[]> {
  const rows = await listOwnerCollection<ComputerActionItem>(
    'computerActions',
    ownerId,
    120,
    [where('sessionId', '==', sessionId)],
    sessionId
  );
  return [...rows].sort((a, b) => a.sequence - b.sequence);
}

export async function logComputerAction(
  ownerId: string,
  data: {
    sessionId: string;
    sequence: number;
    actionType: ComputerActionItem['actionType'];
    targetLabel: string;
    status: ComputerActionItem['status'];
    valuePreview?: string;
    reasoning?: string;
    requiresConfirmation: boolean;
    verified: boolean;
    verificationNote?: string;
    safetyFlag?: string;
  }
): Promise<string> {
  try {
    const payload: Record<string, unknown> = {
      ownerId,
      sessionId: data.sessionId,
      sequence: Math.max(0, Math.min(500, Math.round(data.sequence))),
      actionType: data.actionType,
      targetLabel: clip(data.targetLabel || 'Screen target', 240),
      status: data.status,
      requiresConfirmation: Boolean(data.requiresConfirmation),
      verified: Boolean(data.verified),
      createdAt: serverTimestamp(),
    };
    if (data.valuePreview) payload.valuePreview = clip(data.valuePreview, 500);
    if (data.reasoning) payload.reasoning = clip(data.reasoning, 1000);
    if (data.verificationNote) payload.verificationNote = clip(data.verificationNote, 500);
    if (data.safetyFlag) payload.safetyFlag = clip(data.safetyFlag, 500);

    const refDoc = await addDoc(collection(db, 'computerActions'), payload);
    invalidateCollection('computerActions');
    return refDoc.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, 'computerActions');
  }
}

export async function updateComputerAction(
  id: string,
  patch: Partial<Pick<ComputerActionItem, 'status' | 'verified' | 'verificationNote' | 'safetyFlag'>>
): Promise<void> {
  try {
    const clean: Record<string, unknown> = {};
    if (patch.status !== undefined) clean.status = patch.status;
    if (patch.verified !== undefined) clean.verified = patch.verified;
    if (patch.verificationNote !== undefined) clean.verificationNote = clip(patch.verificationNote, 500);
    if (patch.safetyFlag !== undefined) clean.safetyFlag = clip(patch.safetyFlag, 500);
    await updateDoc(doc(db, 'computerActions', id), clean);
    invalidateCollection('computerActions');
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `computerActions/${id}`);
  }
}
