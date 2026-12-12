# US towns with coordinates (from the Census Gazetteer)

`places.tsv.gz` lists about 49,000 US towns with a point to search around. The server uses it to
turn "Hamilton, NJ" into coordinates without calling a geocoding service, so there is nothing to
pay for, rate-limit or leak. It is read from disk once, on first use (`src/places/gazetteer.ts`).

## Source

Downloaded on 2026-12-11 from the US Census Bureau:

| File | URL | SHA-256 of the download |
|---|---|---|
| 2026 Gazetteer, places | https://www2.census.gov/geo/docs/maps-data/data/gazetteer/2026_Gazetteer/2026_Gaz_place_national.zip | `af678e2d990827c89ee39b98c82de6e90b693c7361ff0e559ae3076670dd2863` |
| 2026 Gazetteer, county subdivisions | https://www2.census.gov/geo/docs/maps-data/data/gazetteer/2026_Gazetteer/2026_Gaz_cousubs_national.zip | `9d528b39b70a27075c863b1572f27eadaf24484d5435fac17fc3b4cdd36434c2` |
| 2026 Gazetteer, counties (county names) | https://www2.census.gov/geo/docs/maps-data/data/gazetteer/2026_Gazetteer/2026_Gaz_counties_national.zip | `6a99ca00efbc0be5112e225d4102704c51d5ce3b16e3afd6e4159460595fd12a` |
| 2020 place-by-county reference file | https://www2.census.gov/geo/docs/reference/codes2020/national_place_by_county2020.txt | `9996494d33cf6ee4527491508aa1b8dae85dcff3a979886e19b0b375e5d06ec6` |

Index page: https://www.census.gov/geographies/reference-files/time-series/geo/gazetteer-files.html.
Record layouts: https://www.census.gov/programs-surveys/geography/technical-documentation/records-layout/gaz-record-layouts.html.

**Format.** Pipe-delimited text with a header row. Places: `USPS|GEOID|GEOIDFQ|ANSICODE|NAME|LSAD|FUNCSTAT|ALAND|AWATER|ALAND_SQMI|AWATER_SQMI|INTPTLAT|INTPTLONG`.
County subdivisions: the same without `LSAD`. `INTPTLAT`/`INTPTLONG` is the Census internal point,
roughly the centre of the town. The Gazetteer files do not say which county a place is in; the 2020
place-by-county file supplies that, and the county subdivision `GEOID` (state, county and
subdivision codes) gives the county for subdivisions.

**Licence.** These files are works of the US federal government (the Census Bureau), and under
17 U.S.C. § 105 such works are not subject to copyright in the United States: they are in the
public domain and may be copied and redistributed. No attribution is required; we credit the
source here anyway.

## What was kept

Built with `pnpm tsx scripts/build-gazetteer.ts <dir with the four files, unzipped>`. The script
reads local files only, and the same inputs give a byte-identical output.

- **Places:** every incorporated place and census-designated place (CDP) except inactive ones.
  The "balance" entries of consolidated cities (Nashville-Davidson, Indianapolis, Louisville/Jefferson
  County) are kept: they are the only entries for those cities.
- **County subdivisions:** only those with a working or legal government (functional status A, B, C
  or G): townships, and New England and New York towns. Statistical areas such as census county
  divisions are dropped; nobody names them, and they would make real town names ambiguous.
- **Duplicates merged:** only one town listed twice is kept once, never two neighbouring towns that
  share a name. Two governments (a New Jersey or New England municipality appears as both a place and
  a county subdivision) are the same town only when they are in the same county, their internal
  points are within 1 mile and their land areas within 10%. A CDP, or a place whose government no
  longer functions (Louisville city inside the Louisville metro government), joins a same-name town
  in the same county within 5 miles or inside that town's radius. Incorporated places win, then
  county subdivisions, then CDPs; the other names become aliases. A borough or village next to a
  same-name township (Hopewell borough and Hopewell Township, Mercer County, NJ) stays as two towns.
- **Aliases:** both parts of names such as "San Buenaventura (Ventura)", the first part of
  consolidated names ("Nashville" for "Nashville-Davidson"), plus "Boise" and "Honolulu".
- **Counties:** Connecticut replaced its counties with planning regions after 2020; for those, and for
  places newer than the 2020 file, the county is the one of the nearest county subdivision.

## Columns

Gzipped, tab-separated, UTF-8, one header row:

| Column | Example | Meaning |
|---|---|---|
| `name` | `Hamilton` | Name without the Census type word |
| `state` | `NJ` | Postal code (50 states, DC and Puerto Rico) |
| `counties` | `Mercer County` | Semicolon-separated when a place spans counties |
| `type` | `township` | city, town, village, borough, township, CDP and so on |
| `lat`, `lon` | `40.20627`, `-74.67527` | Internal point, 5 decimals (about 1 m) |
| `land_sqmi` | `39.45` | Land area, used to size the "in or near this town" radius |
| `kind` | `cousub` | `place` or `cousub` (county subdivision) |
| `aliases` | `Ventura` | Semicolon-separated other names |

## Updating

The Census publishes a new Gazetteer each year. Download the four files above for the new year,
change `VINTAGE` in `scripts/build-gazetteer.ts`, run the script, run `pnpm test`, and update the
table above with the new URLs, hashes and date.
