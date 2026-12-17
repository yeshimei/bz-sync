import { describe, expect, it } from 'vitest'

import { allLanAddresses, hostOfAddress, isPrivateLanIPv4, lanAddresses, type NetworkInterfaceMap } from '../src/platform/lan-address'

function mixedNets(): NetworkInterfaceMap {
  return {
    'vEthernet (WSL)': [{ family: 'IPv4', address: '172.24.0.1', netmask: '255.255.240.0', internal: false }],
    'VMware Network Adapter VMnet8': [{ family: 'IPv4', address: '192.168.56.1', internal: false }],
    Tailscale: [{ family: 'IPv4', address: '100.100.1.2', internal: false }],
    ZeroTier: [{ family: 'IPv4', address: '10.147.20.5', internal: false }],
    docker0: [{ family: 'IPv4', address: '172.17.0.1', internal: false }],
    utun3: [{ family: 'IPv4', address: '10.8.0.2', internal: false }],
    'Hyper-V Virtual Ethernet Adapter': [{ family: 'IPv4', address: '192.168.75.1', internal: false }],
    'VirtualBox Host-Only Network': [{ family: 'IPv4', address: '192.168.56.101', internal: false }],
    Wintun: [{ family: 'IPv4', address: '10.9.0.1', internal: false }],
    'VPN Connection': [{ family: 'IPv4', address: '10.10.0.1', internal: false }],
    'Loopback Pseudo-Interface 1': [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
    'Wi-Fi': [
      { family: 'IPv4', address: '192.168.1.23', netmask: '255.255.255.0', internal: false },
      { family: 'IPv6', address: 'fe80::1', internal: false },
    ],
    Ethernet: [{ family: 'IPv4', address: '10.0.0.8', netmask: '255.255.255.0', internal: false }],
    LAN: [{ family: 4, address: '172.20.10.7', internal: false }],
    'Ethernet 3': [{ family: 'IPv4', address: '169.254.10.3', internal: false }],
    Public: [{ family: 'IPv4', address: '203.0.113.5', internal: false }],
    'Bad Range': [{ family: 'IPv4', address: '172.32.0.1', internal: false }],
  }
}

describe('lanAddresses', () => {
  it('只保留私有 IPv4，过滤虚拟/隧道/回环/链路本地/公网，并按 Wi‑Fi→以太网→其他排序且带网卡名', () => {
    expect(lanAddresses(mixedNets())).toEqual([
      { name: 'Wi-Fi', address: '192.168.1.23', kind: 'wifi' },
      { name: 'Ethernet', address: '10.0.0.8', kind: 'ethernet' },
      { name: 'LAN', address: '172.20.10.7', kind: 'other' },
    ])
  })

  it('全部地址视图标出被排除的每一条及原因，vmnet 这类虚拟网卡也不算可用', () => {
    const nets = mixedNets()
    nets.vmnet8 = [{ family: 'IPv4', address: '192.168.137.1', internal: false }]
    const all = allLanAddresses(nets)
    const byName = (name: string, address: string): (typeof all)[number] | undefined =>
      all.find((entry) => entry.name === name && entry.address === address)
    expect(byName('Wi-Fi', '192.168.1.23')).toMatchObject({ usable: true, kind: 'wifi' })
    expect(byName('Wi-Fi', '192.168.1.23')?.reason).toBeUndefined()
    expect(byName('Wi-Fi', 'fe80::1')).toMatchObject({ usable: false, reason: 'not-ipv4' })
    expect(byName('Ethernet 3', '169.254.10.3')).toMatchObject({ usable: false, reason: 'link-local' })
    expect(byName('Public', '203.0.113.5')).toMatchObject({ usable: false, reason: 'not-private' })
    expect(byName('Bad Range', '172.32.0.1')).toMatchObject({ usable: false, reason: 'not-private' })
    expect(byName('vEthernet (WSL)', '172.24.0.1')).toMatchObject({ usable: false, reason: 'virtual' })
    expect(byName('Tailscale', '100.100.1.2')).toMatchObject({ usable: false, reason: 'virtual' })
    expect(byName('Loopback Pseudo-Interface 1', '127.0.0.1')).toMatchObject({ usable: false, reason: 'loopback' })
    expect(byName('vmnet8', '192.168.137.1')).toMatchObject({ usable: false, reason: 'virtual' })
    expect(lanAddresses({ vmnet8: nets.vmnet8 })).toEqual([])
  })

  it('私有段边界严格，空网卡不给可用地址，host 解析兼容 host:port', () => {
    for (const good of ['10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.254', '192.168.0.1', '192.168.255.255']) {
      expect(isPrivateLanIPv4(good), good).toBe(true)
    }
    for (const bad of ['9.255.255.255', '11.0.0.1', '172.15.255.255', '172.32.0.1', '192.167.1.1', '192.169.1.1', '127.0.0.1', '169.254.1.1', '203.0.113.1', '10.0.0.256', '10.0.0', '010.0.0.1', 'abc', '']) {
      expect(isPrivateLanIPv4(bad), bad).toBe(false)
    }
    expect(lanAddresses({})).toEqual([])
    expect(lanAddresses({ 'Wi-Fi': undefined })).toEqual([])
    expect(allLanAddresses({})).toEqual([])
    expect(hostOfAddress('192.168.1.5:8747')).toBe('192.168.1.5')
    expect(hostOfAddress('example.local:8747')).toBe('example.local')
  })
})
