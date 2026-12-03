/**
 * What model output may do in the page beyond Streamdown's sanitizing:
 * no names and ids of its own, and images only of the user's files.
 */

/** The parts of a hast tree these plugins touch; the rest passes through. */
interface HastElement {
  type: 'element';
  tagName: string;
  properties?: Record<string, unknown>;
  children: HastNode[];
}
type HastNode = HastElement | { type: string; children?: HastNode[] };

/** Ids remark gives footnotes; links in the reply point at them. */
const OWN_ID = /^user-content-/;

/**
 * A rehype plugin that drops `name` and every `id` remark did not make.
 * Streamdown sanitizes with `clobberPrefix: ""`, so raw HTML such as
 * `<img name="body">` covered `document.body` and broke dialogs and the
 * copy buttons (security review 1.12., finding 53). Footnote ids keep
 * working: remark prefixes them.
 *
 * @returns The transformer.
 */
export function rehypeNoClobber() {
  return (tree: HastNode) => {
    const pending: HastNode[] = [tree];
    while (pending.length > 0) {
      const node = pending.pop() as HastNode;
      if (node.type === 'element') {
        const properties = (node as HastElement).properties;
        if (properties) {
          delete properties.name;
          if (properties.id !== undefined && !OWN_ID.test(String(properties.id))) {
            delete properties.id;
          }
        }
      }
      for (const child of node.children ?? []) {
        pending.push(child);
      }
    }
  };
}

// The user's own uploads and inline pictures; nothing that makes the
// browser ask another address, or this server's other routes, with cookies.
const OWN_FILE = /^\/api\/files\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INLINE_PICTURE = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i;

/**
 * The source of an image in model output, if it may load: an uploaded file
 * of the user or an inline PNG, JPEG, GIF or WebP. Anything else could
 * reach any address (in the dev server without a CSP) or call routes of
 * this server with the user's cookies (security review 1.12., finding 55).
 *
 * @param src - The image's source as the reply wrote it.
 * @returns The source, or null if the image is left out.
 */
export function safeImageSource(src: unknown): string | null {
  return typeof src === 'string' && (OWN_FILE.test(src) || INLINE_PICTURE.test(src)) ? src : null;
}

/** Tags Streamdown's schema allows that only add more ways to load images. */
export const DROPPED_TAGS = ['picture', 'source'];
