"""Exercise Studio over the same loopback HTTP boundary used by the viewer."""
import http.client
import json
import os
import threading
import time
from contextlib import contextmanager

import pytest

from evolver.common import ROOT, validator
from evolver.mock_server import mock_reply, server as mock_server
from evolver.studio import create_server
from evolver.tournament import DEFAULT_ENGINE


SECRET = "sk-studio-secret-9999"
BASE = ["contracts/examples/" + name + ".json" for name in ("miner_coop", "raider_aggro", "nomad_scout")]


@contextmanager
def serving(server):
    with server:
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": .02})
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join()


class Client:
    def __init__(self, port):
        self.port = port

    def request(self, path, body=None, *, status=200, headers=None, method=None):
        headers = {"Content-Type": "application/json", **(headers or {})}
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=15)
        try:
            connection.request(method or ("GET" if body is None else "POST"), path,
                               None if body is None else json.dumps(body), headers)
            response = connection.getresponse()
            data = response.read()
            assert SECRET.encode() not in data
            assert response.status == status, (response.status, data[:350])
            return response.headers, data
        finally:
            connection.close()

    def json(self, *args, **kwargs):
        return json.loads(self.request(*args, **kwargs)[1])

    def wait(self, job, timeout=45):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            detail = self.json("/api/jobs/" + job["id"])
            if detail["status"] not in ("queued", "running"):
                assert detail["status"] == "succeeded", detail
                return detail
            time.sleep(.04)
        pytest.fail("任务超时 " + job["id"])


@pytest.fixture
def studio(tmp_path, monkeypatch):
    env = tmp_path / "settings.json"
    env.write_text("", encoding="utf-8")
    for key in list(os.environ):
        if key.startswith("LLM_"):
            monkeypatch.delenv(key)
    monkeypatch.setenv("LLM_API_KEY", SECRET)
    def open_studio():
        @contextmanager
        def start():
            with serving(create_server("127.0.0.1", 0, tmp_path / "runs", DEFAULT_ENGINE, env)) as app:
                yield Client(app.server_port)
        return start()
    return open_studio


def evolution(**values):
    return dict({"mutator": "random", "generations": 2, "seeds_per_generation": 1,
                 "evolution_seed": 42, "elite_count": 1, "rules_params": {"max_ticks": 10}}, **values)


def match(**values):
    return dict({"strategies": BASE, "seed": 2**64 - 1, "rules_params": {"max_ticks": 10}}, **values)


def test_static_and_capabilities(studio, tmp_path):
    index = ROOT / "viewer/index.html"
    original = index.read_bytes()
    marker = b'<meta name="arena-studio" content="1">'
    with studio() as client:
        assert client.request("/", status=302)[0]["Location"] == "/viewer/"
        for url in ("/viewer/", "/viewer/index.html"):
            headers, body = client.request(url)
            assert body.count(marker) == 1 and marker not in original
            assert headers["X-Arena-Studio"] == "1"
            assert headers["Link"] == '<./>; rel="index"'
        assert index.read_bytes() == original
        caps = client.json("/api/capabilities")
        assert caps["engine_available"] and caps["active_job_id"] is None
        assert caps["llm"] == dict(configured=False, model=None, base_url_host=None)
        example_root = ROOT / "contracts/examples"
        strategies = set(BASE) | {p.relative_to(ROOT).as_posix() for folder in ("v2", "champions")
                                  for p in (example_root / folder).glob("*.json")}
        assert {s["path"] for s in caps["strategies"]} == strategies
        assert b'miner_coop.json' in client.request("/contracts/examples/")[1]
        for url in ("/.env", "/.git/HEAD", "/.venv/", "/viewer/../.env",
                    "/contracts/%2e%2e/.git/config", "/studio-runs/.env", "/viewer/build/"):
            client.request(url, status=404)
        runs = tmp_path / "runs"
        runs.mkdir(exist_ok=True)
        blob = runs / "generation_stats.json"
        blob.write_text('{"sample":"' + "a" * 65520 + SECRET + '"}', encoding="utf-8")
        assert "已脱敏" in client.json("/studio-runs/generation_stats.json")["sample"]


