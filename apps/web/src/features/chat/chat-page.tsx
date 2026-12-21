import { useChat } from '@ai-sdk/react';
import type { FileUIPart } from 'ai';
import type { ConversationDetail, EffortLevel, Tone, Verbosity } from '@hearth/shared';
import { Link, useParams } from '@tanstack/react-router';
import { ArrowDown, MessageSquareOff } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button.tsx';
import { EmptyState, Skeleton } from '@/components/ui/display.tsx';
import { ApiError, type ChatMessage, errorMessage } from '@/lib/api.ts';
import { useDraft, useDraftQuote, useDraftSkill } from '@/lib/drafts.ts';
import { useOffline } from '@/lib/offline.ts';
import { usePageVisible } from '@/lib/page-visible.ts';
import { fade } from '@/lib/motion.ts';
import { usePreferences, useT } from '@/lib/preferences.tsx';
import { api } from '@/lib/api.ts';
import { useConversation, useConversations, usePublicSettings } from '@/lib/queries.ts';
import { ChecklistPanel, currentChecklist, hiddenChecklists, hideChecklist } from './agent-checklist.tsx';
import { compactChat, getChat, resumeReply, stopReply, UNSENT_ERROR, upsertMessage, useReconnecting, useUnsent } from './chat-store.ts';
import { Composer, ComposerHint } from './composer.tsx';
import { ChatOptions } from './chat-options.tsx';
import { useOpenRouterHost } from './openrouter-host.tsx';
import { ContextMeter } from './context-meter.tsx';
import { latestWorkspace, useChatEnvironment, useLinkOnline } from './environment.tsx';
import { MessageList } from './messages.tsx';
import { QuoteSelection } from './quote-selection.tsx';
import { chosenSkill, useSkillChoices } from './skill-picker.tsx';
import { markReplySeen } from './reply-seen.ts';
import { HeaderPortal, useHeaderSlot } from '@/features/shell/header-slot.tsx';
import { ModelPicker } from './model-picker.tsx';
import { linkPlaceholder } from './host-parts.tsx';
import { useModelSelection } from './model-selection.ts';
import { useStickToBottom } from './use-stick-to-bottom.ts';

/**
 * Route component for `/c/$conversationId`: loads the conversation and shows
 * a skeleton, a not-found state, or the chat.
 *
 * @returns The chat page.
 */
export function ChatPage() {
  const t = useT();
  const { conversationId } = useParams({ strict: false }) as { conversationId: string };
  const query = useConversation(conversationId);

  if (query.isPending) {
    return <ChatSkeleton />;
  }
  if (query.isError) {
    const missing = query.error instanceof ApiError && query.error.status === 404;
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <EmptyState
          icon={<MessageSquareOff />}
          title={missing ? t('chat.notFoundTitle') : t('errors.unknown')}
          description={missing ? t('chat.notFoundBody') : undefined}
          action={
            <Button variant="primary" asChild>
              <Link to="/">{t('chat.backHome')}</Link>
            </Button>
          }
        />
      </div>
    );
  }
  // Keyed so switching conversations creates a fresh chat state.
  return <ChatView key={query.data.id} conversation={query.data} />;
}

function ChatSkeleton() {
  return (
    <div className="mx-auto flex w-full max-w-(--content-width) flex-1 flex-col gap-8 px-4 py-8" aria-hidden="true">
      <Skeleton className="ms-auto h-11 w-1/2 rounded-2xl" />
      <div className="flex flex-col gap-2">
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-5/6" />
        <Skeleton className="h-4 w-2/3" />
      </div>
      <Skeleton className="ms-auto h-11 w-2/5 rounded-2xl" />
    </div>
  );
}

