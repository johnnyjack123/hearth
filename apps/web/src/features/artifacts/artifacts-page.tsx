import type { ArtifactSummary } from '@hearth/shared';
import { Link } from '@tanstack/react-router';
import { Layers } from 'lucide-react';
import { Card, EmptyState, ProgressBar, Separator, Skeleton } from '@/components/ui/display.tsx';
import { usePreferences, useT } from '@/lib/preferences.tsx';
import { useArtifacts } from '@/lib/queries.ts';
import { Page } from '../shell/page.tsx';
import { ArtifactIcon } from './artifact-icon.tsx';

/**
 * All artifacts of the user (`/artifacts`), newest change first, each
 * with its learning progress.
 *
 * @returns The page.
 */
export function ArtifactsPage() {
  const t = useT();
  const artifacts = useArtifacts();

  return (
    <Page title={t('artifacts.title')} description={t('artifacts.description')}>
      {artifacts.isPending ? (
        <Skeleton className="h-40 w-full rounded-xl" />
      ) : (artifacts.data ?? []).length === 0 ? (
        <Card>
          <EmptyState icon={<Layers />} title={t('artifacts.emptyTitle')} description={t('artifacts.emptyBody')} />
        </Card>
      ) : (
        <Card>
          <ul data-artifact-list="">
            {(artifacts.data ?? []).map((artifact, index) => (
              <li key={artifact.id}>
                {index > 0 ? <Separator /> : null}
                <ArtifactRow artifact={artifact} />
              </li>
            ))}
          </ul>
        </Card>
      )}
    </Page>
  );
}

function ArtifactRow({ artifact }: { artifact: ArtifactSummary }) {
  const t = useT();
  const { locale } = usePreferences();
  const date = new Date(artifact.updatedAt).toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' });
  return (
    <Link
      to="/artifacts/$artifactId"
      params={{ artifactId: artifact.id }}
      className="flex items-center gap-4 p-4 transition-colors duration-(--duration-instant) hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
    >
      <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
        <ArtifactIcon kind={artifact.kind} className="size-5" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="flex min-w-0 items-baseline justify-between gap-3">
          <span className="truncate text-sm font-medium text-foreground">{artifact.title}</span>
          <span className="shrink-0 text-xs text-muted-foreground">{date}</span>
        </div>
        <div className="flex items-center gap-3">
          <ProgressBar
            value={artifact.learned}
            max={artifact.count}
            label={t('artifacts.learned', { learned: artifact.learned, count: artifact.count })}
            className="max-w-40"
          />
          <span className="text-xs text-muted-foreground">
            {t('artifacts.flashcards')} · {t('artifacts.learned', { learned: artifact.learned, count: artifact.count })}
          </span>
        </div>
      </div>
    </Link>
  );
}
