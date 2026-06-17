# Wikidata property allow-list

This file documents the conservative property policy used by the Resource Hub PoC builder. The machine-readable source of truth is `property_allowlist.json`; this Markdown file is for review.

## Policy

- Only properties listed here are used for expansion, facets, derived relationships, dates, URLs, identifiers, or coordinates.
- High-risk properties are valuable but high-volume; use low max_hops and per-property caps before enabling broad incoming expansion.
- Date, URL, identifier, and coordinate properties are extracted onto resource records but do not create QID graph expansion by themselves.
- Derived relationships are catalog conveniences, not new Wikidata claims.

## Summary

- Total enabled properties: 50
- Groups: access=5, classification=2, identifier=8, organization=5, outputs=1, people=6, place=6, scholarly=3, structure=3, time=7, topic=4
- Risk levels: high=4, low=22, medium=24

## Properties

| PID | Label | Group | Outgoing | Incoming | Facets | Derived relation | Data roles | Risk | Cap |
|---|---|---:|:---:|:---:|---|---|---|---:|---:|
| P31 | instance of | classification | yes |  | resource_types |  | category_inference | low |  |
| P279 | subclass of | classification | yes |  |  |  | category_inference | medium |  |
| P361 | part of | structure | yes | has part or member |  | part of same larger work/project |  | medium | 50 |
| P527 | has part | structure | yes | part of |  |  |  | medium | 50 |
| P179 | part of the series | structure | yes |  |  | part of same series |  | medium |  |
| P921 | main subject | topic | yes | main subject of | topics | shares topic |  | high | 50 |
| P366 | has use | topic | yes |  | topics | shares use |  | medium |  |
| P2283 | uses | topic | yes | used by |  | uses same resource |  | high | 50 |
| P101 | field of work | topic | yes |  | topics | shares field of work |  | medium |  |
| P50 | author | people | yes | author of | people | same author |  | high | 75 |
| P170 | creator | people | yes | creator of | people | same creator |  | medium |  |
| P178 | developer | people | yes | developer of | people | same developer |  | medium |  |
| P98 | editor | people | yes | editor of | people | same editor |  | medium |  |
| P710 | participant | people | yes | participant in | people | same participant |  | medium |  |
| P800 | notable work | people | yes |  |  |  |  | medium | 50 |
| P1416 | affiliation | organization | yes | affiliation of | organizations | same affiliation |  | medium |  |
| P108 | employer | organization | yes | employer of | organizations | same employer |  | medium |  |
| P463 | member of | organization | yes |  | organizations | same membership |  | medium |  |
| P123 | publisher | organization | yes |  | organizations | same publisher |  | medium |  |
| P859 | sponsor | organization | yes |  | organizations | same sponsor |  | medium |  |
| P276 | location | place | yes |  | places | same location |  | medium |  |
| P131 | located in administrative territorial entity | place | yes |  | places | same region |  | medium |  |
| P17 | country | place | yes |  | places | same country |  | medium |  |
| P625 | coordinate location | place |  |  |  |  | coordinate | low |  |
| P159 | headquarters location | place | yes |  | places | same headquarters location |  | medium |  |
| P495 | country of origin | place | yes |  | places | same country of origin |  | medium |  |
| P577 | publication date | time |  |  |  |  | date | low |  |
| P571 | inception | time |  |  |  |  | date | low |  |
| P580 | start time | time |  |  |  |  | date | low |  |
| P582 | end time | time |  |  |  |  | date | low |  |
| P585 | point in time | time |  |  |  |  | date | low |  |
| P569 | date of birth | time |  |  |  |  | date | low |  |
| P570 | date of death | time |  |  |  |  | date | low |  |
| P2860 | cites work | scholarly | yes | cited by |  |  |  | high | 25 |
| P1343 | described by source | scholarly | yes | source describing |  |  |  | medium | 50 |
| P1433 | published in | scholarly | yes |  |  | published in same venue |  | medium |  |
| P856 | official website | access |  |  |  |  | url | low |  |
| P953 | full work available at URL | access |  |  |  |  | url | low |  |
| P973 | described at URL | access |  |  |  |  | url | low |  |
| P1324 | source code repository | access |  |  |  |  | url | low |  |
| P275 | copyright license | access | yes |  | licenses | same license |  | low |  |
| P1056 | product or material produced | outputs | yes |  |  |  |  | medium |  |
| P356 | DOI | identifier |  |  |  |  | identifier | low |  |
| P496 | ORCID iD | identifier |  |  |  |  | identifier | low |  |
| P818 | arXiv ID | identifier |  |  |  |  | identifier | low |  |
| P243 | OCLC control number | identifier |  |  |  |  | identifier | low |  |
| P213 | ISNI | identifier |  |  |  |  | identifier | low |  |
| P214 | VIAF ID | identifier |  |  |  |  | identifier | low |  |
| P2427 | GRID ID | identifier |  |  |  |  | identifier | low |  |
| P2037 | GitHub username | identifier |  |  |  |  | identifier | low |  |

## Tuning notes

- Start with `--max-hops 1 --max-nodes 300` and inspect `data/entities.csv` plus `data/relationships.csv`.
- Enable `--include-incoming` only after reviewing one-hop outgoing results.
- Treat `risk: high` properties as useful but noisy. They should be capped before increasing hop count.
- Setting `enabled: false` on a property removes it from expansion, facets, extraction, and derived relationship rules.