/** 测试用 obsidian 运行时替身：只有网关请求与少量类型入口会被间接引用。 */
export class Notice {
  constructor(_message?: string, _timeout?: number) {}
  hide(): void {}
}

export class Modal {
  app: unknown
  containerEl: HTMLElement
  modalEl: HTMLElement
  titleEl: HTMLElement
  contentEl: HTMLElement
  constructor(app: unknown) {
    this.app = app
    this.containerEl = {} as HTMLElement
    this.modalEl = {} as HTMLElement
    this.titleEl = {} as HTMLElement
    this.contentEl = {} as HTMLElement
  }
  open(): void {}
  close(): void {}
  onOpen(): void {}
  onClose(): void {}
}

export class ItemView {
  app: unknown
  leaf: unknown
  containerEl: HTMLElement
  contentEl: HTMLElement
  constructor(leaf: unknown) {
    this.leaf = leaf
    this.app = (leaf as { app?: unknown } | null)?.app
    this.containerEl = {} as HTMLElement
    this.contentEl = {} as HTMLElement
  }
  getViewType(): string {
    return ''
  }
  getDisplayText(): string {
    return ''
  }
  getIcon(): string {
    return ''
  }
  getState(): Record<string, unknown> {
    return {}
  }
  async setState(_state: unknown, _result?: unknown): Promise<void> {}
}

export class Plugin {
  app: unknown
  manifest: unknown
  constructor(app: unknown, manifest: unknown) {
    this.app = app
    this.manifest = manifest
  }
  registerView(_type: string, _factory: unknown): void {}
  async loadData(): Promise<unknown> {
    return {}
  }
  async saveData(_data: unknown): Promise<void> {}
  addStatusBarItem(): HTMLElement {
    return {} as HTMLElement
  }
  addRibbonIcon(): HTMLElement {
    return {} as HTMLElement
  }
  addCommand(_cmd: unknown): void {}
  registerEvent(_ref: unknown): void {}
  registerInterval(_id: number): number {
    return 0
  }
}

export class PluginSettingTab {
  app: unknown
  plugin: unknown
  containerEl: HTMLElement
  constructor(app: unknown, plugin: unknown) {
    this.app = app
    this.plugin = plugin
    this.containerEl = {} as HTMLElement
  }
  display(): void {}
  hide(): void {}
}

export class Setting {
  constructor(_containerEl: HTMLElement) {}
  setName(_name: string): this {
    return this
  }
  setDesc(_desc: string): this {
    return this
  }
  setHeading(): this {
    return this
  }
  addText(_cb: unknown): this {
    return this
  }
  addToggle(_cb: unknown): this {
    return this
  }
  addButton(_cb: unknown): this {
    return this
  }
  addDropdown(_cb: unknown): this {
    return this
  }
  addExtraButton(_cb: unknown): this {
    return this
  }
}

export class MarkdownRenderer {
  static async render(_app: unknown, _md: string, _el: HTMLElement): Promise<void> {}
}

export function requestUrl(_req: unknown): Promise<unknown> {
  throw new Error('requestUrl 未在测试里替身')
}

export function setIcon(_el: HTMLElement, _name: string): void {}

export function moment(): { locale(): string } {
  return { locale: () => 'zh' }
}

export const Platform = {
  isMobile: false,
  isDesktop: true,
  isWin: process.platform === 'win32',
  isMacOS: process.platform === 'darwin',
  isLinux: process.platform === 'linux',
  isIosApp: false,
  isAndroidApp: false,
}

export class TFile {}
export class TFolder {}
