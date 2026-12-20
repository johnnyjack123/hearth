import type { ChosenSkill, Skill } from '@hearth/shared';
import { Sparkles, X } from 'lucide-react';
import { useMemo } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { useT } from '@/lib/preferences.tsx';
import { useSkills } from '@/lib/queries.ts';
import { cn } from '@/lib/utils.ts';

/** A skill the user can choose for a message. */
export interface SkillChoice {
  /** Its name, as the server finds it. */
  name: string;
  /** When it applies. */
  description: string;
  /** Its instructions, shown in the message at once and sent on by name. */
  instructions: string;
}

/** Folds a name for comparing, as the server does: lower case, no accents. */
function fold(text: string): string {
  return text.normalize('NFKD').replace(/[\u{0300}-\u{036f}]/gu, '').toLowerCase();
}

/**
 * The skills switched on, as a chat reads them: an own skill comes before
 * the admin's of the same name.
 *
 * @param skills - The list from the server, own skills first.
 * @returns One choice per name.
 */
export function skillChoices(skills: readonly Skill[]): SkillChoice[] {
  const seen = new Set<string>();
  const choices: SkillChoice[] = [];
  for (const skill of skills) {
    const key = fold(skill.name);
    if (!skill.enabled || seen.has(key)) {
      continue;
    }
    seen.add(key);
    choices.push({ name: skill.name, description: skill.description, instructions: skill.instructions });
  }
  return choices;
}

/**
 * The skills the signed-in user can choose for a message.
 *
 * @returns The choices; empty while loading.
 */
export function useSkillChoices(): SkillChoice[] {
  const skills = useSkills();
  return useMemo(() => skillChoices(skills.data ?? []), [skills.data]);
}

/**
 * The search a `/` at the very start of the message box stands for: the
 * word after it, as long as the user types no space or second slash (then
 * it is a path or text, not a skill).
 *
 * @param value - The message box's text.
 * @returns The search, empty right after the slash; null without one.
 */
export function skillQuery(value: string): string | null {
  const match = /^\/([^\s/]*)$/u.exec(value);
  return match ? (match[1] ?? '') : null;
}

/**
 * The choices that fit a search: names starting with it first, then names
 * and "when" texts that contain it.
 *
 * @param choices - All choices.
 * @param query - The search.
 * @returns The fitting choices in that order.
 */
export function matchSkills(choices: readonly SkillChoice[], query: string): SkillChoice[] {
  const wanted = fold(query);
  const starts = choices.filter((choice) => fold(choice.name).startsWith(wanted));
  const contains = choices.filter(
    (choice) => !starts.includes(choice) && (fold(choice.name).includes(wanted) || fold(choice.description).includes(wanted)),
  );
  return [...starts, ...contains];
}

/**
 * The chosen skill as it goes into the message: name and instructions, so
 * the chat shows it before the server stored the message.
 *
 * @param choices - All choices.
 * @param name - The chosen name.
 * @returns The skill, or undefined when it is gone or switched off.
 */
export function chosenSkill(choices: readonly SkillChoice[], name: string): ChosenSkill | undefined {
  const choice = choices.find((candidate) => fold(candidate.name) === fold(name));
  return choice ? { name: choice.name, instructions: choice.instructions } : undefined;
}

/**
 * The id of an option of {@link SkillMenu}, for `aria-activedescendant`.
 *
 * @param index - The option's position.
 * @returns The element id.
 */
export function skillOptionId(index: number): string {
  return `skill-option-${index}`;
}

/** The id of the list in {@link SkillMenu}, for `aria-controls`. */
export const SKILL_MENU_ID = 'skill-menu';

/**
 * The list of skills above the message box while the user types `/…`.
 * Arrow keys move, Enter or Tab take one, Escape closes (handled by the
 * composer, which keeps the focus in the box).
 *
 * @param props - The fitting choices, the highlighted one, and what a click does.
 * @returns The list.
 */
export function SkillMenu({
  choices,
  active,
  onPick,
  onHover,
  empty,
}: {
  choices: readonly SkillChoice[];
  active: number;
  onPick: (choice: SkillChoice) => void;
  onHover: (index: number) => void;
  /** Shown instead of the list when the user has no skill switched on. */
  empty: boolean;
}) {
  const t = useT();
  return (
    <div data-skill-menu className="mx-3 mt-3 flex flex-col gap-1 rounded-xl bg-muted p-1">
      <div className="flex items-center justify-between gap-2 px-2 pt-1 text-xs text-muted-foreground">
        <span className="font-medium">{t('skills.pickTitle')}</span>
        <span className="pointer-coarse:hidden">↑↓ · Enter</span>
      </div>
      {empty ? (
        <p className="px-2 pb-2 text-sm text-muted-foreground">{t('skills.pickEmpty')}</p>
      ) : (
        <ul id={SKILL_MENU_ID} role="listbox" aria-label={t('skills.pickTitle')} className="flex max-h-56 flex-col overflow-y-auto">
          {choices.map((choice, index) => (
            <li
              key={choice.name}
              id={skillOptionId(index)}
              role="option"
              aria-selected={index === active}
              data-skill-option={choice.name}
              // Keeps the focus in the message box.
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => onHover(index)}
              onClick={() => onPick(choice)}
              className={cn(
                'flex cursor-pointer flex-col gap-0.5 rounded-lg px-2 py-1.5 pointer-coarse:py-2.5',
                index === active ? 'bg-card text-foreground shadow-elevation-1' : 'text-foreground',
              )}
            >
              <span className="truncate text-sm font-medium">/{choice.name}</span>
              <span className="line-clamp-1 text-xs text-muted-foreground">{choice.description}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * The skill chosen for the next message, above the message box, or in the
 * sent message without the remove button.
 *
 * @param props - The name, what removes it, and classes.
 * @returns The chip.
 */
export function ChosenSkillChip({ name, onRemove, className }: { name: string; onRemove?: () => void; className?: string }) {
  const t = useT();
  return (
    <div
      data-chosen-skill={name}
      className={cn('flex min-w-0 items-center gap-1.5 rounded-lg bg-primary/10 py-1 ps-2.5 pe-1 text-xs font-medium text-primary', className)}
    >
      <Sparkles className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="truncate">{t('skills.chosen', { name })}</span>
      {onRemove ? (
        <Button type="button" variant="ghost" size="icon-sm" className="size-6 text-primary hover:text-primary" aria-label={t('skills.removeChosen')} onClick={onRemove}>
          <X />
        </Button>
      ) : (
        <span className="pe-1.5" />
      )}
    </div>
  );
}
