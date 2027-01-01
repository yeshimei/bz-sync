/* ============================================================
 * 冲突页·桌面宽主从布局（src/ui/pages/conflicts-wide.ts）
 * - 左栏：冲突文件/记录列表（选中态与路由 selectedPath 同步）+ 合并与保护规则；
 * - 右栏：并排对照 / 合并预览 / 上下对照 三视图内联渲染 + 冲突块逐块取舍或字段取舍 +
 *   内联「保留本地 / 保留远端 / 应用合并」真实引擎调用 + 宽弹窗入口。
 * ============================================================ */

import { utf8Decode, utf8Encode } from '../../core/bytes'
import { mergeTexts, resolveMerge } from '../../core/merge3'
import { fieldDiff, fieldMatches } from '../../core/record'
import { isTextPath } from '../../core/text'
import { MAX_MERGE_BYTES, type ConflictRecord, type JsonRecord } from '../../core/types'
import { ConflictDriftError } from '../../core/engine'
import { ConfirmDangerModal, h } from '../kit'
import type { PageCtx, PageHandle } from '../contract'
import { formatBytes, formatDateTime } from '../common'
import { vBtn, vEmptyCompact, vPill, vSetRow, vSwitch } from '../v2-widgets'
import { dcard, dcodeBox, ddiffPair, dpageHead, drow, dseg } from '../desktop-kit'
import { ConflictResolveModal } from '../modals/conflict-resolve'
import { conflictBatchBar } from '../conflict-batch'
const conflictReasonText = (c: ConflictRecord, tf: PageCtx['t']): string => tf(`ui2.reason.${c.reason}`)
/** 只把待处理（open）冲突当待办展示；已解决的记录保留在 index 里，不再出现在列表/数量里 */
const openConflictsOnly = (list: ConflictRecord[]): ConflictRecord[] => list.filter((c) => (c.status ?? 'open') === 'open')

type ViewMode = 'side' | 'merge' | 'stack'
interface LoadedTexts { base: string | null; local: string | null; remote: string | null }

