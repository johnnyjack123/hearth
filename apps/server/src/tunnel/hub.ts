import { randomUUID } from 'node:crypto';
import {
  type AgentEvent,
  type AppFileResult,
  type ApprovalDecision,
  type AppsReport,
  type AppsSetResult,
  type DeviceActivity,
  type DeviceAppTemplate,
  type DeviceMessage,
  deviceMessageSchema,
  DEFAULT_IDLE_MINUTES,
  type HostApproval,
  type HostDecision,
  type HostGrant,
  type HostGrants,
  type HostTool,
  MIN_TUNNEL_VERSION,
  type RemoteProject,
  type ServerMessage,
  TUNNEL_VERSION,
  VERSION_APP_FILES,
  VERSION_APPS,
  VERSION_FILES,
  VERSION_HOST,
  VERSION_HOST_RIGHTS,
  VERSION_PI_SETTINGS,
  VERSION_TAKEOVER,
  VERSION_TEMPLATES,
  VERSION_VM_CONTROL,
  type VmState,
  type VmStopResult,
} from '@hearth/shared';
import { HttpError } from '../http/errors.ts';
import { AgentBills } from '../openrouter.ts';
import { SERVER_VERSION } from '../version.ts';
import { KnownUrls } from '../websearch/known-urls.ts';

/**
 * The part of a WebSocket the hub needs; `ws` sockets satisfy it, and tests
 * can pass a fake.
 */
export interface TunnelSocket {
  /** Sends one text frame. */
  send(data: string): void;
  /** Closes the connection. */
  close(code?: number, reason?: string): void;
}

/** Live state of a device, as the web app shows it. */
export interface DeviceStatus {
  /** Connected and greeted. */
  online: boolean;
  /** Projects offered right now; empty while offline. */
  projects: RemoteProject[];
  /** The device's VM while online. */
  vm: VmState | null;
  /** Use of the VM while online, from devices with protocol 2. */
  activity: DeviceActivity | null;
  /** Its apps while online, from devices with protocol 5. */
  apps: AppsReport | null;
}

/** Settings the server keeps for a device and hands it on connect. */
export interface DeviceSettings {
  /** Idle minutes until the device stops its VM; 0: never. */
  idleMinutes: number;
}

/** How long a device may take to stop its VM (podman, then a hard stop). */
const VM_STOP_TIMEOUT_MS = 3 * 60_000;

/** Switching apps only edits a file on the device. */
const APPS_SET_TIMEOUT_MS = 30_000;

/** Asking for a program file reads its first bytes and writes a request. */
const APP_FILE_TIMEOUT_MS = 30_000;

/** Hooks of the hub into the rest of the server. */
export interface HubListener {
  /** A device reported its projects; they are kept for while it is offline. */
  projects?(deviceId: string, projects: RemoteProject[]): void | Promise<void>;
  /** A device reported its apps; kept like its projects. */
  apps?(deviceId: string, report: AppsReport): void | Promise<void>;
  /** The own programs of an account, for its devices after their hello. */
  templates?(userId: string): DeviceAppTemplate[] | Promise<DeviceAppTemplate[]>;
  /** A device said which version of hearth it runs (protocol 10). */
  version?(deviceId: string, harness: string): void | Promise<void>;
  /**
   * What a project's folder lacks of the agent's work changed without a
   * reply (protocol 13), e.g. the user merged in a terminal.
   */
  workspace?(deviceId: string, project: string, state: { commits: number; changes: number }): void | Promise<void>;
}

/** Callbacks for one socket, returned by {@link DeviceHub.attach}. */
export interface TunnelConnection {
  /** Handles a frame from the device. */
  receive(raw: string): void;
  /** The socket closed. */
  closed(): void;
}

/**
 * Why the server ended a run itself. Sent as the error text of the reply;
 * the web app shows a translated message for each.
 */
export type RunFailure = 'device_replaced' | 'device_lost' | 'device_protocol' | 'chat_unlinked' | 'agent_ended' | 'timeout' | 'too_large';

/** Prompt for a session, as {@link DeviceHub.startRun} sends it. */
export type PromptMessage = Extract<ServerMessage, { type: 'session.prompt' }>;

/** Request to take over a session's work, as {@link DeviceHub.startTakeover} sends it. */
export type TakeoverMessage = Extract<ServerMessage, { type: 'session.takeover' }>;

/** Request to summarize an agent's context, as {@link DeviceHub.startCompaction} sends it. */
export type CompactMessage = Extract<ServerMessage, { type: 'session.compact' }>;

/**
 * A prompt as a device of `version` understands it: protocol 1 and 2 know
 * no autosync (the field would only confuse a reader of their logs), and
 * before protocol 4 there is no thinking level.
 */
function forVersion(message: PromptMessage, version: number): PromptMessage {
  const { thinking, files, ...rest } = message;
  return {
    ...rest,
    ...(version < VERSION_TAKEOVER ? { autosync: false } : {}),
    ...(thinking && version >= VERSION_PI_SETTINGS ? { thinking } : {}),
    ...(files?.length && version >= VERSION_FILES ? { files } : {}),
  };
}

