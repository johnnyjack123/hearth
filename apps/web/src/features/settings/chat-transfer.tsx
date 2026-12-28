import {
  CHAT_EXPORT_FORMAT,
  CHAT_EXPORT_FORMAT_PREFIX,
  type ChatExportOutline,
  chatExportFileSchema,
  type ImportChatResult,
  MAX_EXPORT_CHATS,
  MAX_IMPORT_FILE_BYTES,
  PROVIDER_KINDS,
  type ProviderCredential,
  type ProviderKind,
} from '@hearth/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ChevronDown, CircleAlert, CircleCheck, Download, FileUp, MessagesSquare, TriangleAlert } from 'lucide-react';
import { type ChangeEvent, type ReactNode, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button.tsx';
import { Checkbox } from '@/components/ui/checkbox.tsx';
import { Badge, Card, EmptyState, ProgressBar, Skeleton } from '@/components/ui/display.tsx';
import { Input } from '@/components/ui/input.tsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@/components/ui/menu.tsx';
import { Spinner } from '@/components/ui/spinner.tsx';
import type { TranslateFn } from '@/i18n/index.ts';
import { ApiError, api, errorMessage } from '@/lib/api.ts';
import { downloadBlob } from '@/lib/download.ts';
import { useOffline } from '@/lib/offline.ts';
import { usePreferences, useT } from '@/lib/preferences.tsx';
import { providerName } from '@/lib/providers.ts';
import { queryKeys, useConversations, useProviders } from '@/lib/queries.ts';
import { cn } from '@/lib/utils.ts';
import { Section } from '../shell/page.tsx';

/** One chat of a file being imported. */
type OutlineChat = ChatExportOutline['chats'][number];

/** One credential an exported chat used. */
type OutlineCredential = ChatExportOutline['credentials'][number];

/** How importing one chat went. */
interface Outcome {
  /** Its title as the file has it. */
  title: string;
  /** What the server did, if it took the chat. */
  result?: ImportChatResult;
  /** Why it did not, otherwise. */
  error?: string;
  /** Files whose upload failed. */
  failedUploads: number;
  /** Why the first of them failed. */
  uploadError?: string;
  /** The day's import quota is used up: the chats after it are not tried. */
  quota?: boolean;
}

/**
 * How often a chat is sent again while other imports run on the server,
 * and how long it waits in between: about a minute in all.
 */
const BUSY_TRIES = 20;
const BUSY_WAIT_MS = 3_000;

/** Where the import card stands. */
type ImportState =
  | { step: 'idle' }
  | { step: 'reading'; name: string }
  | { step: 'invalid'; name: string; reason: string }
  | { step: 'preview'; name: string; file: ChatExportOutline }
  | { step: 'importing'; current: number; total: number; title: string }
  | { step: 'done'; outcomes: Outcome[] };

/**
 * A row of a chat checklist: the box, the title and a line below it.
 *
 * @param props - State, label, detail line and change handler.
 * @returns The row.
 */
function ChoiceRow({ checked, label, detail, onChange }: { checked: boolean; label: string; detail?: ReactNode; onChange: (checked: boolean) => void }) {
  return (
    <label className="flex cursor-pointer items-center gap-3 rounded-md px-2 py-2 transition-colors duration-(--duration-instant) hover:bg-accent pointer-coarse:min-h-11">
      <Checkbox checked={checked} onChange={(event) => onChange(event.target.checked)} />
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-sm text-foreground">{label}</span>
        {detail ? <span className="truncate text-xs text-muted-foreground">{detail}</span> : null}
      </span>
    </label>
  );
}

/**
 * The "select all" box above a checklist; mixed while only some are chosen.
 *
 * @param props - How many are chosen of how many, label and change handler.
 * @returns The row.
 */
function AllRow({ chosen, total, label, onChange }: { chosen: number; total: number; label: string; onChange: (checked: boolean) => void }) {
  return (
    <label className="flex cursor-pointer items-center gap-3 px-2 py-1 text-sm font-medium text-foreground pointer-coarse:min-h-11">
      <Checkbox
        checked={total > 0 && chosen === total}
        ref={(box) => {
          if (box) {
            box.indeterminate = chosen > 0 && chosen < total;
          }
        }}
        disabled={total === 0}
        onChange={(event) => onChange(event.target.checked)}
      />
      {label}
    </label>
  );
}

/**
 * Settings → Chat → Chats übertragen → Exportieren: pick chats and download
 * them as one file.
 *
 * @returns The card.
 */
function ExportCard() {
  const t = useT();
  const { locale } = usePreferences();
  const offline = useOffline();
  const conversations = useConversations();
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);

  const all = conversations.data ?? [];
  const needle = query.trim().toLocaleLowerCase(locale);
  const shown = needle
    ? all.filter((chat) => [chat.title ?? '', ...chat.tags].some((text) => text.toLocaleLowerCase(locale).includes(needle)))
    : all;
  // Chats deleted meanwhile drop out of the choice.
  const picked = all.filter((chat) => chosen.has(chat.id)).map((chat) => chat.id);
  const shownPicked = shown.filter((chat) => chosen.has(chat.id)).length;

  function toggle(ids: string[], on: boolean) {
    setChosen((current) => {
      const next = new Set(current);
      for (const id of ids) {
        if (on) {
          next.add(id);
        } else {
          next.delete(id);
        }
      }
      return next;
    });
  }

  async function exportChosen() {
    setBusy(true);
    try {
      const { blob, fileName } = await api.transfer.export(picked);
      downloadBlob(fileName, blob);
      toast.success(t('transfer.exported', { count: picked.length }));
    } catch (error) {
      toast.error(errorMessage(t, error));
    } finally {
      setBusy(false);
    }
  }

  let body: ReactNode = null;
  if (conversations.isPending) {
    body = (
      <div className="flex flex-col gap-3 p-4">
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
      </div>
    );
  } else if (conversations.isError) {
    body = (
      <div className="flex flex-col items-start gap-3 p-4">
        <p role="alert" className="flex items-center gap-2 text-sm text-destructive">
          <CircleAlert className="size-4" aria-hidden="true" />
          {t('transfer.exportLoadFailed')}
        </p>
        <Button variant="outline" size="sm" onClick={() => void conversations.refetch()}>
          {t('common.retry')}
        </Button>
      </div>
    );
  } else if (all.length === 0) {
    body = <EmptyState icon={<MessagesSquare />} title={t('transfer.exportEmpty')} description={t('transfer.exportEmptyHint')} />;
  } else {
    const tooMany = picked.length > MAX_EXPORT_CHATS;
    body = (
      <div className="flex flex-col gap-3 p-4">
        <Input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t('transfer.exportSearch')}
          aria-label={t('transfer.exportSearch')}
        />
        <AllRow
          chosen={shownPicked}
          total={shown.length}
          label={needle ? t('transfer.exportAllMatches') : t('transfer.exportAll')}
          onChange={(on) =>
            toggle(
              shown.map((chat) => chat.id),
              on,
            )
          }
        />
        <div className="max-h-72 overflow-y-auto rounded-md border border-border p-1" data-transfer-export-list>
          {shown.length === 0 ? (
            <p className="px-2 py-3 text-sm text-muted-foreground">{t('transfer.exportNoMatch')}</p>
          ) : (
            shown.map((chat) => (
              <ChoiceRow
                key={chat.id}
                checked={chosen.has(chat.id)}
                label={chat.title ?? t('nav.untitled')}
                detail={new Date(chat.updatedAt).toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' })}
                onChange={(on) => toggle([chat.id], on)}
              />
            ))
          )}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className={cn('text-sm', tooMany ? 'text-destructive' : 'text-muted-foreground')} aria-live="polite">
            {tooMany ? t('transfer.exportTooMany', { max: MAX_EXPORT_CHATS }) : t('transfer.exportChosen', { count: picked.length, total: all.length })}
          </span>
          <Button
            variant="primary"
            loading={busy}
            disabled={picked.length === 0 || tooMany || offline}
            onClick={() => void exportChosen()}
            data-transfer-export
          >
            <Download />
            {t('transfer.exportButton', { count: picked.length })}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <Card>
      <div className="flex flex-col gap-1 p-4 pb-0">
        <h3 className="text-sm font-medium text-foreground">{t('transfer.exportTitle')}</h3>
        <p className="text-sm text-muted-foreground">{t('transfer.exportHint')}</p>
      </div>
      {body}
    </Card>
  );
}

/**
 * Reads an export file in the browser and checks its outline; every chat is
 * checked again by the server when it comes in.
 *
 * @param t - Translation function.
 * @param file - The file the user chose.
 * @returns The outline, or why the file does not do.
 */
async function readExport(t: TranslateFn, file: File): Promise<ChatExportOutline | string> {
  if (file.size > MAX_IMPORT_FILE_BYTES) {
    return t('transfer.tooLarge');
  }
  let value: unknown;
  try {
    value = JSON.parse(await file.text());
  } catch {
    return t('transfer.notJson');
  }
  const format = typeof value === 'object' && value !== null && 'format' in value ? value.format : undefined;
  if (typeof format !== 'string' || !format.startsWith(CHAT_EXPORT_FORMAT_PREFIX)) {
    return t('transfer.notExport');
  }
  if (format !== CHAT_EXPORT_FORMAT) {
    return t('transfer.newerFormat', { format: format.slice(0, 40) });
  }
  const parsed = chatExportFileSchema.safeParse(value);
  if (!parsed.success) {
    return t('transfer.invalid', { path: parsed.error.issues[0]?.path.join('.') || '-' });
  }
  if (parsed.data.chats.length === 0) {
    return t('transfer.noChats');
  }
  return parsed.data;
}

/**
 * Which of the user's credentials stands for one of the export: the same
 * kind and name, else the same kind, else none.
 *
 * @param source - The credential of the export.
 * @param own - The user's credentials.
 * @returns The id, or null for the default model.
 */
function matchCredential(source: OutlineCredential, own: ProviderCredential[]): string | null {
  return own.find((entry) => entry.kind === source.kind && entry.label === source.label)?.id ?? own.find((entry) => entry.kind === source.kind)?.id ?? null;
}

/** The name of a provider kind from a file, which may be one this server does not know. */
function kindName(t: TranslateFn, kind: string): string {
  return (PROVIDER_KINDS as readonly string[]).includes(kind) ? providerName(t, kind as ProviderKind) : kind;
}

/** Bytes of a file in the export, which carries them as base64. */
function fromBase64(data: string): Uint8Array<ArrayBuffer> {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/**
 * Brings one chat in: uploads its files, then sends the chat without their
 * bytes. A chat that fails leaves its uploads behind unattached; the server
 * removes them after a day.
 *
 * @param t - Translation function.
 * @param chat - The chat of the file.
 * @param credentials - Which credential stands for which of the export.
 * @returns How it went.
 */
async function importOne(t: TranslateFn, chat: OutlineChat, credentials: Record<string, string | null>): Promise<Outcome> {
  const outcome: Outcome = { title: chat.title ?? t('nav.untitled'), failedUploads: 0 };
  const files: { from: string; to: string }[] = [];
  for (const entry of chat.files) {
    try {
      const uploaded = await api.transfer.uploadFile(new Blob([fromBase64(entry.data)]), entry.name);
      files.push({ from: entry.id, to: uploaded.id });
    } catch (error) {
      outcome.failedUploads += 1;
      outcome.uploadError ??= errorMessage(t, error);
    }
  }
  const { files: withBytes, ...rest } = chat;
  const request = {
    chat: { ...rest, files: withBytes.map(({ data: _data, ...entry }) => entry) },
    files,
    credentials: Object.entries(credentials).map(([from, to]) => ({ from, to })),
  };
  for (let tries = 1; ; tries += 1) {
    try {
      outcome.result = await api.transfer.importChat(request);
      return outcome;
    } catch (error) {
      // The server reads one chat of an account at a time, and few at once.
      if (error instanceof ApiError && error.code === 'import_busy' && tries < BUSY_TRIES) {
        await new Promise((resolve) => setTimeout(resolve, BUSY_WAIT_MS));
        continue;
      }
      if (error instanceof ApiError && error.code === 'import_quota') {
        outcome.error = errorMessage(t, error);
        outcome.quota = true;
      } else if (error instanceof ApiError && error.status === 413) {
        outcome.error = t('transfer.chatTooLarge');
      } else if (error instanceof ApiError && error.code === 'conflict') {
        outcome.error = t('transfer.chatConflict');
      } else {
        outcome.error = errorMessage(t, error);
      }
      return outcome;
    }
  }
}

/**
 * The credentials of an export with the user's own each one maps to.
 *
 * @param props - The export's credentials, the user's, the mapping and its setter.
 * @returns The list.
 */
function CredentialMapping({
  sources,
  own,
  mapping,
  onChange,
}: {
  sources: OutlineCredential[];
  own: ProviderCredential[];
  mapping: Record<string, string | null>;
  onChange: (source: string, target: string | null) => void;
}) {
  const t = useT();
  return (
    <div className="flex flex-col gap-2">
      <h4 className="text-sm font-medium text-foreground">{t('transfer.credentialsTitle')}</h4>
      <p className="text-sm text-muted-foreground">{own.length > 0 ? t('transfer.credentialsHint') : t('transfer.noOwnCredentials')}</p>
      {own.length > 0 ? (
        <ul className="flex flex-col divide-y divide-border rounded-md border border-border">
          {sources.map((source) => {
            const target = own.find((entry) => entry.id === mapping[source.id]);
            return (
              <li key={source.id} className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between">
                <span className="min-w-0 truncate text-sm text-foreground">
                  {source.label} <span className="text-muted-foreground">· {kindName(t, source.kind)}</span>
                </span>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="outline" size="sm" className="max-w-full justify-between sm:max-w-64" data-transfer-credential={source.id}>
                      <span className="truncate">{target ? `${target.label} · ${providerName(t, target.kind)}` : t('transfer.credentialNone')}</span>
                      <ChevronDown aria-hidden="true" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuRadioGroup value={mapping[source.id] ?? ''} onValueChange={(value) => onChange(source.id, value || null)}>
                      {own.map((entry) => (
                        <DropdownMenuRadioItem key={entry.id} value={entry.id}>
                          {entry.label} · {providerName(t, entry.kind)}
                        </DropdownMenuRadioItem>
                      ))}
                      <DropdownMenuRadioItem value="">{t('transfer.credentialNone')}</DropdownMenuRadioItem>
                    </DropdownMenuRadioGroup>
                  </DropdownMenuContent>
                </DropdownMenu>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * The chats of an export to choose from, with the credential mapping and
 * the button that starts the import.
 *
 * @param props - The file's name and outline, and what to do on start or cancel.
 * @returns The preview.
 */
function ImportPreview({
  name,
  file,
  onStart,
  onCancel,
}: {
  name: string;
  file: ChatExportOutline;
  onStart: (chats: OutlineChat[], credentials: Record<string, string | null>) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const { locale } = usePreferences();
  const offline = useOffline();
  const providers = useProviders();
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set(file.chats.map((chat) => chat.id)));
  const [changed, setChanged] = useState<Record<string, string | null>>({});
  const own = providers.data ?? [];
  // The file lists every credential its chats and their replies used.
  const sources = file.credentials;
  const mapping: Record<string, string | null> = Object.fromEntries(
    sources.map((source) => [source.id, source.id in changed ? (changed[source.id] ?? null) : matchCredential(source, own)]),
  );
  const picked = file.chats.filter((chat) => chosen.has(chat.id));

  return (
    <div className="flex flex-col gap-4 p-4" data-transfer-preview>
      <p className="text-sm text-muted-foreground">
        <span className="font-medium text-foreground">{name}</span> ·{' '}
        {t('transfer.fileSummary', {
          count: file.chats.length,
          date: new Date(file.exportedAt).toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' }),
        })}
      </p>
      <AllRow
        chosen={picked.length}
        total={file.chats.length}
        label={t('transfer.importAll')}
        onChange={(on) => setChosen(on ? new Set(file.chats.map((chat) => chat.id)) : new Set())}
      />
      <div className="max-h-72 overflow-y-auto rounded-md border border-border p-1">
        {file.chats.map((chat) => (
          <ChoiceRow
            key={chat.id}
            checked={chosen.has(chat.id)}
            label={chat.title ?? t('nav.untitled')}
            detail={t('transfer.chatDetail', {
              messages: chat.messages.length,
              files: chat.files.length,
              date: new Date(chat.updatedAt).toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' }),
            })}
            onChange={(on) =>
              setChosen((current) => {
                const next = new Set(current);
                if (on) {
                  next.add(chat.id);
                } else {
                  next.delete(chat.id);
                }
                return next;
              })
            }
          />
        ))}
      </div>
      {sources.length > 0 ? (
        providers.isPending ? (
          <Skeleton className="h-16 w-full" />
        ) : (
          <CredentialMapping
            sources={sources}
            own={own}
            mapping={mapping}
            onChange={(source, target) => setChanged((current) => ({ ...current, [source]: target }))}
          />
        )
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" onClick={onCancel}>
          {t('common.cancel')}
        </Button>
        <Button
          variant="primary"
          disabled={picked.length === 0 || offline || providers.isPending}
          onClick={() => onStart(picked, mapping)}
          data-transfer-import
        >
          <FileUp />
          {t('transfer.importButton', { count: picked.length })}
        </Button>
      </div>
    </div>
  );
}

/**
 * What an import did, chat by chat, with a link to each imported one.
 *
 * @param props - The outcomes and what to do for another file.
 * @returns The summary.
 */
function ImportSummary({ outcomes, onAgain }: { outcomes: Outcome[]; onAgain: () => void }) {
  const t = useT();
  const imported = outcomes.filter((outcome) => outcome.result).length;
  return (
    <div className="flex flex-col gap-4 p-4" data-transfer-result>
      <p role="status" className="flex items-center gap-2 text-sm font-medium text-foreground">
        {imported === outcomes.length ? (
          <CircleCheck className="size-4 text-success" aria-hidden="true" />
        ) : (
          <TriangleAlert className="size-4 text-destructive" aria-hidden="true" />
        )}
        {t('transfer.doneTitle', { count: imported, total: outcomes.length })}
      </p>
      <ul className="flex max-h-80 flex-col divide-y divide-border overflow-y-auto rounded-md border border-border">
        {outcomes.map((outcome, index) => {
          const { result } = outcome;
          const missing = (result?.skippedFiles ?? 0) + (result ? 0 : outcome.failedUploads);
          return (
            <li key={index} className="flex flex-col gap-1.5 p-3">
              <div className="flex items-center justify-between gap-3">
                <span className="min-w-0 truncate text-sm text-foreground">{outcome.title}</span>
                {result ? (
                  <Button asChild variant="link">
                    <Link to="/c/$conversationId" params={{ conversationId: result.id }}>
                      {t('transfer.open')}
                    </Link>
                  </Button>
                ) : null}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {result ? <Badge variant="success">{t('transfer.imported')}</Badge> : null}
                {result?.renamed ? <Badge>{t('transfer.renamed')}</Badge> : null}
                {result && missing > 0 ? <Badge variant="warning">{t('transfer.missingFiles', { count: missing })}</Badge> : null}
                {result && result.skippedArtifacts > 0 ? (
                  <Badge variant="warning">{t('transfer.skippedDecks', { count: result.skippedArtifacts })}</Badge>
                ) : null}
                {outcome.error ? <Badge variant="destructive">{t('transfer.failed')}</Badge> : null}
              </div>
              {outcome.error ? <p className="text-sm text-destructive">{outcome.error}</p> : null}
              {result && outcome.uploadError ? <p className="text-xs text-muted-foreground">{outcome.uploadError}</p> : null}
            </li>
          );
        })}
      </ul>
      <div className="flex justify-end">
        <Button variant="outline" onClick={onAgain}>
          {t('transfer.another')}
        </Button>
      </div>
    </div>
  );
}

/**
 * Settings → Chat → Chats übertragen → Importieren: read an export file,
 * choose chats and credentials, bring them in one by one.
 *
 * @returns The card.
 */
function ImportCard() {
  const t = useT();
  const offline = useOffline();
  const queryClient = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [state, setState] = useState<ImportState>({ step: 'idle' });

  async function choose(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    // The same file again must fire another change.
    event.target.value = '';
    if (!file) {
      return;
    }
    setState({ step: 'reading', name: file.name });
    const read = await readExport(t, file);
    setState(typeof read === 'string' ? { step: 'invalid', name: file.name, reason: read } : { step: 'preview', name: file.name, file: read });
  }

  async function start(chats: OutlineChat[], credentials: Record<string, string | null>) {
    const outcomes: Outcome[] = [];
    for (const [index, chat] of chats.entries()) {
      // Once the day's quota is used up, the rest would only upload files for nothing.
      if (outcomes.some((outcome) => outcome.quota)) {
        outcomes.push({ title: chat.title ?? t('nav.untitled'), failedUploads: 0, error: t('transfer.quotaSkipped') });
        continue;
      }
      setState({ step: 'importing', current: index + 1, total: chats.length, title: chat.title ?? t('nav.untitled') });
      outcomes.push(await importOne(t, chat, credentials));
    }
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.conversations }),
      queryClient.invalidateQueries({ queryKey: queryKeys.artifacts }),
    ]);
    setState({ step: 'done', outcomes });
  }

  const reset = () => setState({ step: 'idle' });
  const chooser = (label: string, variant: 'primary' | 'outline') => (
    <Button variant={variant} disabled={offline} onClick={() => input.current?.click()}>
      <FileUp />
      {label}
    </Button>
  );

  let body: ReactNode = null;
  switch (state.step) {
    case 'idle':
      body = <div className="flex p-4">{chooser(t('transfer.chooseFile'), 'outline')}</div>;
      break;
    case 'reading':
      body = (
        <p role="status" className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
          <Spinner />
          {t('transfer.reading', { name: state.name })}
        </p>
      );
      break;
    case 'invalid':
      body = (
        <div className="flex flex-col items-start gap-3 p-4">
          <p role="alert" className="flex w-full items-start gap-2 rounded-lg bg-destructive-subtle p-3 text-sm text-destructive" data-transfer-invalid>
            <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span>
              <span className="font-medium">{state.name}:</span> {state.reason}
            </span>
          </p>
          {chooser(t('transfer.otherFile'), 'outline')}
        </div>
      );
      break;
    case 'preview':
      body = <ImportPreview name={state.name} file={state.file} onStart={(chats, credentials) => void start(chats, credentials)} onCancel={reset} />;
      break;
    case 'importing':
      body = (
        <div className="flex flex-col gap-3 p-4" role="status">
          <p className="flex items-center gap-2 text-sm text-foreground">
            <Spinner />
            <span className="truncate">{t('transfer.importing', { current: state.current, total: state.total, title: state.title })}</span>
          </p>
          <ProgressBar value={state.current - 1} max={state.total} label={t('transfer.importingLabel')} />
        </div>
      );
      break;
    case 'done':
      body = <ImportSummary outcomes={state.outcomes} onAgain={reset} />;
      break;
  }

  return (
    <Card data-transfer-state={state.step}>
      <div className="flex flex-col gap-1 p-4 pb-0">
        <h3 className="text-sm font-medium text-foreground">{t('transfer.importTitle')}</h3>
        <p className="text-sm text-muted-foreground">{t('transfer.importHint')}</p>
      </div>
      <input ref={input} type="file" accept=".json,application/json" hidden onChange={(event) => void choose(event)} data-transfer-file />
      {body}
    </Card>
  );
}

/**
 * Settings → Chat → Chats übertragen: export chats to a file and import
 * such a file, for backups and moving to another Hearth server.
 *
 * @returns The section.
 */
export function ChatTransferSection() {
  const t = useT();
  return (
    <Section title={t('transfer.title')} description={t('transfer.description')}>
      <div className="flex flex-col gap-4">
        <ExportCard />
        <ImportCard />
      </div>
    </Section>
  );
}
