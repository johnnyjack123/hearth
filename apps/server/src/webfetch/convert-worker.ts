/**
 * The worker of `PageConverter`: turns HTML pages into Markdown off the
 * server's main thread. Runs as its own entry (`tsup.config.ts`), and in
 * development as TypeScript that Node loads directly, so it imports nothing
 * but plain modules.
 */
import { parentPort } from 'node:worker_threads';
import { pageToMarkdown } from './convert.ts';

/** One page to convert, as `PageConverter` sends it. */
interface Task {
  id: number;
  html: string;
  base: string;
  fullPage: boolean;
}

parentPort?.on('message', (task: Task) => {
  try {
    parentPort?.postMessage({ id: task.id, result: pageToMarkdown(task.html, new URL(task.base), task.fullPage) });
  } catch (error) {
    parentPort?.postMessage({ id: task.id, error: error instanceof Error ? error.message : String(error) });
  }
});
parentPort?.postMessage({ ready: true });
