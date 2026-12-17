"""Load an Apache Ossie semantic model YAML using the official `apache-ossie` Python SDK.

Parses and validates the document with `ossie.OssieSemanticModel` (Pydantic v2 +
duplicate-key-rejecting YAML loader), then enforces the single-dataset subset
supported by this minimal DuckDB compiler.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, get_args

import yaml
from ossie import OssieDataset, OssieField, OssieMetric, OssieSemanticModel, OssieVersion
from pydantic import ValidationError

OSSIE_VERSION: str = get_args(OssieVersion)[0]


def single_dataset(model: OssieSemanticModel) -> OssieDataset:
    """Return the single dataset in a validated single-dataset model."""
    return model.datasets[0]


def dataset_source(dataset: OssieDataset) -> str:
    """Return the validated table-name string source of a dataset."""
    if not isinstance(dataset.source, str) or not dataset.source.strip():
        raise ValueError("semantic model: dataset source must be a table name string")
    return dataset.source.strip()


def is_time_field(field: OssieField) -> bool:
    """Return True if the Ossie field is marked as a time dimension."""
    return bool(field.dimension and field.dimension.is_time is True)


def expression_sql(item: OssieField | OssieMetric) -> str:
    """Return the stripped SQL expression of an Ossie field or metric."""
    return (item.expression.sql or "").strip() if item.expression else ""


def field_named(dataset: OssieDataset, name: str) -> OssieField | None:
    """Return the field with `name` in `dataset`, or `None` if not declared."""
    return next((f for f in (dataset.fields or ()) if f.name == name), None)


def metric_named(dataset: OssieDataset, name: str) -> OssieMetric | None:
    """Return the metric with `name` in `dataset`, or `None` if not declared."""
    return next((m for m in (dataset.metrics or ()) if m.name == name), None)


def _validate_supported(model: OssieSemanticModel) -> OssieSemanticModel:
    """Enforce this minimal compiler's single-dataset constraints on an `OssieSemanticModel`."""
    datasets = model.datasets or []
    if len(datasets) != 1:
        raise ValueError(
            f"semantic model: this minimal compiler supports exactly one dataset, found {len(datasets)}"
        )
    ds = datasets[0]
    dataset_source(ds)

    fields = ds.fields or []
    metrics = ds.metrics or []
    if not fields:
        raise ValueError("semantic model: the dataset declares no fields")
    if not metrics:
        raise ValueError("semantic model: the dataset declares no metrics")

    for field in fields:
        if not expression_sql(field):
            raise ValueError(f"semantic model: {field.name} expression sql is missing or empty")

    for metric in metrics:
        if not expression_sql(metric):
            raise ValueError(f"semantic model: {metric.name} expression sql is missing or empty")

    # Fields and dataset-scoped metrics share one namespace in Apache Ossie.
    field_names = {f.name for f in fields}
    for metric in metrics:
        if metric.name in field_names:
            raise ValueError(
                f'semantic model: "{metric.name}" is declared as both a field and a metric'
            )

    return model


def parse_model(document: Any) -> OssieSemanticModel:
    """Validate an in-memory mapping via `OssieSemanticModel`.

    Args:
        document: Parsed YAML/JSON mapping representing an Apache Ossie semantic model.

    Returns:
        Validated single-dataset `OssieSemanticModel`.

    Raises:
        ValueError: If `document` fails Ossie schema validation or violates this
            compiler's single-dataset constraints.
    """
    try:
        ossie_model = OssieSemanticModel.model_validate(document)
    except ValidationError as exc:
        raise ValueError(f"semantic model: {exc}") from exc
    return _validate_supported(ossie_model)


def load_model(path: str | Path) -> OssieSemanticModel:
    """Read and validate an Apache Ossie YAML file from disk.

    Args:
        path: Path to a `.yaml` or `.yml` Apache Ossie semantic model file.

    Returns:
        Validated single-dataset `OssieSemanticModel`.

    Raises:
        ValueError: If the file has duplicate YAML keys, invalid Ossie schema,
            or violates this compiler's single-dataset constraints.
    """
    raw = Path(path).read_text(encoding="utf-8")
    try:
        ossie_model = OssieSemanticModel.from_ossie_yaml(raw)
    except (ValidationError, yaml.YAMLError, ValueError) as exc:
        raise ValueError(f"semantic model: {exc}") from exc
    return _validate_supported(ossie_model)


def discover_model_files(directory: str | Path) -> list[Path]:
    """Return sorted `*.yaml` / `*.yml` files in `directory`."""
    root = Path(directory)
    if not root.is_dir():
        raise FileNotFoundError(f"Semantic models directory not found: {root}")
    return sorted(
        p for p in root.iterdir() if p.is_file() and p.suffix.lower() in {".yaml", ".yml"}
    )


def load_models(directory: str | Path) -> dict[str, OssieSemanticModel]:
    """Load all Apache Ossie YAML files in `directory`, keyed by `model.name`."""
    models: dict[str, OssieSemanticModel] = {}
    for path in discover_model_files(directory):
        model = load_model(path)
        if model.name in models:
            raise ValueError(f'semantic model: duplicate model name "{model.name}" in {path.name}')
        models[model.name] = model
    if not models:
        raise ValueError(f"semantic model: no YAML models found in {directory}")
    return models


def resolve_model(spec: str | Path, models_dir: str | Path) -> tuple[Path, OssieSemanticModel]:
    """Resolve a semantic model by file path, `model.name`, or filename stem.

    Args:
        spec: Explicit path to a YAML file, or a model name / filename stem to
            look up inside `models_dir`.
        models_dir: Directory containing `*.yaml` / `*.yml` semantic models.

    Returns:
        Tuple of `(resolved_path, model)`.

    Raises:
        ValueError: If no matching model is found in `models_dir`.
    """
    candidate = Path(spec)
    if candidate.is_file():
        return candidate, load_model(candidate)

    name = str(spec).strip()
    available: list[str] = []
    for path in discover_model_files(models_dir):
        model = load_model(path)
        available.append(model.name)
        if model.name == name or path.stem == name:
            return path, model

    raise ValueError(
        f'Unknown semantic model "{name}". Available models: {", ".join(available) or "(none)"}'
    )
