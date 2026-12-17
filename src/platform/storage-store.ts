/** 直连存储的 RemoteStore 工厂：引擎（openStorageSpace）与 main（测试连接/预览）共用，不重复逻辑。 */
import type { StorageConfig } from '../core/types'
import type { RawHttpFn } from './raw-http'
import type { RemoteStore } from './remote-store'
import { S3Store } from './s3-store'
import { StorageSpaceError } from './storage-space'
import { WebdavStore } from './webdav-store'

export interface RemoteStoreHandle extends RemoteStore {
  /** 写探针测试连接（WebDAV：MKCOL→PUT→GET→DELETE；S3：PUT→GET→DELETE） */
  testConnection?(prefix?: string): Promise<void>
}

/**
 * 按 StorageConfig.kind 构造 RemoteStore：
 * - webdav → WebdavStore（url/username/password/http）
 * - s3 → S3Store（endpoint/region/bucket/accessKeyId/secretAccessKey/sessionToken?/urlStyle/http）
 * 缺 S3 必需字段时抛安全短码（s3-bucket-missing / s3-credentials-missing / bad-config）；
 * 非法 endpoint 由各 store 构造器抛 RemoteError('bad-url')。凭据只进构造参数，不进日志/错误。
 */
export function createRemoteStore(cfg: StorageConfig, http: RawHttpFn): RemoteStoreHandle {
  if (cfg.kind === 'webdav') {
    return new WebdavStore({
      url: cfg.endpoint,
      username: cfg.username ?? '',
      password: cfg.password ?? '',
      http,
    })
  }
  if (cfg.kind === 's3') {
    const bucket = (cfg.bucket ?? '').trim()
    if (!bucket) throw new StorageSpaceError('s3-bucket-missing')
    if (!cfg.accessKeyId || !cfg.secretAccessKey) throw new StorageSpaceError('s3-credentials-missing')
    if (!cfg.endpoint) throw new StorageSpaceError('bad-config', 's3 endpoint is missing')
    return new S3Store({
      endpoint: cfg.endpoint,
      region: (cfg.region ?? '').trim() || 'us-east-1',
      bucket,
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
      ...(cfg.sessionToken ? { sessionToken: cfg.sessionToken } : {}),
      urlStyle: cfg.urlStyle === 'virtual' ? 'virtual' : 'path',
      http,
    })
  }
  throw new StorageSpaceError('unsupported-kind')
}