// Close codes in the private range 4000-4999.
const CLOSE_REPLACED = 4000;
const CLOSE_VERSION = 4001;
const CLOSE_PROTOCOL = 4002;
const CLOSE_REVOKED = 4003;

/**
 * One reply of an agent: the events of the device until `done`, `error` or
 * the end of the session, consumed with `for await`.
 */
export class AgentRun implements AsyncIterable<AgentEvent> {
  readonly #queue: AgentEvent[] = [];
  #wake: (() => void) | null = null;
  #ended = false;

  /**
   * @param cancel - Asks the device to interrupt the agent.
   */
  constructor(readonly cancel: () => void) {}

  /** Whether no further events will come. */
  get ended(): boolean {
    return this.#ended;
  }

  /**
   * Queues an event; `done` and `error` end the run.
   *
   * @param event - Event from the device.
   */
  push(event: AgentEvent): void {
    if (this.#ended) {
      return;
    }
    this.#queue.push(event);
    if (event.type === 'done' || event.type === 'error') {
      this.#ended = true;
    }
    this.#notify();
  }

  /**
   * Ends the run without a reply from the device, e.g. when it disconnects.
   *
   * @param reason - Why; the web app translates it.
   */
  fail(reason: RunFailure): void {
    this.push({ type: 'error', message: reason });
  }

  #notify(): void {
    const wake = this.#wake;
    this.#wake = null;
    wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
    for (;;) {
      const event = this.#queue.shift();
      if (event) {
        yield event;
        if (event.type === 'done' || event.type === 'error') {
          return;
        }
        continue;
      }
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
    }
  }
}

/** A request to the device that waits for its answer (`vm.result`, `apps.result`). */
interface PendingRequest {
  resolve: (result: VmStopResult | AppsSetResult | AppFileResult) => void;
  reject: (error: HttpError) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface Connection {
  socket: TunnelSocket;
  userId: string;
  greeted: boolean;
  /** Protocol the device speaks, known after its hello. */
  version: number;
  projects: RemoteProject[];
  vm: VmState;
  activity: DeviceActivity | null;
  apps: AppsReport | null;
  settings: DeviceSettings;
  requests: Map<string, PendingRequest>;
  /** Counts lists of own programs sent, so a slow first one cannot follow a newer. */
  templatesSent: number;
  /** Chats of the direct mode the server ran on this connection, oldest first; only they report answers. */
  hostSessions: Set<string>;
}

/** A tool call of the direct mode waiting for the device's result. */
interface HostPending {
  deviceId: string;
  resolve: (result: { output: string; isError: boolean; exitCode?: number }) => void;
  reject: (error: Error) => void;
  onApproval: (approval: HostApproval) => void;
}

/** A tool call of the direct mode, as the chat sends it to the device. */
export interface HostCallMessage {
  /** The chat. */
  session: string;
  /** Project in the direct mode. */
  project: string;
  /** The chat, so the device can name it when it asks. */
  conversation: { id: string; title: string | null };
  /** The model's tool call id. */
  call: string;
  /** The tool. */
  tool: HostTool;
  /** Its input. */
  input: Record<string, unknown>;
  /** Jev's rating of a command; only devices of protocol 12 get it. */
  assessment?: { danger: number; model: string };
}

/** Chats whose "for this chat" answers a device may report at most. */
const MAX_GRANT_CHATS = 200;
/** Characters of one chat's answers kept; a device's report could be a megabyte. */
const MAX_GRANT_CHARS = 64_000;
/** Characters of answers kept per device, over all its chats. */
const MAX_DEVICE_GRANT_CHARS = 1_000_000;

/**
 * How much one agent reply may send, so a device cannot fill the server's
 * memory with a reply that never ends (security review 1.12., finding 27).
 * Far above real replies: an hour of an agent with a hundred tool calls
 * stays under a tenth of each.
 */
export interface RunLimits {
  /** Events per reply. */
  runEvents: number;
  /** Characters of events per reply, as JSON. */
  runBytes: number;
}

/** See {@link RunLimits}. */
const RUN_LIMITS: RunLimits = { runEvents: 200_000, runBytes: 64 * 1024 * 1024 };

interface ActiveRun {
  deviceId: string;
  /** The chat's project: an agent only reaches what belongs to its own. */
  project: string;
  run: AgentRun;
  /**
   * The user's question while the reply runs in research mode, and the
   * pages its searches found: those load without asking the user.
   */
  research?: { question: string; found: KnownUrls };
  /** Events and their characters so far, against {@link RunLimits}. */
  events: number;
  bytes: number;
}

/** Key of a tool call of the direct mode. */
function hostKey(session: string, call: string): string {
  return `${session}\u{0}${call}`;
}

/** How long the gateway has to pass a research hit on after asking about it. */
const RESEARCH_HIT_MS = 60_000;
/** Research hits waiting for their `web_fetch`, over all devices. */
const MAX_RESEARCH_HITS = 1_000;

/** Key of a research hit the gateway asked about. */
function researchHitKey(deviceId: string, project: string | null, url: string): string {
  return [deviceId, project ?? '', url].join('\u{0}');
}

/** Whether a running reply is on a device and, if named, in a project. */
function ofScope(active: ActiveRun, deviceId: string, project: string | null): boolean {
  return active.deviceId === deviceId && (project === null || active.project === project);
}

/**
 * Connected devices (`hearth connect`) and the agent replies running on
 * them. Lives in memory: after a server restart devices reconnect and the
 * next message starts a new reply.
 */
export class DeviceHub {
  readonly #devices = new Map<string, Connection>();
  readonly #runs = new Map<string, ActiveRun>();
  /** Tool calls of the direct mode by chat and call id. */
  readonly #hostCalls = new Map<string, HostPending>();
  /** "For this chat" answers of the direct mode by chat, as devices reported them. */
  readonly #hostGrants = new Map<string, { deviceId: string; grants: HostGrant[]; chars: number }>();
  /** URLs the server let through as research hits, with the hit to load instead (`researchHit`). */
  readonly #researchHits = new Map<string, { href: string; at: number }>();
  /**
   * What OpenRouter billed for the agents' model calls through the
   * pass-through, until the agent's report of each call picks it up.
   */
  readonly bills = new AgentBills();