def test_origin_host_and_sensitive_fields(studio):
    with studio() as client:
        url = "/api/matches"
        origin = "http://127.0.0.1:" + str(client.port)
        for headers in ({"Origin": "https://other.invalid"}, {"Referer": "http://other.invalid/"},
                        {"Origin": origin, "Referer": "https://other.invalid/"},
                        {"Host": "other.invalid"}, {"Origin": origin + "/path"}):
            client.request(url, match(), headers=headers, status=403)
        for body in (match(llm_api_key=SECRET), match(rules_params={"nested": [{"API_KEY": SECRET}]})):
            client.request(url, body, status=400)
        client.request("/api/jobs/absent/cancel", {"api_key": SECRET}, status=400)
        client.request("/api/jobs/absent", status=404)
        accepted = client.json(url, match(), headers={"Origin": origin, "Referer": origin + "/viewer/"}, status=202)
        client.wait(accepted)


@pytest.mark.parametrize("url,body", [
    ("matches", match(preset="unknown")), ("evolutions", evolution(screening_mode="unknown")),
    ("matches", match(seed=True)), ("matches", match(seed=2**64)),
    ("matches", match(rules_params={"map_width": 15})), ("matches", match(rules_params={"max_ticks": 5001})),
    ("matches", match(rules_params={"other": 1})), ("matches", match(strategies=BASE[:1])),
    ("matches", match(strategies=["../.env", BASE[0]])),
    ("evolutions", evolution(run_id="../no")), ("evolutions", evolution(generations=101)),
    ("evolutions", evolution(llm_protocol="patch")), ("evolutions", evolution(llm_slots=[0])),
    ("evolutions", evolution(mutator="llm",llm_slots=[0])), ("evolutions", evolution(mutator="hybrid",llm_slots=[3])),
    ("evolutions", evolution(mutator="hybrid",llm_slots=[True])), ("evolutions", evolution(mutator="llm",llm_protocol="x")),
    ("evolutions", evolution(bench_seeds=201)), ("evolutions", evolution(bench_seed=2**64)),
    ("evolutions", evolution(hall_size=33)), ("evolutions", evolution(seeds_per_generation=201)), ("evolutions", evolution(elite_count=4)),
    ("evolutions", evolution(mutator="llm")), ("evolutions", evolution(mutator="hybrid")),
    ("evolutions", evolution(mutator="llm", llm_base_url="https://other.invalid/v1", llm_model="model"))
])
def test_admission(studio, url, body):
    with studio() as client:
        assert client.json("/api/" + url, body, status=400)["error"]
        assert client.json("/api/jobs")["jobs"] == []


def test_preset_in_both_studio_jobs(studio):
    with studio() as client:
        job = client.wait(client.json("/api/matches", match(preset="large_army"), status=202))
        header = json.loads(client.request(job["artifacts"]["replay_url"])[1].splitlines()[0])
        assert header["rules_params"]["initial_units_per_faction"] == 20
        assert header["rules_params"]["max_ticks"] == 10
        body = evolution(preset="resource_desert", screening_mode="two_stage", seeds_per_generation=2,
                         generations=1, bench_seeds=0)
        job = client.wait(client.json("/api/evolutions", body, status=202))
        stats = client.json(job["artifacts"]["stats_url"])
        assert stats["config"]["rules_params"]["resource_cluster_count"] == 3
        assert stats["config"]["rules_params"]["max_ticks"] == 10
        assert "screening_mode" not in stats["config"]


def test_real_match_and_history_after_restart(studio):
    with studio() as client:
        job = client.wait(client.json("/api/matches", match(), status=202))
        assert job["ranking"]
        url = job["artifacts"]["replay_url"]
        records = [json.loads(line) for line in client.request(url)[1].splitlines()]
        assert records[0]["seed"] == 2**64 - 1
        for record in records:
            validator("replay_frame").validate(record)
    with studio() as client:
        history = client.json("/api/jobs")
        assert history["jobs"] == []
        assert url in [item["artifacts"].get("replay_url") for item in history["recent_runs"]]


