/**
 * 把 StorageSpace + 某台远端设备的 manifest 头适配成现有 PeerTransport：
 * 读：按 manifest 的 hash → blobIds 映射 → 取 blob 并校验；写：只上传 blob（真正的"提交"是本轮末尾 publishOwn 新 manifest）。
 * lock 恒真、unlock/deleteFile/putData/commit 为空操作：dumb storage 没有服务端状态/锁，合并与冲突仍由引擎的
 * 三方计划完成；一台设备只写自己的命名空间，因此并发不需要互斥。
 */
import { sha256 } from '../core/hash'
import { utf8Decode } from '../core/bytes'
import type { Manifest } from '../core/types'
import type { CommitPayload, PeerTransport } from './client'
import type { StorageDeviceHead, StorageSpace } from './storage-space'
import { StorageSpaceError } from './storage-space'
import { mapLimit, packIntoBatches } from './storage-concurrency'

export interface StorageTransportOptions {
  /** 受控并发（下载记录/分片）；缺省 4，上限 16 */
  concurrency?: number
  /** 记录打包批大小；缺省 16 */
  batchSize?: number
}

export class StorageDeviceTransport implements PeerTransport {
  private readonly concurrency: number
  private readonly batchSize: number

  constructor(
    private readonly space: StorageSpace,
    private readonly target: StorageDeviceHead,
    opts: StorageTransportOptions = {},
  ) {
    this.concurrency = Math.max(1, Math.min(16, Math.floor(opts.concurrency ?? 4)))
    this.batchSize = Math.max(1, Math.floor(opts.batchSize ?? 16))
  }

  /** 该轮开始时的远端 manifest（putFile 不改变它；本轮自己的变更由末尾 publishOwn 带走） */
  async state(): Promise<Manifest> {
    return this.target.manifest
  }

  async ping(): Promise<void> {
    /* dumb storage 无 ping；state() 已经读过对象 */
  }

  async lock(): Promise<boolean> {
    return true
  }

  async unlock(): Promise<void> {
    /* 无锁可释放 */
  }

  async getFile(
    path: string,
    offset: number,
    length: number,
  ): Promise<{ data: Uint8Array; total: number; hash: string }> {
    const all = await this.download(path)
    const start = Math.max(0, Math.floor(offset) || 0)
    const end = Math.max(start, Math.min(all.length, start + Math.max(0, Math.floor(length) || all.length)))
    return { data: all.subarray(start, end), total: all.length, hash: sha256(all) }
  }

  async download(path: string, expectedHash?: string): Promise<Uint8Array> {
    const meta = this.target.manifest.files[path]
    if (!meta || meta.deleted || !meta.hash) {
      throw new StorageSpaceError('remote-file-missing', 'remote manifest has no live file for this path')
    }
    if (expectedHash !== undefined && meta.hash !== expectedHash) {
      throw new StorageSpaceError('hash-mismatch', 'expected hash differs from the remote manifest entry')
    }
    return this.space.getBlobByHash(meta.hash, this.target.manifest.blobIds)
  }

  async putFile(_path: string, bytes: Uint8Array): Promise<void> {
    // 只上传 blob；自己的 manifest 在本轮末尾由 publishOwn 统一发布（唯一提交点）
    await this.space.putBlob(bytes)
  }

  async deleteFile(_path: string): Promise<void> {
    // 墓碑已经在本地 state 里，发布 manifest 时自然带给对端；共享 blob 永不因删除而删
  }

  /**
   * 记录下载：按批打包，批内受控并发取 blob；缺失记录跳过，损坏记录按 record-invalid 抛出（失败隔离在单条）。
   * 不在这里落盘：本地 state 由引擎合并后批量持久化（避免逐条 saveLocal 多次 IO）。
   */
  async getData(collection: string, ids: string[]): Promise<Record<string, unknown>> {
    const bucket = this.target.manifest.data[collection] ?? {}
    const out: Record<string, unknown> = {}
    const batches = packIntoBatches(ids, this.batchSize)
    for (const batch of batches) {
      const settled = await mapLimit(batch, this.concurrency, async (id) => {
        const hash = bucket[id]
        if (!hash) return { id, record: undefined as unknown }
        const bytes = await this.space.getBlobByHash(hash, this.target.manifest.blobIds)
        let parsed: unknown
        try {
          parsed = JSON.parse(utf8Decode(bytes))
        } catch {
          throw new StorageSpaceError('record-invalid', 'remote record blob is not valid JSON')
        }
        if (!parsed || typeof parsed !== 'object') {
          throw new StorageSpaceError('record-invalid', 'remote record blob is not an object')
        }
        return { id, record: parsed }
      })
      for (const item of settled) {
        if (item.ok && item.value && item.value.record !== undefined) out[item.value.id] = item.value.record
      }
      // 记录缺失静默跳过；其余失败（取 blob 失败 / 损坏 JSON / 非对象）按 fail-closed 抛出，
      // 由引擎层重试；隔离仅作用于并发调度，不让单条坏记录被静默吞掉。
      const failed = settled.find((item) => !item.ok)
      if (failed) throw failed.error instanceof Error ? failed.error : new Error(String(failed.error))
    }
    return out
  }

  async putData(_collection: string, _entries: Array<{ id: string; record: unknown }>): Promise<void> {
    // 记录写入已进本地 state.data；publishOwn 时由 blobBytes 重建并上传
  }

  async commit(_payload: CommitPayload): Promise<void> {
    // dumb storage 没有服务端基线；基线在引擎 state.peers['st:…'] 里
  }

  close(): void {
    /* 无需释放 */
  }
}
