import type {
  AgentDataParts,
  ApiErrorBody,
  ApiErrorCode,
  AppFileResult,
  ApprovalDecision,
  AppsSetResult,
  AppTemplate,
  ArtifactSummary,
  ChatFeatures,
  ChatFile,
  CompactRequestBody,
  ConversationDetail,
  ConversationSearchResult,
  CostStatus,
  HostCheckStatus,
  OpenRouterHostAccess,
  OpenRouterHosts,
  ConversationSummary,
  CreateAppTemplateInput,
  CreateConversationInput,
  CreateProviderCredentialInput,
  CredentialModels,
  DefaultModel,
  HostDecision,
  HostGrants,
  DeviceSummary,
  ImportChatRequest,
  ImportChatResult,
  Flashcard,
  FlashcardDeck,
  FlashcardReview,
  Inspection,
  LinkConversationInput,
  Memory,
  MemoryInput,
  MessageMetadata,
  PairingInfo,
  Skill,
  SkillInput,
  ProviderCredential,
  PublicSettings,
  RequestAppFileInput,
  SearchTestRequest,
  SearchTestResult,
  ServerActivity,
  ServerSettings,
  SuggestionsResponse,
  UpdateAppTemplateInput,
  UpdateChatFeatures,
  UpdateDeckInput,
  UpdateDeviceInput,
  UpdateLinkInput,
  UpdateProviderCredentialInput,
  UpdateServerSettings,
  VmStopResult,
} from '@hearth/shared';
import { CLIENT_ID_HEADER } from '@hearth/shared';
import type { UIMessage } from 'ai';
import type { MessageKey, TranslateFn } from '@/i18n/index.ts';
import { CLIENT_ID } from './client-id.ts';
import { noteReachable } from './offline.ts';

/**
 * Chat message type shared with the server.
 */
export type ChatMessage = UIMessage<MessageMetadata, AgentDataParts>;

/**
 * Error raised for non-2xx API responses and network failures.
 */
export class ApiError extends Error {
  /** HTTP status, or 0 if the server could not be reached. */
  readonly status: number;
  /** Stable error code, or `network` when no response arrived. */
  readonly code: ApiErrorCode | 'network';

  /**
   * @param status - HTTP status, 0 for network errors.
   * @param code - Error code from the response body.
   * @param message - English detail from the server.
   */
  constructor(status: number, code: ApiErrorCode | 'network', message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

/** Options of {@link request}. */
interface RequestOptions {
  /**
   * Only the server's current answer counts: a copy the service worker
   * kept is refused like a network error. Bringing a chat up to date from
   * an old copy would take back what the page already showed.
   */
  live?: boolean;
}

async function request<T>(method: string, path: string, body?: unknown, options: RequestOptions = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      credentials: 'same-origin',
      headers: { [CLIENT_ID_HEADER]: CLIENT_ID, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (error) {
    noteReachable(false);
    throw new ApiError(0, 'network', error instanceof Error ? error.message : 'Network error');
  }
  // The service worker marks what it answers from its cache.
  const kept = response.headers.get('x-hearth-offline') === '1';
  noteReachable(!kept);
  if (kept && options.live) {
    throw new ApiError(0, 'network', 'Only a kept copy is available');
  }
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as ApiErrorBody | null;
    throw new ApiError(response.status, payload?.error.code ?? 'internal', payload?.error.message ?? response.statusText);
  }
  if (response.status === 204) {
    // Read to the end, or the browser reports the request as aborted.
    await response.text().catch(() => '');
    return undefined as T;
  }
  return (await response.json()) as T;
}

async function uploadFile(file: Blob, name: string, path = '/api/files'): Promise<ChatFile> {
  let response: Response;
  try {
    // The raw bytes as the body; the server decides the type by the contents.
    response = await fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(name) },
      body: file,
    });
  } catch (error) {
    throw new ApiError(0, 'network', error instanceof Error ? error.message : 'Network error');
  }
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as ApiErrorBody | null;
    throw new ApiError(response.status, payload?.error.code ?? 'internal', payload?.error.message ?? response.statusText);
  }
  return (await response.json()) as ChatFile;
}

