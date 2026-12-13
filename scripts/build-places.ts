// Builds the places file (places.sqlite) the server answers "near a park", "quiet street" and the
// other map criteria from. Run by the maintainer on a laptop, never by tests or the server:
//
//   pnpm places:build --work ~/places-build                       # whole US (about 12.5 GB download)
//   pnpm places:build --work ~/places-build --region us/california  # one state
//   pnpm places:build --work ~/places-build --region us/california,us/oregon,us/nevada
//
// Options:
//   --work <dir>     scratch directory for downloads and intermediate files (required; keep it
//                    outside the repo). Re-running resumes: finished steps are skipped and
//                    downloads continue where they stopped.
//   --region <paths> Geofabrik region paths, comma-separated (default "us", the whole country;
//                    e.g. "us/california" or "us/california,us/oregon"). Adding states later is a
//                    rebuild with a longer list: the file records what it covers (meta "coverage",
//                    and a coverage table of cells with roads), and homes elsewhere are "not
//                    verified: map data covers <regions> only". NCES schools are always nationwide.
//   --out <file>     where to write the result (default <work>/places.sqlite).
//   --no-nces        skip the NCES school lists (schools then come from OpenStreetMap only).
//   --yes            start the downloads without asking (the plan is printed either way).
//
// Data sources (all open data, no keys):
//   - OpenStreetMap, from Geofabrik's extracts (download.geofabrik.de), checked against their .md5.
//     ODbL 1.0: "© OpenStreetMap contributors". Every kind in src/enrich/kinds.ts, and roads.
//   - NCES EDGE school geocodes (nces.ed.gov): public schools and private schools, as points.
//     US government work, public domain. Added as kind "school" next to OpenStreetMap's schools.
//
// Tools: curl and unzip, and osmium-tool. When osmium is not installed, Docker is used to build a
// small image with it (scripts/places/osmium.Dockerfile); nothing is installed on the host.
// The data never goes in git. Copy the result to the server with scripts/upload-places.sh.
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import {
  HOME_ROAD_CLASSES,
  PLACE_KINDS,
  PlacesWriter,
  kindsForTags,
  osmiumPlaceFilters,
  simplifyLine,
  type LatLon,
  type PlaceKind
} from '../src/enrich/index.js'

const GEOFABRIK = 'https://download.geofabrik.de/north-america'
const NCES = {
  public: { year: '2024-25', url: 'https://nces.ed.gov/programs/edge/data/EDGE_GEOCODE_PUBLICSCH_2425.zip', idField: 'NCESSCH' },
  private: { year: '2023-24', url: 'https://nces.ed.gov/programs/edge/data/EDGE_GEOCODE_PRIVATESCH_2324.zip', idField: 'PPIN' }
} as const
/** Tolerances for simplifying geometry, in meters: distances are off by at most this much. */
const ROAD_SIMPLIFY_M = 5
const OUTLINE_SIMPLIFY_M = 10
const OSMIUM_IMAGE = 'places-osmium:local'
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')

interface Args {
  work: string
  /** Geofabrik region paths, such as ["us/california"] or ["us/california", "us/oregon"]. */
  regions: string[]
  out: string
  nces: boolean
  yes: boolean
}

