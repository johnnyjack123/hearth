import { code } from '@streamdown/code';
import { math } from '@streamdown/math';
import { createMermaidPlugin } from '@streamdown/mermaid';
import { type ComponentProps, useMemo } from 'react';
import { type Components, defaultRehypePlugins, type ExtraProps, Streamdown } from 'streamdown';
import { useT } from '@/lib/preferences.tsx';
import { type KnownSource, pageKey, rehypeSourceBadges, SOURCE_BADGE_TAG } from './citations.ts';
import { DROPPED_TAGS, rehypeNoClobber, safeImageSource } from './markdown-safety.ts';
import { normalizeMath } from './math.ts';
import { MERMAID_CONFIG } from './mermaid-config.ts';
import { SourceBadge, SourcesContext } from './source-badge.tsx';

// KaTeX takes sizes as written: `\rule{100000em}{100000em}` draws a box
// over the whole page. Capped at 10 em (security review 1.12., finding 33).
const [rehypeKatex, katexOptions] = math.rehypePlugin as unknown as [unknown, Record<string, unknown>];
const boundedMath: typeof math = {
  ...math,
  rehypePlugin: [rehypeKatex, { ...katexOptions, maxSize: 10, maxExpand: 100 }] as typeof math.rehypePlugin,
};

const plugins = { code, math: boundedMath, mermaid: createMermaidPlugin({ config: MERMAID_CONFIG }) };

/**
 * A real link instead of Streamdown's button with a confirmation dialog: it
 * shows its target on hover, opens in a new tab and works with middle click
 * and "copy link". Anything but http(s) and mailto stays text, including the
 * placeholder of a link that is still streaming.
 */
function MarkdownLink({ href, children, title }: ComponentProps<'a'> & ExtraProps) {
  if (!href || !/^(?:https?:|mailto:)/i.test(href)) {
    return <span>{children}</span>;
  }
  return (
    <a
      href={href}
      title={title}
      target="_blank"
      rel="noopener noreferrer nofollow"
      className="wrap-anywhere font-medium text-primary underline decoration-primary/40 underline-offset-2 transition-colors duration-(--duration-instant) ease-standard hover:decoration-primary focus-visible:rounded-xs focus-visible:outline-none focus-visible:ring-(length:--focus-ring-width) focus-visible:ring-ring"
    >
      {children}
    </a>
  );
}

/**
 * An image of the reply: only the user's own files and inline pictures load
 * (`safeImageSource`); anything else shows its description.
 */
function MarkdownImage({ src, alt }: ComponentProps<'img'> & ExtraProps) {
  const t = useT();
  const safe = safeImageSource(src);
  if (!safe) {
    return <span className="text-muted-foreground">[{alt || t('markdown.imageNotAvailable')}]</span>;
  }
  return <img src={safe} alt={alt ?? ''} className="max-w-full rounded-md" />;
}

const components: Components = { a: MarkdownLink, img: MarkdownImage, [SOURCE_BADGE_TAG]: SourceBadge };

// Streamdown's sanitizing with `picture` and `source` taken out: `srcset`
// went past the image check (security review 1.12., finding 55).
const [rehypeSanitize, sanitizeSchema] = defaultRehypePlugins.sanitize as unknown as [unknown, { tagNames?: string[] }];
const sanitize = [
  rehypeSanitize,
  { ...sanitizeSchema, tagNames: (sanitizeSchema.tagNames ?? []).filter((tag) => !DROPPED_TAGS.includes(tag)) },
] as NonNullable<(typeof defaultRehypePlugins)[string]>;
const NO_SOURCES: ReadonlyMap<string, KnownSource> = new Map();

/**
 * Renders assistant Markdown with streaming support (incomplete blocks render
 * gracefully), syntax highlighting, math and Mermaid diagrams. Links to pages
 * the chat read or found that close a paragraph become a source badge at its
 * end. Loaded lazily because the plugins are large.
 *
 * @param props - Markdown text, whether it is still streaming, and the pages
 *   the chat read or found (keep the same map while nothing changes, every
 *   new one renders the whole reply again).
 * @returns The rendered Markdown.
 */
export function Markdown({
  children,
  animating,
  sources = NO_SOURCES,
}: {
  children: string;
  animating: boolean;
  sources?: ReadonlyMap<string, KnownSource>;
}) {
  const t = useT();
  const markdown = useMemo(() => normalizeMath(children), [children]);
  const rehypePlugins = useMemo(
    () => [
      ...Object.values({ ...defaultRehypePlugins, sanitize }),
      rehypeNoClobber,
      [rehypeSourceBadges, { isSource: (url: string) => sources.has(pageKey(url) ?? '') }] as [
        typeof rehypeSourceBadges,
        Parameters<typeof rehypeSourceBadges>[0],
      ],
    ],
    [sources],
  );
  const translations = useMemo(
    () => ({
      copyCode: t('markdown.copyCode'),
      copied: t('markdown.copied'),
      copyLink: t('markdown.copyLink'),
      openLink: t('markdown.openLink'),
      openExternalLink: t('markdown.openExternalLink'),
      externalLinkWarning: t('markdown.externalLinkWarning'),
      downloadFile: t('markdown.downloadFile'),
      downloadImage: t('markdown.downloadImage'),
      imageNotAvailable: t('markdown.imageNotAvailable'),
      copyTable: t('markdown.copyTable'),
      downloadTable: t('markdown.downloadTable'),
      downloadDiagram: t('markdown.downloadDiagram'),
      viewFullscreen: t('markdown.viewFullscreen'),
      exitFullscreen: t('markdown.exitFullscreen'),
      zoomIn: t('markdown.zoomIn'),
      zoomOut: t('markdown.zoomOut'),
      resetView: t('markdown.resetView'),
      close: t('markdown.close'),
    }),
    [t],
  );

  return (
    <SourcesContext.Provider value={sources}>
      <Streamdown
        plugins={plugins}
        components={components}
        rehypePlugins={rehypePlugins}
        isAnimating={animating}
        animated
        translations={translations}
        // A formula moved out of its line (`\raisebox`, `\smash`) is drawn
        // only within the text: outside, it could cover the command of an
        // approval card or a warning below (security review 1.12., finding 33).
        className="isolate min-w-0 overflow-y-clip text-base leading-7 text-foreground"
      >
        {markdown}
      </Streamdown>
    </SourcesContext.Provider>
  );
}
