/**
 * Saves text as a file through the browser's download, without a round
 * trip to the server.
 *
 * @param fileName - Name the file gets.
 * @param text - Its content, written as UTF-8.
 * @param type - Media type.
 */
export function downloadText(fileName: string, text: string, type = 'text/markdown'): void {
  downloadBlob(fileName, new Blob([text], { type: `${type};charset=utf-8` }));
}

/**
 * Saves data the page already holds as a file through the browser's
 * download.
 *
 * @param fileName - Name the file gets.
 * @param blob - Its content.
 */
export function downloadBlob(fileName: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  // Revoked later: some browsers start the download only after the click returns.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
