import type { ArtifactKind } from '@hearth/shared';
import { GalleryVerticalEnd } from 'lucide-react';

/**
 * The symbol of a kind of artifact.
 *
 * @param props - The kind and classes.
 * @returns The icon.
 */
export function ArtifactIcon({ kind, className }: { kind: ArtifactKind; className?: string }) {
  // One kind so far; others get their own symbol.
  return kind === 'flashcards' ? <GalleryVerticalEnd className={className} aria-hidden="true" /> : null;
}
