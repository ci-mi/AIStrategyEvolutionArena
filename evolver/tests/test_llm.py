import json
import os
import subprocess
import sys
import threading
import time
from contextlib import contextmanager
from uuid import uuid4

import pytest

from evolver.cli import main
from evolver.common import ROOT, read_json
from evolver.llm_client import OpenAICompatClient, TokenBudget, TokenBudgetExceededError
from evolver.llm_config import dotenv, load_config
from evolver.mock_server import completion, mock_reply, proposal, server


@contextmanager
def endpoint(reply=mock_reply, expected_key=None):
    with server(reply=reply, expected_key=expected_key) as httpd:
        thread = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.01})
        thread.start()
        try:
            yield f"http://127.0.0.1:{httpd.server_port}/v1", httpd.requests
        finally:
            httpd.shutdown()
            thread.join()


def test_config(tmp_path):
    path = tmp_path / "options.env"
    path.write_text("# ignored\nexport LLM_MODEL='file#model'\nLLM_BASE_URL=\"http://[::1]/v1/chat/completions\" # x\n"
                    "LLM_TIMEOUT_SEC=4 # seconds\n", encoding="utf-8")
    settings = dotenv(path)
    assert settings["LLM_MODEL"] == "file#model"
    cfg = load_config(settings, {"LLM_MODEL": "cli"}, {"LLM_MODEL": "env"})
    assert cfg.model == "cli" and cfg.timeout == 4 and cfg.http_retries == 2
    assert cfg.endpoint == "http://[::1]/v1/chat/completions"
    assert load_config(settings, {}, {"LLM_MODEL": "env"}).model == "env"


@pytest.mark.parametrize("overrides", [
    {}, {"base-url": "http://localhost"}, {"base-url": "https://provider.example", "model": "test"},
    {"base-url": "http://localhost", "model": "x"*129}, {"env-file": "missing-t04.env"},
])
def test_fast_failure(tmp_path, monkeypatch, overrides):
    for k in list(os.environ):
        if k.startswith("LLM_"):
            monkeypatch.delenv(k)
    path = tmp_path / "empty.env"
    path.touch()
    assert main(["--mutator", "hybrid", "--env-file", str(path), "--out-dir", str(tmp_path / "run"),
                 *(s for k, v in overrides.items() for s in ("--" + ("" if k == "env-file" else "llm-") + k, v))]) == 2
    assert not (tmp_path / "run").exists()


@pytest.mark.parametrize("case", ["format400", "format422", "timeout", "429", "500", "401", "403", "404", "usage"])
def test_transport(case):
    secret = uuid4().hex
    def reply(body, number):
        if number == 1:
            if case == "timeout":
                time.sleep(.25)
            elif case.startswith("format"):
                return int(case[-3:]), {}, {}
            elif case.isdigit():
                return int(case), {"Retry-After": "120"}, {"error": secret}
        data = completion("OK")
        if case == "usage":
            data["usage"].pop("total_tokens")
        return 200, {}, data
    with endpoint(reply, secret) as (url, requests):
        cfg = load_config({}, {"LLM_BASE_URL": url, "LLM_MODEL": "mock", "LLM_TIMEOUT_SEC": .12},
                          {"LLM_API_KEY": secret})
        delays, audit = [], []
        client = OpenAICompatClient(cfg, delays.append)
        messages = [{"role": "user", "content": "test"}]
        if case in ("401", "403", "404"):
            with pytest.raises(ValueError, match=case) as error:
                client.complete(messages, audit.append)
            assert secret not in str(error.value) and len(requests) == 1 and not delays
        else:
            assert client.complete(messages, audit.append) == ("OK", "stop")
            if case.startswith("format"):
                client.complete(messages, audit.append)
                assert ["response_format" in req for req in requests] == [True, False, False]
            elif case == "usage":
                assert audit[-1]["usage_estimated"] and audit[-1]["total_tokens"] >= 2
            else:
                assert len(requests) == 2 and delays == [1 if case == "timeout" else 30]
        assert requests[0] == dict(model="mock", messages=messages, temperature=.7, max_tokens=2048,
                                   response_format={"type": "json_object"})
        assert secret not in json.dumps(audit)


def test_reservations():
    budget = TokenBudget(100)
    assert budget.reserve(40, 50) == 50
    with pytest.raises(TokenBudgetExceededError):
        budget.reserve(11, 20)
    budget.settle(90, 45)
    assert budget.reserve(50, 30) == 5


def run_cli(tmp_path, monkeypatch, capsys, reply, mode, generations, seeds, *extra):
    secret = uuid4().hex
    monkeypatch.setenv("LLM_API_KEY", secret)
    env = tmp_path / "empty.env"
    env.touch()
    root = tmp_path / "run"
    with endpoint(lambda p, n: reply(p, n, secret), secret) as (url, requests):
        code = main(["--mutator", mode, "--env-file", str(env), "--llm-base-url", url, "--llm-model", "mock",
                     "--out-dir", str(root), "--run-id", "mock", "--bench-seeds", "0", "--generations", str(generations),
                     "--seeds-per-gen", str(seeds), "--max-retries", "1", "--llm-http-retries", "0",
                     "--rules-param", "max_ticks=10", *extra])
    output = capsys.readouterr()
    assert secret not in output.out + output.err
    assert code == 0, output.err
    for path in root.rglob("*"):
        if path.is_file():
            assert secret.encode() not in path.read_bytes()
    stats = read_json(root / "generation_stats.json")
    traces = [json.loads(line) for path in sorted(root.glob("gen_*/llm_trace.jsonl"))
              for line in path.read_text(encoding="utf-8").splitlines()]
    usage = read_json(root / "llm_usage.json")
    assert usage["total_requests"] == len(requests) == usage["successes"] + usage["transport_errors"]
    assert usage["total_requests"] + usage["budget_blocks"] + usage["endpoint_blocks"] == len(traces)
    for k in ("prompt_tokens", "completion_tokens", "total_tokens"):
        assert sum(t[k] for t in traces) == usage[k]
    assert sum(t["latency_ms"] for t in traces) == usage["total_latency_ms"]
    assert stats["mutator_mode"] == mode and stats["config"]["llm_model"] == "mock"
    assert stats["created_at"].endswith("Z") and not stats["created_at"].startswith("1970")
    return stats, usage, requests, traces


