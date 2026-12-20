import { Link } from '@tanstack/react-router';
import { ChevronRight, Layers } from 'lucide-react';
import { useState } from 'react';
import { useT } from '@/lib/preferences.tsx';
import { useArtifacts } from '@/lib/queries.ts';
import { cn } from '@/lib/utils.ts';
import { ArtifactIcon } from './artifact-icon.tsx';

/** Whether the section is closed, per browser; it starts open. */
const CLOSED_KEY = 'hearth.artifactsClosed';

/** Artifacts the sidebar lists at most; the overview has all. */
const SHOWN = 5;

function readClosed(): boolean {
  try {
    return localStorage.getItem(CLOSED_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * The newest artifacts at the top of the sidebar (flashcard decks for now),
 * with a link to all of them. A search filters them by title as it does
 * the chats. Nothing while the user has none.
 *
 * @param props - The sidebar's search.
 * @returns The section, or nothing.
 */
export function ArtifactsNav({ query }: { query: string }) {
  const t = useT();
  const { data } = useArtifacts();
  const [closed, setClosed] = useState(readClosed);
  const needle = query.trim().toLowerCase();
  const items = (data ?? []).filter((artifact) => !needle || artifact.title.toLowerCase().includes(needle));
  if (items.length === 0) {
    return null;
  }
  const open = !closed || needle !== '';

  function toggle() {
    const next = !closed;
    setClosed(next);
    try {
      localStorage.setItem(CLOSED_KEY, next ? '1' : '0');
    } catch {
      // Without storage it just starts open next time.
    }
  }

  return (
    <section aria-label={t('artifacts.title')} data-artifacts-nav="" className="pb-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={toggle}
        className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-start text-sm text-sidebar-foreground transition-colors duration-(--duration-instant) hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-none focus-visible:ring-(length:--focus-ring-width) focus-visible:ring-ring pointer-coarse:min-h-11"
      >
        <ChevronRight className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform duration-(--duration-fast)', open && 'rotate-90')} aria-hidden="true" />
        <Layers className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="truncate">{t('artifacts.title')}</span>
        <span className="ms-auto text-xs text-muted-foreground">{items.length}</span>
      </button>
      {open ? (
        <ul className="flex flex-col gap-px ps-5">
          {items.slice(0, SHOWN).map((artifact) => (
            <li key={artifact.id}>
              <Link
                to="/artifacts/$artifactId"
                params={{ artifactId: artifact.id }}
                data-artifact-link={artifact.title}
                className="flex min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-sm text-sidebar-foreground transition-colors duration-(--duration-instant) hover:bg-sidebar-accent hover:text-sidebar-accent-foreground data-[status=active]:bg-sidebar-accent data-[status=active]:font-medium data-[status=active]:text-sidebar-accent-foreground pointer-coarse:min-h-11"
              >
                <ArtifactIcon kind={artifact.kind} className="size-4 shrink-0 text-muted-foreground" />
                <span className="truncate">{artifact.title}</span>
                <span className="ms-auto shrink-0 text-xs text-muted-foreground">{artifact.count}</span>
              </Link>
            </li>
          ))}
          <li>
            <Link
              to="/artifacts"
              activeOptions={{ exact: true }}
              className="flex items-center rounded-lg px-2 py-1.5 text-xs text-muted-foreground transition-colors duration-(--duration-instant) hover:bg-sidebar-accent hover:text-sidebar-accent-foreground data-[status=active]:bg-sidebar-accent data-[status=active]:text-sidebar-accent-foreground pointer-coarse:min-h-11"
            >
              {items.length > SHOWN ? t('artifacts.showAll', { count: items.length }) : t('artifacts.overview')}
            </Link>
          </li>
        </ul>
      ) : null}
    </section>
  );
}
