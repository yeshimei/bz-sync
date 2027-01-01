/**
 * 记录/分片传输的并发与批处理（条目 11）：受控并发上传/下载 + 记录打包 + 批量落盘。
 * - `mapLimit`：有界并发，单条失败隔离（不中断其它条目），结果按原序返回；失败项在 results 里以 { ok:false, error } 承载。
 * - `packIntoBatches`：把记录按批大小打包，供一次 pack 传输/批量 saveLocal，避免逐条串行与多次 IO。
 * 纯函数/调度，不含协议细节。
 */

export interface SettledItem<T> {
  ok: boolean
  value?: T
  error?: unknown
}

/** 有界并发映射：concurrency 上限 16；worker 抛错不影响其它条目，结果按输入顺序归位。 */
export async function mapLimit<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<SettledItem<R>[]> {
  const limit = Math.max(1, Math.min(16, Math.floor(concurrency || 1)))
  const entries = items.map((item, index) => ({ item, index }))
  const results: SettledItem<R>[] = new Array(items.length)
  let cursor = 0
  const workers = Array.from({ length: limit }, async () => {
    for (;;) {
      const current = entries[cursor]
      if (!current) return
      cursor += 1
      try {
        const value = await worker(current.item, current.index)
        results[current.index] = { ok: true, value }
      } catch (error) {
        results[current.index] = { ok: false, error }
      }
    }
  })
  await Promise.all(workers)
  return results
}

/** 按批大小打包；batchSize <=0 视为不打包（整组一批）。 */
export function packIntoBatches<T>(records: T[], batchSize: number): T[][] {
  const size = Math.max(1, Math.floor(batchSize || records.length || 1))
  const batches: T[][] = []
  for (let i = 0; i < records.length; i += size) {
    batches.push(records.slice(i, i + size))
  }
  return batches
}

/** 汇总一批成功/失败计数；供报告与台账使用。 */
export function summarizeSettled<T>(items: SettledItem<T>[]): { succeeded: number; failed: number } {
  let succeeded = 0
  let failed = 0
  for (const item of items) {
    if (item.ok) succeeded += 1
    else failed += 1
  }
  return { succeeded, failed }
}
