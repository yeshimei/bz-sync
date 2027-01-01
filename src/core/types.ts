/** 同步的公共类型：文件清单、设备基线、冲突、台账、设置。 */
import type { DiagnosisCode } from './diagnosis'
import type { TlsConfig } from './transport-security'

export type Platform = 'desktop' | 'mobile'

export interface FileMeta {
  hash: string
  size: number
  mtime: number
  /** 已删除的墓碑：同步时用来把删除传到对面 */
  deleted?: boolean
  /** 首次删除时间（毫秒戳）；墓碑合并/重复删除时保留最早值，不被后到墓碑刷新 */
  deletedAt?: number
}

export type JsonRecord = Record<string, unknown>

export interface Manifest {
  protocol: 1
  deviceId: string
  deviceName: string
  platform: Platform
  hasServer: boolean
  rev: number
  /** 当前全量文件清单（含墓碑） */
  files: Record<string, FileMeta>
  /** 数据集合：collection → recordId → hash */
  data: Record<string, Record<string, string>>
  /** 数据墓碑：collection → recordId → 删除时间 */
  dataDeleted: Record<string, Record<string, number>>
}

export interface PeerBase {
  name: string
  /** 与该设备上次同步成功时的文件哈希（'' = 当时不存在） */
  files: Record<string, string>
  data: Record<string, Record<string, string>>
  dataDeleted: Record<string, Record<string, number>>
  lastSyncAt?: number
}

export interface SyncState {
  version: 1
  deviceId: string
  /** 生成本状态的安装 id（只存本机 localStorage；识别整库拷贝到另一台设备，见 device-install.ts） */
  installId?: string
  /** 生成本状态的平台；旧状态没有该字段 */
  platform?: Platform
  rev: number
  files: Record<string, FileMeta>
  data: Record<string, Record<string, string>>
  dataDeleted: Record<string, Record<string, number>>
  /** 数据集合文件的整体哈希缓存：文件没变就不重新解析 */
  dataFiles: Record<string, { hash: string; mtime: number; path?: string }>
  /** 冲突解决后要强制推给对面的条目（离线也能先记下） */
  pendingPush: Array<{
    peerId: string
    kind: 'file' | 'record'
    path: string
    collection?: string
    id?: string
    /** H3：仅冲突解决（resolveFileConflict/resolveRecordConflict）产生的 pending 标记；Hub 的 commitPending 只提交这些。 */
    resolved?: boolean
  }>
  peers: Record<string, PeerBase>
}

export type TransportKind = 'http' | 'ws' | 'p2p'

export type DeletionBatchDirection = 'remote' | 'local'

export interface DeletionBatchEntry {
  path: string
  /** 审批时本地文件 hash（用于确认删除时核对是否已改；本地批次为删除前基线 hash） */
  hash: string
}

/** 待确认删除批次：持久化在插件 .store，不进笔记库/不同步，直到用户处理或对端已不再要求删除。 */
export interface DeletionBatch {
  id: string
  direction: DeletionBatchDirection
  peerId: string
  peerName: string
  createdAt: number
  files: DeletionBatchEntry[]
  count: number
  total: number
  percent: number
}

/**
 * 直连 WebDAV / S3 存储（不经过 bz-sync 服务端）。T2 只启用 webdav；s3 字段为 T3 预留。
 * 凭据只在本机 settings（data.json）；不进日志/诊断/台账。
 */
