import http from 'node:http'

// fetch() cannot set the Host header, so requests that must arrive for another hostname (the usage
// monitor's own host) go through node:http. Loopback only, like every test request.

export interface HostResponse {
  status: number
  headers: http.IncomingHttpHeaders
  body: string
}

export function hostRequest(base: string, path: string, options: { host?: string, method?: string, headers?: Record<string, string> } = {}): Promise<HostResponse> {
  const url = new URL(path, base)
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: url.hostname,
      port: url.port,
      path: `${url.pathname}${url.search}`,
      method: options.method ?? 'GET',
      headers: { ...options.headers, ...(options.host ? { host: options.host } : {}) }
    }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => {
        body += chunk
      })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.end()
  })
}
