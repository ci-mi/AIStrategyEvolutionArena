"""Shared local contracts and atomic UTF-8 output."""
import json
import os
from functools import lru_cache
from pathlib import Path
from tempfile import NamedTemporaryFile

from jsonschema import Draft202012Validator

ROOT = Path(__file__).resolve().parent.parent
BASELINES = tuple(ROOT / "contracts/examples" / f"{name}.json"
                  for name in ("miner_coop", "raider_aggro", "nomad_scout"))
PALETTE = ("#2E86AB", "#D64933", "#2CA58D", "#F4A261", "#7B2CBF", "#E76F51")


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


@lru_cache
def schema(name):
    return read_json(ROOT / "contracts" / f"{name}.schema.json")


@lru_cache
def validator(name, definition=None):
    document = schema(name)
    if definition:
        document = {"$defs": document["$defs"], "$ref": f"#/$defs/{definition}"}
    return Draft202012Validator(document)


def write_text(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=path.parent, delete=False) as temp:
        tmp = Path(temp.name)
    try:
        tmp.write_bytes(text.encode("utf-8"))
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def write_json(path, obj):
    write_text(path, json.dumps(obj, ensure_ascii=False, indent=2, allow_nan=False) + "\n")

