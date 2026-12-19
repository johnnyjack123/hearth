import { useSyncExternalStore } from 'react';

function subscribe(onChange: () => void): () => void {
  document.addEventListener('visibilitychange', onChange);
  return () => document.removeEventListener('visibilitychange', onChange);
}

function visible(): boolean {
  return document.visibilityState === 'visible';
}

/**
 * Whether the page is on screen: false in a background tab, a minimised or
 * covered window (Chrome on Windows tells), or an app the phone switched
 * away from.
 *
 * @returns True while the user can see the page.
 */
export function usePageVisible(): boolean {
  return useSyncExternalStore(subscribe, visible, () => true);
}
