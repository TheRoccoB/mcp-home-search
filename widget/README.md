# Widget

The view ChatGPT and Claude show for `search_homes` and `get_home_details` results. A search result
reads, top to bottom:

1. The heading ("5 homes for sale", "Listings as of …") and notices, with room above it.
2. One line naming every criterion that was not verified, with a short reason and a "Details
   below" link that opens the section in 5. An unverified criterion is never only in that section.
   When the listings service failed for part of a multi-place search, a "Partial results" line too.
3. The map, a numbered pin per home. A pin scrolls to its card and highlights it.
4. The homes: one row of fixed-width cards that scrolls sideways (scroll snap, previous/next buttons,
   "1–2 of 5", the next card peeking in; the row takes focus and scrolls with the arrow keys, and a
   vertical wheel or swipe still scrolls the chat). "Show all N" switches to the grid, "Show as a
   row" or "Show fewer" back.
5. "How this search was performed", collapsed: a button with `aria-expanded` holding the criteria
   chips (applied, scored, not verified with reasons), the funnel, and a small version line
   ("Widget v8 · server c3b5ad7"; "server unknown" when the server does not know its commit).

The open section and the row/grid choice are remembered while the widget lives (details and back
included). When every listings request failed (`status: "listings_unavailable"`), the view is only
"The listings service did not answer … Try again in a minute": no counts, no funnel, no advice to
widen the area. Also: a details view and a "see photos" link. Vanilla JS, no dependencies. The map is the widget's own small tile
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
  `widget_version` (the server's `<N>`) and `server_commit` (the short `GIT_SHA` the image was built
  with, or null) in its widget `_meta`; a widget built as an older version
  shows a short notice at the top asking the user to refresh the tools. Widgets before v7 lack
  this check.
- `dev/harness.html`: a dev-only page that acts as the host (MCP Apps bridge) and feeds the widget
  results from the synthetic fixtures. Run `pnpm widget:harness` and open http://127.0.0.1:5179/.
  Query options: `scenario`, `theme=light|dark`, `width`, `images=off|on|broken`, `photos=1`,
  `bridge=none`, `server_version=newer|older|none` (the version results name, to show or hide the
  update notice), `commit=<hex>` (the server commit results name; none by default),
  `listings=fail|partial` (every listings request fails, or all but the first). Scenarios
  `source-down` and `source-partial` use the last two.
- `pnpm widget:check` runs the harness in headless Chromium and checks every scenario in both themes
  at 360px and 760px (rendering, console and CSP errors, sideways scrolling, contrast, reported
  height, room above the heading, and again with "How this search was performed" open), plus the
  details, photos, back, image fallback, town choice, theme switch, update notice and no-host
  paths, and the layout: order, the disclosure (keyboard, height, remembered), the row (buttons,
  arrow keys, pin to card, vertical scroll not trapped), show all and back, the version line with
  and without a commit, and the listings service failing for all or part of a search. It needs a local Chromium (`--chromium <path>` or `CHROMIUM_PATH`, else /usr/bin/chromium).

Images: Street View is off by default, so every home shows a placeholder. The image slot already
takes a URL from the server's own route (`/img/streetview/:id`, `src/images.ts`), used only when
`STREET_VIEW_ENABLED=true` and `PUBLIC_BASE_URL` is set; that origin is then added to the widget's
CSP. The route itself is a stub (404 off, 501 on) until the Google call, its counter and cap exist.