export function mountWideConflictsPage(
  ctx: PageCtx,
  root: HTMLElement,
  options?: { selectedPath?: string | null },
): PageHandle {
  const { host, t } = ctx
  let alive = true
  const onResolveError = (error: unknown): void => {
    // 漂移拒绝：提示重载，不覆盖新改动；其它错误静默（与原行为一致）
    if (error instanceof ConflictDriftError) host.notify(t('conflicts.drift'), 4000)
  }
  let list: ConflictRecord[] = openConflictsOnly(host.engine.listConflicts())
  let selectedId = ''
  if (options?.selectedPath) {
    const hit = list.find((c) => c.path === options.selectedPath || c.id === options.selectedPath)
    if (hit) selectedId = hit.id
  }
  if (!selectedId) selectedId = list[0]?.id || ''

  let mode: ViewMode = 'side'
  let texts: LoadedTexts | null = null
  let loadingText = false
  let textSeq = 0
  let loadedCid = ''
  let blockChoices: Array<'local' | 'remote'> = []
  let fieldChoices: Record<string, 'local' | 'remote'> = {}
  let merging = false
  let rescanning = false

  const selectedConflict = (): ConflictRecord | undefined => list.find((c) => c.id === selectedId) ?? list[0]

  const readSide = async (id: string, side: 'base' | 'local' | 'remote'): Promise<string | null> => {
    try {
      const bytes = await host.engine.conflicts.content(id, side)
      if (!bytes || bytes.length > MAX_MERGE_BYTES) return null
      return utf8Decode(bytes)
    } catch {
      return null
    }
  }

  const loadTexts = async (c: ConflictRecord): Promise<void> => {
    const seq = ++textSeq
    loadingText = true
    texts = null
    loadedCid = c.id
    render()
    const [base, local, remote] = await Promise.all([readSide(c.id, 'base'), readSide(c.id, 'local'), readSide(c.id, 'remote')])
    if (!alive || seq !== textSeq) return
    texts = { base, local, remote }
    loadingText = false
    if (local !== null && remote !== null && base !== null && isTextPath(c.path)) {
      const merged = mergeTexts(base, local, remote)
      blockChoices = merged.conflicts.map(() => 'local')
    } else {
      blockChoices = []
    }
    fieldChoices = {}
    if (c.kind === 'record') {
      const parse = (s: string | null): JsonRecord | undefined => {
        if (!s) return undefined
        try { return JSON.parse(s) as JsonRecord } catch { return undefined }
      }
      const pl = parse(local); const pr = parse(remote); if (pl && pr) {
        const needed = c.fields ?? []
        for (const d of fieldDiff(parse(base), pl, pr)) {
          // 有明确冲突字段清单（JSON 文档类记录会先自动合并其它字段）时只为真正要决定的字段给默认值
          if (needed.length > 0 && !fieldMatches(needed, d.field)) continue
          fieldChoices[d.field] = 'local'
        }
      }
    }
    render()
  }

  const refreshList = (preferPath?: string): void => {
    list = openConflictsOnly(host.engine.listConflicts())
    const want = preferPath || selectedId
    const found = list.find((c) => c.id === want || c.path === want)
    selectedId = found ? found.id : list[0]?.id || ''
    const cur = selectedConflict()
    if (cur) void loadTexts(cur)
    else render()
  }

  const selectConflict = (id: string): void => {
    if (selectedId === id && texts) return
    selectedId = id
    const c = selectedConflict()
    if (c) void loadTexts(c)
    else render()
  }

  const refreshAfterChange = (preferPath?: string): void => {
    if (ctx.refreshShell) ctx.refreshShell()
    else refreshList(preferPath)
  }

  const afterResolved = (): void => {
    if (ctx.refreshShell) {
      ctx.refreshShell()
      return
    }
    list = openConflictsOnly(host.engine.listConflicts())
    if (list.some((x) => x.id === selectedId)) {
      // 当前冲突仍待处理（如测试桩或并发新建）：留在原地重载文本
      texts = null
      void loadTexts(list.find((x) => x.id === selectedId)!)
      return
    }
    const next = list.find((x) => x.id !== selectedId) ?? list[0]
    selectedId = next?.id ?? ''
    texts = null
    if (next) void loadTexts(next)
    else render()
  }

  const openWideModal = (c: ConflictRecord): void => {
    ctx.openModal(new ConflictResolveModal(ctx, c, { onDone: () => refreshAfterChange() }))
  }

  const render = (): void => {
    if (!alive) return
    const s = host.settings
    const head = dpageHead(t('ui2.dconfTitle'), t('ui2.dconfSub', { n: list.length }), [
      vBtn(rescanning ? t('ui2.syncing') : t('ui2.rescan'), {
        kind: 'default', icon: 'refresh-cw', disabled: rescanning,
        onClick: () => {
          if (rescanning) return
          rescanning = true
          render()
          void host.rescan().catch(() => undefined).finally(() => {
            rescanning = false
            if (alive) refreshAfterChange()
          })
        },
      }),
    ])

    const leftItems = list.length
      ? list.map((c) =>
          drow({
            icon: c.kind === 'record' ? 'database' : 'file-text',
            title: c.path || c.label,
            meta: `${conflictReasonText(c, t)} · ${c.peerName || '—'}`,
            badge: c.kind === 'record' ? t('ui2.kind.record') : t('ui2.kind.file'),
            tone: 'warn',
            selected: c.id === selectedConflict()?.id,
            extraAttr: { 'data-cid': c.id },
            onClick: () => selectConflict(c.id),
          }),
        )
      : [vEmptyCompact('check', t('ui2.noConflictsTitle'), t('ui2.noConflictsSub'))]
    const listCard = dcard(t('ui2.dconfListTitle', { n: list.length }), leftItems, { icon: 'git-merge', cls: 'bz-sync-dlistcard', pad: false })

    const rulesBody = h('div', {
      cls: 'bz-sync-drules-body',
      children: [
        vSetRow({
          title: t('ui2.fieldMerge'), meta: t('ui2.fieldMergeSub'),
          control: vSwitch(s.syncBillData, t('ui2.fieldMerge'), (next) => {
            host.settings.syncBillData = next
            void host.saveSettings()
          }),
        }),
        vSetRow({
          title: t('ui2.deleteGuardRow'), meta: t('ui2.deleteGuardSub', { pct: s.deleteGuardPercent, min: s.deleteGuardMin }),
          control: vBtn(t('ui2.adjust'), {
            kind: 'default', sm: true,
            onClick: () => (ctx.openSettingsGroup ? ctx.openSettingsGroup('conflictGrp') : ctx.go('settings')),
          }),
        }),
        h('div', { cls: 'bz-sync-dnote-plain', text: t('ui2.dprotectNote') }),
      ],
    })
    const rulesCard = dcard(t('ui2.mergeRules'), [rulesBody], { icon: 'shield', cls: 'bz-sync-drules', pad: false })
    const batchBar = conflictBatchBar(ctx, list, () => refreshAfterChange())
    const left = h('div', { cls: 'bz-sync-dmd-left', children: [...(batchBar ? [batchBar] : []), listCard, rulesCard] })

    const c = selectedConflict()
    const right = h('div', { cls: 'bz-sync-dmd-right', attr: { 'data-mode': mode }, children: [] })
    if (!c) {
      right.append(dcard(t('ui2.noConflictsTitle'), [vEmptyCompact('check', t('ui2.noConflictsTitle'), t('ui2.dnoConflictBody'))], { icon: 'check' }))
    } else {
      const seg = dseg(
        [
          { id: 'side', label: t('ui2.dviewSide'), active: mode === 'side' },
          { id: 'merge', label: t('ui2.dviewMerge'), active: mode === 'merge' },
          { id: 'stack', label: t('ui2.dviewStack'), active: mode === 'stack' },
        ],
        (id) => {
          mode = id as ViewMode
          render()
        },
      )
      const viewBody = h('div', { cls: 'bz-sync-dconf-viewbody' })

      let canMerge = false
      let currentMergedText = ''

      if (loadingText || (loadedCid !== c.id && !texts)) {
        viewBody.append(h('div', { cls: 'bz-sync-dloading', text: t('ui2.loadingSub') }))
      } else if (c.kind === 'record') {
        const parse = (txt: string | null): JsonRecord | undefined => {
          if (!txt) return undefined
          try { return JSON.parse(txt) as JsonRecord } catch { return undefined }
        }
        const b = parse(texts?.base ?? null)
        const l = parse(texts?.local ?? null)
        const r = parse(texts?.remote ?? null)
        if (!l && !r) {
          viewBody.append(h('div', { cls: 'bz-sync-dnote-plain', text: t('resolver.deleted') }))
        } else if (l && r) {
          canMerge = true
          const neededFields = c.fields ?? []
          const diffs = fieldDiff(b, l, r).filter((d) => neededFields.length === 0 || fieldMatches(neededFields, d.field))
          const fieldWrap = h('div', { cls: 'bz-sync-dfields' })
          for (const diff of diffs) {
            const mkChoice = (side: 'local' | 'remote', label: string, val: unknown): HTMLElement => {
              const radio = h('input', {
                attr: { type: 'radio', name: `bz-sync-dwfield-${diff.field}`, value: side },
                events: {
                  change: (ev) => {
                    const inp = ev.target as HTMLInputElement
                    if (inp.checked) fieldChoices[diff.field] = side
                  },
                },
              })
              radio.checked = (fieldChoices[diff.field] ?? 'local') === side
              return h('label', {
                cls: 'bz-sync-dfield-opt',
                children: [radio, h('span', { cls: 'bz-sync-dfield-lbl', text: label }), h('code', { cls: 'bz-sync-dfield-val', text: val === undefined ? t('resolver.deleted') : typeof val === 'string' ? val : JSON.stringify(val) })],
              })
            }
            fieldWrap.append(
              h('div', {
                cls: 'bz-sync-dfield-card',
                children: [
                  h('div', { cls: 'bz-sync-dfield-name', text: diff.field }),
                  h('div', { cls: 'bz-sync-dfield-opts', children: [mkChoice('local', t('ui2.dlocalLabel'), diff.local), mkChoice('remote', t('ui2.dremoteLabel'), diff.remote)] }),
                ],
              }),
            )
          }
          viewBody.append(h('div', { cls: 'bz-sync-dnote-plain bz-sync-vmargin-bottom10', text: t('ui2.dfieldConflictHint') }), fieldWrap)
          if (mode !== 'merge') {
            viewBody.append(h('div', { cls: 'bz-sync-vmargin-top12' }, [ddiffPair(t('ui2.dlocalLabel'), texts?.local ?? '', t('ui2.dremoteLabel'), texts?.remote ?? '')]))
          }
        } else {
          canMerge = false
          const surviving = l ?? r ?? {}
          viewBody.append(h('div', { cls: 'bz-sync-codebox' }, [h('div', { cls: 'bz-sync-dpre-line', text: JSON.stringify(surviving, null, 2) })]))
        }
      } else {
        const localTxt = texts?.local ?? null
        const remoteTxt = texts?.remote ?? null
        const baseTxt = texts?.base ?? null
        const isBin = !isTextPath(c.path)
        const merged = !isBin && baseTxt !== null && localTxt !== null && remoteTxt !== null ? mergeTexts(baseTxt, localTxt, remoteTxt) : null
        const lShow = localTxt ?? ''
        const rShow = remoteTxt ?? ''
        if (merged) {
          currentMergedText = resolveMerge(merged, blockChoices, merged.doc.eol, merged.doc.trailingNewline)
          canMerge = true
        } else if (!isBin && (localTxt !== null || remoteTxt !== null)) {
          currentMergedText = localTxt ?? remoteTxt ?? ''
          canMerge = currentMergedText.length > 0
        }

        if (mode === 'side') {
          viewBody.append(
            ddiffPair(t('ui2.dlocalLabel'), lShow, t('ui2.dremoteLabel'), rShow, {
              ...(localTxt === null ? { left: `${t('resolver.deleted')} · ${t('ui2.dsideDeletedHint')}` } : {}),
              ...(remoteTxt === null ? { right: `${t('resolver.deleted')} · ${t('ui2.dsideDeletedHintR')}` } : {}),
            }),
          )
        } else if (mode === 'stack') {
          viewBody.append(
            h('div', {
              cls: 'bz-sync-dstack-cmp',
              children: [
                localTxt !== null ? dcodeBox(t('ui2.dlocalLabel'), localTxt) : h('div', { cls: 'bz-sync-dnote-plain', text: `${t('ui2.dlocalLabel')}: ${t('resolver.deleted')}` }),
                remoteTxt !== null
                  ? dcodeBox(t('ui2.dremoteLabel'), remoteTxt)
                  : h('div', { cls: 'bz-sync-dstack-empty', children: [h('div', { cls: 'bz-sync-difcol-h', text: t('ui2.dremoteLabel') }), h('div', { cls: 'bz-sync-difempty-title', text: `${t('resolver.deleted')} · ${t('ui2.dsideDeletedHintR')}` })] }),
              ],
            }),
          )
        } else {
          const previewHost = h('div', { cls: 'bz-sync-dmerge-preview' })
          const renderPreviewLines = (txt: string): HTMLElement[] =>
            txt.replace(/\r\n?/g, '\n').split('\n').map((line, idx) =>
              h('div', { cls: 'bz-sync-code-line' }, [
                h('span', { cls: 'bz-sync-codelineno', text: String(idx + 1) }),
                h('span', { cls: 'bz-sync-codelinetext', text: line }),
              ]),
            )
          const fillPreview = (txt: string): void => {
            previewHost.replaceChildren(...renderPreviewLines(txt))
          }
          fillPreview(currentMergedText)
          const children: HTMLElement[] = []
          if (merged && merged.conflicts.length > 0) {
            children.push(
              h('div', {
                cls: 'bz-sync-dblocks',
                children: merged.conflicts.map((blk, bi) => {
                  const mkBlkRadio = (side: 'local' | 'remote', label: string, lines: string[]): HTMLElement => {
                    const radio = h('input', {
                      attr: { type: 'radio', name: `bz-sync-dwblk-${c.id}-${bi}`, value: side },
                      events: {
                        change: (ev) => {
                          const inp = ev.target as HTMLInputElement
                          if (inp.checked && merged) {
                            blockChoices[bi] = side
                            currentMergedText = resolveMerge(merged, blockChoices, merged.doc.eol, merged.doc.trailingNewline)
                            fillPreview(currentMergedText)
                          }
                        },
                      },
                    })
                    radio.checked = (blockChoices[bi] ?? 'local') === side
                    return h('label', { cls: 'bz-sync-dblock-opt', children: [radio, h('span', { text: label }), h('span', { cls: 'bz-sync-dblock-code', text: lines.join('\n') || ' ' })] })
                  }
                  return h('div', {
                    cls: 'bz-sync-dblock-card',
                    children: [
                      h('div', { cls: 'bz-sync-dblock-title', text: t('resolver.block', { n: bi + 1 }) }),
                      mkBlkRadio('local', t('resolver.useLocal'), blk.local),
                      mkBlkRadio('remote', t('resolver.useRemote'), blk.remote),
                    ],
                  })
                }),
              }),
            )
          } else if (!merged) {
            children.push(h('div', { cls: 'bz-sync-dnote-plain', text: isBin ? t('ui2.dbinaryConflictNote') : t('resolver.deleted') }))
          }
          children.push(h('div', { cls: 'bz-sync-codebox bz-sync-vmargin-top10', children: [] }))
          // 用 previewHost 直接承载行（自带 codebox 样式类）
          previewHost.classList.add('bz-sync-codebox', 'bz-sync-vmargin-top10')
          children.pop()
          children.push(previewHost)
          viewBody.append(...children)
        }
      }

      const keepSide = (side: 'local' | 'remote'): void => {
        if (merging) return
        new ConfirmDangerModal(ctx.app, {
          heading: t('confirm.dangerTitle'),
          description: side === 'local' ? t('resolver.confirmKeepLocal') : t('resolver.confirmKeepRemote'),
          confirmLabel: side === 'local' ? t('ui2.dkeepLocal') : t('ui2.dkeepRemote'),
          cancelLabel: t('action.cancel'),
          onConfirm: () => {
            merging = true
            const p =
              c.kind === 'record'
                ? host.engine.resolveRecordConflict(c.id, {}, side)
                : host.engine.resolveFileConflict(c.id, side)
            void Promise.resolve(p)
              .catch(onResolveError)
              .finally(() => {
                merging = false
                afterResolved()
              })
          },
        }).open()
      }

      const acts = h('div', {
        cls: 'bz-sync-dinline-acts',
        children: [
          h('div', {
            cls: 'bz-sync-dinline-meta',
            children: [
              vPill(formatDateTime(c.createdAt), 'base'),
              ...(c.localSize !== undefined || c.remoteSize !== undefined
                ? [h('span', { cls: 'bz-sync-dinline-sz', text: `${t('ui2.dlocalLabel')} ${c.localSize !== undefined ? formatBytes(c.localSize) : '—'} · ${t('ui2.dremoteLabel')} ${c.remoteSize !== undefined ? formatBytes(c.remoteSize) : t('resolver.deleted')}` })]
                : []),
            ],
          }),
          h('div', {
            cls: 'bz-sync-dinline-btns',
            children: [
              vBtn(t('ui2.dkeepLocal'), { kind: 'default', disabled: merging, onClick: () => keepSide('local') }),
              vBtn(t('ui2.dkeepRemote'), { kind: 'default', disabled: merging, onClick: () => keepSide('remote') }),
              vBtn(t('ui2.dapplyMerge'), {
                kind: 'pri', disabled: merging || !canMerge || loadingText,
                onClick: () => {
                  if (merging) return
                  merging = true
                  const p =
                    c.kind === 'record'
                      ? host.engine.resolveRecordConflict(c.id, { ...fieldChoices })
                      : host.engine.resolveFileConflict(c.id, 'merge', utf8Encode(currentMergedText))
                  void Promise.resolve(p)
                    .catch(onResolveError)
                    .finally(() => {
                      merging = false
                      afterResolved()
                    })
                },
              }),
              vBtn(t('ui2.dopenWideModal'), { kind: 'default', onClick: () => openWideModal(c) }),
            ],
          }),
        ],
      })

      const mainCard = dcard(
        c.path || c.label,
        [
          h('div', { cls: 'bz-sync-dconf-metabar', text: `${conflictReasonText(c, t)} · ${c.peerName || ''} · ${formatDateTime(c.createdAt)}` }),
          viewBody,
          acts,
        ],
        { cls: 'bz-sync-dconf-main', icon: 'file-text', right: seg, pad: false },
      )
      right.append(mainCard)
    }

    root.replaceChildren(h('div', { cls: 'bz-sync-confwide', children: [head, h('div', { cls: 'bz-sync-dmd bz-sync-dconf-md', children: [left, right] })] }))
  }

  render()
  const initial = selectedConflict()
  if (initial) void loadTexts(initial)

  return {
    destroy(): void {
      alive = false
      textSeq++
    },
    refresh: () => refreshList(),
  }
}