function parseArgs(argv: string[]): Args {
  const get = (name: string) => {
    const i = argv.indexOf(name)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const workArg = get('--work')
  if (!workArg) fail('--work <dir> is required (a scratch directory outside the repo, with room for the download times three)')
  const work = resolve(workArg.replace(/^~(?=$|\/)/, homedir()))
  if (work === REPO || work.startsWith(REPO + '/')) fail(`--work must be outside the repo (${REPO}): the data never goes in git`)
  const regions = (get('--region') ?? 'us').split(',').map(r => r.trim().replace(/^\/+|\/+$/g, '')).filter(r => r.length > 0)
  for (const region of regions) {
    if (!/^[a-z0-9-]+(\/[a-z0-9-]+)*$/.test(region)) fail(`--region looks wrong: ${region}`)
  }
  if (new Set(regions.map(r => basename(r))).size !== regions.length) fail('--region: two regions with the same name')
  return {
    work,
    regions,
    out: resolve(get('--out') ?? join(work, 'places.sqlite')),
    nces: !argv.includes('--no-nces'),
    yes: argv.includes('--yes')
  }
}

function fail(message: string): never {
  console.error(`build-places: ${message}`)
  process.exit(1)
}

const log = (message: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${message}`)
const gb = (bytes: number) => `${(bytes / 1e9).toFixed(2)} GB`

// ---------------------------------------------------------------------------------------------
// Tools

function has(command: string, args: string[] = ['--version']): boolean {
  return spawnSync(command, args, { stdio: 'ignore' }).status === 0
}

interface Osmium {
  /** The command line to run osmium with the given arguments, in the work directory. */
  argv(args: string[]): string[]
  label: string
}

function findOsmium(work: string): Osmium {
  if (has('osmium')) {
    return { argv: args => ['osmium', ...args], label: 'local osmium' }
  }
  if (!has('docker')) {
    fail('osmium-tool is needed. Install it (Debian/Ubuntu: osmium-tool; Arch: osmium-tool; macOS: brew install osmium-tool) or install Docker, which this script uses to run it without installing anything.')
  }
  log(`osmium not installed: building ${OSMIUM_IMAGE} with Docker (scripts/places/osmium.Dockerfile)`)
  const built = spawnSync('docker', ['build', '-q', '-t', OSMIUM_IMAGE, '-f', join(REPO, 'scripts/places/osmium.Dockerfile'), join(REPO, 'scripts/places')], { stdio: 'inherit' })
  if (built.status !== 0) fail('docker build of the osmium image failed')
  const uid = process.getuid?.() ?? 1000
  const gid = process.getgid?.() ?? 1000
  return {
    argv: args => ['docker', 'run', '--rm', '-i', '--user', `${uid}:${gid}`, '-v', `${work}:/work`, '-w', '/work', OSMIUM_IMAGE, 'osmium', ...args],
    label: `osmium in Docker (${OSMIUM_IMAGE})`
  }
}

function run(argv: string[], cwd: string): string {
  const r = spawnSync(argv[0]!, argv.slice(1), { cwd, encoding: 'utf8', maxBuffer: 1 << 26 })
  if (r.status !== 0) fail(`${argv.slice(0, 3).join(' ')} ... failed:\n${r.stderr}`)
  return r.stdout
}

// ---------------------------------------------------------------------------------------------
// Downloads

interface Download {
  url: string
  file: string
  /** Bytes, from a HEAD request. */
  size: number
}

function headSize(url: string): number {
  const out = run(['curl', '-sSfIL', url], process.cwd())
  const lengths = [...out.matchAll(/^content-length:\s*(\d+)/gim)].map(m => Number(m[1]))
  const size = lengths.at(-1)
  if (!size) fail(`no size for ${url}`)
  return size
}

function download(d: Download, work: string): void {
  const path = join(work, d.file)
  if (existsSync(path) && statSync(path).size === d.size) {
    log(`have ${d.file} (${gb(d.size)})`)
    return
  }
  log(`downloading ${d.url} (${gb(d.size)}), resumable`)
  const r = spawnSync('curl', ['-fL', '-C', '-', '--retry', '5', '--retry-delay', '10', '-o', path, d.url], { stdio: 'inherit' })
  if (r.status !== 0) fail(`download failed (re-run to resume): ${d.url}`)
  const got = statSync(path).size
  if (got !== d.size) fail(`${d.file} is ${got} bytes, expected ${d.size}; delete it if the server's file changed, then re-run`)
}

async function sha256Of(path: string, algorithm = 'sha256'): Promise<string> {
  const hash = createHash(algorithm)
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

// ---------------------------------------------------------------------------------------------
// Steps: each writes its output under a temporary name and renames it when done, so an
// interrupted run leaves no half-written file that a re-run would trust.

function step(work: string, output: string, what: string, make: (tmp: string) => void): void {
  const path = join(work, output)
  if (existsSync(path)) {
    log(`have ${output} (${what})`)
    return
  }
  const tmp = `${output}.partial${output.endsWith('.pbf') ? '.osm.pbf' : ''}`
  rmSync(join(work, tmp), { force: true })
  const started = Date.now()
  log(`${what}...`)
  make(tmp)
  renameSync(join(work, tmp), path)
  log(`${what}: done in ${Math.round((Date.now() - started) / 1000)} s (${gb(statSync(path).size)})`)
}

/** Streams `osmium export` (GeoJSON sequence) line by line into `onFeature`. */
async function exportFeatures(osmium: Osmium, work: string, input: string, config: string, onFeature: (f: Feature) => void): Promise<number> {
  const argv = osmium.argv(['export', input, '-c', config, '-f', 'geojsonseq', '-x', 'print_record_separator=false', '-o', '-'])
  const child = spawn(argv[0]!, argv.slice(1), { cwd: work, stdio: ['ignore', 'pipe', 'inherit'] })
  const exited = new Promise<number | null>(done => child.on('close', done))
  let n = 0
  for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
    if (line.length === 0) continue
    onFeature(JSON.parse(line) as Feature)
    if (++n % 500_000 === 0) log(`  ${n.toLocaleString()} features`)
  }
  const code = await exited
  if (code !== 0) fail(`osmium export ${input} failed (exit ${code})`)
  return n
}

interface Feature {
  geometry: { type: string, coordinates: unknown } | null
  properties: Record<string, unknown>
}

type Pos = [number, number]
const toLatLon = (ring: Pos[]): LatLon[] => ring.map(([lon, lat]) => ({ lat, lon }))

/** Parts and whether they bound an area, from a GeoJSON geometry. */
function partsOf(geometry: Feature['geometry']): { point?: LatLon, parts?: LatLon[][], area: boolean } | undefined {
  if (!geometry) return undefined
  switch (geometry.type) {
    case 'Point': {
      const [lon, lat] = geometry.coordinates as Pos
      return { point: { lat, lon }, area: false }
    }
    case 'LineString':
      return { parts: [toLatLon(geometry.coordinates as Pos[])], area: false }
    case 'MultiLineString':
      return { parts: (geometry.coordinates as Pos[][]).map(toLatLon), area: false }
    case 'Polygon':
      return { parts: (geometry.coordinates as Pos[][]).map(toLatLon), area: true }
    case 'MultiPolygon':
      return { parts: (geometry.coordinates as Pos[][][]).flat().map(toLatLon), area: true }
    default:
      return undefined
  }
}

// ---------------------------------------------------------------------------------------------
// NCES: the school lists come as zipped shapefiles; the .dbf table holds the name and position.

function readDbf(path: string): Array<Record<string, string>> {
  const buf = readFileSync(path)
  const records = buf.readUInt32LE(4)
  const headerLength = buf.readUInt16LE(8)
  const recordLength = buf.readUInt16LE(10)
  const fields: Array<{ name: string, offset: number, length: number }> = []
  let offset = 1
  for (let p = 32; p < headerLength - 1 && buf[p] !== 0x0d; p += 32) {
    const name = buf.subarray(p, p + 11).toString('latin1').replace(/\0.*$/s, '')
    const length = buf[p + 16]!
    fields.push({ name, offset, length })
    offset += length
  }
  const cpg = path.replace(/\.dbf$/i, '.cpg')
  const encoding: BufferEncoding = existsSync(cpg) && /utf-?8/i.test(readFileSync(cpg, 'latin1')) ? 'utf8' : 'latin1'
  const rows: Array<Record<string, string>> = []
  for (let r = 0; r < records; r++) {
    const start = headerLength + r * recordLength
    if (buf[start] === 0x2a) continue // deleted
    const row: Record<string, string> = {}
    for (const f of fields) row[f.name] = buf.subarray(start + f.offset, start + f.offset + f.length).toString(encoding).trim()
    rows.push(row)
  }
  return rows
}

function findFile(dir: string, pattern: RegExp): string | undefined {
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && pattern.test(entry.name)) return join(entry.parentPath, entry.name)
  }
  return undefined
}

