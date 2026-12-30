/** The small part of Obsidian's interface that this plugin uses. */
declare module 'obsidian' {
  export interface FileStats { ctime: number; mtime: number; size: number }
  export abstract class TAbstractFile { path: string; name: string }
  export class TFile extends TAbstractFile { stat: FileStats; extension: string }
  export class TFolder extends TAbstractFile { children: TAbstractFile[]; isRoot(): boolean }
  export interface DataWriteOptions { ctime?: number; mtime?: number }
  export interface DataAdapter {
    exists(path: string, sensitive?: boolean): Promise<boolean>;
    stat(path: string): Promise<{ type: 'file' | 'folder'; ctime: number; mtime: number; size: number } | null>;
    list(path: string): Promise<{ files: string[]; folders: string[] }>;
    readBinary(path: string): Promise<ArrayBuffer>;
    writeBinary(path: string, data: ArrayBuffer, options?: DataWriteOptions): Promise<void>;
    mkdir(path: string): Promise<void>;
    remove(path: string): Promise<void>;
    rmdir(path: string, recursive: boolean): Promise<void>;
  }
  export interface EventRef { readonly event: unique symbol }
  export class Vault {
    adapter: DataAdapter;
    getName(): string;
    getAbstractFileByPath(path: string): TAbstractFile | null;
    getAllLoadedFiles(): TAbstractFile[];
    createFolder(path: string): Promise<TFolder>;
    createBinary(path: string, data: ArrayBuffer, options?: DataWriteOptions): Promise<TFile>;
    modifyBinary(file: TFile, data: ArrayBuffer, options?: DataWriteOptions): Promise<void>;
    cachedRead(file: TFile): Promise<string>;
    trash(file: TAbstractFile, system: boolean): Promise<void>;
    process(file: TFile, change: (text: string) => string, options?: DataWriteOptions): Promise<string>;
    rename(file: TAbstractFile, path: string): Promise<void>;
    delete(file: TAbstractFile, force?: boolean): Promise<void>;
    on(name: 'create' | 'modify' | 'delete', callback: (file: TAbstractFile) => void): EventRef;
    on(name: 'rename', callback: (file: TAbstractFile, from: string) => void): EventRef;
  }
  export class View {}
  export abstract class TextFileView extends View { file: TFile | null; save(clear?: boolean): Promise<void> }
  export class WorkspaceLeaf { view: View }
  export class Workspace {
    onLayoutReady(callback: () => void): void;
    openLinkText(link: string, from: string, newLeaf?: boolean): Promise<void>;
    iterateAllLeaves(callback: (leaf: WorkspaceLeaf) => void): void;
  }
  export class App {
    vault: Vault;
    workspace: Workspace;
    /** Links that lead somewhere: note, then file, then how often. */
    metadataCache: { resolvedLinks: Record<string, Record<string, number>> };
    /** `trashFile` since 1.6.6. */
    fileManager: { trashFile?(file: TAbstractFile): Promise<void> };
    loadLocalStorage(key: string): unknown;
    saveLocalStorage(key: string, value: unknown): void;
    /** Since 1.11.4. */
    secretStorage?: { getSecret(id: string): string | null; setSecret(id: string, secret: string): void };
  }
  export class Component { onload(): void | Promise<void>; onunload(): void; registerEvent(ref: EventRef): void; registerInterval(id: number): number; registerDomEvent(target: Window | Document, type: string, callback: () => void): void; register(callback: () => void): void }
  export class Plugin extends Component {
    app: App;
    manifest: { id: string; version: string; dir?: string };
    loadData(): Promise<unknown>;
    saveData(data: unknown): Promise<void>;
    addStatusBarItem(): HTMLElement;
    addRibbonIcon(icon: string, title: string, callback: () => void): HTMLElement;
    addCommand(command: { id: string; name: string; callback: () => void }): void;
    addSettingTab(tab: PluginSettingTab): void;
    registerObsidianProtocolHandler(action: string, handler: (params: { action: string; server?: string }) => void): void;
  }
  export class PluginSettingTab { constructor(app: App, plugin: Plugin); app: App; containerEl: HTMLElement; display(): void; hide(): void }
  export class Modal { constructor(app: App); app: App; contentEl: HTMLElement; titleEl: HTMLElement; open(): void; close(): void; onOpen(): void; onClose(): void }
  export class Notice { constructor(message: string, duration?: number) }
  export class TextComponent { inputEl: HTMLInputElement; setValue(v: string): this; setPlaceholder(v: string): this; onChange(f: (v: string) => void): this }
  export class ButtonComponent { buttonEl: HTMLButtonElement; setButtonText(v: string): this; setCta(): this; setWarning(): this; setDisabled(v: boolean): this; onClick(f: () => void): this }
  export class ToggleComponent { setValue(v: boolean): this; onChange(f: (v: boolean) => void): this }
  export class Setting {
    constructor(container: HTMLElement);
    settingEl: HTMLElement; descEl: HTMLElement;
    setName(v: string): this; setDesc(v: string): this; setHeading(): this;
    addText(f: (c: TextComponent) => void): this;
    addButton(f: (c: ButtonComponent) => void): this;
    addToggle(f: (c: ToggleComponent) => void): this;
  }
  export function requestUrl(r: { url: string; method?: string; contentType?: string; headers?: Record<string, string>; body?: string | ArrayBuffer; throw?: boolean }): Promise<{ status: number; arrayBuffer: ArrayBuffer }>;
  export const Platform: { isMobile: boolean };
  export function setIcon(el: HTMLElement, icon: string): void;
}