  readonly #limits: RunLimits;

  /**
   * @param listener - Optional hooks, e.g. to store reported projects.
   * @param limits - Size of a reply; tests make them small.
   */
  constructor(
    private readonly listener: HubListener = {},
    limits: Partial<RunLimits> = {},
  ) {
    this.#limits = { ...RUN_LIMITS, ...limits };
  }

  /**
   * Takes over a device's socket. A newer connection of the same device
   * replaces the older one.
   *
   * @param deviceId - Authenticated device.
   * @param userId - Its owner.
   * @param socket - The open socket.
   * @param settings - The device's settings, sent once it has greeted.
   * @returns Handlers for the socket's frames and its end.
   */
  attach(deviceId: string, userId: string, socket: TunnelSocket, settings?: DeviceSettings): TunnelConnection {
    const previous = this.#devices.get(deviceId);
    if (previous) {
      this.#drop(deviceId, previous, 'device_replaced');
      previous.socket.close(CLOSE_REPLACED, 'replaced');
    }
    const connection: Connection = {
      socket,
      userId,
      greeted: false,
      version: 0,
      projects: [],
      vm: 'unknown',
      activity: null,
      apps: null,
      settings: settings ?? previous?.settings ?? { idleMinutes: DEFAULT_IDLE_MINUTES },
      requests: new Map(),
      templatesSent: 0,
      hostSessions: new Set(),
    };
    this.#devices.set(deviceId, connection);
    this.#send(connection, { type: 'welcome', version: TUNNEL_VERSION, server: SERVER_VERSION });

    return {
      receive: (raw) => this.#receive(deviceId, connection, raw),
      closed: () => this.#drop(deviceId, connection, 'device_lost'),
    };
  }

  /**
   * Disconnects a device, e.g. after its token was revoked.
   *
   * @param deviceId - Device id.
   */
  disconnect(deviceId: string): void {
    const connection = this.#devices.get(deviceId);
    if (connection) {
      this.#drop(deviceId, connection, 'device_lost');
      connection.socket.close(CLOSE_REVOKED, 'revoked');
    }
  }

