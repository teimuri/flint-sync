/** Saves the recovery key as a text file. Resolves to false when it was called off, and throws when this device cannot do it. */
import { Platform } from 'obsidian';

export async function saveRecoveryKey(el: HTMLElement, key: string, server: string): Promise<boolean> {
  const text = `Flint recovery key\n\n${key}\n\nThis key opens your vault and resets the Master Password.\nKeep it private and somewhere safe, away from your devices.\nServer: ${server}\nCreated: ${new Date().toISOString().slice(0, 10)}\n`;
  const name = 'flint-recovery-key.txt';
  if (Platform.isMobile) {
    // Phones do not let Obsidian download a file. Their share sheet can save it, or send it to a password manager.
    const file = new File([text], name, { type: 'text/plain' });
    if (!navigator.canShare?.({ files: [file] })) throw new Error('This device cannot save the file. Copy the key instead and keep it somewhere safe.');
    try { await navigator.share({ files: [file] }); return true; } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return false;
      throw new Error('The file could not be saved. Copy the key instead and keep it somewhere safe.');
    }
  }
  const link = el.ownerDocument.createElement('a');
  link.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  link.download = name;
  el.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
  return true;
}
