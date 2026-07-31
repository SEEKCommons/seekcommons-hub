# SEEKCommons Hub PoC

This proof-of-concept turns a plain starter list of Wikidata QIDs into a static, browser-readable resource catalog.

It is designed for the Resource Hub pattern: use Wikidata QIDs and relationships as the data authority, but expose the result as search, facets, resource cards, and human-readable relationship explanations.

## What it does

1. Reads `seed-qids.txt`, one QID per line.
2. Loads `property_allowlist.json`, a conservative Wikidata property policy.
3. Expands the graph to a bounded number of hops using only allow-listed properties.
4. Optionally discovers bounded incoming edges, such as works authored by a person or publications citing a work.
5. Fetches labels, descriptions, aliases, statements, dates, URLs, identifiers, and coordinates.
6. Infers coarse catalog categories such as person, publication, dataset, software, hardware, project, organization, and event by checking `P31/P279*` paths against configured class QIDs.
7. Derives catalog-friendly relationships such as “shares topic,” “same creator,” or “same location.”
8. Writes static JSON and CSV files to `data/`.
9. Provides a zero-backend browser UI in `web/`.

## Project layout

```txt
seekcommons-resource-hub-poc/
  AUTHORS
  LICENSE
  README.md
  seed-qids.txt
  hub_config.json
  semantic_categories.json
  property_allowlist.json
  docs/
    property-allowlist.md
  scripts/
    build.py
  web/
    index.html
    app.js
    style.css
  data/                  # created by the builder
```

## Requirements

- Python 3.10+
- Internet access from the machine running the builder
- No Python package installation is required; the builder uses only the standard library.

## Configure the seed

Edit `seed-qids.txt`:

```txt
Q123456
Q789012
Q345678
```

Blank lines and comments are ignored. Wikidata URLs ending in a QID are also accepted.

## Property allow-list

The allow-list is now a first-class project file:

```txt
property_allowlist.json
```

It is the source of truth for which Wikidata properties may be used for:

- outgoing graph expansion
- incoming reverse lookups
- facets
- derived relationships
- dates
- URLs
- identifiers
- coordinates

The builder compiles this file into the internal config structures it needs. `hub_config.json` points to it through:

```json
"property_allowlist_path": "property_allowlist.json"
```

## Tagging policy

`hub_config.json` controls display tag generation through the `tagging` block. The default policy only promotes high-confidence categories, resource types, topics, organizations, and licenses into `tags`; it does not backfill tags with people names, place names, free-text keywords, or generic fallback terms.

People and places are still available in `facets_labels.people` / `facets_labels.places`, the People and Places filters, detail pages, and search text. They are just not promoted into the general tag facet by default.

## Semantic classification

The builder can assign broad browse categories with embeddings instead of promoting raw Wikidata facet values into tags. `hub_config.json` enables this through the `semantic_classification` block, and the controlled vocabulary lives in:

```txt
semantic_categories.json
```

The default provider is Tinfoil embeddings with `nomic-embed-text`. Set an API key before running a build:

```bash
export TINFOIL_API_KEY=...
```

If the key is not present and the embedding cache is incomplete, the build still completes and records `skipped_missing_api_key` in `data/metadata.json`. Semantic classification writes `semantic_categories` and `semantic_category_labels` onto each entity and adds a `semantic_categories` facet for the browser UI.

To refresh semantic classifications from an existing data bundle without crawling or contacting Wikidata, run:

```bash
python3 scripts/build.py --semantic-only --config hub_config.json --out data
```

This mode reconstructs each semantic profile from the title/label, description, aliases, categories, type labels, and labeled facets already stored in `data/entities.json`. It rewrites `entities.json`, `entities.csv`, `facets.json`, and the `semantic_classification` section of `metadata.json`; relationship and allow-list outputs are left untouched. Cache misses may still be sent to the configured embedding provider. When every required vector is present in `.cache/semantic_embeddings.json`, the refresh requires no network access or API key.

