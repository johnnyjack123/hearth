import {
  MAX_SKILL_DESCRIPTION_CHARS,
  MAX_SKILL_INSTRUCTIONS_CHARS,
  MAX_SKILL_NAME_CHARS,
  MAX_SKILLS,
  type Skill,
  type SkillInput,
} from '@hearth/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Ellipsis, Pencil, Plus, Sparkles, Trash2 } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button.tsx';
import { ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.tsx';
import { Card, EmptyState, Separator, Skeleton } from '@/components/ui/display.tsx';
import { Field } from '@/components/ui/field.tsx';
import { Input, Textarea } from '@/components/ui/input.tsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/menu.tsx';
import { Switch } from '@/components/ui/switch.tsx';
import { api, errorMessage } from '@/lib/api.ts';
import { useT } from '@/lib/preferences.tsx';
import { queryKeys, useSkills } from '@/lib/queries.ts';
import { RevealedText } from '../chat/injection-findings.tsx';
import { Section } from '../shell/page.tsx';

/** The fields a skill is saved with. */
function fieldsOf(skill: Skill): SkillInput {
  return { name: skill.name, description: skill.description, instructions: skill.instructions, enabled: skill.enabled };
}

/**
 * The user's skills (Settings → Skills): instructions for kinds of tasks
 * that chats load when a request fits. The user adds, changes, switches and
 * removes them here; models never write them.
 *
 * @returns The skills panel.
 */
export function SkillsPanel() {
  const t = useT();
  const skills = useSkills();
  const [dialog, setDialog] = useState<{ mode: 'create' } | { mode: 'edit'; skill: Skill } | null>(null);
  const count = skills.data?.length ?? 0;

  return (
    <Section title={t('skills.title')} description={t('skills.description')}>
      <div className="flex justify-end">
        <Button variant="primary" onClick={() => setDialog({ mode: 'create' })} disabled={count >= MAX_SKILLS}>
          <Plus />
          {t('skills.add')}
        </Button>
      </div>
      <Card>
        {skills.isPending ? (
          <div className="flex flex-col gap-3 p-4">
            <Skeleton className="h-12 w-full" />
          </div>
        ) : count > 0 ? (
          <ul>
            {skills.data?.map((skill, index) => (
              <li key={skill.id}>
                {index > 0 ? <Separator /> : null}
                <SkillRow skill={skill} onEdit={() => setDialog({ mode: 'edit', skill })} />
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState
            icon={<Sparkles />}
            title={t('skills.emptyTitle')}
            description={t('skills.emptyBody')}
            action={
              <Button variant="outline" onClick={() => setDialog({ mode: 'create' })}>
                <Plus />
                {t('skills.add')}
              </Button>
            }
          />
        )}
      </Card>
      <p className="text-xs text-muted-foreground">{t('skills.count', { count, max: MAX_SKILLS })}</p>
      <SkillDialog
        open={dialog !== null}
        onOpenChange={(open) => !open && setDialog(null)}
        skill={dialog?.mode === 'edit' ? dialog.skill : undefined}
      />
    </Section>
  );
}

function SkillRow({ skill, onEdit }: { skill: Skill; onEdit: () => void }) {
  const t = useT();
  const queryClient = useQueryClient();
  const [deleting, setDeleting] = useState(false);
  const [switching, setSwitching] = useState(false);
  const refresh = () => queryClient.invalidateQueries({ queryKey: queryKeys.skills });

  async function toggle(enabled: boolean) {
    setSwitching(true);
    try {
      await api.skills.update(skill.id, { ...fieldsOf(skill), enabled });
      await refresh();
    } catch (error) {
      toast.error(errorMessage(t, error));
    } finally {
      setSwitching(false);
    }
  }

  async function remove() {
    try {
      await api.skills.remove(skill.id);
      await refresh();
      toast.success(t('skills.removed'));
    } catch (error) {
      toast.error(errorMessage(t, error));
      throw error;
    }
  }

  return (
    <div data-skill={skill.name} className="flex items-center gap-4 p-4">
      <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
        <Sparkles className="size-5" aria-hidden="true" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="truncate text-sm font-medium text-foreground">
          <RevealedText text={skill.name} />
          {skill.enabled ? null : <span className="font-normal text-muted-foreground"> · {t('skills.off')}</span>}
        </span>
        <span className="line-clamp-2 break-words text-xs text-muted-foreground">
          <RevealedText text={skill.description} />
        </span>
      </div>
      <Switch
        checked={skill.enabled}
        disabled={switching}
        onCheckedChange={(enabled) => void toggle(enabled)}
        aria-label={t('skills.toggle', { name: skill.name })}
      />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-sm" aria-label={t('common.moreActions')}>
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={onEdit}>
            <Pencil />
            {t('common.edit')}
          </DropdownMenuItem>
          <DropdownMenuItem destructive onSelect={() => setDeleting(true)}>
            <Trash2 />
            {t('common.delete')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={t('skills.removeTitle', { name: skill.name })}
        description={t('skills.removeBody')}
        confirmLabel={t('common.delete')}
        destructive
        onConfirm={remove}
      />
    </div>
  );
}

function SkillDialog({ open, onOpenChange, skill }: { open: boolean; onOpenChange: (open: boolean) => void; skill: Skill | undefined }) {
  const t = useT();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{skill ? t('skills.editTitle', { name: skill.name }) : t('skills.addTitle')}</DialogTitle>
          <DialogDescription>{t('skills.dialogDescription')}</DialogDescription>
        </DialogHeader>
        {/* Remount per opening so the form starts from the current skill. */}
        {open ? <SkillForm skill={skill} onDone={() => onOpenChange(false)} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function SkillForm({ skill, onDone }: { skill: Skill | undefined; onDone: () => void }) {
  const t = useT();
  const queryClient = useQueryClient();
  const [name, setName] = useState(skill?.name ?? '');
  const [description, setDescription] = useState(skill?.description ?? '');
  const [instructions, setInstructions] = useState(skill?.instructions ?? '');
  const [enabled, setEnabled] = useState(skill?.enabled ?? true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Name and "when" are single lines: the model reads them in a list.
  const ready = name.trim() && description.trim() && instructions.trim();

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready) {
      return;
    }
    setSaving(true);
    setError(null);
    const fields: SkillInput = {
      name: name.trim(),
      description: description.replace(/\s+/g, ' ').trim(),
      instructions: instructions.trim(),
      enabled,
    };
    try {
      if (skill) {
        await api.skills.update(skill.id, fields);
        toast.success(t('skills.updated'));
      } else {
        await api.skills.create(fields);
        toast.success(t('skills.created'));
      }
      await queryClient.invalidateQueries({ queryKey: queryKeys.skills });
      onDone();
    } catch (caught) {
      setError(errorMessage(t, caught));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex min-h-0 flex-col gap-5" noValidate>
      {/* Only the fields scroll; the buttons stay in sight. */}
      <div className="-mx-1 flex max-h-[60vh] flex-col gap-5 overflow-y-auto px-1 pb-1">
        <Field label={t('skills.name')}>
          {(props) => (
            <Input
              {...props}
              name="skill-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={MAX_SKILL_NAME_CHARS}
              placeholder={t('skills.namePlaceholder')}
            />
          )}
        </Field>
        <Field label={t('skills.when')} hint={t('skills.whenHint')}>
          {(props) => (
            <Input
              {...props}
              name="skill-when"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              maxLength={MAX_SKILL_DESCRIPTION_CHARS}
              placeholder={t('skills.whenPlaceholder')}
            />
          )}
        </Field>
        <Field label={t('skills.instructions')} hint={t('skills.instructionsHint')}>
          {(props) => (
            <Textarea
              {...props}
              name="skill-instructions"
              value={instructions}
              onChange={(event) => setInstructions(event.target.value)}
              maxLength={MAX_SKILL_INSTRUCTIONS_CHARS}
              rows={12}
              spellCheck={false}
              className="font-mono text-xs"
            />
          )}
        </Field>
        <label className="flex items-center justify-between gap-4 text-sm font-medium text-foreground">
          {t('skills.enabled')}
          <Switch checked={enabled} onCheckedChange={setEnabled} />
        </label>
        {error ? (
          <p role="alert" className="rounded-lg bg-destructive-subtle p-3 text-sm text-destructive">
            {error}
          </p>
        ) : null}
      </div>

      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onDone}>
          {t('common.cancel')}
        </Button>
        <Button type="submit" variant="primary" loading={saving} disabled={!ready}>
          {t('common.save')}
        </Button>
      </DialogFooter>
    </form>
  );
}