  /**
   * @returns The devices connected right now, with their owners.
   */
  online(): { deviceId: string; userId: string }[] {
    return [...this.#devices].filter(([, connection]) => connection.greeted).map(([deviceId, connection]) => ({ deviceId, userId: connection.userId }));
  }

  /**
   * @param deviceId - Device id.
   * @returns Whether it is connected and which projects it offers.
   */
  status(deviceId: string): DeviceStatus {
    const connection = this.#devices.get(deviceId);
    return connection?.greeted
      ? { online: true, projects: connection.projects, vm: connection.vm, activity: connection.activity, apps: connection.apps }
      : { online: false, projects: [], vm: null, activity: null, apps: null };
  }

  /**
   * Hands changed settings to a connected device; a device that connects
   * later gets them with its greeting from the database.
   *
   * @param deviceId - Device id.
   * @param settings - The new settings.
   */
  configure(deviceId: string, settings: DeviceSettings): void {
    const connection = this.#devices.get(deviceId);
    if (!connection) {
      return;
    }
    connection.settings = settings;
    if (connection.greeted && connection.version >= VERSION_VM_CONTROL) {
      this.#send(connection, { type: 'settings', idleMinutes: settings.idleMinutes });
    }
  }

  /**
   * Hands the account's own programs to its connected devices (protocol 6);
   * a device that connects later gets them after its hello.
   *
   * @param userId - The account.
   * @param templates - All of its programs.
   */
  sendTemplates(userId: string, templates: DeviceAppTemplate[]): void {
    for (const connection of this.#devices.values()) {
      if (connection.userId === userId && connection.greeted && connection.version >= VERSION_TEMPLATES) {
        connection.templatesSent += 1;
        this.#send(connection, { type: 'apps.templates', templates });
      }
    }
  }

  /**
   * Asks a device to stop its VM and waits for its answer. Whatever runs
   * there ends; the next message of a chat starts the VM again.
   *
   * @param deviceId - Device id.
   * @returns The device's answer.
   * @throws {HttpError} 409 if the device is offline or too old for it,
   *   504 if it does not answer in time.
   */
  stopVm(deviceId: string): Promise<VmStopResult> {
    const connection = this.#devices.get(deviceId);
    if (!connection?.greeted) {
      return Promise.reject(new HttpError(409, 'device_offline', 'The device is not connected'));
    }
    if (connection.version < VERSION_VM_CONTROL) {
      return Promise.reject(new HttpError(409, 'device_outdated', 'The device cannot stop its VM yet; update hearth'));
    }
    return this.#ask(connection, VM_STOP_TIMEOUT_MS, (request) => ({ type: 'vm.stop', request }));
  }

  /**
   * Asks a device to switch a project's apps and waits for its answer. The
   * device decides: only offered projects, only apps it knows. Its new apps
   * report arrives before the answer.
   *
   * @param deviceId - Device id.
   * @param project - Project on the device.
   * @param enabled - Apps the project has switched on from now on.
   * @returns The device's answer.
   * @throws {HttpError} 409 if the device is offline or too old for it,
   *   504 if it does not answer in time.
   */
  setApps(deviceId: string, project: string, enabled: string[]): Promise<AppsSetResult> {
    const connection = this.#devices.get(deviceId);
    if (!connection?.greeted) {
      return Promise.reject(new HttpError(409, 'device_offline', 'The device is not connected'));
    }
    if (connection.version < VERSION_APPS) {
      return Promise.reject(new HttpError(409, 'device_outdated', 'The device cannot switch apps yet; update hearth'));
    }
    return this.#ask(connection, APPS_SET_TIMEOUT_MS, (request) => ({ type: 'apps.set', request, project, enabled }));
  }

  /**
   * Asks a device for a program file as a new app. The device checks the
   * file and stores a request that only the user can approve there (tray
   * icon or `hearth app approve`); nothing of the file moves before.
   *
   * @param deviceId - Device id.
   * @param file - Path on the device, app name and title.
   * @returns The device's answer, with the id to approve on the computer.
   * @throws {HttpError} 409 if the device is offline or too old for it,
   *   504 if it does not answer in time.
   */
  requestAppFile(deviceId: string, file: { path: string; name: string; title: string }): Promise<AppFileResult> {
    const connection = this.#devices.get(deviceId);
    if (!connection?.greeted) {
      return Promise.reject(new HttpError(409, 'device_offline', 'The device is not connected'));
    }
    if (connection.version < VERSION_APP_FILES) {
      return Promise.reject(new HttpError(409, 'device_outdated', 'The device cannot take program files yet; update hearth'));
    }
    return this.#ask(connection, APP_FILE_TIMEOUT_MS, (request) => ({ type: 'apps.file', request, ...file })).then((result) => ({
      ok: result.ok,
      message: result.message,
      approval: 'approval' in result ? (result.approval ?? null) : null,
    }));
  }

  /**
   * Sends a request with a fresh id and waits for the device's answer to it.
   *
   * @param connection - The device's connection.
   * @param timeoutMs - How long to wait.
   * @param message - The request for an id.
   * @returns The answer.
   */
  #ask(
    connection: Connection,
    timeoutMs: number,
    message: (request: string) => ServerMessage,
  ): Promise<VmStopResult | (AppsSetResult & { approval?: string })> {
    const request = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        connection.requests.delete(request);
        reject(new HttpError(504, 'device_timeout', 'The device did not answer in time'));
      }, timeoutMs);
      timer.unref?.();
      connection.requests.set(request, { resolve, reject, timer });
      this.#send(connection, message(request));
    });
  }

  /**
   * Sends a prompt to a device and returns the reply's events.
   *
   * @param deviceId - Device the session runs on.
   * @param prompt - The prompt.
   * @param research - Set when the user switched research mode on: while
   *   the reply runs, the device's agents may search the web
   *   ({@link DeviceHub.researchQuestion}).
   * @returns The run.
   * @throws {HttpError} 409 if the device is offline or the session is still
   *   answering. Whether the project may run is the device's decision; it
   *   refuses with a reason the chat shows.
   */
  startRun(deviceId: string, prompt: PromptMessage, research?: { question: string }): AgentRun {
    if (prompt.files?.length) {
      this.assertFiles(deviceId);
    }
    const run = this.#start(deviceId, prompt);
    const active = this.#runs.get(prompt.session);
    if (active && research) {
      active.research = { ...research, found: new KnownUrls() };
    }
    return run;
  }

  /**
   * Whether a connected device speaks at least a protocol version.
   *
   * @param deviceId - Device id.
   * @param version - The version a feature needs.
   * @returns False while the device is offline or has not greeted yet.
   */
  speaks(deviceId: string, version: number): boolean {
    const connection = this.#devices.get(deviceId);
    return connection?.greeted === true && connection.version >= version;
  }

  /**
   * Checks that a device takes files with a prompt; call before storing the
   * message, so an old device leaves no unanswered one behind.
   *
   * @param deviceId - Device id.
   * @throws {HttpError} 409 `device_outdated` below protocol 9. An older
   *   device would drop the files without a word.
   */
  assertFiles(deviceId: string): void {
    const connection = this.#devices.get(deviceId);
    if (connection?.greeted && connection.version < VERSION_FILES) {
      throw new HttpError(409, 'device_outdated', 'The device cannot take files yet; update hearth');
    }
  }

  /**
   * Whether an agent on a device may search the web: only while one of the
   * replies of its project runs in research mode. Searches come through the
   * gateway with the device token, the project the gateway names and no
   * session; without a project (gateways before 0.1.17) the device counts.
   *
   * @param deviceId - Device id.
   * @param project - The project the gateway named, or null.
   * @returns The user's question of that reply, which ranks the hits; null
   *   if no such reply runs.
   */
  researchQuestion(deviceId: string, project: string | null): string | null {
    for (const active of this.#runs.values()) {
      if (ofScope(active, deviceId, project) && active.research) {
        return active.research.question;
      }
    }
    return null;
  }

  /**
   * The chats whose replies run on a device in a project. Agents read the
   * documents of those chats (`_documents`); like searches, their requests
   * carry no session. Scoped to the project so an agent in one project
   * cannot read the documents of a chat in another (security review M6).
   *
   * @param deviceId - Device id.
   * @param project - The project the gateway named, or null for the device.
   * @returns Conversation ids.
   */
  runningSessions(deviceId: string, project: string | null): string[] {
    return [...this.#runs].filter(([, active]) => ofScope(active, deviceId, project)).map(([session]) => session);
  }

  /**
   * Notes the pages a search of a research reply found.
   *
   * @param deviceId - Device id.
   * @param project - The project the gateway named, or null for the device.
   * @param urls - The hits.
   */
  researchFound(deviceId: string, project: string | null, urls: string[]): void {
    for (const active of this.#runs.values()) {
      if (ofScope(active, deviceId, project) && active.research) {
        for (const url of urls) {
          active.research.found.add(url);
        }
      }
    }
  }

  /**
   * Whether a page is a hit of a research reply running on a device. The
   * gateway asks before it would ask the user: in research mode found pages
   * load without a question, as in the web chat. Exact URLs only (and their
   * harmless variants, see {@link KnownUrls}), never whole hosts, and only
   * a few per host and reply. A yes is noted, so the gateway's next
   * `web_fetch` of the same URL loads the page as found
   * ({@link DeviceHub.researchHit}).
   *
   * @param deviceId - Device id.
   * @param project - The project the gateway named, or null for the device.
   * @param url - The page.
   * @returns True if a search of such a reply found it.
   */
  researchKnows(deviceId: string, project: string | null, url: string): boolean {
    const parsed = URL.parse(url);
    if (!parsed) {
      return false;
    }
    for (const active of this.#runs.values()) {
      const found = ofScope(active, deviceId, project) ? active.research?.found.claim(parsed, { sameHost: true }) : null;
      if (found) {
        const key = researchHitKey(deviceId, project, url);
        // Refreshed, so the map keeps its oldest entries first.
        this.#researchHits.delete(key);
        this.#researchHits.set(key, { href: found, at: Date.now() });
        for (const [old, hit] of this.#researchHits) {
          if (this.#researchHits.size <= MAX_RESEARCH_HITS && Date.now() - hit.at < RESEARCH_HIT_MS) {
            break;
          }
          this.#researchHits.delete(old);
        }
        return true;
      }
    }
    return false;
  }

  /**
   * The URL to load for an agent's `web_fetch` that {@link researchKnows}
   * let through: the hit as its search found it, never the agent's variant
   * of it, which could carry bits of the chat (security review 1.12.,
   * finding 12). Taken once.
   *
   * @param deviceId - Device id.
   * @param project - The project the gateway named, or null for the device.
   * @param url - The URL the gateway passes on.
   * @returns The found URL, or null if the gateway let the URL through on
   *   its own rules or the user's answer.
   */
  researchHit(deviceId: string, project: string | null, url: string): string | null {
    const key = researchHitKey(deviceId, project, url);
    const hit = this.#researchHits.get(key);
    this.#researchHits.delete(key);
    return hit && Date.now() - hit.at < RESEARCH_HIT_MS ? hit.href : null;
  }

  /**
   * Asks a device to take over a session's agent work into the user's
   * folder; the events of the run report how far it got.
   *
   * @param deviceId - Device the session runs on.
   * @param message - The request.
   * @returns The run.
   * @throws {HttpError} 409 if the device is offline, too old for it, or the
   *   session is still answering.
   */
  startTakeover(deviceId: string, message: TakeoverMessage): AgentRun {
    const connection = this.#devices.get(deviceId);
    if (connection?.greeted && connection.version < VERSION_TAKEOVER) {
      throw new HttpError(409, 'device_outdated', 'The device cannot take work over yet; update hearth');
    }
    return this.#start(deviceId, message);
  }

  /**
   * Asks a device to have the agent of a session summarize its context now;
   * the run reports pi's `compaction` events and ends with `done`.
   *
   * @param deviceId - Device the session runs on.
   * @param message - The request.
   * @returns The run.
   * @throws {HttpError} 409 if the device is offline, too old for it, or the
   *   session is still answering.
   */
  startCompaction(deviceId: string, message: CompactMessage): AgentRun {
    const connection = this.#devices.get(deviceId);
    if (connection?.greeted && connection.version < VERSION_PI_SETTINGS) {
      throw new HttpError(409, 'device_outdated', 'The device cannot summarize the agent yet; update hearth');
    }
    return this.#start(deviceId, message);
  }

  /**
   * Gives up on a run the device does not finish, so the session can start
   * a new one.
   *
   * @param session - Session id.
   * @param reason - Why; the run ends with it.
   */
  abandonRun(session: string, reason: RunFailure): void {
    this.#runs.get(session)?.run.fail(reason);
    this.#runs.delete(session);
  }

  #start(deviceId: string, message: PromptMessage | TakeoverMessage | CompactMessage): AgentRun {
    const connection = this.#devices.get(deviceId);
    if (!connection?.greeted) {
      throw new HttpError(409, 'device_offline', 'The device is not connected');
    }
    if (this.#runs.has(message.session)) {
      throw new HttpError(409, 'conflict', 'The agent is still answering');
    }
    const run = new AgentRun(() => this.#send(connection, { type: 'session.cancel', session: message.session }));
    this.#runs.set(message.session, { deviceId, project: message.project, run, events: 0, bytes: 0 });
    this.#send(connection, message.type === 'session.prompt' ? forVersion(message, connection.version) : message);
    return run;
  }

  /**
   * Ends a session on its device, e.g. when the chat is unlinked.
   *
   * @param deviceId - Device the session runs on.
   * @param session - Session id.
   */
  closeSession(deviceId: string, session: string): void {
    this.#runs.get(session)?.run.fail('chat_unlinked');
    this.#runs.delete(session);
    const connection = this.#devices.get(deviceId);
    if (connection?.greeted) {
      this.#send(connection, { type: 'session.close', session });
    }
  }

  /**
   * Sends a tool call of the direct mode to a device and waits for its
   * result. The device checks the call against the project's rules and asks
   * the user where they say so; its questions arrive through `onApproval`.
   *
   * @param deviceId - The device of the chat.
   * @param message - The call.
   * @param options - Ends the call when aborted; gets the device's questions.
   * @returns What the device returned.
   * @throws {HttpError} 409 if the device is offline or too old for it, or
   *   it disconnects before the result.
   */
  hostCall(
    deviceId: string,
    message: HostCallMessage,
    options: { signal?: AbortSignal | undefined; onApproval: (approval: HostApproval) => void },
  ): Promise<{ output: string; isError: boolean; exitCode?: number }> {
    const connection = this.#devices.get(deviceId);
    if (!connection?.greeted) {
      return Promise.reject(new HttpError(409, 'device_offline', 'The device is not connected'));
    }
    if (connection.version < VERSION_HOST) {
      return Promise.reject(new HttpError(409, 'device_outdated', 'The device has no direct mode yet; update hearth'));
    }
    const key = hostKey(message.session, message.call);
    if (this.#hostCalls.has(key)) {
      return Promise.reject(new HttpError(409, 'conflict', 'This tool call is already running'));
    }
    return new Promise((resolve, reject) => {
      const finish = () => {
        this.#hostCalls.delete(key);
        options.signal?.removeEventListener('abort', abort);
      };
      const abort = () => {
        finish();
        this.#send(connection, { type: 'host.cancel', session: message.session, call: message.call });
        reject(options.signal?.reason instanceof Error ? options.signal.reason : new Error('aborted'));
      };
      if (options.signal?.aborted) {
        reject(new Error('aborted'));
        return;
      }
      options.signal?.addEventListener('abort', abort, { once: true });
      // An older device would take the rating for part of the tool's input.
      const { assessment, ...call } = message;
      const outgoing = assessment && connection.version >= VERSION_HOST_RIGHTS ? { ...call, assessment } : call;
      this.#hostCalls.set(key, {
        deviceId,
        resolve: (result) => {
          finish();
          resolve(result);
        },
        reject: (error) => {
          finish();
          reject(error);
        },
        onApproval: options.onApproval,
      });
      this.#openHostSession(deviceId, connection, message.session);
      this.#send(connection, { type: 'host.call', ...outgoing });
    });
  }

  /**
   * What the user allowed for a chat of the direct mode, as its device
   * reported it last.
   *
   * @param deviceId - The device of the chat.
   * @param session - The chat.
   * @returns The answers, and whether the device is online and reports them.
   */
  hostGrants(deviceId: string, session: string): HostGrants {
    const connection = this.#devices.get(deviceId);
    const online = connection?.greeted === true;
    const supported = online && connection.version >= VERSION_HOST_RIGHTS;
    const stored = this.#hostGrants.get(session);
    return { online, supported, grants: supported && stored?.deviceId === deviceId ? stored.grants : [] };
  }

  /**
   * Asks the device to take a "for this chat" answer back. It always does:
   * that only takes a right away.
   *
   * @param deviceId - The device of the chat.
   * @param session - The chat.
   * @param grant - The answer's id.
   * @throws {HttpError} 409 if the device is offline or too old for it.
   */
  hostRevoke(deviceId: string, session: string, grant: string): void {
    const connection = this.#devices.get(deviceId);
    if (!connection?.greeted) {
      throw new HttpError(409, 'device_offline', 'The device is not connected');
    }
    if (connection.version < VERSION_HOST_RIGHTS) {
      throw new HttpError(409, 'device_outdated', 'The device cannot take approvals back yet; update hearth');
    }
    this.#openHostSession(deviceId, connection, session);
    this.#send(connection, { type: 'host.revoke', session, grant });
  }

  /**
   * Passes the chat's answer to a question of the direct mode on. The
   * device takes it only where the project allows answers from the chat.
   *
   * @param deviceId - Device of the chat.
   * @param session - The chat.
   * @param approval - The question's id.
   * @param decision - The answer.
   * @throws {HttpError} 409 if the device is offline.
   */
  hostDecide(deviceId: string, session: string, approval: string, decision: HostDecision): void {
    const connection = this.#devices.get(deviceId);
    if (!connection?.greeted) {
      throw new HttpError(409, 'device_offline', 'The device is not connected');
    }
    this.#openHostSession(deviceId, connection, session);
    this.#send(connection, { type: 'host.decide', session, approval, decision });
  }

  /**
   * Passes the user's answer to a gateway question on to the device.
   *
   * @param deviceId - Device the session runs on.
   * @param session - Session whose gateway asked.
   * @param id - Question id.
   * @param decision - The answer.
   * @throws {HttpError} 409 if the device is offline.
   */
  decide(deviceId: string, session: string, id: number, decision: ApprovalDecision): void {
    const connection = this.#devices.get(deviceId);
    if (!connection?.greeted) {
      throw new HttpError(409, 'device_offline', 'The device is not connected');
    }
    this.#send(connection, { type: 'approval.decide', session, id, decision });
  }

  #receive(deviceId: string, connection: Connection, raw: string): void {
    if (this.#devices.get(deviceId) !== connection) {
      return;
    }
    let message: DeviceMessage;
    try {
      message = deviceMessageSchema.parse(JSON.parse(raw));
    } catch {
      // A device that sends nonsense is buggy or not ours; better to drop it
      // than to guess.
      connection.socket.close(CLOSE_PROTOCOL, 'invalid message');
      this.#drop(deviceId, connection, 'device_protocol');
      return;
    }
    if (message.type !== 'hello' && !connection.greeted) {
      connection.socket.close(CLOSE_PROTOCOL, 'hello expected');
      this.#drop(deviceId, connection, 'device_protocol');
      return;
    }
    switch (message.type) {
      case 'hello':
        // The device answers the welcome with the lower of both versions.
        if (message.version < MIN_TUNNEL_VERSION || message.version > TUNNEL_VERSION) {
          connection.socket.close(CLOSE_VERSION, `protocol ${MIN_TUNNEL_VERSION}-${TUNNEL_VERSION} required`);
          this.#drop(deviceId, connection, 'device_protocol');
          return;
        }
        connection.greeted = true;
        connection.version = message.version;
        connection.projects = message.projects;
        this.#store(deviceId, message.projects);
        if (message.harness) {
          void Promise.resolve(this.listener.version?.(deviceId, message.harness)).catch((error: unknown) =>
            console.warn('[hub] version not stored:', error instanceof Error ? error.message : error),
          );
        }
        if (connection.version >= VERSION_VM_CONTROL) {
          this.#send(connection, { type: 'settings', idleMinutes: connection.settings.idleMinutes });
        }
        if (connection.version >= VERSION_TEMPLATES) {
          this.#greetWithTemplates(connection);
        }
        return;
      case 'projects':
        connection.projects = message.projects;
        this.#store(deviceId, message.projects);
        return;
      case 'status':
        connection.vm = message.vm;
        connection.activity =
          message.replies === undefined
            ? null
            : {
                replies: message.replies,
                terminals: message.terminals ?? 0,
                // Relative on the wire, so the device's clock does not matter.
                stopsAt: message.stopIn === null || message.stopIn === undefined ? null : Date.now() + message.stopIn * 1000,
              };
        return;
      case 'vm.result':
      case 'apps.result': {
        const pending = connection.requests.get(message.request);
        if (pending) {
          clearTimeout(pending.timer);
          connection.requests.delete(message.request);
          pending.resolve({
            ok: message.ok,
            message: message.message,
            ...(message.type === 'apps.result' && message.approval ? { approval: message.approval } : {}),
          });
        }
        return;
      }
      case 'apps':
        connection.apps = message.report;
        void Promise.resolve(this.listener.apps?.(deviceId, message.report)).catch((error: unknown) => {
          console.warn('[tunnel] storing apps failed:', error instanceof Error ? error.message : error);
        });
        return;
      case 'session.event': {
        // A device only reports on sessions the server opened with it.
        const active = this.#runs.get(message.session);
        if (active?.deviceId !== deviceId) {
          return;
        }
        active.events += 1;
        active.bytes += JSON.stringify(message.event).length;
        if (active.events > this.#limits.runEvents || active.bytes > this.#limits.runBytes) {
          active.run.fail('too_large');
          this.#runs.delete(message.session);
          this.#send(connection, { type: 'session.cancel', session: message.session });
          return;
        }
        active.run.push(message.event);
        if (active.run.ended) {
          this.#runs.delete(message.session);
        }
        return;
      }
      case 'host.result': {
        const pending = this.#hostCalls.get(hostKey(message.session, message.call));
        if (pending?.deviceId === deviceId) {
          pending.resolve({
            output: message.output,
            isError: message.isError,
            ...(message.exitCode !== undefined ? { exitCode: message.exitCode } : {}),
          });
        }
        return;
      }
      case 'host.approval': {
        const pending = this.#hostCalls.get(hostKey(message.session, message.call));
        if (pending?.deviceId === deviceId) {
          const { type: _type, session: _session, ...approval } = message;
          pending.onApproval(approval);
        }
        return;
      }
      case 'host.grants': {
        const stored = this.#hostGrants.get(message.session);
        // Another device cannot write over a chat that is not on it, and
        // no device reports on chats the server did not run on it.
        if ((stored && stored.deviceId !== deviceId) || !connection.hostSessions.has(message.session)) {
          return;
        }
        if (message.grants.length === 0) {
          this.#hostGrants.delete(message.session);
          return;
        }
        // As many as fit; a chat has a handful.
        const grants: HostGrant[] = [];
        let chars = 0;
        for (const grant of message.grants) {
          const size = grant.target.length + 32;
          if (chars + size > MAX_GRANT_CHARS) {
            break;
          }
          grants.push(grant);
          chars += size;
        }
        let total = chars;
        for (const [session, entry] of this.#hostGrants) {
          if (entry.deviceId === deviceId && session !== message.session) {
            total += entry.chars;
          }
        }
        if (total <= MAX_DEVICE_GRANT_CHARS) {
          this.#hostGrants.set(message.session, { deviceId, grants, chars });
        }
        return;
      }
      case 'workspace':
        // The listener changes only chats linked to this device and project.
        void Promise.resolve(
          this.listener.workspace?.(deviceId, message.project, { commits: message.commits, changes: message.changes }),
        ).catch((error: unknown) => {
          console.warn('[tunnel] workspace not refreshed:', error instanceof Error ? error.message : error);
        });
        return;
      case 'session.closed': {
        const active = this.#runs.get(message.session);
        if (active?.deviceId === deviceId) {
          if (message.reason) {
            active.run.push({ type: 'error', message: message.reason });
          } else {
            active.run.fail('agent_ended');
          }
          this.#runs.delete(message.session);
        }
        return;
      }
    }
  }

  /**
   * Notes a chat of the direct mode the server runs on a device; only
   * those may report "for this chat" answers. The oldest of too many goes,
   * with its answers.
   */
  #openHostSession(deviceId: string, connection: Connection, session: string): void {
    connection.hostSessions.delete(session);
    connection.hostSessions.add(session);
    for (const old of connection.hostSessions) {
      if (connection.hostSessions.size <= MAX_GRANT_CHATS) {
        break;
      }
      connection.hostSessions.delete(old);
      if (this.#hostGrants.get(old)?.deviceId === deviceId) {
        this.#hostGrants.delete(old);
      }
    }
  }

  #greetWithTemplates(connection: Connection): void {
    const load = this.listener.templates;
    if (!load) {
      return;
    }
    const before = connection.templatesSent;
    void Promise.resolve(load(connection.userId))
      .then((templates) => {
        // A change in the meantime went out already, and it is newer.
        const current = [...this.#devices.values()].includes(connection);
        if (current && connection.templatesSent === before) {
          connection.templatesSent += 1;
          this.#send(connection, { type: 'apps.templates', templates });
        }
      })
      .catch((error: unknown) => {
        console.warn('[tunnel] loading own programs failed:', error instanceof Error ? error.message : error);
      });
  }

  #store(deviceId: string, projects: RemoteProject[]): void {
    void Promise.resolve(this.listener.projects?.(deviceId, projects)).catch((error: unknown) => {
      console.warn('[tunnel] storing projects failed:', error instanceof Error ? error.message : error);
    });
  }

  #drop(deviceId: string, connection: Connection, reason: RunFailure): void {
    // The late close of a replaced socket must not end the new one's runs.
    if (this.#devices.get(deviceId) !== connection) {
      return;
    }
    this.#devices.delete(deviceId);
    for (const pending of connection.requests.values()) {
      clearTimeout(pending.timer);
      pending.reject(new HttpError(409, 'device_offline', 'The device disconnected'));
    }
    connection.requests.clear();
    for (const [session, active] of this.#runs) {
      if (active.deviceId === deviceId) {
        active.run.fail(reason);
        this.#runs.delete(session);
      }
    }
    for (const pending of [...this.#hostCalls.values()]) {
      if (pending.deviceId === deviceId) {
        pending.reject(new HttpError(409, 'device_offline', 'The device disconnected'));
      }
    }
    // The answers live in the device's service, which drops them with the
    // connection.
    for (const [session, entry] of [...this.#hostGrants]) {
      if (entry.deviceId === deviceId) {
        this.#hostGrants.delete(session);
      }
    }
  }

  #send(connection: Connection, message: ServerMessage): void {
    try {
      connection.socket.send(JSON.stringify(message));
    } catch (error) {
      console.warn('[tunnel] send failed:', error instanceof Error ? error.message : error);
    }
  }
}
