/**
 * 上岛（BSP provider）宿主接口：main.ts 把 syncApi / 设置 / 文案适配成这个形状。
 * surface 只通过这里取快照、回动作、读写上岛设置，不直接碰插件实例。
 */

import type { SyncSnap } from '../api/snapshot'

/** 动作效果：协议 v1 只收这四种，其余丢弃 */
export type SurfaceEffectKind = 'command' | 'collapse' | 'expand' | 'refresh'

export interface SurfaceEffect {
  kind: SurfaceEffectKind
  command?: string
  target?: string
}

export interface SurfaceActResult {
  ok: boolean
  message?: string
  effects?: SurfaceEffect[]
}

export type SurfaceSettingsValue = boolean | string

export interface SyncSurfaceHost {
  /** 插件版本号 */
  version: string
  /** 仓库首页地址（hello.homepage） */
  homepage: string
  /** 读当前快照；无数据 / 未就绪返回 null，门面不抛错 */
  snapshot(): Promise<SyncSnap | null>
  /** 岛上动作回传：action 与 payload 由宿主适配到 syncApi */
  act(action: string, payload: unknown): SurfaceActResult | Promise<SurfaceActResult>
  /** 直接执行本插件命令（command 效果兜底） */
  runCommand(id: string): boolean
  /** 读上岛设置当前值（全量快照，key 为 `group.item`） */
  readSettings(): Record<string, SurfaceSettingsValue>
  /** 写回一条上岛设置；失败返回 ok:false，宿主回滚并展示 message */
  writeSetting(key: string, value: SurfaceSettingsValue): Promise<{ ok: boolean; message?: string }>
  /** 按当前界面语言取文案；缺省回退 key */
  t(key: string, vars?: Record<string, string | number>): string
}