@pytest.mark.parametrize("mode", ["random", "hybrid"])
def test_real_evolution(studio, monkeypatch, mode):
    with serving(mock_server(expected_key=SECRET)) as mock:
        monkeypatch.setenv("LLM_MODEL", "studio-mock")
        monkeypatch.setenv("LLM_BASE_URL", f"http://127.0.0.1:{mock.server_port}/v1")
        with studio() as client:
            llm = client.json("/api/capabilities")["llm"]
            assert llm == dict(configured=True, model="studio-mock", base_url_host=f"http://127.0.0.1:{mock.server_port}")
            options = dict(llm_protocol="full",llm_slots=[0,1,2]) if mode == "hybrid" else {}
            job = client.wait(client.json("/api/evolutions", evolution(mutator=mode, run_id="demo", **options), status=202))
            if mode == "hybrid":
                assert client.json(job["artifacts"]["llm_usage_url"])["protocol"] == "full"
                assert client.json(job["artifacts"]["memory_url"])["run_id"] == "demo"
            else:
                assert not {"llm_usage_url","memory_url"} & job["artifacts"].keys()
            assert job["progress"] == {"completed_generations": 2, "total_generations": 2}
            stats = client.json(job["artifacts"]["stats_url"])
            validator("generation_stats").validate(stats)
            assert len(stats["generations"]) == 2 and stats["mutator_mode"] == mode
            assert bool(mock.requests) == (mode == "hybrid")
            assert len(client.request(job["artifacts"]["replay_url"])[1].splitlines()) >= 3
            discovered = client.json("/api/capabilities")["strategies"]
            generated = next(s for s in discovered if s["path"].endswith("/strategies/slot_00.json"))
            client.wait(client.json("/api/matches", match(strategies=[generated["path"], BASE[1]]), status=202))


def test_studio_benchmark_artifact(studio, tmp_path):
    with studio() as client:
        body = evolution(run_id="bench", bench_seeds=4, bench_seed=2**64-1, hall_size=0, generations=1,
                         seeds_per_generation=51)
        job = client.wait(client.json("/api/evolutions", body, status=202))
        url = job["artifacts"]["benchmark_url"]
        assert url == "/studio-runs/bench/benchmark.json"
        report = client.json(url)
        validator("benchmark_report").validate(report)
        assert report["benchmark_seed"] == 2**64-1
        assert report["config"]["seeds_per_matchup"] == 4 and not report["hall_of_fame"]
        (tmp_path / "runs/bench/benchmark.json").write_text("{}", encoding="utf-8")
        history = client.json("/api/jobs")["recent_runs"][0]["artifacts"]
        assert "stats_url" in history and "benchmark_url" not in history


def test_conflict_progress_cancel_and_resubmit(studio, monkeypatch):
    entered, release = threading.Event(), threading.Event()
    def slow_mock(payload, number):
        entered.set()
        release.wait(20)
        return mock_reply(payload, number)
    with serving(mock_server(reply=slow_mock, expected_key=SECRET)) as mock:
        monkeypatch.setenv("LLM_MODEL", "studio-mock")
        monkeypatch.setenv("LLM_BASE_URL", f"http://127.0.0.1:{mock.server_port}/v1")
        with studio() as client:
            job = client.json("/api/evolutions", evolution(mutator="hybrid", generations=3), status=202)
            try:
                assert entered.wait(15)
                url = "/api/jobs/" + job["id"]
                assert client.json(url)["progress"]["completed_generations"] == 1
                client.request("/api/matches", match(), status=409)
                cancelled = client.json(url + "/cancel", {})
                assert cancelled["status"] == "cancelled"
                assert client.json("/api/capabilities")["active_job_id"] is None
                client.wait(client.json("/api/matches", match(), status=202))
                assert client.json(url)["status"] == "cancelled"
            finally:
                release.set()


def test_failure_log_is_bounded_and_redacted(studio, monkeypatch):
    import sys
    from evolver import studio as module
    managed_process = module.ManagedProcess
    def noisy_worker(argv, env):
        script = ("import os, sys\n"
                  "for i in range(220): print(i)\n"
                  "print(os.environ['LLM_API_KEY'], file=sys.stderr)\n"
                  "sys.exit(7)")
        return managed_process([sys.executable, "-B", "-u", "-c", script], env)

    monkeypatch.setattr(module, "ManagedProcess", noisy_worker)
    with studio() as client:
        job = client.json("/api/matches", match(), status=202)
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            detail = client.json("/api/jobs/" + job["id"])
            if detail["status"] == "failed":
                break
            time.sleep(.02)
        assert detail["status"] == "failed" and not detail["artifacts"]
        assert len(detail["logs"]) == 200 and "[已脱敏]" in detail["logs"]
        assert detail["logs"][-1].endswith("7")
        assert client.json("/api/capabilities")["active_job_id"] is None


