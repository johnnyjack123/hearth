/** A skill as a Markdown file: what export writes and import reads. */
export interface SkillFile {
  /** The skill's name. */
  name: string;
  /** When it applies. */
  description: string;
  /** What the model does then. */
  instructions: string;
}

/**
 * A skill as a Markdown file with `name` and `description` in the
 * frontmatter and the instructions below, the shape Claude's `SKILL.md`
 * files have too. Both values are written as double-quoted YAML (a JSON
 * string is one), so colons and quotes in them stay safe.
 *
 * @param skill - The skill.
 * @returns The file's text.
 */
export function skillToMarkdown(skill: SkillFile): string {
  return `---\nname: ${JSON.stringify(skill.name)}\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${skill.instructions.trim()}\n`;
}

/**
 * A file name for an exported skill.
 *
 * @param name - The skill's name.
 * @returns Letters, digits, `-`, `_` and `.` only, with `.md`.
 */
export function skillFileName(name: string): string {
  const base = name
    .normalize('NFKD')
    .replace(/[\u{0300}-\u{036f}]/gu, '')
    .replace(/[^\w.-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return `${base || 'skill'}.md`;
}

/** A frontmatter value: double-quoted (JSON escapes), single-quoted or plain. */
function scalar(raw: string): string {
  const value = raw.trim();
  if (value.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === 'string') {
        return parsed;
      }
    } catch {
      return value.replace(/^"|"$/g, '');
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}

/**
 * Reads a skill from a Markdown file such as {@link skillToMarkdown} writes
 * or a `SKILL.md`. Other frontmatter keys are ignored; a folded or literal
 * block (`description: >`) becomes one line.
 *
 * @param text - The file's text.
 * @returns The skill, or null without frontmatter, name, description or instructions.
 */
export function parseSkillMarkdown(text: string): SkillFile | null {
  const lines = text.replace(/^\u{FEFF}/u, '').replace(/\r\n?/g, '\n').split('\n');
  if (lines[0]?.trim() !== '---') {
    return null;
  }
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
  if (end < 0) {
    return null;
  }
  const values = new Map<string, string>();
  for (let index = 1; index < end; index += 1) {
    const match = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(lines[index] ?? '');
    if (!match) {
      continue;
    }
    const key = match[1]?.toLowerCase() ?? '';
    const rest = match[2] ?? '';
    if (/^[>|][+-]?\s*$/.test(rest.trim())) {
      // A block: the indented lines below it.
      const block: string[] = [];
      while (index + 1 < end && /^\s+\S/.test(lines[index + 1] ?? '')) {
        index += 1;
        block.push((lines[index] ?? '').trim());
      }
      values.set(key, block.join(' '));
    } else {
      values.set(key, scalar(rest));
    }
  }
  const name = values.get('name')?.trim() ?? '';
  const description = values.get('description')?.trim().replace(/\s+/g, ' ') ?? '';
  const instructions = lines
    .slice(end + 1)
    .join('\n')
    .trim();
  if (!name || !description || !instructions) {
    return null;
  }
  return { name, description, instructions };
}
