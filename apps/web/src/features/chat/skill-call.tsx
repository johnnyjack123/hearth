import { Link } from '@tanstack/react-router';
import { CircleAlert, Sparkles } from 'lucide-react';
import { Spinner } from '@/components/ui/spinner.tsx';
import { useT } from '@/lib/preferences.tsx';
import { revealedString } from './hidden-text.ts';

/**
 * One line in a reply when the chat model loaded one of the user's skills,
 * so the user sees which instructions it follows.
 *
 * @param props - The tool part and whether the reply is still written.
 * @returns The line.
 */
export function SkillCall({
  part,
  streaming,
}: {
  part: { state: string; input?: unknown; output?: unknown; errorText?: string };
  streaming: boolean;
}) {
  const t = useT();
  const output = part.output as { name?: unknown } | undefined;
  const input = part.input as { name?: unknown } | undefined;
  const name = typeof output?.name === 'string' ? output.name : typeof input?.name === 'string' ? input.name : null;
  const running = streaming && (part.state === 'input-streaming' || part.state === 'input-available');
  const failed = part.state === 'output-error';
  const label = failed
    ? t('skills.call.failed')
    : name === null || running
      ? t('skills.call.loading')
      : t('skills.call.loaded', { name: revealedString(name) });
  return (
    <div data-skill-call className="flex min-w-0 flex-col gap-1 text-sm">
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-muted-foreground">
        {running ? <Spinner className="size-4 shrink-0" /> : <Sparkles className="size-4 shrink-0" aria-hidden="true" />}
        <span className="min-w-0 break-words">{label}</span>
        <Link to="/settings" search={{ tab: 'skills' }} className="shrink-0 text-xs text-primary underline-offset-4 hover:underline">
          {t('skills.call.manage')}
        </Link>
      </div>
      {failed && part.errorText ? (
        <p className="ms-6 flex min-w-0 items-start gap-1.5 text-xs text-destructive">
          <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span className="break-words">{revealedString(part.errorText)}</span>
        </p>
      ) : null}
    </div>
  );
}
