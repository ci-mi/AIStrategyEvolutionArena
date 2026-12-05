import json
import subprocess
import os
import sys
from decimal import Decimal
from copy import deepcopy

import pytest

from evolver.common import BASELINES, read_json, validator
from evolver.migrator import migrate_v1_to_v2
from evolver.mock_server import mock_reply
from evolver.tests.test_llm import run_cli
from evolver.tournament import DEFAULT_ENGINE
from evolver.validator import StrategyGatekeeper


@pytest.mark.parametrize("field,value", [("set_reg",0),("set_state",0),
    ("condition_groups",[[{"metric":"TICK","op":"GT","value":0}]]),
    ("action",{"type":"FOLLOW","follow_target":"NEAREST_ALLY"}),
    ("action",{"type":"GUARD","guard_target":"CURRENT_CELL"}),
    *(("conditions",[{"metric":m,"op":"EQ","value":0}]) for m in ("SELF_REG","SELF_STATE",
        "NEAREST_RESOURCE_DIR","NEAREST_ALLY_DIR","NEAREST_ENEMY_DIR","NEAREST_SIGNAL_DIR"))])
def test_legacy_gate(field,value,tmp_path):
    gene=read_json(BASELINES[0])
    gene["rules"][0][field]=value
    assert not StrategyGatekeeper().validate(gene).valid
    path=tmp_path/"gene.json"
    path.write_text(json.dumps(gene),encoding="utf-8")
    assert subprocess.run([DEFAULT_ENGINE,"--migrate-v2",path],capture_output=True).returncode==3


def test_migrators_and_bounds(tmp_path):
    gene=read_json(BASELINES[0])
    gene["rules"][0]["conditions"]=[{"metric":"TICK","op":"GTE","value":0}]*8
    original=deepcopy(gene)
    path=tmp_path/"source.json"
    path.write_text(json.dumps(gene),encoding="utf-8")
    result=migrate_v1_to_v2(gene)
    assert gene==original and result==json.loads(subprocess.check_output([DEFAULT_ENGINE,"--migrate-v2",path]))
    assert migrate_v1_to_v2(result)==result
    result["rules"][0]["condition_groups"][0].append(gene["rules"][0]["conditions"][0])
    assert not StrategyGatekeeper().validate(result).valid


def test_migration_pipe_preserves_large_generation_and_utf8(tmp_path):
    gene = read_json(BASELINES[0])
    source = tmp_path / "gene.json"
    raw = json.dumps(gene, ensure_ascii=False).replace('"generation": 0', '"generation": 1e309')
    source.write_text(raw, encoding="utf-8")
    result = subprocess.check_output([sys.executable, "-B", "-m", "evolver.migrator", source],
                                     env={**os.environ, "PYTHONIOENCODING": "gbk"})
    migrated = json.loads(result.decode("utf-8"), parse_float=Decimal)
    assert migrated["generation"] == 10**309 and migrated["name"] == gene["name"]


def test_mock_v2_patch(tmp_path,monkeypatch,capsys):
    run_cli(tmp_path,monkeypatch,capsys,lambda p,n,_:mock_reply(p,n),"llm",2,1,"--strategy-version","2.0.0")
    stats=read_json(tmp_path/"run/generation_stats.json")
    validator("generation_stats").validate(stats)
    assert stats["summary"]["total_fallbacks"]==0
    rows=stats["generations"][-1]["standings"]
    assert any(r["origin"]=="llm" for r in rows)
    for row in rows:
        gene=read_json(tmp_path/"run"/row["strategy_path"])
        assert StrategyGatekeeper().validate(gene).valid and gene["schema_version"]=="2.0.0"
        if row["origin"]=="llm":
            assert "set_reg" in gene["rules"][0]
