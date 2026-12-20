import { deckFileName, toAnki, toMarkdownDeck, toObsidianSr } from '@hearth/shared';
import { useQueryClient } from '@tanstack/react-query';
import { ChevronDown, Download } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button.tsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/menu.tsx';
import { api, errorMessage } from '@/lib/api.ts';
import { downloadText } from '@/lib/download.ts';
import { useT } from '@/lib/preferences.tsx';
import { queryKeys } from '@/lib/queries.ts';

/** The formats a deck exports to. */
type Format = 'anki' | 'obsidian' | 'markdown';

/**
 * The export of a deck as a menu: Anki's text import, a note for the
 * Spaced Repetition plugin of Obsidian, plain Markdown. Reads the deck as
 * it is now, so edits made after the chat count.
 *
 * @param props - The deck and the menu's side.
 * @returns The button with its menu.
 */
export function DeckExportMenu({ deckId, align = 'end' }: { deckId: string; align?: 'start' | 'end' }) {
  const t = useT();
  const queryClient = useQueryClient();

  async function run(format: Format) {
    try {
      const deck = await queryClient.fetchQuery({ queryKey: queryKeys.artifact(deckId), queryFn: () => api.artifacts.get(deckId), staleTime: 0 });
      if (format === 'anki') {
        downloadText(deckFileName(deck.title, 'txt'), toAnki(deck.title, deck.cards), 'text/plain');
      } else if (format === 'obsidian') {
        downloadText(deckFileName(deck.title, 'md'), toObsidianSr(deck.title, deck.cards));
      } else {
        downloadText(deckFileName(deck.title, 'md'), toMarkdownDeck(deck.title, deck.cards, { card: t('artifacts.card'), answer: t('artifacts.answer') }));
      }
    } catch (error) {
      toast.error(errorMessage(t, error));
    }
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" data-deck-export="">
          <Download />
          {t('artifacts.export')}
          <ChevronDown />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align}>
        <DropdownMenuItem data-export="anki" onSelect={() => void run('anki')}>
          {t('artifacts.exportAnki')}
        </DropdownMenuItem>
        <DropdownMenuItem data-export="obsidian" onSelect={() => void run('obsidian')}>
          {t('artifacts.exportObsidian')}
        </DropdownMenuItem>
        <DropdownMenuItem data-export="markdown" onSelect={() => void run('markdown')}>
          {t('artifacts.exportMarkdown')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
