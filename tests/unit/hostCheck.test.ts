import { describe, expect, it } from 'vitest'
import { hostnameOf, isAllowedHost } from '../../src/hostCheck.js'

const allowed = ['localhost', '127.0.0.1', '[::1]', 'homes.example.com', '.tunnel.example.net']

describe('host check', () => {
  it('parses hostnames with ports and IPv6 brackets', () => {
    expect(hostnameOf('localhost:3000')).toBe('localhost')
    expect(hostnameOf('[::1]:3000')).toBe('[::1]')
    expect(hostnameOf('Homes.Example.com')).toBe('homes.example.com')
  })

  it('accepts listed hosts and subdomains of dotted entries', () => {
    expect(isAllowedHost('localhost:3000', allowed)).toBe(true)
    expect(isAllowedHost('[::1]:3000', allowed)).toBe(true)
    expect(isAllowedHost('homes.example.com', allowed)).toBe(true)
    expect(isAllowedHost('abc.tunnel.example.net', allowed)).toBe(true)
  })

  it('rejects everything else', () => {
    expect(isAllowedHost(undefined, allowed)).toBe(false)
    expect(isAllowedHost('', allowed)).toBe(false)
    expect(isAllowedHost('evil.example.org', allowed)).toBe(false)
    expect(isAllowedHost('homes.example.com.evil.org', allowed)).toBe(false)
    expect(isAllowedHost('nothomes.example.com', allowed)).toBe(false)
    expect(isAllowedHost('tunnel.example.net', allowed)).toBe(false)
    expect(isAllowedHost('eviltunnel.example.net', allowed)).toBe(false)
  })

  it('rejects junk around the host or port', () => {
    for (const host of ['[::1]evil.example', '[::1]:3000evil', '[::1]:', '[::1', 'localhost:abc', 'localhost:3000:1', 'localhost evil', 'localhost/evil', 'localhost:', ':3000', 'local_host']) {
      expect(hostnameOf(host), host).toBe('')
      expect(isAllowedHost(host, allowed), host).toBe(false)
    }
  })
})