// ---------------------------------------------------------------------------------------------

/** "us/california" gives "California"; "us" gives "the US"; "us/new-york" gives "New York". */
function regionLabel(region: string): string {
  if (region === 'us') return 'the US'
  return basename(region).split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ')
}

interface Region {
  path: string
  pbf: string
  url: string
  prefix: string
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  mkdirSync(args.work, { recursive: true })
  for (const tool of ['curl', 'unzip']) {
    if (!has(tool, tool === 'unzip' ? ['-v'] : ['--version'])) fail(`${tool} is needed; install it first`)
  }

  const regions: Region[] = args.regions.map(path => ({
    path,
    pbf: `${basename(path)}-latest.osm.pbf`,
    url: `${GEOFABRIK}/${path}-latest.osm.pbf`,
    prefix: basename(path)
  }))
  const downloads: Download[] = regions.map(r => ({ url: r.url, file: r.pbf, size: headSize(r.url) }))
  const osmBytes = downloads.reduce((n, d) => n + d.size, 0)
  if (args.nces) {
    for (const [which, n] of Object.entries(NCES)) downloads.push({ url: n.url, file: `nces-${which}.zip`, size: headSize(n.url) })
  }
  const total = downloads.reduce((n, d) => n + d.size, 0)
  console.log(`Regions: ${args.regions.join(', ')}\nWork directory: ${args.work}\nOutput: ${args.out}\nDownloads (one at a time, resumable):`)
  for (const d of downloads) console.log(`  ${gb(d.size).padStart(9)}  ${d.url}`)
  console.log(`  ${gb(total).padStart(9)}  total`)
  const free = Number(statfsSync(args.work).bavail) * Number(statfsSync(args.work).bsize)
  const needed = osmBytes * 2.5 + 2e9
  console.log(`Free disk in the work directory: ${gb(free)} (this build needs about ${gb(needed)})`)
  if (free < needed) fail('not enough free disk')
  if (!args.yes) {
    console.log('\nRe-run with --yes to start.')
    return
  }

