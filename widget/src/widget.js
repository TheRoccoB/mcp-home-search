// Home search widget: renders search_homes and get_home_details results inside the host (ChatGPT
// or Claude). Vanilla JS. Data arrives from the host, and the details view calls get_home_details
// back through the host (MCP Apps bridge, or window.openai in ChatGPT). The only things the widget
// loads itself are map tile images, from the tile server the result names, when the map is on, and
// home images from this server's own image routes, when the result names them. Every string from a result is set with textContent, never as HTML.
(function () {
  'use strict'

  const PROTOCOL_VERSION = '2026-01-26'
  const META_KEY = 'homes/widget'
  const APP_INFO = { name: 'mcp-home-search-widget', version: '1' }
  // The ui/initialize request never expires: a slow host (cold mobile load, busy tab) may answer
  // late, and the widget connects whenever it does. These only change what the frame says while it
  // waits. The dev harness shortens them (scripts/widget-harness.ts) to test a late reply quickly.
  const HANDSHAKE = { slowMs: 3000, noHostMs: 20000 }
  // The widget version this file was built as. pnpm widget:build replaces the placeholder with the
  // number in widget/version.json; the unbuilt source parses as NaN and never shows the notice.
  const BUILT_VERSION = parseInt('__WIDGET_VERSION__', 10)
  const UPDATE_NOTICE = 'A newer version of this view is available. In ChatGPT, open Plugins, choose Homes and press Refresh tools, then start a new chat. In other apps, remove and re-add the connector.'

  const PLACE_NAMES = {
    park: 'Park',
    playground: 'Playground',
    grocery: 'Grocery',
    transit_stop: 'Transit stop',
    school: 'School',
    hospital: 'Hospital',
    pharmacy: 'Pharmacy',
    library: 'Library'
  }

  const app = document.getElementById('app')

  const state = {
    view: 'waiting', // waiting | loading | search | details | error
    search: null, // { sc, meta }
    details: null, // { status: 'loading'|'ok'|'error', id, sc, meta, error }
    error: null,
    bridge: false,
    hostSlow: false, // no ui/initialize reply after HANDSHAKE.slowMs and no window.openai
    noHost: false, // the error view is the "no host" message, which a late reply replaces
    detailsToken: 0,
    returnTo: null, // home id whose card to scroll back to
    serverVersion: null // highest widget_version a result named: the widget this server serves now
  }

  // ---------------------------------------------------------------------------------------------
  // DOM helpers

  function h(tag, attrs, children) {
    const el = document.createElement(tag)
    if (attrs) {
      for (const key of Object.keys(attrs)) {
        const value = attrs[key]
        if (value === null || value === undefined || value === false) continue
        if (key === 'class') el.className = value
        else if (key === 'text') el.textContent = String(value)
        else if (key.slice(0, 2) === 'on' && typeof value === 'function') el.addEventListener(key.slice(2), value)
        else el.setAttribute(key, value === true ? '' : String(value))
      }
    }
    append(el, children)
    return el
  }

  function append(el, children) {
    if (children === null || children === undefined || children === false) return
    if (Array.isArray(children)) {
      for (const child of children) append(el, child)
      return
    }
    el.appendChild(typeof children === 'string' || typeof children === 'number' ? document.createTextNode(String(children)) : children)
  }

  function svg(paths) {
    const ns = 'http://www.w3.org/2000/svg'
    const el = document.createElementNS(ns, 'svg')
    el.setAttribute('viewBox', '0 0 24 24')
    el.setAttribute('fill', 'none')
    el.setAttribute('stroke', 'currentColor')
    el.setAttribute('stroke-width', '1.6')
    el.setAttribute('stroke-linecap', 'round')
    el.setAttribute('stroke-linejoin', 'round')
    el.setAttribute('aria-hidden', 'true')
    for (const d of paths) {
      const p = document.createElementNS(ns, 'path')
      p.setAttribute('d', d)
      el.appendChild(p)
    }
    return el
  }

  // ---------------------------------------------------------------------------------------------
  // Formatting

  const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })
  const count = new Intl.NumberFormat('en-US')

  function isNum(v) {
    return typeof v === 'number' && isFinite(v)
  }

  function fmtMoney(v) {
    return isNum(v) ? money.format(v) : null
  }

  function fmtPrice(v, rent) {
    const m = fmtMoney(v)
    if (!m) return 'Price not listed'
    return rent ? m + '/mo' : m
  }

  function fmtMiles(v) {
    if (!isNum(v)) return null
    return (v < 1 ? v.toFixed(2) : v.toFixed(1)) + ' mi'
  }

  function fmtDate(v) {
    if (typeof v !== 'string' || v === '') return null
    const d = new Date(v.length === 10 ? v + 'T00:00:00Z' : v)
    if (isNaN(d.getTime())) return v
    return d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' })
  }

  function fmtPhone(v) {
    if (typeof v !== 'string') return null
    const digits = v.replace(/\D/g, '')
    if (digits.length === 10) return '(' + digits.slice(0, 3) + ') ' + digits.slice(3, 6) + '-' + digits.slice(6)
    return v
  }

  function plural(n, one, many) {
    return count.format(n) + ' ' + (n === 1 ? one : many)
  }

  function factsLine(home) {
    const parts = []
    if (isNum(home.bedrooms)) parts.push(home.bedrooms + ' bd')
    if (isNum(home.bathrooms)) parts.push(home.bathrooms + ' ba')
    if (isNum(home.square_feet)) parts.push(count.format(home.square_feet) + ' sq ft')
    return parts.join(' · ')
  }

  function typeLine(home) {
    const parts = []
    if (home.property_type) parts.push(home.property_type)
    if (isNum(home.year_built)) parts.push('built ' + home.year_built)
    return parts.join(', ')
  }

  /** Only http(s) URLs are ever used as links or image sources. */
  function safeUrl(v) {
    if (typeof v !== 'string' || v === '') return null
    try {
      const u = new URL(v)
      return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null
    } catch {
      return null
    }
  }

  function placeName(kind) {
    return PLACE_NAMES[kind] || String(kind).replace(/_/g, ' ')
  }

  // ---------------------------------------------------------------------------------------------
  // Host bridge: MCP Apps (JSON-RPC 2.0 over postMessage), with window.openai as the fallback.

  let nextId = 1
  const pending = {}

  function post(message) {
    window.parent.postMessage(message, '*')
  }

  // timeoutMs null: wait for the reply for as long as the frame lives.
  function request(method, params, timeoutMs) {
    const id = nextId++
    return new Promise(function (resolve, reject) {
      const timer = timeoutMs === null
        ? null
        : setTimeout(function () {
            delete pending[id]
            reject(new Error(method + ' timed out'))
          }, timeoutMs)
      pending[id] = { resolve: resolve, reject: reject, timer: timer }
      post({ jsonrpc: '2.0', id: id, method: method, params: params })
    })
  }

  function notify(method, params) {
    post({ jsonrpc: '2.0', method: method, params: params || {} })
  }

  function openai() {
    return window.openai && typeof window.openai === 'object' ? window.openai : null
  }

  function callTool(name, args) {
    if (state.bridge) return request('tools/call', { name: name, arguments: args }, 60000)
    const oa = openai()
    if (oa && typeof oa.callTool === 'function') return Promise.resolve(oa.callTool(name, args))
    return Promise.reject(new Error('This view cannot load details here. Ask in the chat for details of this home.'))
  }

  function openLink(url) {
    const safe = safeUrl(url)
    if (!safe) return
    const fallback = function () {
      window.open(safe, '_blank', 'noopener,noreferrer')
    }
    if (state.bridge) {
      request('ui/open-link', { url: safe }, 10000).then(function (r) {
        if (r && r.isError) fallback()
      }, fallback)
      return
    }
    const oa = openai()
    if (oa && typeof oa.openExternal === 'function') {
      oa.openExternal({ href: safe })
      return
    }
    fallback()
  }

  function canSendMessage() {
    const oa = openai()
    return state.bridge || Boolean(oa && typeof oa.sendFollowUpMessage === 'function')
  }

  function sendMessage(text) {
    if (state.bridge) return request('ui/message', { role: 'user', content: [{ type: 'text', text: text }] }, 30000)
    const oa = openai()
    if (oa && typeof oa.sendFollowUpMessage === 'function') return Promise.resolve(oa.sendFollowUpMessage({ prompt: text }))
    return Promise.reject(new Error('unavailable'))
  }

  function applyTheme(theme) {
    if (theme === 'light' || theme === 'dark') document.documentElement.setAttribute('data-theme', theme)
  }

  function applyHostContext(ctx) {
    if (!ctx || typeof ctx !== 'object') return
    applyTheme(ctx.theme)
    const vars = ctx.styles && ctx.styles.variables
    if (vars && typeof vars === 'object') {
      for (const name of Object.keys(vars)) {
        const value = vars[name]
        if (/^--[a-zA-Z0-9-]+$/.test(name) && typeof value === 'string' && value.length < 200) {
          document.documentElement.style.setProperty(name, value)
        }
      }
    }
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window.parent) return
    const msg = event.data
    if (!msg || msg.jsonrpc !== '2.0') return
    if (msg.id !== undefined && msg.method === undefined) {
      const p = pending[msg.id]
      if (!p) return
      if (p.timer !== null) clearTimeout(p.timer)
      delete pending[msg.id]
      if (msg.error) p.reject(new Error(msg.error.message || 'The host returned an error'))
      else p.resolve(msg.result)
      return
    }
    switch (msg.method) {
      case 'ui/notifications/tool-input':
        if (state.view === 'waiting' || state.noHost) {
          state.noHost = false
          state.view = 'loading'
          render()
        }
        return
      case 'ui/notifications/tool-result':
        onToolResult(msg.params)
        return
      case 'ui/notifications/tool-cancelled':
        if (state.view === 'loading' || state.view === 'waiting' || state.noHost) {
          state.noHost = false
          state.view = 'error'
          state.error = 'The search was cancelled.'
          render()
        }
        return
      case 'ui/notifications/host-context-changed':
        applyHostContext(msg.params)
        return
      default:
        // Answer any host request (such as ui/resource-teardown) so the host is not left waiting.
        if (msg.id !== undefined && msg.method !== undefined) post({ jsonrpc: '2.0', id: msg.id, result: {} })
    }
  })

  function showNoHost() {
    if (state.bridge || openai() || state.view !== 'waiting') return
    state.view = 'error'
    state.error = 'No host connected. This view shows home search results inside a chat app.'
    state.noHost = true
    render()
  }

  function connect() {
    request('ui/initialize', { appInfo: APP_INFO, appCapabilities: {}, protocolVersion: PROTOCOL_VERSION }, null)
      .then(function (result) {
        state.bridge = true
        state.hostSlow = false
        applyHostContext(result && result.hostContext)
        if (state.noHost) {
          // The host answered after the "no host" message: go back to waiting for its data.
          state.noHost = false
          state.error = null
          state.view = 'waiting'
        }
        if (state.view === 'waiting') render()
        notify('ui/notifications/initialized', {})
        reportSize()
      }, function () {
        // The host refused the handshake; window.openai (below) may still provide the data.
        showNoHost()
      })

    // While no host has answered, say so plainly, and only call it "no host" after a long wait.
    // window.openai, when present, delivers the data without the handshake (ChatGPT).
    setTimeout(function () {
      if (state.bridge || openai() || state.view !== 'waiting') return
      state.hostSlow = true
      render()
    }, HANDSHAKE.slowMs)
    setTimeout(showNoHost, HANDSHAKE.noHostMs)

    const oa = openai()
    if (oa) {
      applyTheme(oa.theme)
      if (oa.toolOutput) onToolResult({ structuredContent: oa.toolOutput, _meta: oa.toolResponseMetadata || null })
    }
    window.addEventListener('openai:set_globals', function (event) {
      const g = event.detail && event.detail.globals
      if (!g) return
      if (g.theme) applyTheme(g.theme)
      if (g.toolOutput && !state.bridge) onToolResult({ structuredContent: g.toolOutput, _meta: g.toolResponseMetadata || null })
    })
  }

  // Tell the host how tall the content is, so the frame fits it.
  let lastHeight = 0
  function reportSize() {
    const height = Math.ceil(document.body.getBoundingClientRect().height)
    if (height === lastHeight) return
    lastHeight = height
    if (state.bridge) notify('ui/notifications/size-changed', { height: height })
    const oa = openai()
    if (oa && typeof oa.notifyIntrinsicHeight === 'function') oa.notifyIntrinsicHeight(height)
  }
  if (typeof ResizeObserver === 'function') new ResizeObserver(reportSize).observe(document.body)

  // ---------------------------------------------------------------------------------------------
  // Results

  function widgetMeta(result) {
    const meta = result && result._meta
    const data = meta && typeof meta === 'object' && meta[META_KEY] && typeof meta[META_KEY] === 'object' ? meta[META_KEY] : null
    if (data && Number.isInteger(data.widget_version) && data.widget_version > (state.serverVersion || 0)) state.serverVersion = data.widget_version
    return data
  }

  // The host keeps the widget address it saw when the tool list was last refreshed, so it may run
  // an older build than the server now serves. Shown only when the server names a newer version.
  function isOutdated() {
    return Number.isInteger(BUILT_VERSION) && Number.isInteger(state.serverVersion) && state.serverVersion > BUILT_VERSION
  }

  function isDetails(sc, meta) {
    return (meta && meta.view === 'details') || 'home' in sc || sc.status === 'not_found'
  }

  function onToolResult(result) {
    if (!result || typeof result !== 'object') return
    state.noHost = false
    const sc = result.structuredContent
    if (!sc || typeof sc !== 'object') {
      if (result.isError) {
        state.view = 'error'
        state.error = errorText(result) || 'The search failed.'
        render()
      }
      return
    }
    const meta = widgetMeta(result)
    if (isDetails(sc, meta)) {
      state.details = { status: 'ok', id: sc.home && sc.home.id, sc: sc, meta: meta }
      state.view = 'details'
    } else {
      state.search = { sc: sc, meta: meta }
      state.details = null
      state.view = 'search'
    }
    window.scrollTo(0, 0)
    render()
  }

  function errorText(result) {
    const content = result && Array.isArray(result.content) ? result.content : []
    for (const c of content) {
      if (c && c.type === 'text' && typeof c.text === 'string') return c.text.slice(0, 300)
    }
    return null
  }

  function showDetails(id) {
    const token = ++state.detailsToken
    state.returnTo = id
    state.details = { status: 'loading', id: id }
    state.view = 'details'
    render()
    window.scrollTo(0, 0)
    callTool('get_home_details', { id: id }).then(function (result) {
      if (token !== state.detailsToken || state.view !== 'details') return
      const sc = result && result.structuredContent
      if (!sc || result.isError) {
        state.details = { status: 'error', id: id, error: errorText(result) || 'Details could not be loaded.' }
      } else {
        state.details = { status: 'ok', id: id, sc: sc, meta: widgetMeta(result) }
      }
      render()
    }, function (error) {
      if (token !== state.detailsToken || state.view !== 'details') return
      state.details = { status: 'error', id: id, error: error && error.message ? error.message : 'Details could not be loaded.' }
      render()
    })
  }

  function backToResults() {
    state.detailsToken++
    state.details = null
    state.view = 'search'
    render()
    const id = state.returnTo
    state.returnTo = null
    if (id) {
      const card = document.querySelector('[data-home-id="' + CSS.escape(id) + '"]')
      if (card) {
        card.scrollIntoView({ block: 'nearest' })
        const btn = card.querySelector('button')
        if (btn) btn.focus({ preventScroll: true })
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Rendering

  function render() {
    let content
    try {
      if (state.view === 'search' && state.search) content = renderSearch(state.search.sc, state.search.meta)
      else if (state.view === 'details' && state.details) content = renderDetails(state.details)
      else if (state.view === 'loading') content = h('p', { class: 'status' }, [h('span', { 'class': 'spinner', 'aria-hidden': 'true' }), 'Searching for homes…'])
      else if (state.view === 'error') content = messageBox('Nothing to show', state.error || 'Something went wrong.', true)
      else content = h('p', { class: 'status', text: state.hostSlow ? 'Waiting for the chat app…' : 'Waiting for search results…' })
    } catch (error) {
      content = messageBox('This result could not be shown', error && error.message ? error.message : String(error), true)
    }
    if (isOutdated()) app.replaceChildren(h('p', { class: 'update-notice', text: UPDATE_NOTICE }), content)
    else app.replaceChildren(content)
    app.setAttribute('aria-busy', state.view === 'loading' || (state.details && state.details.status === 'loading') ? 'true' : 'false')
    reportSize()
  }

  function messageBox(title, text, isError, extra) {
    return h('section', { class: 'message-box' + (isError ? ' error' : ''), role: isError ? 'alert' : null }, [
      h('h1', { text: title }),
      h('p', { text: text, style: 'margin-top:4px' }),
      extra || null
    ])
  }

  function imageSlot(image, address) {
    const slot = h('div', { class: 'media' })
    const placeholder = function () {
      const label = image && image.kind === 'placeholder' && image.label ? image.label : 'No photo available'
      return h('div', { class: 'ph' }, [
        svg(['M3 10.5 12 3l9 7.5', 'M5 9.5V20h14V9.5', 'M10 20v-6h4v6']),
        h('span', { text: label })
      ])
    }
    const url = image && (image.kind === 'street_view' || image.kind === 'photo') ? safeUrl(image.url) : null
    const fallbackLabel = image && image.kind === 'photo' ? 'Photo from web search' : 'Street view'
    if (!url) {
      slot.appendChild(placeholder())
      return slot
    }
    const img = h('img', {
      src: url,
      alt: (image.label || fallbackLabel) + (address ? ': ' + address : ''),
      loading: 'lazy',
      decoding: 'async',
      referrerpolicy: 'no-referrer'
    })
    img.addEventListener('error', function () {
      slot.replaceChildren(placeholder())
    })
    slot.appendChild(img)
    slot.appendChild(h('span', { class: 'caption', text: image.label || fallbackLabel }))
    return slot
  }

  function photosLink(url) {
    const safe = safeUrl(url)
    if (!safe) return null
    return h('a', {
      class: 'link-btn',
      href: safe,
      target: '_blank',
      rel: 'noopener noreferrer',
      onclick: function (event) {
        event.preventDefault()
        openLink(safe)
      }
    }, ['See photos', h('span', { 'aria-hidden': 'true', 'text': '↗' })])
  }

  // OpenStreetMap's licence (ODbL) asks for this credit wherever its data is shown: distances, place
  // names and quiet-street verdicts. The server sends it only when the measurements are real.
  const OSM_COPYRIGHT = 'https://www.openstreetmap.org/copyright'

  function mapSource(sc, meta) {
    const src = (sc && sc.map_data_source) || (meta && meta.map_source)
    return src && typeof src === 'object' ? src : null
  }

  function osmCredit(src) {
    if (!src) return null
    const url = safeUrl(src.url) || OSM_COPYRIGHT
    return h('p', { class: 'muted small credit' }, [
      'Map data ',
      h('a', {
        href: url,
        target: '_blank',
        rel: 'noopener noreferrer',
        onclick: function (event) {
          event.preventDefault()
          openLink(url)
        }
      }, '© OpenStreetMap contributors')
    ])
  }

  function usesMapData(report) {
    const ids = report.scored.concat(report.unverified).map(c => c.id)
    return ids.some(id => /^(?:nice:)?(?:near:|quiet_street$)/.test(id))
  }

  // ---- map ----
  // A small slippy map: tile images from the server-named tile URL, numbered pins for the homes on
  // show, drag to pan, buttons to zoom. No library, so the widget stays one self-contained file.

  const TILE = 256
  const MAP_ZOOM = { min: 3, max: 18, single: 14 }
  // Survives a re-render (details and back) while the same homes are shown.
  const mapView = { key: null, zoom: 0, cx: 0, cy: 0 }

  function tileTemplate(map) {
    const url = map && typeof map.tile_url === 'string' ? map.tile_url : ''
    if (!/^https:\/\/|^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])[:/]/.test(url)) return null
    return url.includes('{z}') && url.includes('{x}') && url.includes('{y}') ? url : null
  }

  function worldX(lon, zoom) {
    return (lon + 180) / 360 * TILE * Math.pow(2, zoom)
  }

  function worldY(lat, zoom) {
    const r = Math.max(-85.05, Math.min(85.05, lat)) * Math.PI / 180
    return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * TILE * Math.pow(2, zoom)
  }

  function mapPoints(homes, metaById) {
    const points = []
    homes.forEach(function (home, i) {
      const m = metaById[home.id] || {}
      const lat = isNum(home.latitude) ? home.latitude : m.latitude
      const lon = isNum(home.longitude) ? home.longitude : m.longitude
      if (isNum(lat) && isNum(lon) && Math.abs(lat) <= 85 && Math.abs(lon) <= 180) points.push({ n: i + 1, home: home, lat: lat, lon: lon })
    })
    return points
  }

  // The closest zoom at which every pin fits inside the frame with room for the pin itself.
  function fitView(points, width, height) {
    const lats = points.map(p => p.lat)
    const lons = points.map(p => p.lon)
    const box = { n: Math.max.apply(null, lats), s: Math.min.apply(null, lats), e: Math.max.apply(null, lons), w: Math.min.apply(null, lons) }
    let zoom = MAP_ZOOM.single
    if (box.n !== box.s || box.e !== box.w) {
      zoom = MAP_ZOOM.max
      while (zoom > MAP_ZOOM.min) {
        const w = worldX(box.e, zoom) - worldX(box.w, zoom)
        const hgt = worldY(box.s, zoom) - worldY(box.n, zoom)
        if (w <= Math.max(40, width - 72) && hgt <= Math.max(40, height - 96)) break
        zoom--
      }
    }
    return {
      zoom: zoom,
      cx: (worldX(box.w, zoom) + worldX(box.e, zoom)) / 2,
      // A little above centre, because a pin stands above its point.
      cy: (worldY(box.n, zoom) + worldY(box.s, zoom)) / 2 - 12
    }
  }

  function focusCard(id) {
    const card = document.querySelector('.card[data-home-id="' + CSS.escape(id) + '"]')
    if (!card) return
    card.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    card.classList.add('card-focus')
    setTimeout(function () {
      card.classList.remove('card-focus')
    }, 2200)
    const btn = card.querySelector('button')
    if (btn) btn.focus({ preventScroll: true })
  }

  function renderMap(points, map, rent) {
    const template = tileTemplate(map)
    if (!template || points.length === 0) return null

    const tilesEl = h('div', { 'class': 'map-tiles', 'aria-hidden': 'true' })
    const pinsEl = h('ul', { class: 'map-pins' })
    const tiles = new Map()
    const key = points.map(p => p.home.id).join('|')
    let width = 0
    let height = 0

    const pins = points.map(function (p) {
      const label = 'Home ' + p.n + ': ' + fmtPrice(p.home.price, rent) + ', ' + p.home.address
      const btn = h('button', {
        'type': 'button',
        'class': 'map-pin',
        'aria-label': label,
        'title': label,
        'onclick': function () {
          if (!dragged) focusCard(p.home.id)
        }
      }, h('span', { text: String(p.n) }))
      const li = h('li', null, btn)
      pinsEl.appendChild(li)
      return { p: p, el: li }
    })

    function draw() {
      if (width === 0) return
      const zoom = mapView.zoom
      const count = Math.pow(2, zoom)
      const left = mapView.cx - width / 2
      const top = mapView.cy - height / 2
      const wanted = new Set()
      for (let ty = Math.floor(top / TILE); ty <= Math.floor((top + height) / TILE); ty++) {
        if (ty < 0 || ty >= count) continue
        for (let tx = Math.floor(left / TILE); tx <= Math.floor((left + width) / TILE); tx++) {
          const id = zoom + '/' + tx + '/' + ty
          wanted.add(id)
          let img = tiles.get(id)
          if (!img) {
            img = h('img', { alt: '', draggable: 'false', decoding: 'async' })
            img.onerror = function () {
              img.style.visibility = 'hidden'
            }
            img.src = template.split('{z}').join(String(zoom)).split('{x}').join(String(((tx % count) + count) % count)).split('{y}').join(String(ty))
            tiles.set(id, img)
            tilesEl.appendChild(img)
          }
          img.style.transform = 'translate(' + Math.round(tx * TILE - left) + 'px,' + Math.round(ty * TILE - top) + 'px)'
        }
      }
      tiles.forEach(function (img, id) {
        if (!wanted.has(id)) {
          img.remove()
          tiles.delete(id)
        }
      })
      for (const pin of pins) {
        const x = worldX(pin.p.lon, zoom) - left
        const y = worldY(pin.p.lat, zoom) - top
        pin.el.style.transform = 'translate(' + Math.round(x) + 'px,' + Math.round(y) + 'px)'
        pin.el.hidden = x < -20 || y < -4 || x > width + 20 || y > height + 40
      }
      // aria-disabled, not disabled: a disabled button would drop keyboard focus to the page.
      zoomIn.setAttribute('aria-disabled', zoom >= MAP_ZOOM.max ? 'true' : 'false')
      zoomOut.setAttribute('aria-disabled', zoom <= MAP_ZOOM.min ? 'true' : 'false')
    }

    function setZoom(next) {
      const zoom = Math.max(MAP_ZOOM.min, Math.min(MAP_ZOOM.max, next))
      if (zoom === mapView.zoom) return
      const scale = Math.pow(2, zoom - mapView.zoom)
      mapView.cx *= scale
      mapView.cy *= scale
      mapView.zoom = zoom
      draw()
    }

    const zoomIn = h('button', { 'type': 'button', 'aria-label': 'Zoom in', 'text': '+', 'onclick': () => setZoom(mapView.zoom + 1) })
    const zoomOut = h('button', { 'type': 'button', 'aria-label': 'Zoom out', 'text': '−', 'onclick': () => setZoom(mapView.zoom - 1) })
    const creditUrl = safeUrl(map.credit_url) || OSM_COPYRIGHT
    const credit = h('a', {
      class: 'map-credit',
      href: creditUrl,
      target: '_blank',
      rel: 'noopener noreferrer',
      onclick: function (event) {
        event.preventDefault()
        openLink(creditUrl)
      }
    }, typeof map.credit === 'string' && map.credit ? map.credit : '© OpenStreetMap contributors')

    const frame = h('div', { 'class': 'map-frame', 'tabindex': '0', 'role': 'group', 'aria-label': 'Map. Arrow keys move it, plus and minus zoom.' }, [tilesEl, pinsEl, h('div', { class: 'map-zoom' }, [zoomIn, zoomOut]), credit])

    // Drag to pan. A drag that moved must not also count as a click on the pin it started on.
    let drag = null
    let dragged = false
    frame.addEventListener('pointerdown', function (event) {
      if (event.button !== 0 || event.target.closest('.map-zoom, .map-credit')) return
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, cx: mapView.cx, cy: mapView.cy }
      dragged = false
    })
    frame.addEventListener('pointermove', function (event) {
      if (!drag || event.pointerId !== drag.id) return
      const dx = event.clientX - drag.x
      const dy = event.clientY - drag.y
      if (!dragged && Math.abs(dx) + Math.abs(dy) < 5) return
      if (!dragged) {
        dragged = true
        frame.classList.add('dragging')
        try {
          frame.setPointerCapture(drag.id)
        } catch {
          // The pointer is already gone; the drag ends on the next event.
        }
      }
      mapView.cx = drag.cx - dx
      mapView.cy = drag.cy - dy
      draw()
    })
    function endDrag(event) {
      if (!drag || event.pointerId !== drag.id) return
      drag = null
      frame.classList.remove('dragging')
      // Let the click that follows this pointerup see `dragged`, then clear it.
      setTimeout(function () {
        dragged = false
      }, 0)
    }
    frame.addEventListener('pointerup', endDrag)
    frame.addEventListener('pointercancel', endDrag)
    frame.addEventListener('keydown', function (event) {
      const step = 64
      const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }
      if (moves[event.key]) {
        mapView.cx += moves[event.key][0]
        mapView.cy += moves[event.key][1]
        draw()
      } else if (event.key === '+' || event.key === '=') setZoom(mapView.zoom + 1)
      else if (event.key === '-' || event.key === '_') setZoom(mapView.zoom - 1)
      else return
      event.preventDefault()
    })
    frame.addEventListener('dblclick', function (event) {
      if (!event.target.closest('button, a')) setZoom(mapView.zoom + 1)
    })

    function measure() {
      const rect = frame.getBoundingClientRect()
      if (rect.width === 0 || (rect.width === width && rect.height === height)) return
      const first = width === 0
      width = rect.width
      height = rect.height
      if (first && mapView.key !== key) {
        const view = fitView(points, width, height)
        mapView.key = key
        mapView.zoom = view.zoom
        mapView.cx = view.cx
        mapView.cy = view.cy
      }
      draw()
    }
    if (typeof ResizeObserver === 'function') new ResizeObserver(measure).observe(frame)
    else setTimeout(measure, 0)

    return h('section', { 'class': 'map', 'aria-label': 'Map of the homes' }, [
      h('h2', { class: 'sr-only', text: 'Map' }),
      frame,
      h('p', { class: 'muted small', text: plural(pins.length, 'home', 'homes') + ' on the map. Select a pin to jump to its card.' })
    ])
  }

  // ---- search view ----

  function renderSearch(sc, meta) {
    if (sc.status === 'refused') return renderRefused(sc)
    if (sc.status === 'needs_clarification') return renderClarification(sc)

    const rent = (meta && meta.listing_type === 'rent') || isRentResult(sc)
    const homes = Array.isArray(sc.homes) ? sc.homes : []
    const report = sc.criteria_report || { applied: [], scored: [], unverified: [] }
    const metaById = {}
    if (meta && Array.isArray(meta.homes)) {
      for (const m of meta.homes) if (m && m.id) metaById[m.id] = m
    }

    const root = h('div', { class: 'stack' })
    root.appendChild(renderSearchHeader(sc, rent, homes.length))
    const notices = Array.isArray(sc.notices) ? sc.notices.filter(n => typeof n === 'string' && n) : []
    if (notices.length > 0) root.appendChild(h('ul', { class: 'notices' }, notices.map(n => h('li', { text: n }))))
    if (report.applied.length + report.scored.length + report.unverified.length > 0) root.appendChild(renderCriteria(report, sc.funnel))
    if (sc.funnel) root.appendChild(renderFunnel(sc.funnel, homes.length === 0))
    if (homes.length === 0) {
      if (sc.funnel && sc.funnel.fetched === 0) {
        root.appendChild(messageBox('No listings came back', 'The listings source had nothing for this area and price range, so no filter here removed anything. A wider area or a different price is the quickest way to see results.'))
      } else {
        root.appendChild(messageBox('No homes passed every filter', 'The steps above show which filter removed the most homes. Loosening that one is the quickest way to see results.'))
      }
    } else {
      const points = mapPoints(homes, metaById)
      const mapEl = renderMap(points, meta && meta.map, rent)
      const numbers = {}
      if (mapEl) {
        root.appendChild(mapEl)
        for (const p of points) numbers[p.home.id] = p.n
      }
      root.appendChild(h('section', { 'aria-label': 'Homes' }, [
        h('h2', { class: 'sr-only', text: 'Homes' }),
        h('ul', { class: 'cards' }, homes.map(home => renderCard(home, metaById[home.id], report, rent, numbers[home.id])))
      ]))
    }
    if (homes.length > 0 && report.scored.length > 0 && usesMapData(report)) {
      const credit = osmCredit(mapSource(sc, meta))
      if (credit) root.appendChild(credit)
    }
    return root
  }

  function isRentResult(sc) {
    const lines = sc.applied_filters && Array.isArray(sc.applied_filters.lines) ? sc.applied_filters.lines : []
    return lines.some(l => /for rent/i.test(l))
  }

  function renderSearchHeader(sc, rent, shown) {
    const total = isNum(sc.total_found) ? sc.total_found : shown
    const what = rent ? 'for rent' : 'for sale'
    let title
    if (total === 0) title = 'No homes ' + what + ' matched'
    else if (shown < total) title = 'Top ' + count.format(shown) + ' of ' + plural(total, 'home', 'homes') + ' ' + what
    else title = plural(total, 'home', 'homes') + ' ' + what
    const sub = []
    if (sc.capped) sub.push('Counts come from the first 500 listings only; narrow the area or price to see the rest.')
    const asOf = fmtDate(sc.data_as_of)
    if (asOf) sub.push('Listings as of ' + asOf + (sc.from_cache ? ', from saved results' : ''))
    return h('header', null, [
      h('div', { class: 'header' }, [
        h('h1', { text: title }),
        sc.synthetic_data ? h('span', { class: 'badge', text: 'Sample data', title: 'Made-up listings for development, not real homes' }) : null,
        sc.spend_cap_reached ? h('span', { class: 'badge grey', text: 'Saved listings only' }) : null
      ]),
      sub.length > 0 ? h('p', { class: 'muted small', text: sub.join(' · ') }) : null
    ])
  }

  function renderCriteria(report, funnel) {
    const softById = {}
    if (funnel && Array.isArray(funnel.soft)) for (const s of funnel.soft) softById[s.id] = s
    const groups = []
    if (report.applied.length > 0) {
      groups.push(chipGroup('Applied as filters', report.applied.map(function (c) {
        const where = c.ran_at === 'local' ? 'by this server' : 'by the listings source'
        return h('li', { class: 'chip applied', title: 'Filter applied ' + where }, [
          h('span', { 'class': 'mark', 'aria-hidden': 'true', 'text': '✓' }),
          h('span', { text: c.label })
        ])
      })))
    }
    if (report.scored.length > 0) {
      groups.push(chipGroup('Scored, never filtered', report.scored.map(function (c) {
        const s = softById[c.id]
        const total = s ? s.met + s.not_met + s.unknown : 0
        return h('li', { class: 'chip scored', title: (c.preference ? 'Nice to have. ' : '') + 'Used to rank homes; it removes none.' }, [
          h('span', { 'class': 'mark', 'aria-hidden': 'true', 'text': '★' }),
          h('span', { text: c.label + (c.preference ? ' (nice to have)' : '') }),
          s && total > 0 ? h('span', { class: 'where', text: '· ' + count.format(s.met) + ' of ' + count.format(total) }) : null
        ])
      })))
    }
    if (report.unverified.length > 0) {
      const byReason = new Map()
      for (const c of report.unverified) {
        const list = byReason.get(c.reason) || []
        list.push(c.label)
        byReason.set(c.reason, list)
      }
      const group = chipGroup('Not verified', report.unverified.map(function (c) {
        return h('li', { class: 'chip unverified', title: c.reason }, [
          h('span', { 'class': 'mark', 'aria-hidden': 'true', 'text': '?' }),
          h('span', { text: c.label + (c.preference ? ' (nice to have)' : '') })
        ])
      }))
      group.appendChild(h('ul', { class: 'reasons' }, Array.from(byReason.entries()).map(function (entry) {
        return h('li', { text: entry[1].join(', ') + ': ' + entry[0] })
      })))
      groups.push(group)
    }
    return h('section', { 'class': 'panel', 'aria-label': 'Criteria' }, [h('h2', { text: 'Your criteria' })].concat(groups))
  }

  function chipGroup(title, chips) {
    return h('div', { class: 'chip-group' }, [
      h('div', { class: 'chip-group-title', text: title }),
      h('ul', { class: 'chips' }, chips)
    ])
  }

  function pct(n, total) {
    if (!total) return '0%'
    return Math.max(0, Math.min(100, (n / total) * 100)).toFixed(1) + '%'
  }

  function renderFunnel(funnel, open) {
    const fetched = isNum(funnel.fetched) ? funnel.fetched : 0
    const hard = Array.isArray(funnel.hard) ? funnel.hard : []
    const soft = Array.isArray(funnel.soft) ? funnel.soft : []
    const passed = hard.length > 0 ? hard[hard.length - 1].remaining : fetched
    let narrowest = -1
    let mostRemoved = 0
    hard.forEach(function (step, i) {
      if (step.removed > mostRemoved) {
        mostRemoved = step.removed
        narrowest = i
      }
    })

    const rows = [funnelRow('Listings fetched', fetched, fetched, null, false)]
    hard.forEach(function (step, i) {
      const notes = []
      notes.push(step.removed > 0 ? count.format(step.removed) + ' removed' : 'none removed')
      notes.push(step.ran_at === 'local' ? 'checked by this server' : 'filtered by the listings source')
      if (step.missing_removed > 0) notes.push(count.format(step.missing_removed) + ' lacked this value')
      if (step.unknown_kept > 0) notes.push(count.format(step.unknown_kept) + ' kept with no value listed')
      rows.push(funnelRow(step.label, step.remaining, fetched, notes.join(' · '), i === narrowest))
    })

    const body = h('div', { class: 'funnel-body' }, rows)
    if (soft.length > 0) {
      body.appendChild(h('p', { class: 'funnel-sub', text: 'Of the ' + plural(passed, 'home', 'homes') + ' left, how many meet each scored criterion' }))
      for (const s of soft) {
        const total = s.met + s.not_met + s.unknown
        body.appendChild(h('div', { class: 'funnel-row' }, [
          h('span', { class: 'label', text: s.label + (s.preference ? ' (nice to have)' : '') }),
          h('span', { class: 'count', text: count.format(s.met) }),
          h('div', { 'class': 'bar', 'role': 'img', 'aria-label': s.met + ' meet, ' + s.not_met + ' do not, ' + s.unknown + ' unknown' }, [
            h('span', { class: 'met', style: 'width:' + pct(s.met, total) }),
            h('span', { class: 'no', style: 'width:' + pct(s.not_met, total) }),
            h('span', { class: 'unk', style: 'width:' + pct(s.unknown, total) })
          ]),
          h('span', { class: 'note', text: count.format(s.met) + ' yes · ' + count.format(s.not_met) + ' no · ' + count.format(s.unknown) + ' unknown' })
        ]))
      }
    }

    const summary = count.format(fetched) + ' fetched → ' + plural(passed, 'match', 'matches')
    const details = h('details', { class: 'funnel panel' }, [
      h('summary', null, [h('span', { text: 'How the search narrowed' }), h('span', { class: 'muted small', text: summary })]),
      body
    ])
    // Open by default when there is room, or when it explains an empty result.
    if (open || window.innerWidth >= 560) details.open = true
    return details
  }

  function funnelRow(label, n, total, note, narrowest) {
    return h('div', { class: 'funnel-row' + (narrowest ? ' narrowest' : '') }, [
      h('span', { class: 'label', text: label }),
      h('span', { class: 'count', text: count.format(n) }),
      h('div', { 'class': 'bar', 'aria-hidden': 'true' }, [h('span', { class: 'fill', style: 'width:' + pct(n, total) })]),
      note ? h('span', { class: 'note', text: note + (narrowest ? ' · narrowed the most' : '') }) : null
    ])
  }

  function homeCriterionChip(home, id, label) {
    let cls = null
    let mark = ''
    if (home.matched && home.matched.indexOf(id) >= 0) {
      cls = 'met'
      mark = '✓'
    } else if (home.missed && home.missed.indexOf(id) >= 0) {
      cls = 'missed'
      mark = '✗'
    } else if (home.unknown && home.unknown.indexOf(id) >= 0) {
      cls = 'unknown'
      mark = '?'
    }
    if (!cls) return null
    let text = label
    const near = /^(?:nice:)?near:(.+)$/.exec(id)
    if (near) {
      const d = Array.isArray(home.distances) ? home.distances.find(x => x.kind === near[1]) : null
      const miles = d ? fmtMiles(d.miles) : null
      text = placeName(near[1]) + ' ' + (miles || 'none found')
    } else if (/^(?:nice:)?quiet_street$/.test(id)) {
      text = cls === 'met' ? 'Quiet street' : cls === 'missed' ? 'Not a quiet street' : 'Street unknown'
    }
    const verdict = cls === 'met' ? 'meets' : cls === 'missed' ? 'misses' : 'unknown'
    return h('li', { class: 'chip ' + cls, title: label + ': ' + verdict }, [
      h('span', { 'class': 'mark', 'aria-hidden': 'true', 'text': mark }),
      h('span', { class: 'sr-only', text: verdict + ': ' }),
      h('span', { text: text })
    ])
  }

  function renderCard(home, meta, report, rent, pinNumber) {
    const chips = report.scored.map(c => homeCriterionChip(home, c.id, c.label)).filter(Boolean)
    const facts = factsLine(home)
    const type = typeLine(home)
    return h('li', { 'class': 'card', 'data-home-id': home.id }, [
      imageSlot(meta && meta.image, home.address),
      h('div', { class: 'card-body' }, [
        h('div', { class: 'price-line' }, [
          pinNumber ? h('span', { class: 'pin-num', title: 'Pin ' + pinNumber + ' on the map' }, [h('span', { class: 'sr-only', text: 'Map pin ' }), String(pinNumber)]) : null,
          h('span', { class: 'price', text: fmtPrice(home.price, rent) }),
          home.stretch_price ? h('span', { class: 'badge', text: 'Stretch price', title: 'Above your maximum, within your stretch ceiling' }) : null
        ]),
        facts ? h('div', { class: 'facts', text: facts }) : null,
        h('div', { class: 'address', text: home.address }),
        type ? h('div', { class: 'muted small', text: type }) : null,
        chips.length > 0 ? h('ul', { 'class': 'chips', 'aria-label': 'Scored criteria' }, chips) : null,
        home.why ? h('p', { class: 'why', text: home.why }) : null,
        h('div', { class: 'actions' }, [
          h('button', {
            'type': 'button',
            'class': 'primary',
            'aria-label': 'Details for ' + home.address,
            'onclick': function () {
              showDetails(home.id)
            }
          }, 'Details'),
          meta ? photosLink(meta.photos_url) : null
        ])
      ])
    ])
  }

  function renderRefused(sc) {
    return messageBox('Search not run', sc.message || 'This search could not be run.', false)
  }

  function renderClarification(sc) {
    const problems = Array.isArray(sc.location_problems) ? sc.location_problems : []
    const extra = h('div', null, problems.map(function (p) {
      const candidates = Array.isArray(p.candidates) ? p.candidates : []
      return h('div', { style: 'margin-top:10px' }, [
        h('h3', { text: '“' + p.input + '”' }),
        p.message ? h('p', { class: 'muted small', text: p.message }) : null,
        candidates.length > 0
          ? h('ul', { class: 'candidates' }, candidates.map(function (c) {
              const label = c.label || [c.city, c.state].filter(Boolean).join(', ')
              if (!canSendMessage()) return h('li', { class: 'chip unverified', text: label })
              return h('li', null, h('button', {
                type: 'button',
                onclick: function (event) {
                  const btn = event.currentTarget
                  btn.disabled = true
                  sendMessage('I meant ' + label + ' for "' + p.input + '". Please search again with that.').then(null, function () {
                    btn.disabled = false
                  })
                }
              }, label))
            }))
          : null
      ])
    }))
    // The server's message is written for the model; with town choices, say it plainly here.
    if (sc.reason === 'location' && problems.length > 0) {
      const lead = canSendMessage() ? 'More than one place matches. Pick one and the search runs again.' : 'More than one place matches. Say which one in the chat.'
      return messageBox('Which place did you mean?', lead, false, extra)
    }
    return messageBox('One question first', sc.message || 'The search needs one more detail.', false, extra)
  }

  // ---- details view ----

  function renderDetails(d) {
    const root = h('div', { class: 'stack details' })
    if (state.search) {
      root.appendChild(h('div', null, h('button', { type: 'button', class: 'plain', onclick: backToResults }, '← Back to results')))
    }
    if (d.status === 'loading') {
      root.appendChild(h('p', { class: 'status' }, [h('span', { 'class': 'spinner', 'aria-hidden': 'true' }), 'Loading home details…']))
      return root
    }
    if (d.status === 'error') {
      root.appendChild(messageBox('Details could not be loaded', d.error, true, h('div', { style: 'margin-top:8px' }, h('button', {
        type: 'button',
        onclick: function () {
          showDetails(d.id)
        }
      }, 'Try again'))))
      return root
    }
    const sc = d.sc
    if (sc.status === 'not_found' || !sc.home) {
      root.appendChild(messageBox('Home not found', sc.message || 'This home is no longer in the recent results.', false))
      return root
    }
    const home = sc.home
    const meta = d.meta || {}
    const rent = state.search ? ((state.search.meta && state.search.meta.listing_type === 'rent') || isRentResult(state.search.sc)) : /rental/i.test(home.listing_kind || '') || /rental/i.test((home.price_history[0] || {}).event || '')

    root.appendChild(imageSlot(meta.image, home.address))
    const facts = factsLine(home)
    root.appendChild(h('header', { class: 'details-head' }, [
      h('div', { class: 'price-line' }, [
        h('h1', { class: 'price', text: fmtPrice(home.price, rent) }),
        sc.synthetic_data ? h('span', { class: 'badge', text: 'Sample data' }) : null,
        home.status ? h('span', { class: 'badge grey', text: home.status }) : null
      ]),
      facts ? h('div', { class: 'facts', text: facts }) : null,
      h('div', { class: 'address', text: home.address }),
      h('div', { class: 'actions' }, [photosLink(meta.photos_url)])
    ]))

    const notices = Array.isArray(sc.notices) ? sc.notices : []
    if (notices.length > 0) root.appendChild(h('ul', { class: 'notices' }, notices.map(n => h('li', { text: n }))))

    const rows = [
      ['Property type', home.property_type],
      ['Year built', home.year_built],
      ['Lot size', isNum(home.lot_size) ? count.format(home.lot_size) + ' sq ft' : null],
      ['HOA', isNum(home.hoa_fee) ? fmtMoney(home.hoa_fee) + '/mo' : null],
      ['Listing type', home.listing_kind],
      ['Listed', fmtDate(home.listed_date)],
      ['Days on market', isNum(home.days_on_market) ? count.format(home.days_on_market) : null],
      ['County', home.county],
      ['MLS', [home.mls_name, home.mls_number ? '#' + home.mls_number : null].filter(Boolean).join(' ') || null],
      ['Data as of', fmtDate(home.data_as_of)]
    ]
    const cols = h('div', { class: 'cols' })
    cols.appendChild(panel('Listing', definitionList(rows)))
    cols.appendChild(panel('Nearby', renderNearby(home, mapSource(sc, meta))))
    root.appendChild(cols)

    if (Array.isArray(home.price_history) && home.price_history.length > 0) {
      root.appendChild(panel('Price history', h('table', null, [
        h('thead', null, h('tr', null, [h('th', { text: 'Date' }), h('th', { text: 'Event' }), h('th', { class: 'num', text: 'Price' })])),
        h('tbody', null, home.price_history.map(e => h('tr', null, [
          h('td', { text: fmtDate(e.date) || '' }),
          h('td', { text: e.event || '' }),
          h('td', { class: 'num', text: fmtMoney(e.price) || '' })
        ])))
      ])))
    }

    const contacts = [contactBlock('Agent', home.listing_agent), contactBlock('Office', home.listing_office)].filter(Boolean)
    if (contacts.length > 0) root.appendChild(panel('Listed by', h('div', { class: 'cols' }, contacts)))
    return root
  }

  function panel(title, body) {
    return h('section', { class: 'panel' }, [h('h2', { text: title }), body])
  }

  function definitionList(rows) {
    const dl = h('dl', { class: 'facts-list' })
    for (const row of rows) {
      if (row[1] === null || row[1] === undefined || row[1] === '') continue
      dl.appendChild(h('dt', { text: row[0] }))
      dl.appendChild(h('dd', { text: String(row[1]) }))
    }
    return dl
  }

  function renderNearby(home, src) {
    const rows = (Array.isArray(home.nearby) ? home.nearby : []).map(function (n) {
      let value
      if (n.status === 'measured') value = (fmtMiles(n.miles) || '') + (n.name ? ' · ' + n.name : '')
      else if (n.status === 'none_nearby') value = 'None within 2 mi'
      else value = 'Not measured'
      return [placeName(n.kind), value]
    })
    const q = home.quiet_street
    if (q) {
      const parts = [q.quiet ? 'Quiet street' : 'Not a quiet street']
      if (q.road_class) parts.push(q.road_class + ' road')
      if (q.miles_to_major_road === 0) parts.push('on a major road')
      else if (isNum(q.miles_to_major_road)) parts.push(fmtMiles(q.miles_to_major_road) + ' to a major road')
      rows.push(['Street', parts.join(' · ')])
    } else {
      rows.push(['Street', 'Not measured'])
    }
    return h('div', null, [definitionList(rows), h('p', { class: 'muted small', style: 'margin-top:6px', text: 'Straight-line distances.' }), osmCredit(src)])
  }

  function contactBlock(title, c) {
    if (!c) return null
    const site = safeUrl(c.website)
    return h('div', null, [
      h('h3', { text: title }),
      c.name ? h('div', { text: c.name }) : null,
      c.phone ? h('div', { class: 'muted', text: fmtPhone(c.phone) }) : null,
      c.email ? h('div', { class: 'muted', text: c.email }) : null,
      site
        ? h('div', null, h('button', {
            type: 'button',
            class: 'plain',
            onclick: function () {
              openLink(site)
            }
          }, 'Website ↗'))
        : null
    ])
  }

  render()
  connect()
})()
