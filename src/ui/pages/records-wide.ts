/* ============================================================
 * 记录页·桌面宽主从布局（src/ui/pages/records-wide.ts）
 * - 三子 tab（版本 / 回收站 / 台账）统一主从：左记录列表，右真实预览/KV/内联动作；
 * - 版本：host.previewVersion Markdown 渲染或「库内当前文件 vs 历史版本」行级差异；
 * - 回收站：真实恢复与清空二次确认（引擎无单条彻底删除 API，不做假按钮）；
 * - 台账：本地化 KV 详情；文案全部走 i18n，无内部额度常量名泄漏。
 * ============================================================ */

import { ConfirmDangerModal, h } from '../kit'
import type { LedgerEntry, VersionEntry } from '../../core/types'
import type { VersionPreview } from '../../core/version-preview'
import type { PageCtx, PageHandle } from '../contract'
import type { RecordsSub } from '../nav-model'
import type { RecordsMountOptions } from './records'
import { formatBytes, formatDateTime } from '../common'
import { vBtn, vEmptyCompact, vPill, type VBadgeTone } from '../v2-widgets'
import { dcard, dcodeBox, ddiffPair, dkv, dpageHead, drow, dseg, renderMarkdownSafe } from '../desktop-kit'
import { openVersionPreviewModal } from '../modals/version-preview'

const LKEY: Record<LedgerEntry['action'], string> = {
  'sync-start': 'ledger.syncStart',
  'sync-end': 'ledger.syncEnd',
  pull: 'ledger.pull',
  push: 'ledger.push',
  'delete-local': 'log.action.delete-local',
  'delete-remote': 'log.action.delete-remote',
  'auto-merge': 'log.action.auto-merge',
  conflict: 'ledger.conflict',
  resolve: 'ledger.resolve',
  error: 'ledger.error',
  pair: 'ledger.pair',
  'server-start': 'log.action.server-start',
}
const ledgerBadge = (entry: LedgerEntry, tf: PageCtx['t']): { text: string; tone: VBadgeTone } => {
  if (entry.result === 'conflict' || entry.action === 'conflict') return { text: tf('ui2.lbConflict'), tone: 'warn' }
  if (entry.result === 'fail' || entry.action === 'error') return { text: tf('ui2.lbFail'), tone: 'danger' }
  if (entry.action === 'auto-merge' || entry.action === 'resolve') return { text: tf('ui2.lbMerge'), tone: 'accent' }
  if (entry.action === 'push') return { text: tf('ui2.lbUpload'), tone: 'ok' }
  if (entry.action === 'pull' || entry.action === 'sync-end') return { text: tf('ui2.lbSync'), tone: 'ok' }
  return { text: tf('ui2.lbDone'), tone: 'base' }
}