def test_repeat_match_hashes(studio):
    from hashlib import sha256
    def digests(client):
        job = client.wait(client.json("/api/matches", match(), status=202))
        replay = job["artifacts"]["replay_url"]
        summary = replay.rsplit("/", 1)[0] + "/summary.json"
        return [sha256(client.request(url)[1]).hexdigest() for url in (replay, summary)]
    with studio() as client:
        first, second = digests(client), digests(client)
        assert first == second
        print("Studio uint64-max 10 ticks replay/summary SHA256", *first)


def ladder_entry(i=0):
    return dict(name=f"选手 {i}", version="2.0.0", elo=150000, wins=3, games=6,
                win_rate=.5, ci95=[.18, .82], opponents=2, timestamp="2026-12-05T10:00:00Z")


def test_ladder_persistence_and_private_mount(studio, tmp_path):
    folder = tmp_path / "runs/demo/gen_000/strategies"
    folder.mkdir(parents=True)
    target = folder / "slot_00.json"
    target.write_bytes((ROOT / BASE[0]).read_bytes())
    with studio() as client:
        assert client.json("/api/ladder") == {"bosses": [], "entries": []}
        boss = client.json("/api/ladder/bosses", {"path": "studio-runs/demo/gen_000/strategies/slot_00.json",
                                                "label": "冠军", "note": "留出集"}, status=201)
        assert boss["strategy"]["id"] == "miner_coop_v1"
        assert b"_ladder" not in client.request("/studio-runs/")[1]
        client.request("/studio-runs/_ladder/bosses.json", status=404)
        private = tmp_path / "runs/_ladder/strategies"
        private.mkdir()
        (private/"copy.json").write_bytes(target.read_bytes())
        assert all("_ladder" not in s["path"] for s in client.json("/api/capabilities")["strategies"])
        assert all(r["run_id"] != "_ladder" for r in client.json("/api/jobs")["recent_runs"])
        client.json("/api/ladder/entries", ladder_entry(), status=201)
    with studio() as client:
        data = client.json("/api/ladder")
        assert data == {"bosses": [boss], "entries": [ladder_entry()]}
        url = "/api/ladder/bosses/" + boss["id"]
        client.request(url, method="DELETE", headers={"Origin": "http://example.invalid"}, status=403)
        client.request(url, {"extra": True}, method="DELETE", status=400)
        assert len(client.json("/api/ladder")["bosses"]) == 1
        client.request(url, method="DELETE")
        client.request("/api/ladder/bosses/miner_coop_v1", method="DELETE", status=404)
        assert client.json("/api/ladder")["bosses"] == []


def test_ladder_admission(studio, tmp_path):
    with studio() as client:
        for ref in ("studio-runs/../strategies/file.json", BASE[0], "studio-runs/_ladder/strategies/file.json"):
            client.request("/api/ladder/bosses", {"path": ref}, status=400)
        folder = tmp_path/"runs/demo/strategies"
        folder.mkdir(parents=True)
        (folder/"broken.json").write_text("{}")
        client.request("/api/ladder/bosses", {"path": "studio-runs/demo/strategies/broken.json"}, status=400)
        for extra in ({"other": 1}, {"name": SECRET}, {"wins": 7}, {"version": []}, {"ci95": [-1, 1]}):
            client.request("/api/ladder/entries", {**ladder_entry(), **extra}, status=400)
        client.request("/api/ladder/entries", {**ladder_entry(), "name": "x"*16384}, status=413)
        client.request("/api/ladder/entries", ladder_entry(), headers={"Origin": "http://example.invalid"}, status=403)
        assert client.json("/api/ladder") == {"bosses": [], "entries": []}


def test_ladder_concurrent_writers_and_retention(studio, tmp_path):
    from concurrent.futures import ThreadPoolExecutor
    with studio() as client:
        client.json("/api/ladder")
        file = tmp_path/"runs/_ladder/leaderboard.json"
        file.write_text(json.dumps([ladder_entry(i) for i in range(490)]), encoding="utf-8")
        with ThreadPoolExecutor(max_workers=4) as workers:
            list(workers.map(lambda i: client.json("/api/ladder/entries", ladder_entry(i), status=201), range(490, 510)))
        client.json("/api/ladder/entries", ladder_entry(509), status=201)
        rows = client.json("/api/ladder")["entries"]
        assert len(rows) == 500
        assert {v["name"] for v in rows} == {ladder_entry(i)["name"] for i in range(10, 510)}
        assert rows == json.loads(file.read_bytes())
        assert not list(file.parent.glob("*.tmp"))
