import { describe, expect, it } from 'vitest'

import {
  DiscoveryMemory,
  MapStore,
  MDNS_SERVICE_TYPE,
  isMdnsHost,
  normalizeCustomSegments,
  parseCustomSegment,
  segmentOf,
} from '../src/platform/discovery-memory'

describe('发现记忆与优先复用（审计项 5）', () => {
  it('记住上次可用地址，下一轮优先复用', () => {
    const mem = new DiscoveryMemory(new MapStore())
    mem.remember('192.168.1.20:8747')
    expect(mem.priorityHosts(['192.168.1.30', '10.0.0.5'])[0]).toBe('192.168.1.20')
    expect(mem.snapshot().segments).toEqual(['192.168.1'])
  })

  it('记忆跨实例持久化：第二次启动仍复用上次地址与网段', () => {
    const store = new MapStore()
    new DiscoveryMemory(store).remember('192.168.7.9')
    const restored = new DiscoveryMemory(store)
    expect(restored.snapshot().lastGoodAddress).toBe('192.168.7.9')
    expect(restored.priorityHosts([])[0]).toBe('192.168.7.9')
  })

  it('clear 清空记忆与持久化', () => {
    const store = new MapStore()
    const mem = new DiscoveryMemory(store)
    mem.remember('192.168.3.4')
    mem.clear()
    expect(new DiscoveryMemory(store).snapshot().lastGoodAddress).toBe('')
  })

  it('自定义网段合并记忆与配置，去重保序', () => {
    const mem = new DiscoveryMemory(new MapStore())
    mem.remember('192.168.3.4')
    expect(mem.preferredSegments(['10.0.0.0/24', '192.168.3.0'])).toEqual(['192.168.3', '10.0.0'])
  })
})

describe('自定义网段解析（审计项 5）', () => {
  it('接受私有 IPv4 /24 前缀与带端口/掩码写法', () => {
    expect(parseCustomSegment('192.168.10')).toBe('192.168.10')
    expect(parseCustomSegment('10.0.0.5:8747')).toBe('10.0.0')
    expect(parseCustomSegment('172.16.8.0/24')).toBe('172.16.8')
  })

  it('拒绝公网 / 回环 / 链路本地 / 非法字符', () => {
    expect(parseCustomSegment('8.8.8.8')).toBe('')
    expect(parseCustomSegment('127.0.0.1')).toBe('')
    expect(parseCustomSegment('169.254.1.1')).toBe('')
    expect(parseCustomSegment('not-an-ip')).toBe('')
    expect(parseCustomSegment('')).toBe('')
  })

  it('批量归一去重保序', () => {
    expect(normalizeCustomSegments(['192.168.1', '192.168.1', '8.8.8.8', '10.0.0.2'])).toEqual(['192.168.1', '10.0.0'])
  })

  it('网段提取仅对私有 IPv4 生效', () => {
    expect(segmentOf('192.168.2.3')).toBe('192.168.2')
    expect(segmentOf('8.8.8.8')).toBe('')
  })

  it('mDNS 服务名与主机名识别，不可用时安全降级由上层处理', () => {
    expect(MDNS_SERVICE_TYPE).toBe('_bz-sync._tcp.local.')
    expect(isMdnsHost('bz-sync.local.')).toBe(true)
    expect(isMdnsHost('192.168.1.5')).toBe(false)
  })
})