export function mountWideRecordsPage(ctx: PageCtx, root: HTMLElement, options: RecordsMountOptions): PageHandle {
  const { host, t } = ctx
  let sub: RecordsSub = options.sub || 'versions'
  let selectedKey = ''
  let viewMode: 'preview' | 'diff' = 'preview'
  let alive = true
  let loading = true
  let loadSeq = 0
  let previewSeq = 0

  let versions: VersionEntry[] = []
  let trash: Array<{ name: string; path: string; size: number; at: number }> = []
  let ledger: LedgerEntry[] = []

  const previews = new Map<string, VersionPreview>()
  const vaultContents = new Map<string, string | null>()
  let previewPending = false

  const readVaultFile = async (path: string): Promise<string | null> => {
    const vault = ctx.app?.vault as unknown as { getAbstractFileByPath?: (p: string) => unknown; cachedRead?: (f: unknown) => Promise<string> } | undefined
    if (!vault?.getAbstractFileByPath || !vault.cachedRead) return null
    try {
      const file = vault.getAbstractFileByPath(path)
      if (!file) return null
      return await vault.cachedRead(file)
    } catch {
      return null
    }
  }

  const loadPreviewIfNeeded = (): void => {
    if (sub !== 'versions' || !selectedKey) return
    const v = versions.find((x) => x.hash === selectedKey)
    if (!v) return
    const hasP = previews.has(v.hash)
    const hasV = vaultContents.has(v.path)
    if (hasP && hasV) return
    const seq = ++previewSeq
    previewPending = true
    void Promise.all([host.previewVersion(v.hash).catch(() => null), readVaultFile(v.path)]).then(([pv, cur]) => {
      if (!alive || seq !== previewSeq) return
      if (pv) previews.set(v.hash, pv)
      vaultContents.set(v.path, cur)
      previewPending = false
      render()
    })
  }

  const load = async (): Promise<void> => {
    const seq = ++loadSeq
    loading = true
    render()
    try {
      if (sub === 'versions') versions = host.allVersions().slice().sort((a, b) => b.at - a.at)
      else if (sub === 'trash') {
        trash = await host.engine.listTrash()
        trash.sort((a, b) => b.at - a.at)
      } else {
        ledger = (await host.engine.ledgerTail(100)).slice().reverse()
      }
    } catch {
      // 读取失败保留空态
    }
    if (!alive || seq !== loadSeq) return
    loading = false
    // 保持选中项有效；支持 initialPath 预选路径
    if (sub === 'versions') {
      if (!versions.some((v) => v.hash === selectedKey)) {
        const byPath = options.initialPath ? versions.find((v) => v.path === options.initialPath) : undefined
        selectedKey = byPath?.hash || versions[0]?.hash || ''
      }
    } else if (sub === 'trash') {
      if (!trash.some((it) => it.name === selectedKey)) {
        const byPath = options.initialPath ? trash.find((it) => it.path === options.initialPath) : undefined
        selectedKey = byPath?.name || trash[0]?.name || ''
      }
    } else {
      const n = ledger.length
      const idx = Number(selectedKey)
      if (selectedKey === '' || !Number.isInteger(idx) || idx < 0 || idx >= n) selectedKey = n ? '0' : ''
    }
    loadPreviewIfNeeded()
    render()
  }

  const switchSub = (next: RecordsSub): void => {
    if (sub === next) return
    sub = next
    selectedKey = ''
    options.onSubChange?.(sub)
    void load()
  }

  const render = (): void => {
    if (!alive) return
    const usage = host.versionUsage()
    const subTitle = sub === 'versions' ? t('ui2.recordsVersions') : sub === 'trash' ? t('ui2.recordsTrash') : t('ui2.recordsLedger')
    const seg = dseg(
      [
        { id: 'versions', label: t('ui2.recordsVersions'), active: sub === 'versions' },
        { id: 'trash', label: t('ui2.recordsTrash'), active: sub === 'trash' },
        { id: 'ledger', label: t('ui2.recordsLedger'), active: sub === 'ledger' },
      ],
      (id) => switchSub(id as RecordsSub),
      'bz-sync-recsubseg',
    )
    const headSub = sub === 'versions'
      ? t('ui2.drecUsageChip', { n: usage.count, size: formatBytes(usage.bytes) })
      : sub === 'trash'
        ? t('ui2.dtrashReadonlyNote')
        : t('ui2.localOnlyNote')
    const head = dpageHead(subTitle, headSub, [seg])

    const leftItems: HTMLElement[] = []
    const rightChildren: HTMLElement[] = []

    if (loading) {
      leftItems.push(h('div', { cls: 'bz-sync-dloading', text: t('ui2.loadingSub') }))
      rightChildren.push(dcard(subTitle, [vEmptyCompact('clock', subTitle, t('ui2.loadingSub'))], { icon: 'clock' }))
    } else if (sub === 'versions') {
      if (!versions.length) {
        leftItems.push(vEmptyCompact('history', t('ui2.emptyVerTitle'), t('ui2.emptyVerSub')))
        rightChildren.push(dcard(t('ui2.dverPreviewTitle'), [vEmptyCompact('history', t('ui2.emptyVerTitle'), t('ui2.emptyVerSub'))], { icon: 'history' }))
      } else {
        versions.forEach((v) => {
          leftItems.push(
            drow({
              icon: 'file-clock',
              title: v.path,
              meta: `${t(`versions.source.${v.source}`)} · ${formatBytes(v.size)} · ${formatDateTime(v.at)}`,
              selected: v.hash === selectedKey,
              dataKey: v.hash,
              onClick: () => {
                selectedKey = v.hash
                loadPreviewIfNeeded()
                render()
              },
            }),
          )
        })
        const v = versions.find((x) => x.hash === selectedKey) ?? versions[0]!
        const pv = previews.get(v.hash)
        const curText = vaultContents.get(v.path) ?? null

        const restoreBtn = vBtn(t('ui2.drestoreThisVer'), {
          kind: 'pri', icon: 'rotate-ccw',
          onClick: () => {
            new ConfirmDangerModal(ctx.app, {
              heading: t('ui2.drestoreThisVer'),
              description: v.path,
              confirmLabel: t('ui2.drestoreThisVer'),
              cancelLabel: t('action.cancel'),
              onConfirm: () => {
                void host.restoreVersion(v.path, v.hash).then(() => {
                  host.toast(`${t('ui2.drestoreThisVer')}: ${v.path}`)
                  void load()
                })
              },
            }).open()
          },
        })
        const modeSeg = dseg(
          [
            { id: 'preview', label: t('ui2.dpreviewOnly'), active: viewMode === 'preview' },
            { id: 'diff', label: t('ui2.dpreviewAndDiff'), active: viewMode === 'diff' },
          ],
          (id) => {
            viewMode = id === 'diff' ? 'diff' : 'preview'
            loadPreviewIfNeeded()
            render()
          },
        )
        const modalBtn = vBtn(t('ui2.dopenWideModal'), {
          kind: 'default',
          onClick: () => openVersionPreviewModal(ctx, { version: v, onRestored: () => void load() }),
        })

        const bodyItems: HTMLElement[] = [
          h('div', {
            cls: 'bz-sync-dver-meta',
            children: [
              vPill(t(`versions.source.${v.source}`), 'accent'),
              h('span', { cls: 'bz-sync-mono bz-sync-dver-size', text: `${formatBytes(v.size)} · ${formatDateTime(v.at)}` }),
              ...(v.peerName ? [h('span', { cls: 'bz-sync-dver-peer', text: v.peerName })] : []),
            ],
          }),
        ]
        if (previewPending && !pv) {
          bodyItems.push(h('div', { cls: 'bz-sync-dloading', text: t('ui2.loadingSub') }))
        } else if (!pv || pv.kind === 'missing') {
          bodyItems.push(h('div', { cls: 'bz-sync-dnote-plain', text: t('versions.preview.missing') }))
        } else if (pv.kind === 'empty') {
          bodyItems.push(h('div', { cls: 'bz-sync-dnote-plain', text: t('versions.preview.empty') }))
        } else if (pv.kind === 'binary') {
          bodyItems.push(h('div', { cls: 'bz-sync-dnote-plain', text: t('versions.preview.binary', { size: formatBytes(pv.bytes) }) }))
        } else if (viewMode === 'diff') {
          if (curText !== null) {
            bodyItems.push(ddiffPair(t('ui2.dverDiffLeft'), curText, t('ui2.dverDiffRight'), pv.text))
          } else {
            bodyItems.push(
              h('div', { cls: 'bz-sync-dnote-plain bz-sync-vmargin-bottom10', text: t('ui2.dverDeletedNote') }),
              v.path.toLowerCase().endsWith('.md') ? renderMarkdownSafe(pv.text) : dcodeBox(v.path, pv.text),
            )
          }
        } else {
          bodyItems.push(v.path.toLowerCase().endsWith('.md') ? renderMarkdownSafe(pv.text) : dcodeBox(v.path, pv.text))
          if (pv.truncated) bodyItems.push(h('div', { cls: 'bz-sync-dnote-plain', text: t('versions.preview.truncated') }))
        }
        bodyItems.push(h('div', { cls: 'bz-sync-dver-footnote', text: t('ui2.freeVerNote') }))
        rightChildren.push(
          dcard(v.path, bodyItems, {
            cls: 'bz-sync-dver-card', icon: 'file-text', pad: false,
            right: h('div', { cls: 'bz-sync-dver-acts', children: [modeSeg, restoreBtn, modalBtn] }),
          }),
        )
      }
    } else if (sub === 'trash') {
      if (!trash.length) {
        leftItems.push(vEmptyCompact('trash-2', t('ui2.emptyTrashTitle'), t('ui2.emptyTrashSub')))
        rightChildren.push(dcard(t('ui2.dtrashDetailTitle'), [vEmptyCompact('trash-2', t('ui2.emptyTrashTitle'), t('ui2.emptyTrashSub'))], { icon: 'trash-2' }))
      } else {
        trash.forEach((it) => {
          leftItems.push(
            drow({
              icon: 'trash-2', iconMuted: true,
              title: it.path || it.name,
              meta: `${formatBytes(it.size)} · ${formatDateTime(it.at)}`,
              selected: it.name === selectedKey,
              dataKey: it.name,
              onClick: () => { selectedKey = it.name; render() },
            }),
          )
        })
        const it = trash.find((x) => x.name === selectedKey) ?? trash[0]!
        rightChildren.push(
          dcard(t('ui2.dtrashDetailTitle'), [
            dkv([
              { k: t('ui2.dpathLabel'), v: it.path || '—' },
              { k: t('ui2.dsizeLabel'), v: formatBytes(it.size) },
              { k: t('ui2.ddeletedAt'), v: formatDateTime(it.at) },
            ]),
            h('div', { cls: 'bz-sync-dnote-plain bz-sync-vmargin-top10', text: t('ui2.dtrashReadonlyNote') }),
            h('div', {
              cls: 'bz-sync-dpeeractions bz-sync-vmargin-top10',
              children: [
                vBtn(t('ui2.trashRestore'), {
                  kind: 'pri', icon: 'rotate-ccw',
                  onClick: () => {
                    void host.engine.restoreTrash(it.name).then((p) => {
                      if (p) host.toast(`${t('ui2.trashRestore')}: ${p}`)
                      selectedKey = ''
                      return load()
                    })
                  },
                }),
                vBtn(t('ui2.emptyTrashBtn'), {
                  kind: 'danger-line', icon: 'trash-2',
                  onClick: () => {
                    new ConfirmDangerModal(ctx.app, {
                      heading: t('ui2.emptyTrashBtn'), description: t('trash.clearConfirm'),
                      confirmLabel: t('ui2.emptyTrashBtn'), cancelLabel: t('action.cancel'),
                      onConfirm: () => {
                        void host.engine.clearTrash().then(() => { selectedKey = ''; return load() })
                      },
                    }).open()
                  },
                }),
              ],
            }),
          ], { cls: 'bz-sync-dtrash-detail', icon: 'trash-2' }),
        )
      }
    } else {
      if (!ledger.length) {
        leftItems.push(vEmptyCompact('receipt', t('ui2.emptyLedgerTitle'), t('ui2.emptyLedgerSub')))
        rightChildren.push(dcard(t('ui2.dledgerDetailTitle'), [vEmptyCompact('receipt', t('ui2.emptyLedgerTitle'), t('ui2.emptyLedgerSub'))], { icon: 'receipt' }))
      } else {
        ledger.forEach((entry, idx) => {
          const base = LKEY[entry.action] ? t(LKEY[entry.action]) : entry.action
          const badge = ledgerBadge(entry, t)
          leftItems.push(
            drow({
              icon: entry.result === 'fail' || entry.result === 'conflict' ? 'alert-triangle' : 'list',
              title: entry.path || `${base} · ${entry.peerName || ''}`,
              meta: `${formatDateTime(entry.at)} · ${entry.detail ? entry.detail.slice(0, 36) : entry.peerName || base}`,
              badge: badge.text, tone: badge.tone,
              selected: String(idx) === selectedKey,
              dataKey: String(idx),
              onClick: () => { selectedKey = String(idx); render() },
            }),
          )
        })
        const entry = ledger[Number(selectedKey)] ?? ledger[0]!
        const badge = ledgerBadge(entry, t)
        rightChildren.push(
          dcard(t('ui2.dledgerDetailTitle'), [
            h('div', { cls: 'bz-sync-vmargin-bottom10', children: [vPill(badge.text, badge.tone)] }),
            dkv([
              { k: t('ui2.dactionLabel'), v: LKEY[entry.action] ? t(LKEY[entry.action]) : entry.action },
              { k: t('ui2.dresultLabel'), v: badge.text },
              { k: t('ui2.doccursAt'), v: formatDateTime(entry.at) },
              { k: t('ui2.doriginLabel'), v: entry.peerName || entry.peerId || '—' },
              { k: t('ui2.dpathLabel'), v: entry.path || '—' },
              { k: t('ui2.dbytesLabel'), v: formatBytes(entry.bytes ?? 0) },
              { k: t('ui2.ddetailLabel'), v: entry.detail || '—' },
            ]),
          ], { cls: 'bz-sync-dledger-detail', icon: 'receipt' }),
        )
      }
    }

    const leftCard = dcard(
      sub === 'versions' ? t('ui2.dverListTitle', { n: versions.length }) : sub === 'trash' ? t('ui2.trashList', { n: trash.length }) : t('ui2.ledgerList', { n: ledger.length }),
      leftItems,
      { icon: 'list', cls: 'bz-sync-dlistcard', pad: false },
    )
    root.replaceChildren(
      h('div', {
        cls: 'bz-sync-recwide',
        children: [
          head,
          h('div', { cls: 'bz-sync-dmd bz-sync-drec-md', children: [h('div', { cls: 'bz-sync-dmd-left', children: [leftCard] }), h('div', { cls: 'bz-sync-dmd-right', children: rightChildren })] }),
        ],
      }),
    )
  }

  void load()
  return {
    destroy(): void {
      alive = false
      loadSeq++
      previewSeq++
    },
    refresh: () => void load(),
  }
}