  const started = Date.now()
  for (const d of downloads) download(d, args.work)

  // Verify: Geofabrik publishes an md5 next to every extract.
  const md5s: string[] = []
  for (const r of regions) {
    const expected = run(['curl', '-sSfL', `${r.url}.md5`], args.work).trim().split(/\s+/)[0] ?? ''
    const md5 = await sha256Of(join(args.work, r.pbf), 'md5')
    if (md5 !== expected) fail(`${r.pbf} md5 ${md5} does not match Geofabrik's ${expected}; delete it and re-run (it may have been replaced by a newer extract mid-download)`)
    log(`${r.pbf} md5 matches Geofabrik's`)
    md5s.push(md5)
  }

  const osmium = findOsmium(args.work)
  log(`using ${osmium.label}`)
  const timestamps = regions.map((r) => {
    const info = JSON.parse(run(osmium.argv(['fileinfo', '-j', r.pbf]), args.work)) as { header?: { option?: Record<string, string> } }
    return info.header?.option?.osmosis_replication_timestamp ?? info.header?.option?.timestamp ?? ''
  })
  // The oldest extract dates the whole file.
  const timestamp = [...timestamps].sort()[0] ?? ''
  const dataDate = timestamp.slice(0, 10)
  log(`OpenStreetMap data as of ${timestamp || '(unknown)'}`)

  // 1. Keep only what is needed: places of every kind, and roads a house can be on.
  for (const r of regions) {
    step(args.work, `${r.prefix}-places.osm.pbf`, `${r.path}: filtering places`, tmp =>
      run(osmium.argv(['tags-filter', r.pbf, ...osmiumPlaceFilters(), '-o', tmp, '--overwrite']), args.work))
    step(args.work, `${r.prefix}-roads.osm.pbf`, `${r.path}: filtering roads`, tmp =>
      run(osmium.argv(['tags-filter', r.pbf, `w/highway=${HOME_ROAD_CLASSES.join(',')}`, '-o', tmp, '--overwrite']), args.work))
  }

  // Export settings: closed place ways become areas (parks, school grounds), roads stay lines.
  writeFileSync(join(args.work, 'export-places.json'), JSON.stringify({
    attributes: { type: true, id: true },
    linear_tags: false,
    area_tags: true,
    exclude_tags: [],
    include_tags: []
  }))
  writeFileSync(join(args.work, 'export-roads.json'), JSON.stringify({
    attributes: { type: true, id: true },
    linear_tags: true,
    area_tags: false,
    exclude_tags: [],
    include_tags: []
  }))

  // 2. Write the file. Objects on a border are in two extracts: keep the first copy.
  const tmpOut = `${args.out}.partial`
  rmSync(tmpOut, { force: true })
  const writer = new PlacesWriter(tmpOut)
  const seen = new Set<string>()
  const seenRoads = new Set<number>()
  const roadClasses = new Set<string>(HOME_ROAD_CLASSES)
  for (const r of regions) {
    log(`${r.path}: reading places`)
    await exportFeatures(osmium, args.work, `${r.prefix}-places.osm.pbf`, 'export-places.json', (f) => {
      const kinds = kindsForTags(f.properties)
      if (kinds.length === 0) return // a member way or node pulled in only for its geometry
      const ref = `osm:${String(f.properties['@type'] ?? '?').charAt(0)}${String(f.properties['@id'] ?? '')}`
      if (seen.has(ref)) return
      seen.add(ref)
      const geo = partsOf(f.geometry)
      if (!geo) return
      const name = typeof f.properties.name === 'string' ? f.properties.name : null
      const parts = geo.parts?.map(p => simplifyLine(p, OUTLINE_SIMPLIFY_M)).filter(p => p.length > 0)
      for (const kind of kinds) {
        writer.addPlace({ kind, name, source: 'osm', ref, area: geo.area, ...(geo.point ? { point: geo.point } : {}), ...(parts ? { parts } : {}) })
      }
    })
    log(`${r.path}: reading roads`)
    await exportFeatures(osmium, args.work, `${r.prefix}-roads.osm.pbf`, 'export-roads.json', (f) => {
      const roadClass = f.properties.highway
      if (typeof roadClass !== 'string' || !roadClasses.has(roadClass) || f.properties['@type'] !== 'way') return
      const osmId = Number(f.properties['@id'])
      if (regions.length > 1) {
        if (seenRoads.has(osmId)) return
        seenRoads.add(osmId)
      }
      const geo = partsOf(f.geometry)
      const line = geo?.parts?.[0]
      if (!line || line.length === 0) return
      const name = typeof f.properties.name === 'string' ? f.properties.name : typeof f.properties.ref === 'string' ? f.properties.ref : null
      writer.addRoad({ osmId, roadClass, name, line: simplifyLine(line, ROAD_SIMPLIFY_M) })
    })
  }
  seen.clear()
  seenRoads.clear()