export interface StorageConfig {
  id: string
  name: string
  kind: 'webdav' | 's3'
  autoSync: boolean
  /** WebDAV 根 URL，或 S3 endpoint；不含内嵌凭据/query/hash */
  endpoint: string
  /** 用户前缀（去首尾斜杠，可空）；store key = `<prefix>/bz-sync/v1/<spaceId>/...` */
  prefix?: string
  /** WebDAV Basic 认证（应用密码） */
  username?: string
  password?: string
  /** S3（T3 用；T2 设置页不提供） */
  bucket?: string
  region?: string
  urlStyle?: 'path' | 'virtual'
  accessKeyId?: string
  secretAccessKey?: string
  sessionToken?: string
  /** 同步空间码 BZS1.<spaceId>.<spaceKey>；未加入空间时缺省。仅本机保存，绝不上传/记日志 */
  spaceCode?: string
  /** 显式允许非 localhost 的 http:// 端点（凭据会明文传输；仅可信局域网） */
  allowInsecureHttp?: boolean
  /** 该存储的单文件上限（MB，1–64）；缺省 64。仅约束推送到这个存储的文件 */
  maxFileMB?: number
  /** 该存储的容量预算（MB，选填）；达到预算（90% 保护线）后停止上传并提示，缺省不设限 */
  quotaMB?: number
  /** 首次同步前「体积预检」确认时间戳；未确认前自动同步不向该存储上传 */
  preflightAt?: number
  lastSyncAt?: number
  /** 最近一次同步失败分类码（安全摘要，不含凭据/内容） */
  lastError?: string
}

/** 直连存储的某台设备摘要（来自远端 manifest 头；供同步中心显示）。 */
export interface StorageDeviceStatus {
  deviceId: string
  deviceName: string
  platform: Platform
  rev: number
  /** 是否本机在这个空间里的存储身份 */
  isSelf: boolean
}

export interface StorageStatus {
  storage: StorageConfig
  syncing: boolean
  lastSyncAt?: number
  lastError?: string
  devices: StorageDeviceStatus[]
  /** 被回滚检测拒收的设备（remote-rollback）：需用户确认后接受回退 */
  blocked: Array<{ deviceId: string; deviceName: string; rev: number; observedRev: number }>
  /** 最近一次同步时估算的云端已用字节（对象清单大小之和）；未知时缺省 */
  usageBytes?: number
  /** 容量到线被拦下时的明细（quota-guard）：已用 / 预算上限 / 尚待上传 */
  quotaBlocked?: { usedBytes: number; limitBytes: number; pendingBytes: number; pendingFiles: number }
}

/** 上传体积预检摘要（只读估算，不传任何东西） */
export interface UploadPreview {
  /** 将上传的文件数（不含被单文件上限跳过的） */
  files: number
  /** 将上传的总字节数（不含被单文件上限跳过的） */
  bytes: number
  /** 超过单文件上限、会被跳过的文件数与字节数 */
  skippedLargeCount: number
  skippedLargeBytes: number
  /** 最大的待上传文件（没有则为 null） */
  largest: { path: string; size: number } | null
  /** 占用最大的前 5 个顶层目录 */
  topFolders: Array<{ path: string; bytes: number; files: number }>
}


export interface DeletionBatchEntry {
  path: string
  /** 审批时本地文件 hash（用于确认删除时核对是否已改；本地批次为删除前基线 hash） */
  hash: string
}

/** 待确认删除批次：持久化在插件 .store，不进笔记库/不同步，直到用户处理或对端已不再要求删除。 */
export interface DeletionBatch {
  id: string
  direction: DeletionBatchDirection
  peerId: string
  peerName: string
  createdAt: number
  files: DeletionBatchEntry[]
  count: number
  total: number
  percent: number
}

/** 文件历史版本：内容在 blobs 里按 hash 存，索引只记元信息。 */
export interface VersionEntry {
  path: string
  hash: string
  size: number
  mtime: number
  at: number
  /** 接收(pull)/发送(push)/合并(merge)/删除前(delete)/恢复前或快照(snapshot) */
  source: 'pull' | 'push' | 'merge' | 'snapshot' | 'delete'
  /** 来源设备（旧索引没有这些可选字段，按本机/本机兜底） */
  peerId?: string
  peerName?: string
  /** 同一次同步/恢复/删除批次的操作共享同一个 batchId；旧索引缺失时按单条兜底分组 */
  batchId?: string
  /** 同一批同路径的前后态：before=操作前/旧内容快照，after=写入后的结果内容；旧索引可缺省 */
  role?: 'before' | 'after'
}

