# Amsterdam Atlas

An interactive, whole-city learning map of **Amsterdam, Netherlands** (Weesp excluded), built to explore official administrative divisions and the city's most important streets at a glance.

## Features

- **Whole-city view with two primary sliders**
  1. **Areas & Districts (`0–4`)** — Official *Gemeente Amsterdam* (*Kernregistratie Gebieden*, post-2022, Weesp excluded):
     - `0` Off
     - `1` **Stadsdelen** (8: Centrum, West, Nieuw-West, Zuid, Oost, Noord, Zuidoost, Westpoort)
     - `2` **Gebieden / GGW** (24 official GGW areas + Westpoort port area)
     - `3` **Wijken** (105)
     - `4` **Buurten** (494)
  2. **Streets by Importance (`0–500`)** — Progressively layers streets using a transparent 5-pillar composite score (`0–100`):
     - **Cultural fame (38 pts)** — Dutch & English Wikipedia article depth, interlanguage sitelinks, pageviews, and linked street-market fame (e.g., Albert Cuypmarkt, Dappermarkt, Bloemenmarkt)
     - **Urban activity (22 pts)** — OSM POI volume & spatial density plus market-street bonuses
     - **Corridor & route (20 pts)** — Official Amsterdam Stadsroutes (`S100–S118`), road class, historic canal ring, and cultural/shopping corridors
     - **Public transit (10 pts)** — GVB tram lines (parallel track alignment), bus routes, and Metro/NS station & entrance proximity
     - **Scale & balance (10 pts)** — Log-scaled length plus outer-*gebied* arterial anchor balance
- **Learning aids**:
  - **Visible Streets Drawer** (`S`) — Scrollable ranked list synced to the slider with district filter, name filter, and bidirectional hover/click highlighting
  - Instant **Quick Search** across all official areas and ranked streets
  - **Hover / Click Inspector** showing full official hierarchy breadcrumb, code, area in km², top streets in an area, street rank, 5-pillar breakdown bars, transit/S-route tags, and summary
  - **Quiz Mode** (`L`) to hide map labels and hover to reveal names
  - **Light ("Cartographic Paper") & Dark ("Night Atlas")** themes
  - Optional scroll-zoom & drag-pan with **Reset full city view** (`R`)

## Opening the Map

- **Live in browser (GitHub Pages)**: `https://tomkranenbarg.github.io/amsterdam-atlas/`
- **Offline single file**: Download [`dist/amsterdam-map.html`](dist/amsterdam-map.html) (~1.16 MB) and open it directly in any browser — zero server, internet connection, or API keys required.

## Keyboard Shortcuts

| Key | Action |
|---|---|
| `/` | Focus quick search |
| `S` | Toggle Visible Streets list drawer |
| `L` | Toggle Quiz Mode (hide/show labels) |
| `R` | Reset to full-city view |
| `Esc` | Clear pinned selection |

## Rebuilding Data & Bundle

Requires Python 3.12+, `osmium-tool`, `shapely`, and `osmium`:

```bash
python3 scripts/build_data.py
python3 scripts/bundle_standalone.py
cp dist/amsterdam-map.html docs/index.html
```

## Data Sources

- **Administrative boundaries**: *Gemeente Amsterdam* Open Geodata (`maps.amsterdam.nl`)
- **Streets, transit, parks, water & POIs**: © OpenStreetMap contributors (Geofabrik Noord-Holland extract)
- **Cultural fame & summaries**: Wikipedia / Wikimedia Pageviews API
