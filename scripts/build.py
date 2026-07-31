#!/usr/bin/env python3
"""
Build a static SEEKCommons-style Resource Hub data bundle from a seed list of Wikidata QIDs.

The builder is intentionally conservative:
- It expands explicit Wikidata statements only through an allow-list of properties.
- It keeps graph expansion bounded by max_hops, max_nodes, and per-property limits.
- It queries both the main and scholarly Wikidata Query Service endpoints and merges results.
- It outputs browser-friendly JSON files; the browser never crawls Wikidata.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import itertools
import json
import math
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter, defaultdict, deque
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Dict, Iterable, List, Optional, Sequence, Set, Tuple

QID_RE = re.compile(r"^Q[1-9][0-9]*$")
PID_RE = re.compile(r"^P[1-9][0-9]*$")
ENTITY_ID_RE = re.compile(r"^[QP][1-9][0-9]*$")

WIKIDATA_API = "https://www.wikidata.org/w/api.php"
WD_ENTITY_URI = "http://www.wikidata.org/entity/"
WD_ENTITY_URL = "https://www.wikidata.org/wiki/"
TAG_MIN_COUNT = 0
TAG_MAX_COUNT = 5
TAG_WORD_RE = re.compile(r"[A-Za-z][A-Za-z0-9]*(?:[-'][A-Za-z0-9]+)?")
TAG_STOPWORDS = {
    "about",
    "above",
    "after",
    "again",
    "against",
    "also",
    "among",
    "and",
    "are",
    "article",
    "been",
    "being",
    "between",
    "both",
    "but",
    "can",
    "could",
    "data",
    "did",
    "does",
    "during",
    "each",
    "for",
    "from",
    "had",
    "has",
    "have",
    "how",
    "into",
    "its",
    "may",
    "more",
    "not",
    "other",
    "our",
    "over",
    "published",
    "research",
    "resource",
    "resources",
    "scientific",
    "than",
    "that",
    "the",
    "their",
    "these",
    "this",
    "through",
    "using",
    "was",
    "were",
    "which",
    "with",
    "within",
    "work",
    "works",
}
TAG_FALLBACKS: Tuple[str, ...] = ()
ENTITY_CSV_COLUMNS: Tuple[str, ...] = (
    "qid",
    "label",
    "description",
    "categories",
    "tags",
    "semantic_category_labels",
    "type_labels",
    "first_year",
    "depth",
    "seed",
    "wikidata_url",
    "out_degree",
    "in_degree",
)


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0, tzinfo=None).isoformat() + "Z"


def chunked(seq: Sequence[str], n: int) -> Iterable[List[str]]:
    for i in range(0, len(seq), n):
        yield list(seq[i : i + n])


def load_json(path: str) -> dict:
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def save_json(path: str, data: Any) -> None:
    dir_name = os.path.dirname(path)
    if dir_name:
        os.makedirs(dir_name, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2, sort_keys=False)


def resolve_relative_path(base_file: str, maybe_relative_path: str) -> str:
    """Resolve a path relative to the configuration file that referenced it."""
    if os.path.isabs(maybe_relative_path):
        return maybe_relative_path
    return os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(base_file)), maybe_relative_path))


def apply_property_allowlist(config: dict, config_path: str, override_path: Optional[str] = None) -> Tuple[dict, Optional[dict], Optional[str]]:
    """
    Convert a machine-readable property allow-list into the config structures used by the builder.

    Backward compatibility: if no allow-list is configured, the older hub_config.json keys
    (`outgoing_properties`, `incoming_properties`, `facet_properties`, etc.) are used as-is.
    """
    allowlist_ref = override_path or config.get("property_allowlist_path") or config.get("property_allow_list_path")
    if not allowlist_ref:
        return config, None, None

    if override_path:
        allowlist_path = override_path if os.path.isabs(override_path) else os.path.abspath(override_path)
    else:
        allowlist_path = resolve_relative_path(config_path, allowlist_ref)
    allowlist = load_json(allowlist_path)
    properties = allowlist.get("properties", [])
    if not isinstance(properties, list):
        raise ValueError(f"Property allow-list must contain a list under 'properties': {allowlist_path}")

    strict = bool(config.get("property_allowlist_strict", True))
    seen: Set[str] = set()
    outgoing: Dict[str, Any] = {}
    incoming: Dict[str, Any] = {}
    date_properties: List[str] = []
    url_properties: List[str] = []
    identifier_properties: List[str] = []
    coordinate_properties: List[str] = []
    facet_properties: Dict[str, List[str]] = defaultdict(list)
    derived_shared: Dict[str, str] = {}
    groups: Counter = Counter()
    risks: Counter = Counter()
    enabled_count = 0

    def append_unique(seq: List[str], value: str) -> None:
        if value not in seq:
            seq.append(value)

    for prop in properties:
        if prop.get("enabled", True) is False:
            continue
        pid = str(prop.get("pid", "")).strip()
        if not PID_RE.match(pid):
            msg = f"Invalid property PID in allow-list: {pid!r}"
            if strict:
                raise ValueError(msg)
            print(f"Warning: {msg}", file=sys.stderr)
            continue
        if pid in seen:
            msg = f"Duplicate property PID in allow-list: {pid}"
            if strict:
                raise ValueError(msg)
            print(f"Warning: {msg}", file=sys.stderr)
            continue
        seen.add(pid)
        enabled_count += 1

        label = str(prop.get("label") or pid)
        group = str(prop.get("group") or "other")
        risk = str(prop.get("risk") or "unspecified")
        groups[group] += 1
        risks[risk] += 1

        expansion = prop.get("expansion") or {}
        entry_for_report = {
            "label": label,
            "group": group,
            "risk": risk,
            "notes": prop.get("notes", ""),
            "enabled": True,
        }
        if expansion.get("limit") is not None:
            try:
                entry_for_report["limit"] = max(0, int(expansion["limit"]))
            except (TypeError, ValueError):
                if strict:
                    raise ValueError(f"Invalid limit for {pid}: {expansion.get('limit')!r}")
        if expansion.get("outgoing", False):
            outgoing[pid] = dict(entry_for_report)
        if expansion.get("incoming", False):
            incoming_entry = dict(entry_for_report)
            incoming_entry["label"] = str(expansion.get("incoming_label") or f"{label} of")
            incoming_entry["source_property_label"] = label
            incoming[pid] = incoming_entry

        for facet in prop.get("facets", []) or []:
            facet_name = str(facet).strip()
            if facet_name:
                append_unique(facet_properties[facet_name], pid)

        if prop.get("date", False):
            append_unique(date_properties, pid)
        if prop.get("url", False):
            append_unique(url_properties, pid)
        if prop.get("identifier", False):
            append_unique(identifier_properties, pid)
        if prop.get("coordinate", False):
            append_unique(coordinate_properties, pid)

        derived_label = prop.get("derived_relationship_label")
        if derived_label:
            derived_shared[pid] = str(derived_label)

    compiled = dict(config)
    defaults = allowlist.get("default_limits", {}) or {}
    compiled.setdefault("outgoing_limit_per_property_per_qid", defaults.get("outgoing_limit_per_property_per_qid", 100))
    compiled.setdefault("incoming_limit_per_property_per_qid", defaults.get("incoming_limit_per_property_per_qid", 75))

    compiled["outgoing_properties"] = dict(sorted(outgoing.items()))
    compiled["incoming_properties"] = dict(sorted(incoming.items()))
    compiled["date_properties"] = date_properties
    compiled["url_properties"] = url_properties
    compiled["identifier_properties"] = identifier_properties
    compiled["coordinate_properties"] = coordinate_properties
    compiled["facet_properties"] = {k: v for k, v in sorted(facet_properties.items())}

    derived_cfg = dict(compiled.get("derived_relationships", {}))
    derived_cfg.setdefault("max_pairs_per_shared_value", defaults.get("max_pairs_per_shared_value", 250))
    derived_cfg["shared_properties"] = dict(sorted(derived_shared.items()))
    compiled["derived_relationships"] = derived_cfg
    compiled["_property_allowlist"] = {
        "path": allowlist_path,
        "name": allowlist.get("name", ""),
        "schema_version": allowlist.get("schema_version", ""),
        "property_count": enabled_count,
        "group_counts": dict(sorted(groups.items())),
        "risk_counts": dict(sorted(risks.items())),
        "outgoing_property_count": len(outgoing),
        "incoming_property_count": len(incoming),
        "date_property_count": len(date_properties),
        "url_property_count": len(url_properties),
        "identifier_property_count": len(identifier_properties),
        "coordinate_property_count": len(coordinate_properties),
        "facet_property_count": sum(len(v) for v in facet_properties.values()),
        "derived_property_count": len(derived_shared),
    }
    return compiled, allowlist, allowlist_path


def read_seed_qids(path: str) -> List[str]:
    qids: List[str] = []
    with open(path, "r", encoding="utf-8") as f:
        for raw in f:
            line = raw.split("#", 1)[0].strip()
            if not line:
                continue
            # Accept plain QID or a Wikidata URL ending in /Q123.
            line = line.rstrip("/").split("/")[-1]
            if not QID_RE.match(line):
                raise ValueError(f"Invalid QID in seed file: {raw.strip()!r}")
            if line not in qids:
                qids.append(line)
    if not qids:
        raise ValueError("Seed file contains no QIDs.")
    return qids


class WikiClient:
    def __init__(self, user_agent: str, pause: float = 0.0, max_retries: int = 4):
        self.user_agent = user_agent
        self.pause = pause
        self.max_retries = max_retries
        self._last_request = 0.0

    def _sleep_if_needed(self) -> None:
        if self.pause <= 0:
            return
        elapsed = time.time() - self._last_request
        if elapsed < self.pause:
            time.sleep(self.pause - elapsed)

    def _request_json(self, url: str, params: Optional[dict] = None, post: bool = False, headers: Optional[dict] = None) -> dict:
        headers = {
            "User-Agent": self.user_agent,
            "Accept": "application/json, application/sparql-results+json;q=0.9, */*;q=0.1",
            "Accept-Encoding": "gzip,deflate",
            **(headers or {}),
        }
        data = None
        full_url = url
        if params:
            encoded = urllib.parse.urlencode(params)
            if post:
                data = encoded.encode("utf-8")
                headers["Content-Type"] = "application/x-www-form-urlencoded"
            else:
                full_url = url + ("&" if "?" in url else "?") + encoded
        for attempt in range(self.max_retries):
            self._sleep_if_needed()
            try:
                req = urllib.request.Request(full_url, data=data, headers=headers, method="POST" if post else "GET")
                with urllib.request.urlopen(req, timeout=45) as resp:
                    self._last_request = time.time()
                    raw = resp.read()
                    encoding = resp.headers.get("Content-Encoding", "")
                    if "gzip" in encoding:
                        import gzip

                        raw = gzip.decompress(raw)
                    elif "deflate" in encoding:
                        import zlib

                        raw = zlib.decompress(raw)
                    return json.loads(raw.decode("utf-8"))
            except urllib.error.HTTPError as e:
                if e.code == 429:
                    retry_after = e.headers.get("Retry-After")
                    delay = int(retry_after) if retry_after and retry_after.isdigit() else 5 * (attempt + 1)
                    print(f"HTTP 429 from {url}; sleeping {delay}s", file=sys.stderr)
                    time.sleep(delay)
                    continue
                if attempt + 1 >= self.max_retries:
                    raise
                time.sleep(2 * (attempt + 1))
            except Exception:
                if attempt + 1 >= self.max_retries:
                    raise
                time.sleep(2 * (attempt + 1))
        raise RuntimeError("unreachable")

    def wbgetentities(self, ids: Sequence[str], language: str = "en") -> Dict[str, dict]:
        out: Dict[str, dict] = {}
        for batch in chunked(list(ids), 50):
            params = {
                "action": "wbgetentities",
                "format": "json",
                "ids": "|".join(batch),
                "languages": language,
                "languagefallback": 1,
                "props": "labels|descriptions|aliases|claims|sitelinks",
                "maxlag": 5,
            }
            data = self._request_json(WIKIDATA_API, params=params)
            entities = data.get("entities", {})
            for eid, entity in entities.items():
                if entity.get("missing") == "":
                    continue
                out[eid] = entity
        return out

    def sparql(self, endpoint: str, query: str) -> List[dict]:
        data = self._request_json(endpoint, params={"query": query, "format": "json"}, post=True)
        return data.get("results", {}).get("bindings", [])


def entity_label(entity: Optional[dict], language: str = "en", fallback_id: Optional[str] = None) -> str:
    if not entity:
        return fallback_id or ""
    labels = entity.get("labels", {})
    if language in labels:
        return labels[language].get("value", fallback_id or "")
    if labels:
        first = next(iter(labels.values()))
        return first.get("value", fallback_id or "")
    return fallback_id or entity.get("id", "")


def entity_description(entity: Optional[dict], language: str = "en") -> str:
    if not entity:
        return ""
    descriptions = entity.get("descriptions", {})
    if language in descriptions:
        return descriptions[language].get("value", "")
    if descriptions:
        return next(iter(descriptions.values())).get("value", "")
    return ""


def entity_aliases(entity: Optional[dict], language: str = "en") -> List[str]:
    if not entity:
        return []
    aliases = entity.get("aliases", {})
    vals = aliases.get(language, [])
    return [a.get("value", "") for a in vals if a.get("value")]


def parse_snak_value(snak: dict) -> Optional[dict]:
    if snak.get("snaktype") != "value":
        return None
    datavalue = snak.get("datavalue") or {}
    value = datavalue.get("value")
    dtype = datavalue.get("type")
    datatype = snak.get("datatype")
    if value is None:
        return None
    if dtype == "wikibase-entityid":
        eid = value.get("id") or (value.get("entity-type", "")[:1].upper() + str(value.get("numeric-id", "")))
        if ENTITY_ID_RE.match(eid):
            return {"kind": "entity", "id": eid, "datatype": datatype}
    if dtype == "time":
        return {
            "kind": "time",
            "value": value.get("time"),
            "precision": value.get("precision"),
            "calendar": value.get("calendarmodel"),
            "datatype": datatype,
        }
    if dtype == "globecoordinate":
        return {
            "kind": "coordinate",
            "latitude": value.get("latitude"),
            "longitude": value.get("longitude"),
            "precision": value.get("precision"),
            "globe": value.get("globe"),
            "datatype": datatype,
        }
    if dtype in {"string", "monolingualtext"}:
        if isinstance(value, dict) and "text" in value:
            return {"kind": "literal", "value": value.get("text"), "language": value.get("language"), "datatype": datatype}
        return {"kind": "literal", "value": value, "datatype": datatype}
    if dtype == "quantity":
        return {"kind": "quantity", "value": value.get("amount"), "unit": value.get("unit"), "datatype": datatype}
    return {"kind": "literal", "value": value, "datatype": datatype}


def iter_claim_values(entity: dict, pid: Optional[str] = None, skip_deprecated: bool = True) -> Iterable[Tuple[str, dict, dict]]:
    claims = entity.get("claims", {})
    pids = [pid] if pid else list(claims.keys())
    for p in pids:
        for claim in claims.get(p, []):
            if skip_deprecated and claim.get("rank") == "deprecated":
                continue
            parsed = parse_snak_value(claim.get("mainsnak", {}))
            if parsed is not None:
                yield p, parsed, claim


def wikidata_time_to_year(value: Optional[str]) -> Optional[int]:
    if not value or len(value) < 5:
        return None
    # Wikidata time values look like +2020-01-01T00:00:00Z or -0420-01-01T00:00:00Z.
    sign = -1 if value[0] == "-" else 1
    digits = re.match(r"^[+-](\d+)", value)
    if not digits:
        return None
    return sign * int(digits.group(1))


def wikidata_time_to_display(value: Optional[str], precision: Optional[int]) -> Optional[str]:
    if not value:
        return None
    year = wikidata_time_to_year(value)
    if year is None:
        return value
    if precision and precision >= 11:
        return value[1:11] if value.startswith("+") else value[:11]
    if precision and precision >= 10:
        return value[1:8] if value.startswith("+") else value[:8]
    return str(year)


def get_entity_targets(entity: dict, pids: Set[str], default_limit_per_property: int, limit_by_property: Optional[Dict[str, int]] = None) -> List[Tuple[str, str]]:
    targets: List[Tuple[str, str]] = []
    limit_by_property = limit_by_property or {}
    for pid in pids:
        limit_per_property = get_property_limit(pid, limit_by_property, default_limit_per_property)
        if limit_per_property <= 0:
            continue
        count = 0
        for p, parsed, _claim in iter_claim_values(entity, pid):
            if parsed.get("kind") == "entity" and QID_RE.match(parsed.get("id", "")):
                targets.append((p, parsed["id"]))
                count += 1
                if count >= limit_per_property:
                    break
    return targets


def make_edge(source: str, target: str, pid: str, prop_label: str, direction: str, hop: int, evidence: str) -> dict:
    return {
        "source_qid": source,
        "target_qid": target,
        "property_pid": pid,
        "property_label": prop_label,
        "relation_label": prop_label,
        "direction": direction,
        "hop": hop,
        "evidence": evidence,
        "relationship_type": "explicit",
        "explanation_template": "{source} — " + prop_label + " → {target}",
    }


def qvalues(qids: Sequence[str]) -> str:
    return " ".join(f"wd:{q}" for q in qids)


def reverse_query(target_qid: str, pid: str, limit: int) -> str:
    return f"""