export interface PeerConfig {
  id: string
  name: string
  /** host:port；p2p 传输为 `p2p:<deviceId>` */
  address: string
  token: string
  platform: Platform
  hasServer: boolean
  autoSync: boolean
  /** 缺省 http，兼容老配置；新 LAN 配对默认 ws；p2p 为近场直连 */
  transport?: TransportKind
  lastSyncAt?: number
  lastSeenAt?: number
  /** 上次连接失败：分类码 + 时间；成功不会清掉它（与上次成功时间互不覆盖） */
  lastFailure?: { code: DiagnosisCode; at: number }
  /** 上次连接测试或同步成功的时间；失败不会覆盖它 */
  lastSuccessAt?: number
  /** 上次验证可用的 host:port；同步/测试连接成功才刷新，旧配置从 address 迁移 */
  lastGoodAddress?: string
  /** 最近一次 UDP 发现且 deviceId 匹配的 host:port；只作候补，绝不直接当当前地址 */
  lastDiscoveredAddress?: string
}

/**
 * Hub 中继配置（仅存插件目录 data.json，不参与库内文件同步）。
 * token / vk 为敏感凭据，绝不写入库内数据根或同步集合。
 */
export interface HubSettings {
  /** Hub 基址（https 或反代前缀；normalizeHubUrl 归一，无尾斜杠） */
  hubUrl: string
  /** 16B base64url vaultId */
  vaultId: string
  /** 本设备 deviceToken（Bearer） */
  token: string
  /** 32B base64url Vault Key（恢复码） */
  vk: string
  /** 本设备在 Hub 注册的 deviceId */
  deviceId: string
  /** 是否随自动同步周期同步 Hub */
  autoSync: boolean
  /** 上次成功同步时间 */
  lastSyncAt?: number
  /** 最近错误码（如 quota-exceeded / rate-limited / device-revoked） */
  lastError?: string
  /** 最近观察到的 Hub 配额/已用字节（若配置了管理员工具状态查询） */
  bytes?: number
  quota?: number
}

export type PluginDataId = 'bz' | 'bz-reader' | 'bz-review' | 'bz-bill' | 'bz-home'
export type PluginDataSyncMap = Record<PluginDataId, boolean>

export interface Settings {
  deviceName: string
  serverEnabled: boolean
  wsEnabled: boolean
  discoveryEnabled: boolean
  port: number
  peers: PeerConfig[]
  autoSync: boolean
  syncIntervalSec: number
  excludeFolders: string[]
  /** 旧版全局单文件上限（已废弃）：只作为 hubMaxFileMB / 各存储 maxFileMB 的迁移来源，不再直接生效 */
  maxFileMB: number
  /** Hub 通道单文件上限（MB，1–64）；局域网不设上限；各直连存储另有独立上限 */
  hubMaxFileMB: number
  showStatusBar: boolean
  syncBillData: boolean
  /** 各插件数据同步开关：bz / bz Reader / bz Review / bz Bill / bz Home，默认全部打开（缺省视为全开） */
  pluginDataSync?: PluginDataSyncMap
  /** 保险库数据同步（bz 保险库 `.ENCRYPT` 密文）：默认关闭 */
  syncSafeVault?: boolean
  autoReloadBill: boolean
  encryption: boolean
  notifyOnConflict: boolean
  /** 远端一次删除超过这个百分比就拦下自动同步；0 关闭 */
  deleteGuardPercent: number
  deleteGuardMin: number
  /** 版本保留天数；默认 30，0=不限（仍受每路径 20 条/全局 100MB 限制） */
  versionRetentionDays: number
  /** 历史版本全局保留份数上限；默认 100，0=不限 */
  versionRetentionCount: number
  /** 冲突暂存保留天数；默认 30，0=不限 */
  conflictRetentionDays: number
  /** 回收站保留天数；默认 30，0=不限 */
  trashRetentionDays: number
  /** 整库备份保留份数；默认 20 */
  backupKeep: number
  /** 是否自动轮换备份；默认 true */
  backupAuto: boolean
  /** 库内数据根（库根相对路径；空 = 默认 bz-sync） */
  dataRoot: string
  /** P2P 直连：已配对设备重载后是否自动回连公共/自建信令 */
  p2pAutoReconnect: boolean
  /** P2P 信令 MQTT 地址；空数组用内置默认公共 broker，可填自建 wss 地址 */
  p2pRelayUrls: string[]
  /** 直连存储（WebDAV/S3）；可选以兼容旧 data.json 与旧测试手写字面量，normalize 后总是数组 */
  storages?: StorageConfig[]
  /** Hub 中继同步配置（仅存插件 data.json） */
  hub?: HubSettings
  /** Hub 服务器地址草稿（未入空间前保存的非敏感地址） */
  hubServerUrl?: string
  /** WS 连接上限 / 空闲超时 / ping-pong 保活（审计项 4）；缺省走安全默认 */
  wsLimits?: {
    maxConnections?: number
    idleTimeoutMs?: number
    pingIntervalMs?: number
    pongTimeoutMs?: number
    authTimeoutMs?: number
  }
  /** 自定义探测网段（审计项 5）：私有 IPv4 /24 前缀列表，如 192.168.10 */
  discoverySegments?: string[]
  /** P2P TURN 中继（审计项 6）；凭据本体优先进 SecretStorage，此处为旧明文/降级兜底 */
  turn?: { urls: string[]; username?: string; credential?: string }
  /** 传输安全口径（审计项 7/14）：allowLoopbackHttp 仅显式开发例外；requireTls 强制 TLS */
  transportSecurity?: { allowLoopbackHttp?: boolean; requireTls?: boolean }
  /** 可选 TLS 证书/私钥（审计项 7）；配齐才启用 wss/https，缺一侧按明文强告警处理 */
  tls?: TlsConfig

}

