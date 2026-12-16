#!/usr/bin/env python3
"""Validate the semantic model against the vendored Apache Ossie schema.

Run through `uv` so the one dependency is resolved per invocation, the same way
`scripts/iceberg/analyses.py` gets its DuckDB. Offline: the schema is vendored in
`semantic/schema/`, so this check never reaches the network.

Usage:
    python scripts/harness/check_ossie.py semantic/crowd.yaml
    python scripts/harness/check_ossie.py other.yaml --schema path/to/schema.json
"""

import json
import sys
from pathlib import Path

try:
    from jsonschema import Draft202012Validator
    import yaml
except ImportError as error:  # pragma: no cover - only on a broken environment
    print(f"check-ossie needs jsonschema and pyyaml: {error}", file=sys.stderr)
    raise SystemExit(2)

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_SCHEMA = ROOT / "semantic" / "schema" / "ossie-schema.json"


def fail(message: str) -> None:
    print(message, file=sys.stderr)


def main(argv: list[str]) -> int:
    if not argv or argv[0] in {"-h", "--help"}:
        print(__doc__)
        return 0

    model_path = Path(argv[0])
    schema_path = Path(argv[argv.index("--schema") + 1]) if "--schema" in argv else DEFAULT_SCHEMA

    try:
        schema = json.loads(schema_path.read_text())
    except (OSError, ValueError) as error:
        fail(f"cannot read the schema at {schema_path}: {error}")
        return 2

    try:
        document = yaml.safe_load(model_path.read_text())
    except (OSError, yaml.YAMLError) as error:
        fail(f"cannot read the model at {model_path}: {error}")
        return 1

    errors = sorted(Draft202012Validator(schema).iter_errors(document), key=lambda error: list(error.path))
    if errors:
        fail(f"{model_path} does not conform to the Apache Ossie schema ({len(errors)} problem(s)):")
        for error in errors:
            where = ".".join(str(part) for part in error.absolute_path) or "(root)"
            fail(f"  {where}: {error.message}")
        fail("")
        fail("Fix the model, or update semantic/schema/ossie-schema.json if the spec has moved.")
        return 1

    version = document.get("version") if isinstance(document, dict) else None
    print(f"OK: {model_path} conforms to the Apache Ossie schema (version {version})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
