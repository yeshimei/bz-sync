/* ============================================================
 * 壳内导航与记录子页映射（纯函数，src/ui/nav-model.ts）
 *
 * 新壳只有 4 个主导航：同步（overview）/ 设备（devices）/ 冲突（conflicts）/ 记录（records），
 * 右侧齿轮打开设置视图（settings）。旧的 versions / trash / ledger 统一收进
 * 「记录」内部子 tab（versions | trash | ledger），旧 license / about 收进设置视图。
 * ============================================================ */

export type RecordsSub = 'versions' | 'trash' | 'ledger'
export type ShellPage = 'overview' | 'devices' | 'conflicts' | 'records' | 'settings'
export type NavKey = 'overview' | 'devices' | 'conflicts' | 'records'

export interface ShellRoute {
  page: ShellPage
  recordsSub?: RecordsSub
  openGroup?: string
}

export const DEFAULT_OPEN_GROUPS: readonly string[] = []

export function resolveCenterTarget(input?: string | null): ShellRoute {
  switch (input ?? '') {
    case '':
    case 'overview':
    case 'sync':
      return { page: 'overview' }
    case 'devices':
      return { page: 'devices' }
    case 'conflicts':
      return { page: 'conflicts' }
    case 'versions':
      return { page: 'records', recordsSub: 'versions' }
    case 'trash':
      return { page: 'records', recordsSub: 'trash' }
    case 'ledger':
      return { page: 'records', recordsSub: 'ledger' }
    case 'records':
      return { page: 'records' }
    case 'settings':
      return { page: 'settings' }
    case 'license':
      return { page: 'settings', openGroup: 'licGrp' }
    case 'about':
      return { page: 'settings' }
    default:
      return { page: 'overview' }
  }
}

export function navKeyForRoute(route: ShellRoute): NavKey | null {
  switch (route.page) {
    case 'overview':
      return 'overview'
    case 'devices':
      return 'devices'
    case 'conflicts':
      return 'conflicts'
    case 'records':
      return 'records'
    case 'settings':
      return null
  }
}

export function recordsSubOrDefault(value: string | undefined): RecordsSub {
  return value === 'trash' || value === 'ledger' ? value : 'versions'
}

export function toggleGroupOpen(openList: readonly string[], id: string): string[] {
  if (openList.includes(id)) return openList.filter((item) => item !== id)
  return [...openList, id]
}