/**
 * Asks the server for an export file of some of the user's chats.
 *
 * @param ids - The chats.
 * @returns The file and the name the server gave it.
 * @throws {ApiError} When the server refuses or cannot be reached.
 */
async function exportChats(ids: string[]): Promise<{ blob: Blob; fileName: string }> {
  let response: Response;
  try {
    response = await fetch('/api/transfer/export', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { [CLIENT_ID_HEADER]: CLIENT_ID, 'content-type': 'application/json' },
      body: JSON.stringify({ ids }),
    });
  } catch (error) {
    throw new ApiError(0, 'network', error instanceof Error ? error.message : 'Network error');
  }
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as ApiErrorBody | null;
    throw new ApiError(response.status, payload?.error.code ?? 'internal', payload?.error.message ?? response.statusText);
  }
  let blob: Blob;
  try {
    blob = await response.blob();
  } catch (error) {
    // The server writes the file while it sends it; a failure on the way
    // ends the stream early.
    throw new ApiError(0, 'network', error instanceof Error ? error.message : 'Export broken off');
  }
  const fileName = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') ?? '')?.[1] ?? 'hearth-chats.json';
  return { blob, fileName };
}

/**
 * Typed client for the app's JSON API (everything except `/api/auth`).
 */
export const api = {
  files: {
    upload: (file: Blob, name: string) => uploadFile(file, name),
  },
  settings: {
    public: () => request<PublicSettings>('GET', '/settings'),
    get: () => request<ServerSettings>('GET', '/admin/settings'),
    update: (patch: UpdateServerSettings) => request<ServerSettings>('PATCH', '/admin/settings', patch),
    testSearch: (draft: SearchTestRequest = {}) => request<SearchTestResult>('POST', '/admin/settings/search/test', draft),
  },
  providers: {
    list: () => request<ProviderCredential[]>('GET', '/providers'),
    create: (input: CreateProviderCredentialInput) => request<ProviderCredential>('POST', '/providers', input),
    update: (id: string, patch: UpdateProviderCredentialInput) =>
      request<ProviderCredential>('PATCH', `/providers/${encodeURIComponent(id)}`, patch),
    remove: (id: string) => request<void>('DELETE', `/providers/${encodeURIComponent(id)}`),
    test: (id: string) => request<CredentialModels>('GET', `/providers/${encodeURIComponent(id)}/models`),
  },
  models: {
    list: () => request<CredentialModels[]>('GET', '/models'),
  },
  devices: {
    list: () => request<DeviceSummary[]>('GET', '/devices'),
    remove: (id: string) => request<void>('DELETE', `/devices/${encodeURIComponent(id)}`),
    update: (id: string, input: UpdateDeviceInput) =>
      request<DeviceSummary>('PATCH', `/devices/${encodeURIComponent(id)}`, input),
    stopVm: (id: string) => request<VmStopResult>('POST', `/devices/${encodeURIComponent(id)}/vm/stop`),
    requestAppFile: (id: string, input: RequestAppFileInput) =>
      request<AppFileResult>('POST', `/devices/${encodeURIComponent(id)}/app-files`, input),
    setApps: (id: string, project: string, enabled: string[]) =>
      request<AppsSetResult>('PUT', `/devices/${encodeURIComponent(id)}/projects/${encodeURIComponent(project)}/apps`, { enabled }),
    pairing: (userCode: string) => request<PairingInfo>('GET', `/devices/pairing/${encodeURIComponent(userCode)}`),
    decide: (userCode: string, approve: boolean) =>
      request<PairingInfo>('POST', `/devices/pairing/${encodeURIComponent(userCode)}`, { approve }),
  },
  features: {
    get: () => request<ChatFeatures>('GET', '/features'),
    update: (patch: UpdateChatFeatures) => request<ChatFeatures>('PATCH', '/features', patch),
    defaultModel: () => request<DefaultModel>('GET', '/features/default-model'),
    setDefaultModel: (model: DefaultModel) => request<DefaultModel>('PUT', '/features/default-model', model),
  },
  suggestions: {
    /** Today's suggestions for the start page, in the page's language. */
    today: (lang: 'de' | 'en') => request<SuggestionsResponse>('GET', `/suggestions?lang=${lang}`),
  },
  admin: {
    activity: () => request<ServerActivity>('GET', '/admin/activity'),
  },
  tags: {
    rename: (from: string, to: string) => request<{ chats: number }>('PATCH', '/tags', { from, to }),
    remove: (name: string) => request<{ chats: number }>('DELETE', '/tags', { name }),
  },
  openrouter: {
    hosts: (model: string) => request<OpenRouterHosts>('GET', `/openrouter/hosts?model=${encodeURIComponent(model)}`),
    pin: (model: string, host: string | null) => request<OpenRouterHosts>('PUT', '/openrouter/hosts', { model, host }),
    access: (model: string, credential: string) =>
      request<OpenRouterHostAccess>('GET', `/openrouter/access?model=${encodeURIComponent(model)}&credential=${encodeURIComponent(credential)}`),
    accessStatus: () => request<HostCheckStatus>('GET', '/openrouter/access/status'),
    refreshAccess: () => request<HostCheckStatus>('POST', '/openrouter/access/refresh'),
    setAccessCheck: (enabled: boolean) => request<HostCheckStatus>('PUT', '/openrouter/access/settings', { enabled }),
  },
  costs: {
    get: () => request<CostStatus>('GET', '/costs'),
    setLimit: (daily: number | null) => request<CostStatus>('PUT', '/costs/limit', { daily }),
  },
  skills: {
    list: (lang: string) => request<Skill[]>('GET', `/skills?lang=${encodeURIComponent(lang)}`),
    create: (input: SkillInput) => request<Skill>('POST', '/skills', input),
    update: (id: string, input: SkillInput) => request<Skill>('PUT', `/skills/${encodeURIComponent(id)}`, input),
    remove: (id: string) => request<void>('DELETE', `/skills/${encodeURIComponent(id)}`),
    /** Takes the template's new version (`adopt`) or keeps the user's text (`keep`). */
    settle: (id: string, action: 'adopt' | 'keep') => request<Skill>('POST', `/skills/${encodeURIComponent(id)}/template`, { action }),
    /** Switches a skill of the admin on or off for the signed-in user. */
    setServer: (id: string, enabled: boolean) => request<Skill>('PUT', `/skills/server/${encodeURIComponent(id)}`, { enabled }),
  },
  artifacts: {
    list: () => request<ArtifactSummary[]>('GET', '/artifacts'),
    get: (id: string) => request<FlashcardDeck>('GET', `/artifacts/${encodeURIComponent(id)}`),
    update: (id: string, input: UpdateDeckInput) => request<FlashcardDeck>('PATCH', `/artifacts/${encodeURIComponent(id)}`, input),
    /** Records "knew it" or "did not know" for one card while studying. */
    review: (id: string, review: FlashcardReview) => request<Flashcard>('POST', `/artifacts/${encodeURIComponent(id)}/review`, review),
    /** Sets every card back to the first stage. */
    reset: (id: string) => request<FlashcardDeck>('POST', `/artifacts/${encodeURIComponent(id)}/reset`),
    remove: (id: string) => request<void>('DELETE', `/artifacts/${encodeURIComponent(id)}`),
  },
  adminSkills: {
    list: () => request<Skill[]>('GET', '/admin/skills'),
    create: (input: SkillInput) => request<Skill>('POST', '/admin/skills', input),
    update: (id: string, input: SkillInput) => request<Skill>('PUT', `/admin/skills/${encodeURIComponent(id)}`, input),
    remove: (id: string) => request<void>('DELETE', `/admin/skills/${encodeURIComponent(id)}`),
  },
  memories: {
    list: () => request<Memory[]>('GET', '/memories'),
    create: (input: MemoryInput) => request<Memory>('POST', '/memories', input),
    update: (id: string, input: MemoryInput) => request<Memory>('PUT', `/memories/${encodeURIComponent(id)}`, input),
    remove: (id: string) => request<void>('DELETE', `/memories/${encodeURIComponent(id)}`),
    confirm: (id: string) => request<Memory>('POST', `/memories/${encodeURIComponent(id)}/confirm`),
  },
  appTemplates: {
    list: () => request<AppTemplate[]>('GET', '/app-templates'),
    create: (input: CreateAppTemplateInput) => request<AppTemplate>('POST', '/app-templates', input),
    update: (id: string, input: UpdateAppTemplateInput) => request<AppTemplate>('PUT', `/app-templates/${encodeURIComponent(id)}`, input),
    remove: (id: string) => request<void>('DELETE', `/app-templates/${encodeURIComponent(id)}`),
  },
  transfer: {
    export: exportChats,
    /** Uploads one file of a chat to import; documents keep the text of the export. */
    uploadFile: (file: Blob, name: string) => uploadFile(file, name, '/api/transfer/files'),
    /** Imports one chat of an export file; the server checks the chat itself. */
    importChat: (input: Omit<ImportChatRequest, 'chat'> & { chat: object }) => request<ImportChatResult>('POST', '/transfer/chats', input),
  },
  conversations: {
    list: () => request<ConversationSummary[]>('GET', '/conversations'),
    search: (query: string) => request<ConversationSearchResult>('GET', `/conversations/search?q=${encodeURIComponent(query)}`),
    get: (id: string, options?: RequestOptions) =>
      request<ConversationDetail<ChatMessage>>('GET', `/conversations/${encodeURIComponent(id)}`, undefined, options),
    create: (input: CreateConversationInput) => request<ConversationSummary>('POST', '/conversations', input),
    rename: (id: string, title: string) =>
      request<ConversationSummary>('PATCH', `/conversations/${encodeURIComponent(id)}`, { title }),
    remove: (id: string) => request<void>('DELETE', `/conversations/${encodeURIComponent(id)}`),
    setTags: (id: string, tags: string[]) => request<ConversationSummary>('PUT', `/conversations/${encodeURIComponent(id)}/tags`, { tags }),
    link: (id: string, input: LinkConversationInput) =>
      request<ConversationSummary>('PUT', `/conversations/${encodeURIComponent(id)}/link`, input),
    unlink: (id: string) => request<void>('DELETE', `/conversations/${encodeURIComponent(id)}/link`),
    updateLink: (id: string, input: UpdateLinkInput) =>
      request<ConversationSummary>('PATCH', `/conversations/${encodeURIComponent(id)}/link`, input),
    takeover: (id: string) => request<ChatMessage>('POST', `/conversations/${encodeURIComponent(id)}/takeover`),
    approve: (id: string, approvalId: number, decision: ApprovalDecision) =>
      request<void>('POST', `/conversations/${encodeURIComponent(id)}/approvals/${approvalId}`, { decision }),
    hostDecide: (id: string, approval: string, decision: HostDecision) =>
      request<void>('POST', `/conversations/${encodeURIComponent(id)}/host-approvals/${encodeURIComponent(approval)}`, { decision }),
    hostGrants: (id: string) => request<HostGrants>('GET', `/conversations/${encodeURIComponent(id)}/host-grants`),
    hostRevoke: (id: string, grant: string) =>
      request<void>('DELETE', `/conversations/${encodeURIComponent(id)}/host-grants/${encodeURIComponent(grant)}`),
    stop: (id: string) => request<void>('POST', `/conversations/${encodeURIComponent(id)}/stop`),
    seen: (id: string, reply: string) => request<void>('POST', `/conversations/${encodeURIComponent(id)}/seen`, { reply }),
    assess: (id: string, messageId: string, toolCallId: string) =>
      request<ChatMessage>('POST', `/conversations/${encodeURIComponent(id)}/assessments`, { messageId, toolCallId }),
    inspection: (id: string, messageId: string, toolCallId: string) =>
      request<Inspection>(
        'GET',
        `/conversations/${encodeURIComponent(id)}/inspection?message=${encodeURIComponent(messageId)}&tool=${encodeURIComponent(toolCallId)}`,
      ),
    compact: (id: string, input: CompactRequestBody) =>
      request<ChatMessage>('POST', `/conversations/${encodeURIComponent(id)}/compact`, input),
  },
};

/**
 * Turns any error into a localized, user-facing message.
 *
 * @param t - Translation function of the active language.
 * @param error - Thrown value.
 * @returns A sentence suitable for a toast or inline error.
 */
export function errorMessage(t: TranslateFn, error: unknown): string {
  if (error instanceof ApiError) {
    const key = `errors.${error.code}` as MessageKey;
    return t(key, { detail: error.message });
  }
  return t('errors.unknown');
}
