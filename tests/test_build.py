import argparse
import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import build as hub_build  # noqa: E402


class SemanticOnlyBuildTests(unittest.TestCase):
    def test_reclassifies_cached_entities_without_network_or_relationship_rewrites(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            out = root / "data"
            out.mkdir()
            taxonomy_path = root / "semantic_categories.json"
            cache_path = root / "semantic_embeddings.json"
            config_path = root / "hub_config.json"

            taxonomy = {
                "categories": [
                    {
                        "id": "science",
                        "label": "Science",
                        "description": "Scientific resources",
                        "examples": [],
                        "related_terms": [],
                    }
                ]
            }
            config = {
                "user_agent": "semantic-only-test",
                "semantic_classification": {
                    "enabled": True,
                    "provider": "tinfoil",
                    "model": "test-model",
                    "api_key_env": "SEMANTIC_ONLY_TEST_API_KEY",
                    "taxonomy_path": taxonomy_path.name,
                    "cache_path": cache_path.name,
                    "threshold": 0.5,
                    "max_categories": 1,
                    "batch_size": 8,
                    "profile_facets": ["topics"],
                    "fail_on_error": True,
                },
            }
            entities = [
                {
                    "qid": "Q1",
                    "label": "Test Dataset",
                    "description": "Measurements from a scientific experiment",
                    "aliases": ["Experiment data"],
                    "categories": ["dataset"],
                    "tags": ["dataset"],
                    "semantic_categories": [{"id": "old", "label": "Old Category", "score": 1.0}],
                    "semantic_category_labels": ["Old Category"],
                    "type_labels": ["scientific dataset"],
                    "facets_labels": {"topics": ["measurement"]},
                    "years": [2026],
                    "first_year": 2026,
                    "depth": 0,
                    "seed": True,
                    "wikidata_url": "https://www.wikidata.org/wiki/Q1",
                    "out_degree": 0,
                    "in_degree": 0,
                    "search_text": "stale text\nOld Category",
                }
            ]
            metadata = {"generated_at": "2026-07-01T00:00:00Z", "entity_count": 1}
            relationship_sentinel = "relationship data must remain untouched\n"

            taxonomy_path.write_text(json.dumps(taxonomy), encoding="utf-8")
            config_path.write_text(json.dumps(config), encoding="utf-8")
            (out / "entities.json").write_text(json.dumps(entities), encoding="utf-8")
            (out / "metadata.json").write_text(json.dumps(metadata), encoding="utf-8")
            (out / "relationships.json").write_text(relationship_sentinel, encoding="utf-8")

            semantic_config = hub_build.normalize_semantic_config(config, str(config_path))
            semantic_taxonomy = hub_build.load_semantic_taxonomy(str(taxonomy_path))
            profiles, _search_texts = hub_build.reconstruct_semantic_profiles(entities, semantic_config)
            texts = [hub_build.semantic_category_profile(semantic_taxonomy[0]), profiles["Q1"]]
            cached = {
                hub_build.embedding_cache_key("tinfoil", "test-model", text): [1.0, 0.0]
                for text in texts
            }
            cache_path.write_text(json.dumps({"embeddings": cached}), encoding="utf-8")

            args = argparse.Namespace(
                config=str(config_path),
                out=str(out),
                semantic_only=True,
            )
            with mock.patch.dict(hub_build.os.environ, {}, clear=True):
                with mock.patch.object(hub_build.urllib.request, "urlopen", side_effect=AssertionError("network access")):
                    with contextlib.redirect_stdout(io.StringIO()):
                        hub_build.build(args)

            rebuilt_entities = json.loads((out / "entities.json").read_text(encoding="utf-8"))
            self.assertEqual(rebuilt_entities[0]["semantic_category_labels"], ["Science"])
            self.assertNotIn("Old Category", rebuilt_entities[0]["search_text"])
            self.assertTrue(rebuilt_entities[0]["search_text"].endswith("Science"))

            facets = json.loads((out / "facets.json").read_text(encoding="utf-8"))
            self.assertEqual(facets["semantic_categories"], [{"label": "Science", "count": 1}])
            self.assertIn("Science", (out / "entities.csv").read_text(encoding="utf-8"))

            rebuilt_metadata = json.loads((out / "metadata.json").read_text(encoding="utf-8"))
            self.assertEqual(rebuilt_metadata["generated_at"], metadata["generated_at"])
            self.assertEqual(rebuilt_metadata["semantic_classification"]["status"], "ok")
            self.assertEqual(rebuilt_metadata["semantic_classification"]["mode"], "semantic_only")
            self.assertTrue(rebuilt_metadata["semantic_classification"]["embedding_cache_only"])
            self.assertEqual((out / "relationships.json").read_text(encoding="utf-8"), relationship_sentinel)

    def test_missing_key_and_cache_preserve_existing_semantic_fields(self):
        entities = [
            {
                "qid": "Q1",
                "semantic_categories": [{"id": "existing", "label": "Existing"}],
                "semantic_category_labels": ["Existing"],
                "search_text": "existing search text",
            }
        ]
        taxonomy = [{"id": "new", "label": "New", "description": "", "examples": [], "related_terms": []}]
        config = {
            "enabled": True,
            "provider": "tinfoil",
            "model": "test-model",
            "api_url": "https://example.invalid/embeddings",
            "api_key_env": "SEMANTIC_ONLY_TEST_API_KEY",
            "threshold": 0.5,
            "max_categories": 1,
            "batch_size": 8,
            "cache_path": None,
            "profile_facets": [],
            "fail_on_error": False,
            "taxonomy_path": None,
        }

        with mock.patch.dict(hub_build.os.environ, {}, clear=True):
            with contextlib.redirect_stderr(io.StringIO()):
                report = hub_build.apply_semantic_classification(
                    entities,
                    {"Q1": "Title: Existing"},
                    taxonomy,
                    config,
                    "semantic-only-test",
                )

        self.assertEqual(report["status"], "skipped_missing_api_key")
        self.assertEqual(entities[0]["semantic_category_labels"], ["Existing"])
        self.assertEqual(entities[0]["search_text"], "existing search text")


if __name__ == "__main__":
    unittest.main()
