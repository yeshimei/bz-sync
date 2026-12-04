/** 两个 server 共用的端口重试逻辑：EADDRINUSE 时顺延，最多 5 次。 */
interface Listenable {
  listen(port: number, host: string, cb: () => void): void
  once(event: 'error', cb: (error: { code?: string }) => void): void
  removeListener(event: 'error', cb: (error: { code?: string }) => void): void
  address(): { port: number } | string | null
}

export function listenWithFallback(server: Listenable, port: number, attempts = 5): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    let attempt = 0
    const tryListen = (candidate: number): void => {
      if (candidate > 65535) {
        reject(new Error('listen-failed: no-free-port'))
        return
      }
      const onError = (error: { code?: string }): void => {
        if (error.code === 'EADDRINUSE' && attempt < attempts) {
          attempt += 1
          tryListen(candidate + 1)
          return
        }
        reject(new Error(error.code ? `listen-failed: ${error.code}` : 'listen-failed'))
      }
      server.once('error', onError)
      try {
        server.listen(candidate, '0.0.0.0', () => {
          server.removeListener('error', onError)
          const address = server.address()
          resolve(address && typeof address === 'object' ? address.port : candidate)
        })
      } catch (error) {
        server.removeListener('error', onError)
        reject(error instanceof Error ? error : new Error('listen-failed'))
      }
    }
    tryListen(port)
  })
}