The human-readable review version is:

```txt
docs/property-allowlist.md
```

The current allow-list contains 50 properties grouped as classification, structure, topic, people, organization, place, time, scholarly, access, outputs, and identifier properties.

Validate the configuration without contacting Wikidata:

```bash
python scripts/build.py --validate-config
```

High-risk/high-volume properties are kept but capped. Examples:

```txt
P921   main subject   cap 50
P50    author         cap 75
P2860  cites work     cap 25
P2283  uses           cap 50
```

These properties are useful but can dominate the catalog if you combine high hop counts with incoming expansion.

## Build data

From the project root:

```bash
python scripts/build.py --seed seed-qids.txt --config hub_config.json --out data --max-hops 2 --max-nodes 1500 --include-incoming
```

For a safer, smaller first run:

```bash
python scripts/build.py --max-hops 1 --max-nodes 300
```

To test a different allow-list without editing `hub_config.json`:

```bash
python scripts/build.py --property-allowlist path/to/other_allowlist.json --max-hops 1 --max-nodes 300
```

The `--include-incoming` flag is useful but can expand quickly. For example, a person seed can pull in authored works, created datasets, software, projects, and cited works, depending on the configured properties.

## Serve the static catalog

The web app uses `fetch()` to load JSON files, so serve it over HTTP rather than opening `index.html` directly:

```bash
python -m http.server 8000
```

Then open:

```txt
http://localhost:8000/web/
```

No server-side application is running. The Python HTTP server is only a static file server for local development.

## Data files

The builder writes:

- `data/entities.json` — browser-facing resource records
- `data/relationships.json` — explicit and derived relationship records
- `data/explicit_relationships.json` — direct Wikidata statement edges
- `data/derived_relationships.json` — catalog convenience links based on shared values
- `data/facets.json` — precomputed facet counts, including semantic category counts when available
- `data/metadata.json` — build metadata, including active allow-list counts
- `data/property_allowlist.json` — the exact allow-list used by the build
- `data/entities.csv` — tabular export
- `data/relationships.csv` — tabular export

## Expansion policy

The goal is not “all of Wikidata near these QIDs.” That would create a graph hairball. The goal is a bounded, explainable, human-usable catalog.

Expansion is limited by:

- `max_hops`
- `max_nodes`
- `outgoing_limit_per_property_per_qid`
- `incoming_limit_per_property_per_qid`
- per-property caps inside `property_allowlist.json`
- outgoing and incoming flags inside `property_allowlist.json`

You should tune the allow-list before raising the hop count. Most useful Resource Hub builds will be `max_hops = 1` or `max_hops = 2`.

## Recommended starting policy

For a first SEEKCommons build:

- Use `max_hops = 1` if seed QIDs are already resources, publications, projects, people, and datasets.
- Use `max_hops = 2` if seed QIDs are mostly people or projects and you need their outputs, topics, locations, and venues.
- Enable incoming expansion only after checking the size of a one-hop outgoing-only run.
- Keep `P2860` / citation expansion tightly bounded. Citation relationships are high value but can dominate the catalog.

## Relationship types

The PoC distinguishes:

- **Explicit relationships**: Wikidata statements such as `author`, `main subject`, `location`, `part of`, `cites work`.
- **Derived relationships**: Catalog conveniences such as two resources sharing a topic, creator, venue, project, or place.
- **Inferred categories**: Type classifications derived from `instance of / subclass of` paths. These power filters but are not presented as the primary user concept.

## Browser UI

The included UI supports:

- keyword search
- category filters
- semantic category filters
- topic filters
- people filters
- place filters
- year range filtering
- resource cards
- resource detail view
- related resource explanations
- CSV and GrapML export

The UI displays the count of allow-listed properties from `data/metadata.json` after a build.

## License

This project is released as GPLv3. See `LICENSE` and `AUTHORS` for more details.