  const meta: Record<string, string> = {
    region: args.regions.join(','),
    // What the code tells users the data covers ("map data covers California only"). The
    // coverage table (cells with roads) decides which homes are covered.
    coverage: args.regions.map(regionLabel).join(', '),
    built_at: new Date().toISOString(),
    builder: 'scripts/build-places.ts',
    osm_source_url: regions.map(r => r.url).join(' '),
    osm_md5: md5s.join(' '),
    osm_timestamp: timestamps.join(' '),
    osm_data_date: dataDate,
    osm_license: 'ODbL 1.0 (https://opendatacommons.org/licenses/odbl/1-0/)',
    osm_attribution: '© OpenStreetMap contributors (https://www.openstreetmap.org/copyright)',
    osm_tag_filters: osmiumPlaceFilters().join(' '),
    road_classes: HOME_ROAD_CLASSES.join(','),
    simplify_meters: `roads ${ROAD_SIMPLIFY_M}, outlines ${OUTLINE_SIMPLIFY_M}`,
    osmium: run(osmium.argv(['--version']), args.work).split('\n')[0] ?? ''
  }

  // 3. NCES schools (points), nationwide whatever regions were built: the lists are small, and
  //    the server then answers "near a school" anywhere in the US.
  if (args.nces) {
    for (const [which, n] of Object.entries(NCES)) {
      const zip = join(args.work, `nces-${which}.zip`)
      const dir = join(args.work, `nces-${which}`)
      if (spawnSync('unzip', ['-tq', zip], { stdio: 'ignore' }).status !== 0) fail(`${zip} is not a valid zip; delete it and re-run`)
      if (!existsSync(dir)) {
        mkdirSync(`${dir}.partial`, { recursive: true })
        run(['unzip', '-oq', zip, '-d', `${dir}.partial`], args.work)
        // The public-school file nests its shapefile in a second zip (Shapefile_SCH.zip).
        const inner = findFile(`${dir}.partial`, /\.zip$/i)
        if (inner) run(['unzip', '-oq', inner, '-d', `${dir}.partial`], args.work)
        renameSync(`${dir}.partial`, dir)
      }
      const dbf = findFile(dir, /\.dbf$/i)
      if (!dbf) fail(`no .dbf table in ${zip}`)
      let added = 0
      for (const row of readDbf(dbf)) {
        const lat = Number(row.LAT)
        const lon = Number(row.LON)
        if (!Number.isFinite(lat) || !Number.isFinite(lon) || (lat === 0 && lon === 0)) continue
        writer.addPlace({ kind: 'school', name: row.NAME || null, source: `nces_${which}`, ref: `nces:${row[n.idField] ?? ''}`, point: { lat, lon } })
        added++
      }
      log(`NCES ${which} schools ${n.year}: ${added.toLocaleString()} added`)
      meta[`nces_${which}_year`] = n.year
      meta[`nces_${which}_url`] = n.url
      meta[`nces_${which}_sha256`] = await sha256Of(zip)
      meta[`nces_${which}_count`] = String(added)
    }
    meta.nces_license = 'Public domain (US Department of Education, National Center for Education Statistics, EDGE)'
  }

  writer.finish(meta)
  renameSync(tmpOut, args.out)
  const sha = await sha256Of(args.out)
  writeFileSync(`${args.out}.sha256`, `${sha}  ${basename(args.out)}\n`)

  console.log(`\nWrote ${args.out} (${gb(statSync(args.out).size)}), sha256 ${sha}`)
  console.log(`Covers ${meta.coverage}; data date ${dataDate}; build took ${Math.round((Date.now() - started) / 60_000)} min`)
  for (const kind of PLACE_KINDS as readonly PlaceKind[]) console.log(`  ${kind.padEnd(14)} ${(writer.counts[kind] ?? 0).toLocaleString().padStart(12)}`)
  console.log(`  ${'roads'.padEnd(14)} ${writer.roads.toLocaleString().padStart(12)}`)
  console.log('\nCopy it to the server with scripts/upload-places.sh, then restart the app.')
}

await main()