export const MAX_MERGE_BYTES = 2 * 1024 * 1024
export const MAX_FILE_BYTES = 64 * 1024 * 1024
export const CHUNK_BYTES = 256 * 1024

export type ConflictKind = 'file' | 'record'
export type ConflictReason = 'both-modified' | 'delete-modify' | 'add-add' | 'field-conflict'

export interface ConflictRecord {
  id: string
  kind: ConflictKind
  /** 文件路径，或数据集合的 key */
  path: string
  /** 记录冲突时的记录 id */
  recordId?: string
  /** 界面上显示的文件名 / 记录标题 */
  label: string
  reason: ConflictReason
  peerId: string
  peerName: string
  createdAt: number
  localHash?: string
  remoteHash?: string
  baseHash?: string
  localSize?: number
  remoteSize?: number
  localMtime?: number
  remoteMtime?: number
  /** 记录冲突里双方不一致的字段 */
  fields?: string[]
  /** 最小子路径定位：记录冲突为记录 id（可带 `#field`），文件冲突为文件路径；空缺省等于整路径 */
  subPath?: string
  /** 同源指纹：同路径/子路径/两侧内容哈希一致即视为同一根因，用于跨轮次/跨 peer 去重与关闭同源副本 */
  fingerprint?: string
  /** 删除-修改冲突的首次删除时间（毫秒戳）；取最早墓碑，不以后到墓碑刷新 */
  firstDeletedAt?: number
  status: 'open' | 'resolved'
  resolution?: 'local' | 'remote' | 'merge' | 'custom'
  resolvedAt?: number
  /** 解决时每一块的选择（按块顺序，`local` / `remote`）：用于「最近处理」摘要与「查看」记录 */
  choices?: Array<'local' | 'remote'>
  /** 被撤回的时间戳（条目从 resolved 回到 open 时记下，重新解决后清空） */
  revertedAt?: number
}

export interface LedgerEntry {
  at: number
  peerId: string
  peerName: string
  action:
    | 'sync-start'
    | 'sync-end'
    | 'pull'
    | 'push'
    | 'delete-local'
    | 'delete-remote'
    | 'auto-merge'
    | 'conflict'
    | 'resolve'
    | 'error'
    | 'pair'
    | 'server-start'
  path?: string
  result: 'ok' | 'fail' | 'conflict' | 'info'
  detail?: string
  bytes?: number
}

export interface DataCollectionInfo {
  key: string
  label: string
  path: string
  format: 'jsonl' | 'json'
  idField: string
  count: number
  /** 写回后需要重载的插件 id */
  reloadPlugin?: string
}

export interface SyncReport {
  peerId: string
  ok: boolean
  pulled: number
  pushed: number
  deletedLocal: number
  deletedRemote: number
  merged: number
  conflicts: number
  error?: string
  at: number
}
