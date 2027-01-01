/* ============================================================
 * bz sync · 页面契约（壳 ⇄ 页面批次的稳定签名）
 *
 * 本文件是后续并行页面批次的唯一签名来源：一旦落地不再改签名。
 * 页面文件放 `src/ui/pages/<id>.ts`，导出
 * `export function mount<Id>Page(ctx: PageCtx, root: HTMLElement): PageHandle`。
 * ============================================================ */

import type { App, Modal } from 'obsidian'

import type { TFn } from '../i18n'
import type { SyncHost } from './host'
import type { RecordsSub } from './nav-model'

/** 壳内页面 id（与 contract-232 §4 一致；about 由顶栏动作进入） */
export type PageId =
  | 'overview'
  | 'devices'
  | 'conflicts'
  | 'versions'
  | 'trash'
  | 'ledger'
  | 'license'
  | 'settings'
  | 'about'

/** 页面挂载上下文：宿主能力、应用实例、文案、弹窗与跳转都从这里拿。 */
export interface PageCtx {
  host: SyncHost
  app: App
  /** 新界面文案函数（见 src/i18n） */
  t: TFn
  /** 打开一个弹窗（由壳/宿主接管挂载与关闭） */
  openModal(modal: Modal): void
  /** 跳到壳内另一页 */
  go(page: PageId): void
  /** 打开「记录」指定子页（版本 / 回收站 / 台账）。 */
  goRecords?(sub: RecordsSub): void
  /** 打开设置视图并展开指定折叠组。 */
  openSettingsGroup?(groupId: string): void
  /** 桌面宽壳（容器 >=760px 且非移动 chrome）；设置与四大页据此渲染主从/多栏布局。 */
  wide?: boolean
  /** 跳到设备页并选中指定设备（宽主从模式）。 */
  openDevice?(peerId: string): void
  /** SyncApi 传入的预选文件路径（冲突或记录主从页优先选中它）。 */
  selectedPath?: string | null
  /** 重绘外壳（顶栏/侧栏徽标 + 当前页）；冲突数量变化后调用，避免徽标停留在旧数字。 */
  refreshShell?(): void
}

/** 页面生命周期句柄；refresh 可选（宿主数据变化时主动刷新）。 */
export interface PageHandle {
  destroy(): void
  refresh?(): void
}

/** 页面工厂签名：每一页都照这个写。 */
export type PageMount = (ctx: PageCtx, root: HTMLElement) => PageHandle
