/** Pieces that the windows for creating and updating a server share. */
import { type ButtonComponent, Setting } from 'obsidian';
import { Cloudflare, R2_PAGE, SIGN_UP_PAGE, type Step, keyPage } from '../../../src/lib/cloudflare';
import { line } from '../dialogs';

export const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
/** Opens a page in the person's browser. */
const visit = (url: string) => { window.open(url, '_blank'); };

/** Runs one step at a time and says what went wrong below it. */
export function action(el: HTMLElement, text: string, work: (say: (text: string) => void) => Promise<void>): ButtonComponent {
  let made!: ButtonComponent;
  const row = new Setting(el).addButton((b) => {
    made = b.setButtonText(text).setCta().onClick(() => {
      b.setDisabled(true);
      row.setDesc('Working…');
      // Obsidian's buttons have a `then`, so a promise must never be given one: it would wait for it forever.
      // Leaves time to show that, because making keys keeps this device busy for a second.
      setTimeout(() => { work((t) => row.setDesc(t)).catch((err: unknown) => { row.setDesc(message(err)); }).finally(() => { b.setDisabled(false); }); }, 50);
    });
  });
  return made;
}

export function askForAccount(el: HTMLElement): void {
  new Setting(el).setName('Cloudflare account').setDesc('Your notes are kept there, encrypted. It is free and needs no card. Confirm the email they send you. Skip this if you have an account.')
    .addButton((b) => b.setButtonText('Create an account').onClick(() => visit(SIGN_UP_PAGE)));
}
export interface KeyChoice { key: string; keep: boolean }
/** Explains how to get a key from Cloudflare and asks for it. `r2` is asked when the page opens, since it can change. */
export function askForKey(el: HTMLElement, options: { r2: () => boolean; button: string; work: (choice: KeyChoice, say: (text: string) => void) => Promise<void> }): void {
  let typed = '';
  let keep = false;
  new Setting(el).setName('Make a key').setDesc('The right permissions are already chosen. Press "Continue to summary", then "Create Token", then "Copy".')
    .addButton((b) => b.setButtonText('Open the key page').onClick(() => visit(keyPage(options.r2()))));
  new Setting(el).setName('Cloudflare key').setDesc('Paste it here. It goes only to Cloudflare.')
    .addText((t) => { t.inputEl.type = 'password'; t.inputEl.autocomplete = 'off'; t.onChange((v) => { typed = v; }); });
  new Setting(el).setName('Remember this key').setDesc('For updates with one click. It stays on this device, where your other plugins could read it. Without this, you make a new key for each update.')
    .addToggle((t) => t.setValue(keep).onChange((v) => { keep = v; }));
  action(el, options.button, async (say) => {
    const key = Cloudflare.cleanKey(typed);
    if (!key) throw new Error("That doesn't look like a Cloudflare key. Press Copy on Cloudflare's page and paste again.");
    await options.work({ key, keep }, say);
  });
}

/** Where files go. Off by default, because R2 asks for a payment card. */
export function askForR2(el: HTMLElement, on: boolean, change: (on: boolean) => void): void {
  const words = (yes: boolean) => (yes
    ? 'Faster, with room for 9.5 GB of files. R2 must be switched on in your Cloudflare account, which asks for a payment card. It is free up to 10 GB, and Flint stops using it before that.'
    : 'Off: files go to the free databases, with room for about 4 GB. No card is needed.');
  const row = new Setting(el).setName('Store files in R2').setDesc(words(on))
    .addToggle((t) => t.setValue(on).onChange((v) => { row.setDesc(words(v)); change(v); }))
    .addButton((b) => b.setButtonText('Open R2').onClick(() => visit(R2_PAGE)));
}

const STEPS: [Step, string][] = [['address', 'Reserve your address'], ['databases', 'Create the databases'], ['tables', 'Prepare the databases'], ['app', 'Send Flint to your account'], ['start', 'Start your server']];
/** A list that follows along while a server is built. */
export function progress(el: HTMLElement): (step: Step, done: number, total: number) => void {
  const lines = STEPS.map(([, label]) => line(el, `○ ${label}`));
  return (step, done, total) => {
    const at = STEPS.findIndex(([id]) => id === step);
    const finished = step === 'start' && done === total;
    STEPS.forEach(([, label], i) => { lines[i]!.textContent = i < at || finished ? `✓ ${label}` : i === at ? `● ${label}${total > 1 ? ` (${done} of ${total})` : ''}` : `○ ${label}`; });
  };
}