@pytest.mark.parametrize("mode,generations,seeds", [("llm", 5, 3), ("hybrid", 3, 2)])
def test_mock_evolution(tmp_path, monkeypatch, capsys, mode, generations, seeds):
    def reply(body, n, secret):
        child = proposal(body)
        text = json.dumps(child, ensure_ascii=False)
        if n % 4 == 1:
            text = "```json\n" + text + "\n```"
        if n % 4 == 2:
            text = "<think>reason</think>\n" + text
        if n % 4 == 3:
            text = [{"type": "text", "text": text[:50]}, {"type": "text", "text": text[50:]}]
        return 200, {}, completion(text)
    stats, usage, requests, traces = run_cli(tmp_path, monkeypatch, capsys, reply, mode, generations, seeds)
    assert stats["summary"]["total_matches"] == generations * seeds
    assert usage["successes"] == (generations - 1) * (2 if mode == "llm" else 1)
    assert stats["summary"]["total_fallbacks"] == stats["summary"]["total_validation_rejections"] == 0
    assert all(t["attempt"] == 1 and t["status"] == "success" for t in traces)
    root = tmp_path / "run"
    for gen in stats["generations"]:
        if gen["generation"]:
            assert {r["origin"] for r in gen["standings"]} == ({"elite", "llm"} if mode == "llm" else {"elite", "llm", "mutated"})
        subprocess.run([sys.executable, "-B", "tools/validate_contracts.py", "--generation-stats",
                        root / "generation_stats.json", "--replay", root / gen["representative_replay"]],
                       cwd=ROOT, check=True, capture_output=True)


@pytest.mark.parametrize("protocol", ["patch","full"])
@pytest.mark.parametrize("case", ["repair", "broken", "length", "invalid", "auth", "secret", "budget"])
def test_fallback_and_repair(tmp_path, monkeypatch, capsys, case, protocol):
    def reply(body, n, secret):
        if case == "auth":
            return 401, {}, {"error": secret}
        child = proposal(body)
        if case == "invalid" or case == "repair" and n % 2:
            rules = child["operations"] if protocol == "patch" else child["rules"]
            rules[0]["priority"] = 999
        if case == "secret":
            child["rationale"] = secret
        text = "{" if case == "broken" else json.dumps(child)
        return 200, {}, completion(text, "length" if case == "length" else "stop")
    extra = ["--llm-max-total-tokens", "1"] if case == "budget" else []
    stats, usage, requests, traces = run_cli(tmp_path, monkeypatch, capsys, reply, "llm", 3, 1, "--llm-protocol", protocol, *extra)
    mutations = [m for g in stats["generations"] for m in g["mutations"] if m["outcome"] != "elite_kept"]
    if case == "repair":
        assert all(m["outcome"] == "retried_accepted" for m in mutations)
        for request in requests[1::2]:
            feedback = request["messages"][-1]["content"].split("previous_errors", 1)[1]
            assert "priority" in feedback and "999" in feedback
    else:
        assert all(m["outcome"] == "fallback_parent" and m["attempts"] == 2 for m in mutations)
    assert len(mutations) == 4
    if case == "budget":
        assert usage["budget_blocks"] == 8 and not requests
    if case == "auth":
        assert usage["transport_errors"] == 1 and usage["successes"] == 0 and usage["endpoint_blocks"] == 7

def test_budget_after_first_receipt():
    messages = [{"role": "user", "content": "test"}]
    with endpoint(lambda p, n: (200, {}, completion("OK"))) as (url, requests):
        client = OpenAICompatClient(load_config({}, {"LLM_BASE_URL": url, "LLM_MODEL": "mock",
                                                    "LLM_MAX_TOTAL_TOKENS": 100}, {}))
        assert client.complete(messages)[0] == "OK"
        with pytest.raises(TokenBudgetExceededError):
            client.complete(messages)
        assert len(requests) == 1 and client.budget.spent == 43


def test_hybrid_explicit_slot(tmp_path, monkeypatch, capsys):
    stats, _, _, _ = run_cli(tmp_path, monkeypatch, capsys, lambda p,n,key: mock_reply(p,n),
                             "hybrid", 3, 1, "--llm-slots", "1")
    for gen in stats["generations"][1:]:
        for row in gen["standings"]:
            if row["origin"] != "elite":
                assert row["origin"] == ("llm" if row["lineage_slot"] == 1 else "mutated")

def test_reject_key_argument_without_echo(capsys):
    secret = uuid4().hex
    assert main(["--llm-api-key", secret]) == main(["--llm-api-key="+secret]) == 2
    output = capsys.readouterr()
    assert secret not in output.err + output.out