function ChatView({ conversation }: { conversation: ConversationDetail<ChatMessage> }) {
  const t = useT();
  const { selection, select, models, images, kind, recent } = useModelSelection(conversation);
  const host = useOpenRouterHost(kind === 'openrouter' ? (selection ?? null) : null);
  const [entry] = useState(() => getChat(conversation.id, conversation.messages, selection));
  // Each chat keeps its own switch; the one used last is the default for
  // new chats.
  const [research, setChatResearch] = useState(entry.research.current);
  const [effort, setChatEffort] = useState(entry.effort.current);
  const [verbosity, setChatVerbosity] = useState(entry.verbosity.current);
  const [tone, setChatTone] = useState(entry.tone.current);
  const { setResearch: setLastResearch, setEffort: setLastEffort, setVerbosity: setLastVerbosity, setTone: setLastTone } = usePreferences();
  const { data: publicSettings } = usePublicSettings();
  // Read by the transport when the next request starts.
  entry.selection.current = selection;
  entry.research.current = research;
  entry.effort.current = effort;
  entry.verbosity.current = verbosity;
  entry.tone.current = tone;
  // What the user typed here stays in the browser until it is sent.
  const [draft, setDraft] = useDraft(conversation.id);
  // The passage the next message replies to; it waits with the draft.
  const [quote, setQuote] = useDraftQuote(conversation.id);
  const [skillName, setSkillName] = useDraftSkill(conversation.id);
  const skillChoices = useSkillChoices();
  // Counts quotes taken from a reply; each one moves the focus to the composer.
  const [quotes, setQuotes] = useState(0);
  const offline = useOffline();
  const [initialIds] = useState(() => new Set(entry.chat.messages.map((message) => message.id)));
  const { ref: scrollRef, atBottom, scrollToBottom } = useStickToBottom();

  // A replay after a break arrives at once; rendering it in a few steps
  // keeps it from flickering through every chunk.
  const { messages, sendMessage, regenerate, status, error } = useChat<ChatMessage>({ chat: entry.chat, throttle: 50 });
  const reconnecting = useReconnecting(conversation.id);
  const unsent = useUnsent(conversation.id);
  const headerSlot = useHeaderSlot();
  const picker = (
    <ModelPicker
      selection={selection}
      onSelect={select}
      groups={models.data}
      loading={models.isPending}
      recent={recent}
      side={headerSlot ? 'bottom' : 'top'}
    />
  );
  // After a reload the server may still be writing the reply.
  useEffect(() => {
    void resumeReply(conversation.id);
  }, [conversation.id]);

  const busy = status === 'submitted' || status === 'streaming';
  // A reply that finished while the user looked elsewhere is marked in the
  // chat list until it is on screen here. One that streamed here counts as
  // seen once it is done on screen: the list learns of it only after the
  // server stored it, and the user may have moved on by then.
  const visible = usePageVisible();
  const unseen = useConversations().data?.find((item) => item.id === conversation.id)?.unseen === true;
  const lastReply = busy ? undefined : messages.findLast((message) => message.role === 'assistant')?.id;
  const streamedHere = useRef(false);
  useEffect(() => {
    if (busy) {
      streamedHere.current = true;
    }
  }, [busy]);
  useEffect(() => {
    if (visible && lastReply && (unseen || streamedHere.current)) {
      streamedHere.current = false;
      markReplySeen(conversation.id, lastReply);
    }
  }, [visible, unseen, lastReply, conversation.id]);
  const { link } = conversation;
  const online = useLinkOnline(link);
  const environment = useChatEnvironment(conversation, online, latestWorkspace(messages));
  // The plan of the agent or the chat model, as it checks it off.
  const [hiddenLists, setHiddenLists] = useState(hiddenChecklists);
  const latestList = currentChecklist(conversation.id, messages, busy);
  const checklist = latestList && !hiddenLists.has(latestList.id) ? latestList : null;

  function setResearch(on: boolean) {
    setChatResearch(on);
    setLastResearch(on);
  }

  function setEffort(next: EffortLevel | null) {
    setChatEffort(next);
    setLastEffort(next);
  }

  function setVerbosity(next: Verbosity) {
    setChatVerbosity(next);
    setLastVerbosity(next);
  }

  function setTone(next: Tone) {
    setChatTone(next);
    setLastTone(next);
  }

  async function compact() {
    if (!selection) {
      return;
    }
    try {
      await compactChat(conversation.id, selection);
      toast.success(t('chat.compact.done'));
    } catch (failure) {
      toast.error(errorMessage(t, failure));
    }
  }

  function submit(text: string, files: FileUIPart[]) {
    const skill = skillName ? chosenSkill(skillChoices, skillName) : undefined;
    if (skillName && !skill) {
      // Switched off or deleted meanwhile: the user decides without it.
      toast.error(t('errors.skill_unknown'));
      return;
    }
    setDraft('');
    setQuote('');
    setSkillName('');
    scrollToBottom('auto');
    setLastResearch(research);
    setLastEffort(effort);
    setLastVerbosity(verbosity);
    setLastTone(tone);
    // In the message for the chat to show at once; the transport sends it
    // on to the server, also when the message goes again (retry).
    const metadata = { ...(quote ? { quote } : {}), ...(skill ? { skill } : {}) };
    void sendMessage({ text, files, ...(quote || skill ? { metadata } : {}) });
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scrollRef} data-chat-scroll className="min-h-0 flex-1 overflow-y-auto">
        <MessageList
          messages={messages}
          status={status}
          // A broken connection is picked up again; no error meanwhile. A
          // message the server never got gets the error and its retry.
          error={reconnecting ? undefined : (error ?? (unsent ? UNSENT_ERROR : undefined))}
          reconnecting={reconnecting}
          initialIds={initialIds}
          onRegenerate={() => void regenerate()}
          onApprove={(id, decision) => api.conversations.approve(conversation.id, id, decision)}
          onHostDecide={(approval, decision) => api.conversations.hostDecide(conversation.id, approval, decision)}
          onAssess={async (messageId, toolCallId) => {
            upsertMessage(conversation.id, await api.conversations.assess(conversation.id, messageId, toolCallId));
          }}
          onInspect={(messageId, toolCallId) => api.conversations.inspection(conversation.id, messageId, toolCallId)}
        />
      </div>

      <div className="relative shrink-0 px-4 pb-4 pt-2">
        <AnimatePresence>
          {!atBottom ? (
            <motion.div
              variants={fade}
              initial="initial"
              animate="animate"
              exit="exit"
              className="absolute inset-x-0 -top-12 flex justify-center"
            >
              <Button
                variant="outline"
                size="icon-sm"
                className="rounded-full shadow-elevation-2"
                aria-label={t('chat.scrollToBottom')}
                onClick={() => scrollToBottom()}
              >
                <ArrowDown />
              </Button>
            </motion.div>
          ) : null}
        </AnimatePresence>
        <div className="mx-auto w-full max-w-(--content-width)">
          {checklist ? <ChecklistPanel items={checklist.items} live={busy} onHide={() => setHiddenLists(hideChecklist(checklist.id))} /> : null}
          <Composer
            value={draft}
            onValueChange={setDraft}
            onSubmit={submit}
            onStop={() => void stopReply(conversation.id)}
            busy={busy}
            blockedReason={offline ? t('offline.cannotSend') : selection ? (link && online === false ? t('agent.offlineHint') : null) : t('chat.modelRequired')}
            autoFocus
            focusKey={quotes}
            quote={quote ? { text: quote, onRemove: () => setQuote('') } : null}
            skills={{
              choices: skillChoices,
              chosen: skillName,
              onPick: setSkillName,
              onRemove: () => setSkillName(''),
            }}
            placeholder={link ? linkPlaceholder(t, link) : undefined}
            files={{ images }}
            status={
              <ContextMeter
                messages={messages}
                onCompact={compact}
                busy={busy}
                // An agent keeps its own history; pi summarizes it on the computer.
                {...(link ? { agent: link.harness } : {})}
              />
            }
            toolbar={
              <>
                <ChatOptions
                  environment={environment}
                  // Agents in an environment search through the server as well.
                  research={publicSettings?.webSearch ? { on: research, onChange: setResearch } : null}
                  effort={effort}
                  onEffortChange={setEffort}
                  verbosity={verbosity}
                  onVerbosityChange={setVerbosity}
                  tone={tone}
                  onToneChange={setTone}
                  host={host}
                  skill={{
                    choices: skillChoices,
                    chosen: skillName,
                    onChoose: (name) => {
                      setSkillName(name);
                      setQuotes((count) => count + 1);
                    },
                  }}
                />
                {headerSlot ? null : picker}
              </>
            }
          />
          {/* On phones the model sits in the header, which leaves the
              composer room for what the chat cost. */}
          {headerSlot ? <HeaderPortal slot={headerSlot}>{picker}</HeaderPortal> : null}
          <QuoteSelection
            container={scrollRef}
            onQuote={(passage) => {
              // A new quote replaces the old one, as in a messenger.
              setQuote(passage);
              setQuotes((count) => count + 1);
            }}
          />
          {environment.dialogs}
          <ComposerHint />
        </div>
      </div>
    </div>
  );
}
