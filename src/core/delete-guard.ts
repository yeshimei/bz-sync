/** 批量删除保护：远端一次要删掉太多本地文件时先停手，避免同步端把库清空。纯函数。 */
export interface DeleteGuardInput {
  deletes: number
  localFiles: number
  /** 触发阈值，百分比；0 表示关闭 */
  percent?: number
  /** 少于这个数量不拦，避免删一两篇也弹提示 */
  min?: number
}

export interface DeleteGuardResult {
  blocked: boolean
  ratio: number
  deletes: number
}

export function checkDeleteGuard(input: DeleteGuardInput): DeleteGuardResult {
  const deletes = Math.max(0, Math.floor(input.deletes))
  const localFiles = Math.max(0, Math.floor(input.localFiles))
  const percent = input.percent ?? 30
  const min = input.min ?? 5
  if (percent <= 0 || localFiles === 0) return { blocked: false, ratio: 0, deletes }
  const ratio = (deletes / localFiles) * 100
  return { blocked: deletes >= min && ratio >= percent, ratio, deletes }
}