PREFIX wd: <http://www.wikidata.org/entity/>
PREFIX wdt: <http://www.wikidata.org/prop/direct/>
SELECT ?subject WHERE {{
  ?subject wdt:{pid} wd:{target_qid} .
  FILTER(STRSTARTS(STR(?subject), "http://www.wikidata.org/entity/Q"))
}}
LIMIT {int(limit)}
"""


def category_query(qids: Sequence[str], category_classes: Dict[str, List[str]]) -> str:
    all_classes = sorted({c for vals in category_classes.values() for c in vals})
    return f"""
PREFIX wd: <http://www.wikidata.org/entity/>
PREFIX wdt: <http://www.wikidata.org/prop/direct/>
SELECT ?item ?class WHERE {{
  VALUES ?item {{ {qvalues(qids)} }}
  VALUES ?class {{ {qvalues(all_classes)} }}
  ?item wdt:P31/wdt:P279* ?class .
}}
"""


def run_category_inference(client: WikiClient, endpoints: Sequence[str], qids: Sequence[str], category_classes: Dict[str, List[str]]) -> Dict[str, Set[str]]:
    if not qids:
        return {}
    class_to_category: Dict[str, str] = {}
    for category, classes in category_classes.items():
        for c in classes:
            class_to_category[c] = category
    inferred: Dict[str, Set[str]] = defaultdict(set)
    # Chunk to reduce endpoint timeouts.
    for batch in chunked(list(qids), 100):
        query = category_query(batch, category_classes)
        for endpoint in endpoints:
            try:
                for row in client.sparql(endpoint, query):
                    item_uri = row.get("item", {}).get("value", "")
                    cls_uri = row.get("class", {}).get("value", "")
                    item = item_uri.rsplit("/", 1)[-1]
                    cls = cls_uri.rsplit("/", 1)[-1]
                    if QID_RE.match(item) and cls in class_to_category:
                        inferred[item].add(class_to_category[cls])
            except Exception as e:
                print(f"Category inference failed on {endpoint}: {e}", file=sys.stderr)
    return inferred


def collect_facets(entity: dict, facet_properties: Dict[str, List[str]]) -> Dict[str, List[str]]:
    facets: Dict[str, List[str]] = defaultdict(list)
    for facet_name, pids in facet_properties.items():
        seen: Set[str] = set()
        for pid in pids:
            for _p, parsed, _claim in iter_claim_values(entity, pid):
                if parsed.get("kind") == "entity" and QID_RE.match(parsed.get("id", "")):
                    tid = parsed["id"]
                    if tid not in seen:
                        facets[facet_name].append(tid)
                        seen.add(tid)
    return dict(facets)


def collect_dates(entity: dict, date_pids: Sequence[str]) -> Dict[str, List[dict]]:
    dates: Dict[str, List[dict]] = defaultdict(list)
    for pid in date_pids:
        for _p, parsed, _claim in iter_claim_values(entity, pid):
            if parsed.get("kind") == "time":
                display = wikidata_time_to_display(parsed.get("value"), parsed.get("precision"))
                dates[pid].append({
                    "raw": parsed.get("value"),
                    "display": display,
                    "year": wikidata_time_to_year(parsed.get("value")),
                    "precision": parsed.get("precision"),
                })
    return dict(dates)


def collect_urls(entity: dict, url_pids: Sequence[str]) -> Dict[str, List[str]]:
    urls: Dict[str, List[str]] = defaultdict(list)
    for pid in url_pids:
        for _p, parsed, _claim in iter_claim_values(entity, pid):
            if parsed.get("kind") == "literal" and isinstance(parsed.get("value"), str):
                urls[pid].append(parsed["value"])
    return dict(urls)


def collect_identifiers(entity: dict, id_pids: Sequence[str]) -> Dict[str, List[str]]:
    ids: Dict[str, List[str]] = defaultdict(list)
    for pid in id_pids:
        for _p, parsed, _claim in iter_claim_values(entity, pid):
            if parsed.get("kind") == "literal" and parsed.get("value"):
                ids[pid].append(str(parsed["value"]))
    return dict(ids)


def collect_coordinates(entity: dict, coordinate_pids: Sequence[str]) -> List[dict]:
    coords: List[dict] = []
    for pid in coordinate_pids or ["P625"]:
        for _p, parsed, _claim in iter_claim_values(entity, pid):
            if parsed.get("kind") == "coordinate":
                coords.append({
                    "property_pid": pid,
                    "latitude": parsed.get("latitude"),
                    "longitude": parsed.get("longitude"),
                    "precision": parsed.get("precision"),
                    "globe": parsed.get("globe"),
                })
    return coords


def clean_tag(value: Any) -> str:
    tag = re.sub(r"\s+", " ", str(value or "")).strip(" .,:;|/\t\r\n")
    if not tag or QID_RE.match(tag) or tag.startswith(("http://", "https://")):
        return ""
    if len(tag) > 80:
        return ""
    return tag


def keyword_tag_candidates(text: str) -> Iterable[str]:
    for match in TAG_WORD_RE.finditer(text or ""):
        word = match.group(0).strip("-'").lower()
        if len(word) < 3 or word in TAG_STOPWORDS or QID_RE.match(word.upper()):
            continue
        yield word


def normalize_tagging_config(config: dict) -> dict:
    raw = config.get("tagging", {})
    if raw is None:
        raw = {}
    if not isinstance(raw, dict):
        raise ValueError("tagging must be a JSON object when present.")

    min_count = int(raw.get("min_count", TAG_MIN_COUNT))
    max_count = int(raw.get("max_count", TAG_MAX_COUNT))
    if min_count < 0:
        raise ValueError("tagging.min_count must be non-negative.")
    if max_count < 0:
        raise ValueError("tagging.max_count must be non-negative.")
    if min_count > max_count:
        raise ValueError("tagging.min_count cannot be greater than tagging.max_count.")

    fallback_tags = raw.get("fallback_tags", TAG_FALLBACKS)
    if fallback_tags is None:
        fallback_tags = []
    if not isinstance(fallback_tags, (list, tuple)):
        raise ValueError("tagging.fallback_tags must be a JSON array when present.")

    return {
        "min_count": min_count,
        "max_count": max_count,
        "include_people": bool(raw.get("include_people", False)),
        "include_places": bool(raw.get("include_places", False)),
        "include_keyword_fallback": bool(raw.get("include_keyword_fallback", False)),
        "fallback_tags": [str(tag) for tag in fallback_tags],
    }


def generate_tags(
    label: str,
    description: str,
    categories: List[str],
    type_labels: List[str],
    facet_labels: Dict[str, List[str]],
    min_count: int = TAG_MIN_COUNT,
    max_count: int = TAG_MAX_COUNT,
    include_people: bool = False,
    include_places: bool = False,
    include_keyword_fallback: bool = False,
    fallback_tags: Sequence[str] = TAG_FALLBACKS,
) -> List[str]:
    tags: List[str] = []
    seen: Set[str] = set()

    def add(value: Any) -> bool:
        tag = clean_tag(value)
        key = tag.casefold()
        if tag and key not in seen:
            tags.append(tag)
            seen.add(key)
        return len(tags) >= max_count

    def add_many(values: Iterable[Any]) -> bool:
        for value in values:
            if add(value):
                return True
        return False

    priority_sources = [
        categories,
        type_labels[:2],
        facet_labels.get("topics", [])[:3],
        facet_labels.get("organizations", [])[:1],
        facet_labels.get("licenses", [])[:1],
    ]
    if include_places:
        priority_sources.insert(-1, facet_labels.get("places", [])[:1])
    for values in priority_sources:
        if add_many(values):
            return tags[:max_count]

    if include_people and len(tags) < min_count:
        add_many(facet_labels.get("people", [])[: max_count - len(tags)])

    if include_keyword_fallback and len(tags) < min_count:
        add_many(keyword_tag_candidates(description))
    if include_keyword_fallback and len(tags) < min_count:
        add_many(keyword_tag_candidates(label))
    if fallback_tags and len(tags) < min_count:
        add_many(fallback_tags)

    return tags[:max_count]


def normalize_semantic_config(config: dict, config_path: str) -> dict:
    raw = config.get("semantic_classification", {})
    if raw is None:
        raw = {}
    if not isinstance(raw, dict):
        raise ValueError("semantic_classification must be a JSON object when present.")

    taxonomy_ref = raw.get("taxonomy_path") or config.get("semantic_categories_path") or "semantic_categories.json"
    taxonomy_path = resolve_relative_path(config_path, str(taxonomy_ref)) if taxonomy_ref else None

    cache_ref = raw.get("cache_path", ".cache/semantic_embeddings.json")
    cache_path = resolve_relative_path(config_path, str(cache_ref)) if cache_ref else None

    profile_facets = raw.get("profile_facets", ["topics"])
    if not isinstance(profile_facets, list):
        raise ValueError("semantic_classification.profile_facets must be a JSON array when present.")

    threshold = float(raw.get("threshold", 0.34))
    max_categories = int(raw.get("max_categories", 3))
    batch_size = int(raw.get("batch_size", 64))
    if max_categories < 0:
        raise ValueError("semantic_classification.max_categories must be non-negative.")
    if batch_size <= 0:
        raise ValueError("semantic_classification.batch_size must be positive.")

    return {
        "enabled": bool(raw.get("enabled", False)),
        "provider": str(raw.get("provider", "tinfoil")),
        "model": str(raw.get("model", "nomic-embed-text")),
        "api_url": str(raw.get("api_url", "https://inference.tinfoil.sh/v1/embeddings")),
        "api_key_env": str(raw.get("api_key_env", "TINFOIL_API_KEY")),
        "taxonomy_path": taxonomy_path,
        "threshold": threshold,
        "max_categories": max_categories,
        "batch_size": batch_size,
        "cache_path": cache_path,
        "profile_facets": [str(name) for name in profile_facets],
        "fail_on_error": bool(raw.get("fail_on_error", False)),
    }


def load_semantic_taxonomy(path: Optional[str]) -> List[dict]:
    if not path:
        return []
    data = load_json(path)
    categories = data.get("categories", [])
    if not isinstance(categories, list):
        raise ValueError(f"Semantic taxonomy must contain a list under 'categories': {path}")

    out: List[dict] = []
    seen: Set[str] = set()
    for item in categories:
        if not isinstance(item, dict):
            raise ValueError(f"Semantic taxonomy entries must be objects: {path}")
        cid = str(item.get("id", "")).strip()
        label = str(item.get("label", "")).strip()
        if not cid or not label:
            raise ValueError(f"Semantic taxonomy entries must have id and label: {path}")
        if cid in seen:
            raise ValueError(f"Duplicate semantic category id: {cid}")
        seen.add(cid)
        out.append({
            "id": cid,
            "label": label,
            "description": str(item.get("description", "")).strip(),
            "examples": [str(v).strip() for v in item.get("examples", []) if str(v).strip()],
            "related_terms": [str(v).strip() for v in item.get("related_terms", []) if str(v).strip()],
        })
    return out


def semantic_config_report(semantic_config: dict, semantic_taxonomy: Sequence[dict], status: str = "configured") -> dict:
    api_key_env = semantic_config.get("api_key_env", "TINFOIL_API_KEY")
    return {
        "enabled": semantic_config.get("enabled", False),
        "status": status,
        "provider": semantic_config.get("provider"),
        "model": semantic_config.get("model"),
        "taxonomy_path": semantic_config.get("taxonomy_path"),
        "category_count": len(semantic_taxonomy),
        "threshold": semantic_config.get("threshold"),
        "max_categories": semantic_config.get("max_categories"),
        "profile_facets": semantic_config.get("profile_facets", []),
        "cache_path": semantic_config.get("cache_path"),
        "api_key_env": api_key_env,
        "api_key_env_present": bool(os.environ.get(str(api_key_env))),
    }


def semantic_category_profile(category: dict) -> str:
    parts = [
        f"Category: {category.get('label', '')}",
        f"Description: {category.get('description', '')}",
    ]
    examples = category.get("examples") or []
    if examples:
        parts.append("Examples: " + "; ".join(examples))
    related_terms = category.get("related_terms") or []
    if related_terms:
        parts.append("Related terms: " + "; ".join(related_terms))
    return "\n".join(part for part in parts if part.strip())


def build_semantic_profile(
    label: str,
    description: str,
    aliases: List[str],
    categories: List[str],
    type_labels: List[str],
    facet_labels: Dict[str, List[str]],
    profile_facets: Sequence[str],
) -> str:
    parts = [
        f"Title: {label}",
        f"Description: {description}",
    ]
    if aliases:
        parts.append("Alternate names: " + "; ".join(aliases[:6]))
    if categories:
        parts.append("Resource categories: " + "; ".join(categories))
    if type_labels:
        parts.append("Resource types: " + "; ".join(type_labels[:6]))
    for name in profile_facets:
        vals = facet_labels.get(name, [])
        if vals:
            parts.append(f"{name.replace('_', ' ').title()}: " + "; ".join(vals[:8]))
    return "\n".join(part for part in parts if part and not part.endswith(": "))


class TinfoilEmbeddingClient:
    def __init__(self, api_key: str, api_url: str, model: str, user_agent: str, max_retries: int = 4):
        self.api_key = api_key
        self.api_url = api_url
        self.model = model
        self.user_agent = user_agent
        self.max_retries = max_retries

    def embed(self, texts: Sequence[str]) -> List[List[float]]:
        if not texts:
            return []
        payload = json.dumps({"model": self.model, "input": list(texts)}).encode("utf-8")
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
            "User-Agent": self.user_agent,
        }
        last_error: Optional[Exception] = None
        for attempt in range(self.max_retries):
            try:
                request = urllib.request.Request(self.api_url, data=payload, headers=headers, method="POST")
                with urllib.request.urlopen(request, timeout=60) as response:
                    data = json.loads(response.read().decode("utf-8"))
                rows = sorted(data.get("data", []), key=lambda row: row.get("index", 0))
                embeddings = [row.get("embedding", []) for row in rows]
                if len(embeddings) != len(texts):
                    raise ValueError(f"Embedding response contained {len(embeddings)} vectors for {len(texts)} texts.")
                return embeddings
            except urllib.error.HTTPError as e:
                detail = e.read().decode("utf-8", "replace")[:1000]
                last_error = RuntimeError(f"Tinfoil embeddings HTTP {e.code}: {detail}")
            except Exception as e:  # noqa: BLE001 - keep builder resilient around optional embeddings.
                last_error = e
            if attempt < self.max_retries - 1:
                time.sleep(min(2 ** attempt, 8))
        raise RuntimeError(f"Embedding request failed after {self.max_retries} attempts: {last_error}")


def embedding_cache_key(provider: str, model: str, text: str) -> str:
    raw = f"{provider}\0{model}\0{text}".encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def load_embedding_cache(path: Optional[str]) -> Dict[str, List[float]]:
    if not path or not os.path.exists(path):
        return {}
    data = load_json(path)
    embeddings = data.get("embeddings", {})
    if isinstance(embeddings, dict):
        return {str(k): v for k, v in embeddings.items() if isinstance(v, list)}
    return {}


def save_embedding_cache(path: Optional[str], cache: Dict[str, List[float]]) -> None:
    if not path:
        return
    save_json(path, {"schema_version": "1.0", "generated_at": now_iso(), "embeddings": cache})


def embed_texts_cached(
    texts: Sequence[str],
    semantic_config: dict,
    client: Optional[TinfoilEmbeddingClient],
    cache: Dict[str, List[float]],
) -> List[List[float]]:
    provider = semantic_config["provider"]
    model = semantic_config["model"]
    batch_size = int(semantic_config["batch_size"])
    keys = [embedding_cache_key(provider, model, text) for text in texts]
    missing_texts: List[str] = []
    missing_keys: List[str] = []
    for key, text in zip(keys, texts):
        if key not in cache:
            missing_keys.append(key)
            missing_texts.append(text)

    if missing_texts and client is None:
        raise RuntimeError("Embedding cache is incomplete and no embedding client is available.")

    for i in range(0, len(missing_texts), batch_size):
        batch = missing_texts[i : i + batch_size]
        batch_keys = missing_keys[i : i + batch_size]
        assert client is not None
        vectors = client.embed(batch)
        for key, vector in zip(batch_keys, vectors):
            cache[key] = vector

    return [cache[key] for key in keys]


def cosine_similarity(a: Sequence[float], b: Sequence[float]) -> float:
    if not a or not b or len(a) != len(b):
        return 0.0
    dot = sum(x * y for x, y in zip(a, b))
    norm_a = math.sqrt(sum(x * x for x in a))
    norm_b = math.sqrt(sum(y * y for y in b))
    if norm_a == 0 or norm_b == 0:
        return 0.0
    return dot / (norm_a * norm_b)


def apply_semantic_classification(
    entities: List[dict],
    semantic_profiles: Dict[str, str],
    semantic_taxonomy: Sequence[dict],
    semantic_config: dict,
    user_agent: str,
) -> dict:
    report = semantic_config_report(semantic_config, semantic_taxonomy, "disabled")
    if not semantic_config.get("enabled", False):
        return report
    if not semantic_taxonomy:
        report["status"] = "skipped_empty_taxonomy"
        return report
    if semantic_config.get("provider") != "tinfoil":
        raise ValueError(f"Unsupported semantic embedding provider: {semantic_config.get('provider')}")

    try:
        cache = load_embedding_cache(semantic_config.get("cache_path"))
        category_texts = [semantic_category_profile(cat) for cat in semantic_taxonomy]
        qids = [ent["qid"] for ent in entities]
        entity_texts = [semantic_profiles.get(qid, "") for qid in qids]
        all_texts = category_texts + entity_texts
        provider = semantic_config["provider"]
        model = semantic_config["model"]
        missing_cache_entries = sum(
            embedding_cache_key(provider, model, text) not in cache
            for text in all_texts
        )

        api_key_env = semantic_config.get("api_key_env", "TINFOIL_API_KEY")
        api_key = os.environ.get(str(api_key_env))
        if missing_cache_entries and not api_key:
            report["status"] = "skipped_missing_api_key"
            report["missing_cache_entry_count"] = missing_cache_entries
            print(f"Semantic classification skipped: {api_key_env} is not set and the embedding cache is incomplete.", file=sys.stderr)
            return report

        client = None
        if api_key:
            client = TinfoilEmbeddingClient(
                api_key=api_key,
                api_url=semantic_config["api_url"],
                model=model,
                user_agent=user_agent,
            )
        category_vectors = embed_texts_cached(category_texts, semantic_config, client, cache)
        entity_vectors = embed_texts_cached(entity_texts, semantic_config, client, cache)

        assigned_count = 0
        entity_updates: List[Tuple[List[dict], List[str]]] = []
        for ent, vector in zip(entities, entity_vectors):
            scored = []
            for category, category_vector in zip(semantic_taxonomy, category_vectors):
                score = cosine_similarity(vector, category_vector)
                if score >= semantic_config["threshold"]:
                    scored.append((score, category))
            scored.sort(key=lambda item: (-item[0], item[1]["label"]))
            picked = scored[: int(semantic_config["max_categories"])]
            semantic_categories = [
                {
                    "id": category["id"],
                    "label": category["label"],
                    "score": round(score, 4),
                    "source": f"embedding:{semantic_config['provider']}:{semantic_config['model']}",
                }
                for score, category in picked
            ]
            semantic_category_labels = [category["label"] for _score, category in picked]
            entity_updates.append((semantic_categories, semantic_category_labels))
            if semantic_category_labels:
                assigned_count += 1

        try:
            save_embedding_cache(semantic_config.get("cache_path"), cache)
        except Exception as e:  # noqa: BLE001 - cache persistence is only an optimization.
            print(f"Semantic embedding cache was not saved: {e}", file=sys.stderr)

        # Apply results only after every entity and category embedding was
        # classified successfully. This preserves existing assignments when an
        # optional semantic refresh is skipped or fails partway through.
        for ent, (semantic_categories, semantic_category_labels) in zip(entities, entity_updates):
            ent["semantic_categories"] = semantic_categories
            ent["semantic_category_labels"] = semantic_category_labels
            if semantic_category_labels:
                ent["search_text"] = (ent.get("search_text", "") + "\n" + " ".join(semantic_category_labels)).strip()

        report = semantic_config_report(semantic_config, semantic_taxonomy, "ok")
        report["assigned_entity_count"] = assigned_count
        report["embedding_cache_only"] = missing_cache_entries == 0
        return report
    except Exception as e:  # noqa: BLE001 - semantic classification is optional.
        if semantic_config.get("fail_on_error", False):
            raise
        report["status"] = "error"
        report["error"] = str(e)
        print(f"Semantic classification failed: {e}", file=sys.stderr)
        return report


def build_text_blob(label: str, description: str, aliases: List[str], type_labels: List[str], facet_labels: Dict[str, List[str]], tags: List[str]) -> str:
    parts = [label, description, " ".join(aliases), " ".join(type_labels), " ".join(tags)]
    for vals in facet_labels.values():
        parts.append(" ".join(vals))
    return "\n".join(p for p in parts if p).strip()


def _stored_string_list(value: Any, field_name: str, qid: str) -> List[str]:
    if value is None:
        return []
    if not isinstance(value, list):
        raise ValueError(f"Stored entity {qid} field {field_name!r} must be a JSON array.")
    return [str(item) for item in value if str(item).strip()]


def reconstruct_semantic_profiles(entities: Sequence[dict], semantic_config: dict) -> Tuple[Dict[str, str], Dict[str, str]]:
    """Rebuild semantic and base search profiles from persisted entity records.

    This deliberately uses only browser-facing fields already written to
    entities.json. It must remain independent of Wikidata claims, labels, and
    graph state so semantic classifications can be refreshed in isolation.
    """
    profiles: Dict[str, str] = {}
    search_texts: Dict[str, str] = {}
    seen_qids: Set[str] = set()

    for index, ent in enumerate(entities):
        if not isinstance(ent, dict):
            raise ValueError(f"Stored entity at index {index} must be a JSON object.")
        qid = str(ent.get("qid", "")).strip()
        if not qid:
            raise ValueError(f"Stored entity at index {index} has no qid.")
        if qid in seen_qids:
            raise ValueError(f"Stored entities contain duplicate qid {qid}.")
        seen_qids.add(qid)

        label = str(ent.get("label") or ent.get("title") or qid)
        description = str(ent.get("description") or "")
        aliases = _stored_string_list(ent.get("aliases"), "aliases", qid)
        categories = _stored_string_list(ent.get("categories"), "categories", qid)
        type_labels = _stored_string_list(ent.get("type_labels", ent.get("types")), "type_labels", qid)
        raw_facets = ent.get("facets_labels", ent.get("facets", {})) or {}
        if not isinstance(raw_facets, dict):
            raise ValueError(f"Stored entity {qid} field 'facets_labels' must be a JSON object.")
        facet_labels = {
            str(name): _stored_string_list(values, f"facets_labels.{name}", qid)
            for name, values in raw_facets.items()
        }
        tags = _stored_string_list(ent.get("tags"), "tags", qid)

        profiles[qid] = build_semantic_profile(
            label,
            description,
            aliases,
            categories,
            type_labels,
            facet_labels,
            semantic_config["profile_facets"],
        )
        search_texts[qid] = build_text_blob(label, description, aliases, type_labels, facet_labels, tags)

    return profiles, search_texts


def csv_quote_cell(val: Any) -> str:
    if val is None:
        return ""
    if isinstance(val, (list, tuple, set)):
        return "; ".join(str(x) for x in val)
    if isinstance(val, dict):
        return json.dumps(val, ensure_ascii=False)
    return str(val)


def write_csv(path: str, rows: List[dict], columns: Sequence[str]) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=list(columns))
        w.writeheader()
        for row in rows:
            w.writerow({c: csv_quote_cell(row.get(c)) for c in columns})


def _property_entry_enabled(entry: Any) -> bool:
    if isinstance(entry, dict):
        return bool(entry.get("enabled", True))
    return True


def _property_entry_label(pid: str, entry: Any) -> str:
    if isinstance(entry, str):
        return entry
    if isinstance(entry, dict):
        return str(entry.get("label") or entry.get("name") or pid)
    return pid


def _property_entry_limit(entry: Any, default_limit: int) -> int:
    if isinstance(entry, dict) and entry.get("limit") is not None:
        try:
            return max(0, int(entry["limit"]))
        except (TypeError, ValueError):
            return default_limit
    return default_limit


def parse_property_entries(raw: Any, default_limit: int) -> Tuple[Dict[str, str], Dict[str, int], Dict[str, dict]]:
    """Normalize property allow-list entries.

    Accepts either the original compact form:
      {"P31": "instance of"}

    or the structured allow-list form:
      {"P31": {"label": "instance of", "tier": "core", "limit": 50}}
    """
    labels: Dict[str, str] = {}
    limits: Dict[str, int] = {}
    report_entries: Dict[str, dict] = {}
    if not raw:
        return labels, limits, report_entries
    if not isinstance(raw, dict):
        raise ValueError("Property allow-list sections must be JSON objects keyed by Wikidata property ID.")
    for pid, entry in raw.items():
        if not PID_RE.match(pid):
            raise ValueError(f"Invalid property ID in allow-list: {pid!r}")
        enabled = _property_entry_enabled(entry)
        label = _property_entry_label(pid, entry)
        limit = _property_entry_limit(entry, default_limit)
        if enabled:
            labels[pid] = label
            limits[pid] = limit
        if isinstance(entry, dict):
            report = dict(entry)
            report.setdefault("label", label)
            report.setdefault("enabled", enabled)
            report.setdefault("limit", limit)
        else:
            report = {"label": label, "enabled": enabled, "limit": limit}
        report_entries[pid] = report
    return labels, limits, report_entries


def normalize_property_allowlist(config: dict) -> Tuple[Dict[str, str], Dict[str, str], Dict[str, int], Dict[str, int], dict]:
    """Return active outgoing/incoming allow-lists and a serializable report.

    The builder now prefers the structured `property_allowlist` block. It also
    supports older configs that only define `outgoing_properties` and
    `incoming_properties`.
    """
    default_outgoing_limit = int(config.get("outgoing_limit_per_property_per_qid", 100))
    default_incoming_limit = int(config.get("incoming_limit_per_property_per_qid", 75))
    allow = config.get("property_allowlist") or {}
    if not isinstance(allow, dict):
        raise ValueError("property_allowlist must be a JSON object when present.")

    raw_outgoing = allow.get("outgoing", config.get("outgoing_properties", {}))
    raw_incoming = allow.get("incoming", config.get("incoming_properties", {}))
    outgoing_labels, outgoing_limits, outgoing_report = parse_property_entries(raw_outgoing, default_outgoing_limit)
    incoming_labels, incoming_limits, incoming_report = parse_property_entries(raw_incoming, default_incoming_limit)

    high_volume = allow.get("high_volume_properties", {}) if isinstance(allow.get("high_volume_properties", {}), dict) else {}
    report = {
        "version": allow.get("version", "legacy" if not allow else None),
        "default_policy": allow.get("default_policy", "deny"),
        "description": allow.get("description", "Only listed Wikidata properties are used for graph expansion or reverse lookups."),
        "notes": allow.get("notes", []),
        "outgoing_property_count": len(outgoing_labels),
        "incoming_property_count": len(incoming_labels),
        "outgoing": outgoing_report,
        "incoming": incoming_report,
        "high_volume_properties": high_volume,
    }
    return outgoing_labels, incoming_labels, outgoing_limits, incoming_limits, report


@dataclass
class ResolvedAllowlist:
    """Single resolved view of the property policy, whatever input form produced it.

    The builder accepts three input shapes (an external allow-list file, an inline
    `property_allowlist` block, or legacy top-level `outgoing_properties` keys).
    This bundles the resolved active properties, per-property limits, the report to
    embed in metadata, and the document to persist as property_allowlist.json, so
    the builder never has to reason about which input path was taken.
    """

    config: dict
    outgoing_props: Dict[str, str]
    incoming_props: Dict[str, str]
    outgoing_limits: Dict[str, int]
    incoming_limits: Dict[str, int]
    report: dict
    saved_document: dict
    path: Optional[str]


def resolve_property_allowlist(raw_config: dict, config_path: str, override_path: Optional[str] = None) -> ResolvedAllowlist:
    """Resolve any supported property-policy input form into one canonical view.

    Compiles an external allow-list file (if referenced) into the config, then
    normalizes the result into active outgoing/incoming properties and limits. The
    embedded report prefers the richer allow-list summary and falls back to the
    legacy normalization report; the persisted document is the raw allow-list file
    when one was used, otherwise the report itself.
    """
    config, raw_allowlist, path = apply_property_allowlist(raw_config, config_path, override_path)
    outgoing_props, incoming_props, outgoing_limits, incoming_limits, legacy_report = normalize_property_allowlist(config)
    report = config.get("_property_allowlist") or legacy_report
    saved_document = raw_allowlist if raw_allowlist is not None else report
    return ResolvedAllowlist(
        config=config,
        outgoing_props=outgoing_props,
        incoming_props=incoming_props,
        outgoing_limits=outgoing_limits,
        incoming_limits=incoming_limits,
        report=report,
        saved_document=saved_document,
        path=path,
    )


def get_property_limit(pid: str, limits: Dict[str, int], default_limit: int) -> int:
    return int(limits.get(pid, default_limit))


def active_property_counts(config: dict, outgoing_props: Dict[str, str], incoming_props: Dict[str, str]) -> Dict[str, int]:
    """Summary counts of the properties active for each extraction role."""
    return {
        "outgoing": len(outgoing_props),
        "incoming": len(incoming_props),
        "dates": len(config.get("date_properties", [])),
        "urls": len(config.get("url_properties", [])),
        "identifiers": len(config.get("identifier_properties", [])),
        "coordinates": len(config.get("coordinate_properties", [])),
        "derived_shared_properties": len(config.get("derived_relationships", {}).get("shared_properties", {})),
    }


def configured_pids(
    config: dict,
    outgoing_props: Dict[str, str],
    incoming_props: Dict[str, str],
    *,
    include_coordinates: bool,
    include_derived: bool,
) -> Set[str]:
    """Union of allow-listed property IDs, filtered to valid PIDs.

    Callers select whether coordinate and derived-relationship properties are
    included. Value-scanning callers omit them (coordinates carry no entity
    targets); the property-label fetch includes them so every configured
    property gets an official label.
    """
    pids: Set[str] = set(outgoing_props) | set(incoming_props)
    for vals in config.get("facet_properties", {}).values():
        pids.update(vals)
    pids.update(config.get("url_properties", []))
    pids.update(config.get("date_properties", []))
    pids.update(config.get("identifier_properties", []))
    if include_coordinates:
        pids.update(config.get("coordinate_properties", []))
    if include_derived:
        pids.update(config.get("derived_relationships", {}).get("shared_properties", {}).keys())
    return {pid for pid in pids if PID_RE.match(pid)}


def allowed_reference_properties(config: dict, outgoing_props: Dict[str, str], incoming_props: Dict[str, str]) -> Set[str]:
    """Properties whose entity values may be fetched for labels/facets.

    This intentionally avoids scanning every claim on every entity. The catalog
    remains bounded not only in graph expansion, but also in label-fetching.
    """
    return configured_pids(config, outgoing_props, incoming_props, include_coordinates=False, include_derived=False)


def derive_relationships(explicit_edges: List[dict], labels: Dict[str, str], config: dict) -> List[dict]:
    shared = config.get("derived_relationships", {}).get("shared_properties", {})
    max_pairs = int(config.get("derived_relationships", {}).get("max_pairs_per_shared_value", 250))
    # property -> target -> sources
    buckets: Dict[Tuple[str, str], Set[str]] = defaultdict(set)
    for e in explicit_edges:
        pid = e.get("property_pid")
        target = e.get("target_qid")
        source = e.get("source_qid")
        if pid in shared and QID_RE.match(target or "") and QID_RE.match(source or ""):
            buckets[(pid, target)].add(source)
    derived: List[dict] = []
    seen: Set[Tuple[str, str, str, str]] = set()
    for (pid, shared_qid), sources in buckets.items():
        srcs = sorted(sources)
        if len(srcs) < 2:
            continue
        pairs = list(itertools.combinations(srcs, 2))
        if len(pairs) > max_pairs:
            pairs = pairs[:max_pairs]
        relation = shared[pid]
        for a, b in pairs:
            key = (a, b, pid, shared_qid)
            if key in seen:
                continue
            seen.add(key)
            shared_label = labels.get(shared_qid, shared_qid)
            derived.append({
                "source_qid": a,
                "target_qid": b,
                "property_pid": pid,
                "property_label": relation,
                "relation_label": relation,
                "shared_qid": shared_qid,
                "shared_label": shared_label,
                "relationship_type": "derived",
                "evidence": "derived_from_shared_statement",
                "explanation_template": "{source} and {target} are connected because both have " + relation + f" '{shared_label}'.",
            })
    return derived


class EntityStore:
    """Caches Wikidata entities and batches on-demand fetches.

    Owns the entity cache shared across build stages (graph crawl, label
    resolution, record assembly) and the batched fetch helpers that keep the
    catalog bounded in label-fetching as well as graph expansion.
    """

    def __init__(self, client: WikiClient, language: str = "en"):
        self.client = client
        self.language = language
        self.cache: Dict[str, dict] = {}

    def ensure(self, qids: Iterable[str]) -> None:
        missing = [q for q in sorted(set(qids)) if q not in self.cache and QID_RE.match(q)]
        for batch in chunked(missing, 50):
            print(f"Fetching entities: {', '.join(batch)}")
            self.cache.update(self.client.wbgetentities(batch, language=self.language))

    def ensure_labels(self, qids: Iterable[str]) -> None:
        missing = [
            q
            for q in sorted(set(qids))
            if QID_RE.match(q) and not self.cache.get(q, {}).get("labels")
        ]
        for batch in chunked(missing, 50):
            print(f"Fetching labels: {', '.join(batch)}")
            self.cache.update(self.client.wbgetentities(batch, language=self.language))

    def get(self, qid: str) -> dict:
        return self.cache.get(qid, {})


def crawl_graph(
    store: EntityStore,
    seed_qids: Sequence[str],
    outgoing_props: Dict[str, str],
    incoming_props: Dict[str, str],
    outgoing_limit: int,
    incoming_limit: int,
    outgoing_limits: Dict[str, int],
    incoming_limits: Dict[str, int],
    max_hops: int,
    max_nodes: int,
    endpoints: Sequence[str],
    include_incoming: bool,
) -> Tuple[Dict[Tuple[str, str, str], dict], Dict[str, int]]:
    """Bounded BFS expansion from the seeds; returns edge_map and per-node depths."""
    edge_map: Dict[Tuple[str, str, str], dict] = {}
    depths: Dict[str, int] = {q: 0 for q in seed_qids}
    frontier: deque[str] = deque(seed_qids)
    store.ensure(seed_qids)

    while frontier:
        current = frontier.popleft()
        depth = depths[current]
        if depth >= max_hops:
            continue
        entity = store.get(current)
        if not entity:
            continue

        # Outgoing expansion from entity JSON.
        for pid, target in get_entity_targets(entity, set(outgoing_props.keys()), outgoing_limit, outgoing_limits):
            prop_label = outgoing_props.get(pid, pid)
            key = (current, pid, target)
            if key not in edge_map:
                edge_map[key] = make_edge(current, target, pid, prop_label, "outgoing", depth + 1, "wikidata_entity_json")
            if target not in depths and len(depths) < max_nodes:
                depths[target] = depth + 1
                store.ensure([target])
                frontier.append(target)

        # Controlled reverse expansion through selected properties.
        if include_incoming:
            for pid, reverse_label in incoming_props.items():
                if len(depths) >= max_nodes:
                    break
                query_limit = get_property_limit(pid, incoming_limits, incoming_limit)
                if query_limit <= 0:
                    continue
                query = reverse_query(current, pid, query_limit)
                for endpoint in endpoints:
                    try:
                        rows = store.client.sparql(endpoint, query)
                    except Exception as e:
                        print(f"Reverse query failed for {current} {pid} on {endpoint}: {e}", file=sys.stderr)
                        continue
                    found = []
                    for row in rows:
                        uri = row.get("subject", {}).get("value", "")
                        subject = uri.rsplit("/", 1)[-1]
                        if QID_RE.match(subject):
                            found.append(subject)
                    store.ensure(found)
                    for subject in found:
                        key = (subject, pid, current)
                        if key not in edge_map:
                            edge_map[key] = make_edge(subject, current, pid, reverse_label, "incoming", depth + 1, endpoint)
                        if subject not in depths and len(depths) < max_nodes:
                            depths[subject] = depth + 1
                            frontier.append(subject)
    return edge_map, depths


def resolve_property_labels(
    client: WikiClient, edge_map: Dict[Tuple[str, str, str], dict], configured_property_ids: Set[str], language: str
) -> Dict[str, str]:
    """Fetch official labels for every property used in edges or configured for extraction."""
    property_ids = sorted({e[1] for e in edge_map.keys()} | configured_property_ids)
    prop_entities = client.wbgetentities(property_ids, language=language)
    return {pid: entity_label(ent, language, pid) for pid, ent in prop_entities.items()}


def resolve_reference_labels(
    store: EntityStore,
    config: dict,
    outgoing_props: Dict[str, str],
    incoming_props: Dict[str, str],
    all_qids: Sequence[str],
    language: str,
) -> Dict[str, str]:
    """Ensure and return labels for facet targets, relationship targets, and category classes."""
    referenced_qids: Set[str] = set(all_qids)
    label_pids = allowed_reference_properties(config, outgoing_props, incoming_props)
    for ent in store.cache.values():
        for pid in label_pids:
            for _pid, parsed, _claim in iter_claim_values(ent, pid):
                if parsed.get("kind") == "entity" and QID_RE.match(parsed.get("id", "")):
                    referenced_qids.add(parsed["id"])
    for qid in all_qids:
        for vals in collect_facets(store.get(qid), config.get("facet_properties", {})).values():
            referenced_qids.update(q for q in vals if QID_RE.match(q))
    for classes in config.get("category_classes", {}).values():
        referenced_qids.update(q for q in classes if QID_RE.match(q))
    store.ensure(referenced_qids)
    store.ensure_labels(referenced_qids)
    return {qid: entity_label(store.get(qid), language, qid) for qid in referenced_qids}


def finalize_explicit_edges(edge_map: Dict[Tuple[str, str, str], dict], prop_labels: Dict[str, str]) -> List[dict]:
    """Apply official property labels to edges and return them sorted deterministically."""
    explicit_edges: List[dict] = []
    for (_src, pid, _tgt), e in edge_map.items():
        configured_relation_label = e.get("relation_label") or e.get("property_label") or pid
        official_property_label = prop_labels.get(pid, e.get("property_label", pid))
        e["property_label"] = official_property_label
        e["relation_label"] = configured_relation_label if configured_relation_label != pid else official_property_label
        explicit_edges.append(e)
    explicit_edges.sort(key=lambda e: (e.get("hop", 99), e["source_qid"], e["property_pid"], e["target_qid"]))
    return explicit_edges


def build_entity_records(
    store: EntityStore,
    config: dict,
    all_qids: Sequence[str],
    seed_qids: Sequence[str],
    depths: Dict[str, int],
    label_map: Dict[str, str],
    category_inferred: Dict[str, Set[str]],
    out_counts: Counter,
    in_counts: Counter,
    tagging: dict,
    semantic_config: dict,
    language: str,
) -> Tuple[List[dict], Dict[str, str]]:
    """Assemble the per-entity output records and their semantic-classification profiles."""
    seed_set = set(seed_qids)
    facet_properties = config.get("facet_properties", {})
    date_properties = config.get("date_properties", [])
    url_properties = config.get("url_properties", [])
    identifier_properties = config.get("identifier_properties", [])
    coordinate_properties = config.get("coordinate_properties", ["P625"])

    entities_out: List[dict] = []
    semantic_profiles: Dict[str, str] = {}
    for qid in all_qids:
        ent = store.get(qid)
        label = entity_label(ent, language, qid)
        description = entity_description(ent, language)
        aliases = entity_aliases(ent, language)
        facets_qids = collect_facets(ent, facet_properties)
        facets_labels = {name: [label_map.get(v, v) for v in vals] for name, vals in facets_qids.items()}
        type_qids = facets_qids.get("resource_types", [])
        type_labels = [label_map.get(v, v) for v in type_qids]
        categories = sorted(category_inferred.get(qid, set()))
        dates = collect_dates(ent, date_properties)
        years = sorted({d["year"] for vals in dates.values() for d in vals if isinstance(d.get("year"), int)})
        first_year = years[0] if years else None
        urls = collect_urls(ent, url_properties)
        identifiers = collect_identifiers(ent, identifier_properties)
        coordinates = collect_coordinates(ent, coordinate_properties)
        tags = generate_tags(
            label,
            description,
            categories,
            type_labels,
            facets_labels,
            min_count=tagging["min_count"],
            max_count=tagging["max_count"],
            include_people=tagging["include_people"],
            include_places=tagging["include_places"],
            include_keyword_fallback=tagging["include_keyword_fallback"],
            fallback_tags=tagging["fallback_tags"],
        )
        text_blob = build_text_blob(label, description, aliases, type_labels, facets_labels, tags)
        semantic_profiles[qid] = build_semantic_profile(
            label,
            description,
            aliases,
            categories,
            type_labels,
            facets_labels,
            semantic_config["profile_facets"],
        )
        entities_out.append({
            "qid": qid,
            "wikidata_url": WD_ENTITY_URL + qid,
            "uri": WD_ENTITY_URI + qid,
            "label": label,
            "description": description,
            "aliases": aliases,
            "seed": qid in seed_set,
            "depth": depths[qid],
            "categories": categories,
            "tags": tags,
            "semantic_categories": [],
            "semantic_category_labels": [],
            "type_qids": type_qids,
            "type_labels": type_labels,
            "facets_qids": facets_qids,
            "facets_labels": facets_labels,
            "dates": dates,
            "years": years,
            "first_year": first_year,
            "urls": urls,
            "identifiers": identifiers,
            "coordinates": coordinates,
            "out_degree": out_counts[qid],
            "in_degree": in_counts[qid],
            "search_text": text_blob,
        })
    return entities_out, semantic_profiles


def compute_facet_counts(entities_out: Sequence[dict]) -> Dict[str, List[dict]]:
    """Aggregate label/count facet buckets for app initialization."""
    facet_counts: Dict[str, Counter] = defaultdict(Counter)
    for ent in entities_out:
        for cat in ent.get("categories", []):
            facet_counts["categories"][cat] += 1
        for tag in ent.get("tags", []):
            facet_counts["tags"][tag] += 1
        for label in ent.get("semantic_category_labels", []):
            facet_counts["semantic_categories"][label] += 1
        for name, vals in ent.get("facets_labels", {}).items():
            for val in vals:
                facet_counts[name][val] += 1
        for year in ent.get("years", []):
            facet_counts["years"][str(year)] += 1
    return {name: [{"label": k, "count": v} for k, v in counts.most_common()] for name, counts in facet_counts.items()}


def write_entity_outputs(out_dir: str, entities_out: List[dict], facets_out: Dict[str, List[dict]]) -> None:
    """Write outputs that can be regenerated entirely from entity records."""
    save_json(os.path.join(out_dir, "entities.json"), entities_out)
    save_json(os.path.join(out_dir, "facets.json"), facets_out)
    write_csv(os.path.join(out_dir, "entities.csv"), entities_out, ENTITY_CSV_COLUMNS)


def write_outputs(
    out_dir: str,
    entities_out: List[dict],
    all_relationships: List[dict],
    explicit_edges: List[dict],
    derived_edges: List[dict],
    facets_out: Dict[str, List[dict]],
    metadata: dict,
    allowlist_document: dict,
) -> None:
    """Write all JSON and CSV data-bundle files to the output directory."""
    write_entity_outputs(out_dir, entities_out, facets_out)
    save_json(os.path.join(out_dir, "relationships.json"), all_relationships)
    save_json(os.path.join(out_dir, "explicit_relationships.json"), explicit_edges)
    save_json(os.path.join(out_dir, "derived_relationships.json"), derived_edges)
    save_json(os.path.join(out_dir, "metadata.json"), metadata)
    save_json(os.path.join(out_dir, "property_allowlist.json"), allowlist_document)

    write_csv(os.path.join(out_dir, "relationships.csv"), all_relationships, [
        "relationship_type", "source_qid", "target_qid", "property_pid", "property_label", "shared_qid", "shared_label", "evidence"
    ])


def build_semantic_only(
    args: argparse.Namespace,
    config: dict,
    semantic_config: dict,
    semantic_taxonomy: Sequence[dict],
) -> None:
    """Refresh semantic outputs from an existing bundle without Wikidata access."""
    entities_path = os.path.join(args.out, "entities.json")
    metadata_path = os.path.join(args.out, "metadata.json")
    if not os.path.isfile(entities_path):
        raise FileNotFoundError(f"Semantic-only mode requires an existing entity bundle: {entities_path}")

    stored_entities = load_json(entities_path)
    if not isinstance(stored_entities, list):
        raise ValueError(f"Stored entities file must contain a JSON array: {entities_path}")

    semantic_profiles, base_search_texts = reconstruct_semantic_profiles(stored_entities, semantic_config)
    refreshed_entities = [dict(ent) for ent in stored_entities]
    for ent in refreshed_entities:
        ent["search_text"] = base_search_texts[ent["qid"]]

    semantic_report = apply_semantic_classification(
        refreshed_entities,
        semantic_profiles,
        semantic_taxonomy,
        semantic_config,
        str(config.get("user_agent", "SEEKCommons-Resource-Hub-PoC/semantic-only")),
    )
    # A skipped or failed optional classifier must not erase or partially
    # rewrite the semantic fields already present in the saved bundle.
    entities_out = refreshed_entities if semantic_report.get("status") == "ok" else stored_entities
    facets_out = compute_facet_counts(entities_out)

    if os.path.isfile(metadata_path):
        metadata = load_json(metadata_path)
        if not isinstance(metadata, dict):
            raise ValueError(f"Stored metadata file must contain a JSON object: {metadata_path}")
    else:
        metadata = {
            "generated_at": now_iso(),
            "source": "Existing entities.json semantic refresh",
        }

    semantic_report["mode"] = "semantic_only"
    semantic_report["last_run_at"] = now_iso()
    semantic_report["input"] = "entities.json"
    metadata["entity_count"] = len(entities_out)
    metadata["semantic_classification"] = semantic_report

    write_entity_outputs(args.out, entities_out, facets_out)
    save_json(metadata_path, metadata)
    print(json.dumps(metadata, indent=2))


def build(args: argparse.Namespace) -> None:
    raw_config = load_json(args.config)
    semantic_config = normalize_semantic_config(raw_config, args.config)
    semantic_taxonomy = load_semantic_taxonomy(semantic_config.get("taxonomy_path"))

    if getattr(args, "semantic_only", False):
        print(f"Semantic-only input: {os.path.join(args.out, 'entities.json')}")
        print(f"Semantic taxonomy: {semantic_config.get('taxonomy_path')} ({len(semantic_taxonomy)} categories)")
        build_semantic_only(args, raw_config, semantic_config, semantic_taxonomy)
        return

    allowlist = resolve_property_allowlist(raw_config, args.config, args.property_allowlist)
    config = allowlist.config
    outgoing_props, incoming_props = allowlist.outgoing_props, allowlist.incoming_props
    outgoing_limits, incoming_limits = allowlist.outgoing_limits, allowlist.incoming_limits
    language = config.get("language", "en")
    max_hops = int(args.max_hops if args.max_hops is not None else config.get("max_hops", 2))
    max_nodes = int(args.max_nodes if args.max_nodes is not None else config.get("max_nodes", 1500))
    outgoing_limit = int(config.get("outgoing_limit_per_property_per_qid", 100))
    incoming_limit = int(config.get("incoming_limit_per_property_per_qid", 75))
    endpoints = config.get("sparql_endpoints", ["https://query-main.wikidata.org/sparql", "https://query-scholarly.wikidata.org/sparql"])
    tagging = normalize_tagging_config(config)

    if args.validate_config:
        validation_report = {
            "config": os.path.abspath(args.config),
            "property_allowlist_path": allowlist.path,
            "property_allowlist": allowlist.report,
            "active_property_counts": active_property_counts(config, outgoing_props, incoming_props),
            "facet_properties": config.get("facet_properties", {}),
            "derived_shared_properties": config.get("derived_relationships", {}).get("shared_properties", {}),
            "tagging": tagging,
            "semantic_classification": semantic_config_report(semantic_config, semantic_taxonomy),
            "status": "ok",
        }
        print(json.dumps(validation_report, indent=2))
        return

    seed_qids = read_seed_qids(args.seed)
    client = WikiClient(config["user_agent"], pause=float(config.get("request_pause_seconds", 0.0)))

    print(f"Seed QIDs: {', '.join(seed_qids)}")
    print(f"Expansion: max_hops={max_hops}, max_nodes={max_nodes}")
    if allowlist.path:
        print(f"Property allow-list: {allowlist.path}")
    if semantic_config.get("enabled", False):
        print(f"Semantic taxonomy: {semantic_config.get('taxonomy_path')} ({len(semantic_taxonomy)} categories)")

    store = EntityStore(client, language)
    edge_map, depths = crawl_graph(
        store,
        seed_qids,
        outgoing_props,
        incoming_props,
        outgoing_limit,
        incoming_limit,
        outgoing_limits,
        incoming_limits,
        max_hops,
        max_nodes,
        endpoints,
        bool(args.include_incoming),
    )

    all_qids = sorted(depths.keys(), key=lambda q: (depths[q], int(q[1:])))
    store.ensure(all_qids)

    # Fetch property entities and target entities used only as facet/class labels.
    configured_property_ids = configured_pids(
        config, outgoing_props, incoming_props, include_coordinates=True, include_derived=True
    )
    prop_labels = resolve_property_labels(client, edge_map, configured_property_ids, language)
    label_map = resolve_reference_labels(store, config, outgoing_props, incoming_props, all_qids, language)

    category_inferred = run_category_inference(client, endpoints, all_qids, config.get("category_classes", {}))

    explicit_edges = finalize_explicit_edges(edge_map, prop_labels)
    derived_edges = derive_relationships(explicit_edges, label_map, config)
    all_relationships = explicit_edges + derived_edges

    # Build incoming/outgoing adjacency counts.
    out_counts = Counter(e["source_qid"] for e in explicit_edges)
    in_counts = Counter(e["target_qid"] for e in explicit_edges)

    entities_out, semantic_profiles = build_entity_records(
        store,
        config,
        all_qids,
        seed_qids,
        depths,
        label_map,
        category_inferred,
        out_counts,
        in_counts,
        tagging,
        semantic_config,
        language,
    )

    semantic_report = apply_semantic_classification(
        entities_out,
        semantic_profiles,
        semantic_taxonomy,
        semantic_config,
        config["user_agent"],
    )
    unresolved_facet_label_qids = sorted({
        str(val)
        for ent in entities_out
        for vals in ent.get("facets_labels", {}).values()
        for val in vals
        if QID_RE.match(str(val))
    })
    if unresolved_facet_label_qids:
        print(f"Warning: {len(unresolved_facet_label_qids)} facet labels still unresolved.", file=sys.stderr)

    facets_out = compute_facet_counts(entities_out)

    metadata = {
        "generated_at": now_iso(),
        "seed_qids": seed_qids,
        "max_hops": max_hops,
        "max_nodes": max_nodes,
        "include_incoming": bool(args.include_incoming),
        "entity_count": len(entities_out),
        "explicit_relationship_count": len(explicit_edges),
        "derived_relationship_count": len(derived_edges),
        "source": "Wikidata via wbgetentities + WDQS main/scholarly endpoints",
        "property_allowlist": allowlist.report,
        "tagging": tagging,
        "semantic_classification": semantic_report,
        "unresolved_facet_label_count": len(unresolved_facet_label_qids),
        "unresolved_facet_label_sample": unresolved_facet_label_qids[:25],
        "active_property_counts": active_property_counts(config, outgoing_props, incoming_props),
        "notes": [
            "Graph expansion is property-allowlisted and bounded; this is not a complete Wikidata neighborhood.",
            "Explicit edges are truthy/current Wikidata statements when obtained from entity JSON or WDQS direct properties.",
            "Derived relationships are catalog convenience links based on shared topics, people, places, and containers.",
            "Date, URL, identifier, and coordinate properties are extracted onto resource records but do not create graph-neighborhood expansion by themselves.",
        ],
    }

    write_outputs(
        args.out,
        entities_out,
        all_relationships,
        explicit_edges,
        derived_edges,
        facets_out,
        metadata,
        allowlist.saved_document,
    )

    print(json.dumps(metadata, indent=2))


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Build Resource Hub static data from Wikidata QIDs")
    parser.add_argument("--seed", default="seed-qids.txt", help="Path to seed QID list")
    parser.add_argument("--config", default="hub_config.json", help="Path to configuration JSON")
    parser.add_argument("--property-allowlist", default=None, help="Optional override path for the Wikidata property allow-list JSON")
    parser.add_argument("--out", default="data", help="Output directory for static data")
    parser.add_argument("--max-hops", type=int, default=None, help="Override max_hops")
    parser.add_argument("--max-nodes", type=int, default=None, help="Override max_nodes")
    parser.add_argument("--include-incoming", action="store_true", help="Also query bounded incoming edges for selected properties")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--semantic-only",
        action="store_true",
        help="Reclassify an existing OUT/entities.json and rewrite entity/facet outputs without contacting Wikidata",
    )
    mode.add_argument("--validate-config", action="store_true", help="Validate and summarize config/allow-list without contacting Wikidata")
    return parser.parse_args()


if __name__ == "__main__":
    try:
        build(parse_args())
    except KeyboardInterrupt:
        print("Interrupted", file=sys.stderr)
        sys.exit(130)
