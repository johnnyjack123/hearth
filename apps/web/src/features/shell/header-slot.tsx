import { createContext, type ReactNode, useContext, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';

/** Below Tailwind's `md`, the shell shows its slim header instead of the sidebar. */
const NARROW = '(width < 48rem)';

/** The place in the slim header that a page can fill; null without one. */
export const HeaderSlotContext = createContext<HTMLElement | null>(null);

function subscribe(listener: () => void): () => void {
  const query = window.matchMedia(NARROW);
  query.addEventListener('change', listener);
  return () => query.removeEventListener('change', listener);
}

function narrow(): boolean {
  return window.matchMedia(NARROW).matches;
}

/**
 * The header's slot while the slim header shows (phones), so a page can
 * move a control from its own bar up there.
 *
 * @returns The slot element, or null on wide screens.
 */
export function useHeaderSlot(): HTMLElement | null {
  const slot = useContext(HeaderSlotContext);
  const small = useSyncExternalStore(subscribe, narrow);
  return small ? slot : null;
}

/**
 * Renders its children into the slim header, between the logo and the
 * new-chat button.
 *
 * @param props - The slot from {@link useHeaderSlot} and what goes there.
 * @returns The portal.
 */
export function HeaderPortal({ slot, children }: { slot: HTMLElement; children: ReactNode }) {
  return createPortal(children, slot);
}
