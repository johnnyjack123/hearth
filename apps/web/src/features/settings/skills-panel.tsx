import {
  MAX_SERVER_SKILLS,
  MAX_SKILL_DESCRIPTION_CHARS,
  MAX_SKILL_INSTRUCTIONS_CHARS,
  MAX_SKILL_NAME_CHARS,
  MAX_SKILLS,
  parseSkillMarkdown,
  type Skill,
  type SkillInput,
  skillFileName,
  skillInputSchema,
  skillToMarkdown,
} from '@hearth/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Download, Ellipsis, Pencil, Plus, RotateCcw, Sparkles, Trash2, Upload } from 'lucide-react';
import { type ChangeEvent, type FormEvent, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button.tsx';
import { ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.tsx';
import { Badge, Card, EmptyState, Separator, Skeleton } from '@/components/ui/display.tsx';
import { Field } from '@/components/ui/field.tsx';
import { Input, Textarea } from '@/components/ui/input.tsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/menu.tsx';
import { Switch } from '@/components/ui/switch.tsx';
import { api, errorMessage } from '@/lib/api.ts';
import { downloadText } from '@/lib/download.ts';
import { useT } from '@/lib/preferences.tsx';
import { queryKeys, useAdminSkills, useSkills } from '@/lib/queries.ts';
import { RevealedText } from '../chat/injection-findings.tsx';
import { Section } from '../shell/page.tsx';

/** Whose skills a list or dialog works on: the user's own, or the admin's for every account. */
type Scope = 'own' | 'admin';

/** The fields a skill is saved with. */
function fieldsOf(skill: Skill): SkillInput {
  return { name: skill.name, description: skill.description, instructions: skill.instructions, enabled: skill.enabled };
}

function exportSkill(skill: Skill): void {
  downloadText(skillFileName(skill.name), skillToMarkdown(skill));
}

/**
 * The user's skills (Settings → Skills): instructions for kinds of tasks
 * that chats load when a request fits. The user adds, changes, switches,
 * imports, exports and removes them here; models never write them. Below
 * them the admin's skills for every account, which the user only switches.
 *
 * @returns The skills panel.
 */
export function SkillsPanel() {
  const t = useT();
  const skills = useSkills();
  const [dialog, setDialog] = useState<{ mode: 'create' } | { mode: 'edit'; skill: Skill } | null>(null);
  const own = skills.data?.filter((skill) => skill.source === 'own') ?? [];
  const shared = skills.data?.filter((skill) => skill.source === 'server') ?? [];
  const count = own.length;

  return (
    <>
      <Section title={t('skills.title')} description={t('skills.description')}>
        <div className="flex flex-wrap justify-end gap-2">
          <ImportButton disabled={count >= MAX_SKILLS} />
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
              {own.map((skill, index) => (
                <li key={skill.id}>
                  {index > 0 ? <Separator /> : null}
                  <SkillRow skill={skill} scope="own" onEdit={() => setDialog({ mode: 'edit', skill })} />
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
          scope="own"
        />
      </Section>
      {shared.length > 0 ? (
        <Section title={t('skills.serverTitle')} description={t('skills.serverDescription')}>
          <Card>
            <ul data-server-skills>
              {shared.map((skill, index) => (
                <li key={skill.id}>
                  {index > 0 ? <Separator /> : null}
                  <SkillRow skill={skill} scope="own" />
                </li>
              ))}
            </ul>
          </Card>
        </Section>
      ) : null}
    </>
  );
}

/**
 * The admin's skills for every account (Administration → Skills). Each
 * account sees them below its own and may switch them off for itself; a
 * change reaches every chat with its next message.
 *
 * @returns The panel.
 */
export function AdminSkillsPanel() {
  const t = useT();
  const skills = useAdminSkills();
  const [dialog, setDialog] = useState<{ mode: 'create' } | { mode: 'edit'; skill: Skill } | null>(null);
  const count = skills.data?.length ?? 0;
  return (
    <Section title={t('skills.adminTitle')} description={t('skills.adminDescription')}>
      <div className="flex justify-end">
        <Button variant="primary" onClick={() => setDialog({ mode: 'create' })} disabled={count >= MAX_SERVER_SKILLS}>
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
          <ul data-admin-skills>
            {skills.data?.map((skill, index) => (
              <li key={skill.id}>
                {index > 0 ? <Separator /> : null}
                <SkillRow skill={skill} scope="admin" onEdit={() => setDialog({ mode: 'edit', skill })} />
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState icon={<Sparkles />} title={t('skills.adminEmptyTitle')} description={t('skills.adminEmptyBody')} />
        )}
      </Card>
      <SkillDialog
        open={dialog !== null}
        onOpenChange={(open) => !open && setDialog(null)}
        skill={dialog?.mode === 'edit' ? dialog.skill : undefined}
        scope="admin"
      />
    </Section>
  );
}

/** Reads skills from Markdown files (export of Hearth or a `SKILL.md`) and adds them. */
function ImportButton({ disabled }: { disabled: boolean }) {
  const t = useT();
  const queryClient = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  async function importFiles(event: ChangeEvent<HTMLInputElement>) {
    const files = [...(event.target.files ?? [])];
    event.target.value = '';
    if (files.length === 0) {
      return;
    }
    setBusy(true);
    let added = 0;
    try {
      for (const file of files) {
        const parsed = parseSkillMarkdown(await file.text());
        const checked = parsed ? skillInputSchema.safeParse({ ...parsed, description: parsed.description.replace(/\s+/g, ' ') }) : null;
        if (!checked?.success) {
          toast.error(t('skills.importInvalid', { file: file.name }));
          continue;
        }
        try {
          await api.skills.create(checked.data);
          added += 1;
        } catch (error) {
          toast.error(t('skills.importFailed', { name: checked.data.name, reason: errorMessage(t, error) }));
        }
      }
    } finally {
      await queryClient.invalidateQueries({ queryKey: queryKeys.skills });
      setBusy(false);
    }
    if (added > 0) {
      toast.success(t('skills.imported', { count: added }));
    }
  }

  return (
    <>
      <input ref={input} type="file" accept=".md,.markdown,text/markdown,text/plain" multiple hidden onChange={(event) => void importFiles(event)} />
      <Button variant="outline" onClick={() => input.current?.click()} disabled={disabled} loading={busy} data-skill-import>
        <Upload />
        {t('skills.import')}
      </Button>
    </>
  );
}

function SkillRow({ skill, scope, onEdit }: { skill: Skill; scope: Scope; onEdit?: () => void }) {
  const t = useT();
  const queryClient = useQueryClient();
  const [deleting, setDeleting] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [settling, setSettling] = useState(false);
  const refresh = () => queryClient.invalidateQueries({ queryKey: scope === 'admin' ? queryKeys.adminSkills : queryKeys.skills });
  const shared = scope === 'own' && skill.source === 'server';
  const template = skill.template;

  async function toggle(enabled: boolean) {
    setSwitching(true);
    try {
      if (scope === 'admin') {
        await api.adminSkills.update(skill.id, { ...fieldsOf(skill), enabled });
      } else if (shared) {
        await api.skills.setServer(skill.id, enabled);
      } else {
        await api.skills.update(skill.id, { ...fieldsOf(skill), enabled });
      }
      await refresh();
    } catch (error) {
      toast.error(errorMessage(t, error));
    } finally {
      setSwitching(false);
    }
  }

  async function settle(action: 'adopt' | 'keep') {
    setSettling(true);
    try {
      await api.skills.settle(skill.id, action);
      await refresh();
      if (action === 'adopt') {
        toast.success(t('skills.adopted'));
      }
    } catch (error) {
      toast.error(errorMessage(t, error));
    } finally {
      setSettling(false);
    }
  }

  async function remove() {
    try {
      await (scope === 'admin' ? api.adminSkills.remove(skill.id) : api.skills.remove(skill.id));
      await refresh();
      toast.success(t('skills.removed'));
    } catch (error) {
      toast.error(errorMessage(t, error));
      throw error;
    }
  }

  return (
    <div data-skill={skill.name} className="flex flex-col gap-3 p-4">
      <div className="flex items-center gap-4">
        <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
          <Sparkles className="size-5" aria-hidden="true" />
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex min-w-0 items-center gap-2 text-sm font-medium text-foreground">
            <span className="truncate">
              <RevealedText text={skill.name} />
              {skill.enabled ? null : <span className="font-normal text-muted-foreground"> · {t('skills.off')}</span>}
            </span>
            {template?.edited ? <Badge>{t('skills.edited')}</Badge> : null}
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
            {onEdit && !shared ? (
              <DropdownMenuItem onSelect={onEdit}>
                <Pencil />
                {t('common.edit')}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem onSelect={() => exportSkill(skill)}>
              <Download />
              {t('skills.export')}
            </DropdownMenuItem>
            {template?.edited && !template.newer ? (
              <DropdownMenuItem onSelect={() => void settle('adopt')}>
                <RotateCcw />
                {t('skills.templateReset')}
              </DropdownMenuItem>
            ) : null}
            {shared ? null : (
              <DropdownMenuItem destructive onSelect={() => setDeleting(true)}>
                <Trash2 />
                {t('common.delete')}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {template?.newer ? (
        // The template changed while the user kept their own text (or a
        // name stood in the way): they choose.
        <div data-skill-newer className="flex flex-wrap items-center gap-2 rounded-lg bg-muted p-3 sm:ml-14">
          <span className="min-w-0 flex-1 text-xs text-muted-foreground">{t('skills.templateNewer')}</span>
          <Button size="sm" variant="outline" loading={settling} onClick={() => void settle('adopt')}>
            {t('skills.templateAdopt')}
          </Button>
          {template.edited ? (
            <Button size="sm" variant="ghost" disabled={settling} onClick={() => void settle('keep')}>
              {t('skills.templateKeep')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {shared ? null : (
        <ConfirmDialog
          open={deleting}
          onOpenChange={setDeleting}
          title={t('skills.removeTitle', { name: skill.name })}
          description={t(scope === 'admin' ? 'skills.adminRemoveBody' : skill.template ? 'skills.removeTemplateBody' : 'skills.removeBody')}
          confirmLabel={t('common.delete')}
          destructive
          onConfirm={remove}
        />
      )}
    </div>
  );
}

function SkillDialog({
  open,
  onOpenChange,
  skill,
  scope,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  skill: Skill | undefined;
  scope: Scope;
}) {
  const t = useT();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{skill ? t('skills.editTitle', { name: skill.name }) : t('skills.addTitle')}</DialogTitle>
          <DialogDescription>{t(scope === 'admin' ? 'skills.adminDialogDescription' : 'skills.dialogDescription')}</DialogDescription>
        </DialogHeader>
        {/* Remount per opening so the form starts from the current skill. */}
        {open ? <SkillForm skill={skill} scope={scope} onDone={() => onOpenChange(false)} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function SkillForm({ skill, scope, onDone }: { skill: Skill | undefined; scope: Scope; onDone: () => void }) {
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
  const target = scope === 'admin' ? api.adminSkills : api.skills;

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
        await target.update(skill.id, fields);
        toast.success(t('skills.updated'));
      } else {
        await target.create(fields);
        toast.success(t('skills.created'));
      }
      await queryClient.invalidateQueries({ queryKey: scope === 'admin' ? queryKeys.adminSkills : queryKeys.skills });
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
        {skill?.template ? <p className="rounded-lg bg-muted p-3 text-xs text-muted-foreground">{t('skills.templateHint')}</p> : null}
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
