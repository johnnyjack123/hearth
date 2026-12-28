import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils.ts';

/**
 * Checkbox for picking items of a list: the native element in the primary
 * color. Native, so the mixed state of a "select all" box, the keyboard and
 * screen readers work without extra code; the focus ring is the global one.
 * Settings that apply at once use `Switch` instead.
 *
 * @param props - Native input props; pair it with a `<label>` or `aria-label`.
 * @returns The checkbox.
 */
export function Checkbox({ className, ...props }: Omit<ComponentProps<'input'>, 'type'>) {
  return (
    <input
      type="checkbox"
      className={cn('size-4 shrink-0 cursor-pointer accent-primary disabled:cursor-not-allowed disabled:opacity-50', className)}
      {...props}
    />
  );
}
