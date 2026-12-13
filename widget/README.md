# Widget

The view ChatGPT and Claude show for `search_homes` and `get_home_details` results: a map with a numbered
pin per home, result cards, criteria chips (applied, scored, not verified), the funnel, a details
view and a "see photos" link. Vanilla JS, no dependencies. The map is the widget's own small tile
map (pan by dragging, zoom with the buttons); its tile images, from the server `MAP_TILE_URL`
names, are the only thing the widget loads from the network.

- `src/`: the sources. Edit these.
- `widget.html`: the built, self-contained file the server serves as `ui://widget/homes-v<N>.html`.
  Built by `pnpm widget:build`, which also bumps `<N>` in `version.json` when the output changes
  and stamps `<N>` into the widget (`'__WIDGET_VERSION__'` in `widget.js`).
- Older addresses: hosts snapshot the tool list, widget address included, until the user refreshes
  it. The server therefore answers `resources/read` for `homes-v1` up to `homes-v<N>` with the
  current widget (a resource template in `src/widget.ts`); `resources/list` and the tools' `_meta`
  name only the current address. Each `search_homes` and `get_home_details` result also carries
  `widget_version` (the server's `<N>`) in its widget `_meta`; a widget built as an older version
  shows a short notice at the top asking the user to refresh the tools. Widgets before v7 lack
  this check.
- `dev/harness.html`: a dev-only page that acts as the host (MCP Apps bridge) and feeds the widget
  results from the synthetic fixtures. Run `pnpm widget:harness` and open http://127.0.0.1:5179/.
  Query options: `scenario`, `theme=light|dark`, `width`, `images=off|on|broken`, `photos=1`,
  `bridge=none`, `server_version=newer|older|none` (the version results name, to show or hide the
  update notice).
- `pnpm widget:check` runs the harness in headless Chromium and checks every scenario in both themes
  at 360px and 760px (rendering, console and CSP errors, sideways scrolling, contrast, reported
  height), plus the details, photos, back, image fallback, town choice, theme switch, update
  notice and no-host paths. It needs a local Chromium (`--chromium <path>` or `CHROMIUM_PATH`, else /usr/bin/chromium).

Images: Street View is off by default, so every home shows a placeholder. The image slot already
takes a URL from the server's own route (`/img/streetview/:id`, `src/images.ts`), used only when
`STREET_VIEW_ENABLED=true` and `PUBLIC_BASE_URL` is set; that origin is then added to the widget's
CSP. The route itself is a stub (404 off, 501 on) until the Google call, its counter and cap exist.
