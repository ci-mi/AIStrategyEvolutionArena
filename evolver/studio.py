"""Local Arena Studio workloads and web service."""
from __future__ import annotations

import argparse
import html
import ipaddress
import json
import math
import mimetypes
import os
import re
import signal
import subprocess
import sys
import tempfile
import threading
import time
from collections import deque
from datetime import datetime
from hashlib import sha256
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit
from uuid import uuid4

from .benchmark import DEFAULT_BENCHMARK_SEED
from .common import BASELINES, ROOT, read_json, schema, validator, write_json
from .presets import PRESETS, preset_rules
from .rules_defaults import validate_rules_semantics
from .llm_client import redact
from .llm_config import dotenv, load_config
from .tournament import DEFAULT_ENGINE
from .validator import StrategyGatekeeper


class _WindowsJob:
    """A kernel job owns the entire process tree until its last handle closes."""
    def __init__(self):
        import ctypes
        from ctypes import wintypes

        class BasicLimits(ctypes.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD),
                ("SchedulingClass", wintypes.DWORD),
            ]

        class ExtendedLimits(ctypes.Structure):
            _fields_ = [
                ("BasicLimitInformation", BasicLimits), ("IoInfo", ctypes.c_uint64 * 6),
                ("ProcessMemoryLimit", ctypes.c_size_t), ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t),
            ]

        self.kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        self.kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        self.kernel.CreateJobObjectW.restype = wintypes.HANDLE
        self.kernel.SetInformationJobObject.argtypes = [
            wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD,
        ]
        self.kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        self.kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        self.handle = self.kernel.CreateJobObjectW(None, None)
        if not self.handle:
            raise ctypes.WinError(ctypes.get_last_error())
        limits = ExtendedLimits()
        limits.BasicLimitInformation.LimitFlags = 0x00002000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not self.kernel.SetInformationJobObject(self.handle, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
            err = ctypes.WinError(ctypes.get_last_error())
            self.close()
            raise err

    def assign_and_resume(self, process):
        import ctypes
        from ctypes import wintypes

        # Popen owns the Windows process handle and closes the main thread handle.
        # NtResumeProcess resumes the suspended child only after job assignment.
        handle = int(process._handle)
        if not self.kernel.AssignProcessToJobObject(self.handle, handle):
            raise ctypes.WinError(ctypes.get_last_error())
        resume = ctypes.WinDLL("ntdll").NtResumeProcess
        resume.argtypes = [wintypes.HANDLE]
        status = resume(handle)
        if status:
            raise OSError(f"无法恢复受控子进程（NTSTATUS {status & 0xffffffff:#x}）")

    def close(self):
        if self.handle:
            self.kernel.CloseHandle(self.handle)
            self.handle = None


class ManagedProcess:
    """Launch one workload and retain ownership of its engine subprocesses."""
    def __init__(self, argv, env):
        self._lock = threading.RLock()
        self._stopped = False
        self._job = _WindowsJob() if os.name == "nt" else None
        self.process = None
        try:
            self.process = subprocess.Popen(
                argv, cwd=ROOT, env=env, shell=False, stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                encoding="utf-8", errors="replace", start_new_session=self._job is None,
                creationflags=0x00000004 if self._job else 0,  # CREATE_SUSPENDED
            )
            if self._job:
                self._job.assign_and_resume(self.process)
        except BaseException:
            if self._job:
                self._job.close()
            if self.process is not None:
                self.process.kill()
                self.process.wait()
                self.process.stdout.close()
            raise

    def stop(self):
        with self._lock:
            if self._stopped:
                return
            if self._job:
                try:
                    self.process.terminate()
                finally:
                    self._job.close()  # Kill any workers still running in the job.
            else:
                try:
                    os.killpg(self.process.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
            try:
                self.process.wait(timeout=1)
            except subprocess.TimeoutExpired:
                self.process.kill()
            if not self._job:
                # The parent may already have exited while a worker ignored SIGTERM.
                try:
                    os.killpg(self.process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            self.process.wait()
            self._stopped = True

    def close(self):
        with self._lock:
            if self.process.poll() is None:
                self.stop()
            if self._job:
                self._job.close()
            self.process.stdout.close()
            self._stopped = True


class StudioError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def require(condition, message):
    if not condition:
        raise StudioError(400, message)


def integer(value, minimum, maximum, label):
    require(type(value) is int and minimum <= value <= maximum,
            f"{label} 需要 {minimum} 至 {maximum} 的整数")
    return value


def resolve_public(root, path):
    try:
        return (path.is_relative_to(root) and path.resolve() == path
                and all(public_component(p) for p in path.relative_to(root).parts))
    except (OSError, RuntimeError):
        return False


def rules_for(value):
    require(isinstance(value, dict), "规则参数必须是对象")
    properties = schema("match_config")["$defs"]["rules_params_partial"]["properties"]
    for key, setting in value.items():
        require(key in properties, "规则参数包含未知字段")
        field = properties[key]
        if field["type"] == "boolean":
            require(type(setting) is bool, f"{key} 需要布尔值")
        else:
            integer(setting, field["minimum"], field["maximum"], key)
    errors = validate_rules_semantics(value)
    require(not errors, "，".join(errors))
    return value


@dataclass
class StudioJob:
    id: str
    kind: str
    run_id: str
    directory: Path
    total: int
    status: str = "queued"
    started: float = field(default_factory=time.monotonic)
    ended: float | None = None
    completed: int = 0
    checkpoint_stamp: int = 0
    logs: deque = field(default_factory=lambda: deque(maxlen=200))
    artifacts: dict = field(default_factory=dict)
    ranking: list = field(default_factory=list)
    process: object = None
    thread: threading.Thread | None = None
    stopping: bool = False


class StudioJobManager:
    def __init__(self, runs_dir, engine_bin, env_file=None):
        self.runs_dir = Path(runs_dir).resolve()
        self.engine = Path(engine_bin).resolve()
        self.env_file = Path(env_file).resolve() if env_file else None
        self.settings = dotenv(self.env_file)
        self.env = {**os.environ, **{k: v for k, v in self.settings.items()
                                    if k.startswith("LLM_") and k not in os.environ}}
        self.secrets = tuple(dict.fromkeys(v.strip() for v in (
            os.environ.get("LLM_API_KEY", ""), self.settings.get("LLM_API_KEY", "")) if v.strip()))
        self.lock = threading.RLock()
        self.jobs = {}
        self.active = None
        self.closed = False
        self.strategy_cache = {}
        self.runs_dir.mkdir(parents=True, exist_ok=True)

    def clean(self, text):
        for secret in sorted(self.secrets, key=len, reverse=True):
            text = redact(text, secret)
        return text

    def _store_path(self, name):
        directory = self.runs_dir / "_ladder"
        path = directory / (name + ".json")
        if path.resolve() != path or directory.resolve() != directory or path == self.env_file:
            raise StudioError(500, "天梯存储位置无效")
        directory.mkdir(exist_ok=True)
        return path

    def _write_rows(self, name, rows):
        path = self._store_path(name)
        with tempfile.NamedTemporaryFile(dir=path.parent, suffix=".tmp", mode="w", encoding="utf-8", delete=False) as stream:
            temporary = Path(stream.name)
            try:
                json.dump(rows, stream, ensure_ascii=False, allow_nan=False)
                stream.flush()
                os.fsync(stream.fileno())
            except BaseException:
                stream.close()
                temporary.unlink(missing_ok=True)
                raise
        try:
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)

    def _rows(self, name):
        path = self._store_path(name)
        if not path.exists():
            self._write_rows(name, [])
        rows = read_json(path)
        if not isinstance(rows, list):
            raise StudioError(500, "天梯存储格式无效")
        return rows

    def ladder(self):
        with self.lock:
            return dict(bosses=self._rows("bosses"), entries=self._rows("leaderboard"))

    def add_boss(self, body):
        with self.lock:
            require(set(body) <= {"path", "cell", "label", "note"}, "守关策略字段无效")
            ref = body.get("path")
            require(isinstance(ref, str) and ref.startswith("studio-runs/"), "仅支持运行产物")
            parts = ref.split("/")[1:]
            require(all(public_component(p) for p in parts), "策略路径无效")
            path = self.runs_dir.joinpath(*parts)
            require(resolve_public(self.runs_dir, path) and path != self.env_file, "策略路径无效")
            cell = None
            if path.name == "map_elites.json":
                coords = body.get("cell")
                require(isinstance(coords, list) and len(coords) == 2 and all(type(v) is int for v in coords), "生态位坐标无效")
                require(path.is_file(), "生态位存档不存在")
                archive = read_json(path)
                require(validator("map_elites").is_valid(archive), "生态位存档无效")
                cell = next((c for c in archive["cells"] if [c["bin_x"], c["bin_y"]] == coords), None)
                require(cell is not None, "生态位为空")
                target = cell["strategy_path"].split("/")
                require(all(public_component(p) for p in target), "精英策略路径无效")
                path = path.parent.joinpath(*target)
            else:
                require("cell" not in body, "只有生态位存档接受坐标")
            require(path.parent.name == "strategies" and path.suffix == ".json" and path.is_file()
                    and resolve_public(self.runs_dir, path) and path != self.env_file, "只接受运行目录中的策略文件")
            raw = path.read_bytes()
            result = StrategyGatekeeper().validate(raw)
            require(result.valid, "守关策略校验失败")
            strategy = result.strategy
            if cell:
                require(cell["strategy_id"] == strategy["id"] and cell["strategy_sha256"] == sha256(raw).hexdigest(),
                        "生态位与策略文件不一致")
            label, note = body.get("label", strategy["name"]), body.get("note", "")
            require(isinstance(label, str) and 0 < len(label.strip()) <= 64 and isinstance(note, str) and len(note) <= 256,
                    "标签或备注长度无效")
            source = path.relative_to(self.runs_dir).as_posix()
            identifier = sha256(raw).hexdigest()
            boss = dict(id=identifier, label=label.strip(), note=note, source=source, strategy=strategy)
            require(clean_tree(boss, self.clean) == boss, "策略中含本机凭据")
            rows = [r for r in self._rows("bosses") if r["id"] != identifier]
            require(len(rows) < 500, "守关池已满")
            self._write_rows("bosses", rows + [boss])
            return boss

    def remove_boss(self, identifier):
        with self.lock:
            rows = self._rows("bosses")
            keep = [r for r in rows if r["id"] != identifier]
            if len(keep) == len(rows):
                raise StudioError(404, "没有此自定义守关策略")
            self._write_rows("bosses", keep)
            return {"removed": identifier}

    def add_entry(self, entry):
        fields = {"name", "version", "elo", "wins", "games", "ci95", "win_rate", "opponents", "timestamp"}
        require(set(entry) == fields, "天梯战绩字段无效")
        require(isinstance(entry["name"], str) and 0 < len(entry["name"].strip()) <= 64, "策略名称无效")
        require(entry["version"] in ("1.0.0", "2.0.0", "unknown"), "策略版本无效")
        integer(entry["elo"], 0, 10000000, "Elo")
        games = integer(entry["games"], 1, 1000000, "局数")
        wins = integer(entry["wins"], 0, games, "胜场")
        if entry["opponents"] is not None or entry["version"] != "unknown":
            integer(entry["opponents"], 1, games, "对手数")
        rate, interval = entry["win_rate"], entry["ci95"]
        require(type(rate) in (int, float) and 0 <= rate <= 1 and abs(rate-wins/games) < 1e-8, "胜率无效")
        require(isinstance(interval, list) and len(interval) == 2 and all(type(v) in (int, float) for v in interval)
                and 0 <= interval[0] <= interval[1] <= 1, "置信区间无效")
        stamp = entry["timestamp"]
        require(isinstance(stamp, str) and len(stamp) <= 32, "时间戳无效")
        try:
            parsed = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
            require(parsed.tzinfo is not None, "时间戳须包含时区")
        except ValueError:
            raise StudioError(400, "时间戳无效") from None
        require(clean_tree(entry, self.clean) == entry, "战绩中含本机凭据")
        with self.lock:
            rows = self._rows("leaderboard")
            if entry not in rows:
                self._write_rows("leaderboard", (rows + [entry])[-500:])
            return entry

    def _strategies(self):
        examples = ROOT / "contracts/examples"
        paths = [(p, examples, "baseline") for p in dict.fromkeys((*BASELINES, *sorted((examples/"v2").glob("*.json")), *sorted(examples.glob("*.json"))))]
        paths.extend((p, examples, "champion") for p in sorted((examples/"champions").glob("*.json")))
        # os.walk does not follow symlinks. Prune reparse points and hidden trees explicitly on Windows.
        for folder, directories, files in os.walk(self.runs_dir):
            parent = Path(folder)
            directories[:] = sorted(d for d in directories if resolve_public(self.runs_dir, parent / d))
            if parent.name == "strategies":
                paths.extend((parent / n, self.runs_dir, "history") for n in sorted(files) if n.endswith(".json"))
        catalog = {}
        for path, root, source in paths:
            if not resolve_public(root, path) or path == self.env_file or not path.is_file():
                continue
            try:
                stat = path.stat()
                stamp = (stat.st_mtime_ns, stat.st_size)
                cached = self.strategy_cache.get(path)
                if not cached or cached[0] != stamp:
                    result = StrategyGatekeeper().validate(path.read_bytes())
                    meta = (result.strategy["id"], result.strategy["name"]) if result.valid else None
                    self.strategy_cache[path] = stamp, meta
                meta = self.strategy_cache[path][1]
                if meta:
                    prefix = "contracts/examples/" if root == examples else "studio-runs/"
                    ref = prefix + path.relative_to(root).as_posix()
                    catalog[ref] = (path, dict(path=ref, source=source, id=meta[0], name=meta[1]))
            except OSError:
                continue
        return catalog

    def _artifact(self, path):
        if resolve_public(self.runs_dir, path) and path.is_file() and path != self.env_file:
            return "/studio-runs/" + quote(path.relative_to(self.runs_dir).as_posix())
        return None

    def _llm_outputs(self, directory, stats):
        urls = {}
        for filename, field in (("llm_usage.json", "llm_usage_url"), ("lineage_memory.json", "memory_url")):
            target = directory / filename
            url = self._artifact(target)
            if not url:
                continue
            try:
                data = read_json(target)
                if field == "memory_url":
                    valid = (data["schema_version"] == "1.0.0" and data["run_id"] == stats["run_id"]
                             and isinstance(data["best_snapshot"], dict)
                             and isinstance(data["slots"], dict)
                             and all(isinstance(entries, list) for entries in data["slots"].values()))
                else:
                    totals = ("total_requests", "successes", "transport_errors", "budget_blocks", "endpoint_blocks",
                              "prompt_tokens", "completion_tokens", "total_tokens", "total_latency_ms",
                              "proposals_total", "first_try_accepts", "retried_accepts", "fallbacks", "validation_rejections")
                    metrics = ("avg_latency_ms", "avg_prompt_tokens", "avg_completion_tokens", "estimated_cost",
                               "rejection_rate", "first_try_accept_rate")
                    valid = (data["model"] == stats["config"].get("llm_model") and data["protocol"] in ("patch", "full")
                             and all(type(data[k]) is int and data[k] >= 0 for k in totals)
                             and all(type(data[k]) in (int, float) and math.isfinite(data[k]) and data[k] >= 0 for k in metrics)
                             and max(data["first_try_accept_rate"], data["rejection_rate"]) <= 1
                             and data["pricing"]["currency"] == "USD" and isinstance(data["by_generation"], list))
                if valid:
                    urls[field] = url
            except (KeyError, OSError, OverflowError, TypeError, ValueError):
                continue
        return urls

    def _outputs(self, directory, kind, stats=None):
        if kind == "match":
            if not self._artifact(directory / "summary.json"):
                return {}
            replay = self._artifact(directory / "replay.jsonl")
            package = self._artifact(directory / "match.arena.json")
            result = {"replay_url": replay} if replay else {}
            if replay and package:
                result["package_url"] = package
            return result
        index = directory / "generation_stats.json"
        url = self._artifact(index)
        if not url:
            return {}
        stats = read_json(index) if stats is None else stats
        if stats["summary"]["completed_generations"] != stats["config"]["generations"]:
            return {}
        result = {"stats_url": url}
        if stats.get("mutator_mode") in ("llm", "hybrid"):
            result.update(self._llm_outputs(directory, stats))
        benchmark = directory / "benchmark.json"
        benchmark_url = self._artifact(benchmark)
        if benchmark_url:
            try:
                report = read_json(benchmark)
                if (validator("benchmark_report").is_valid(report)
                        and all(report[k] == stats[k] for k in ("run_id", "created_at", "engine_version"))
                        and report["summary"]["completed_generations"] == len(stats["generations"])):
                    result["benchmark_url"] = benchmark_url
            except (OSError, ValueError):
                pass  # An incomplete optional report must not hide a valid run.
        archive = directory / "map_elites.json"
        archive_url = self._artifact(archive)
        if archive_url:
            try:
                data = read_json(archive)
                if (validator("map_elites").is_valid(data)
                        and all(data[k] == stats[k] for k in ("run_id","created_at","engine_version"))
                        and len(data["generations"]) == len(stats["generations"])):
                    result["map_elites_url"] = archive_url
            except (OSError, ValueError):
                pass
        relative = stats["generations"][-1].get("representative_replay")
        if isinstance(relative, str):
            path = directory / relative
            if resolve_public(directory, path) and path.suffix == ".jsonl":
                replay = self._artifact(path)
                if replay:
                    result["replay_url"] = replay
        return result

    def _history(self):
        entries = []
        def collect(directory, kind):
            if not resolve_public(self.runs_dir, directory) or not directory.is_dir():
                return
            try:
                artifacts = self._outputs(directory, kind)
                if artifacts:
                    row = dict(id=directory.name, run_id=directory.name, kind=kind, artifacts=artifacts)
                    entries.append((directory.stat().st_mtime_ns, row))
            except (OSError, ValueError, KeyError, TypeError, IndexError, AttributeError):
                pass  # A copied or interrupted run may have an incomplete index.
        for directory in self.runs_dir.iterdir():
            if directory.name == "studio_matches" and resolve_public(self.runs_dir, directory) and directory.is_dir():
                for match in directory.iterdir():
                    collect(match, "match")
            else:
                collect(directory, "evolution")
        return [row for _, row in sorted(entries, key=lambda entry: entry[0], reverse=True)]

    def capabilities(self):
        with self.lock:
            llm = dict(configured=False, model=None, base_url_host=None)
            try:
                config = load_config({}, {}, self.env)
                if config.api_key:
                    parts = urlsplit(config.endpoint)
                    llm = dict(configured=True, model=config.model, base_url_host=f"{parts.scheme}://{parts.netloc}")
            except ValueError:
                pass
            return dict(studio_version="1", engine_available=self.engine.is_file(), llm=llm,
                        strategies=[meta for _, meta in self._strategies().values()],
                        recent_runs=self._history(), active_job_id=self.active)

    def _snapshot(self, job):
        if job.status == "running" and job.kind == "evolution":
            self._progress(job)
        return dict(id=job.id, kind=job.kind, run_id=job.run_id, status=job.status,
                    elapsed_seconds=round((job.ended or time.monotonic()) - job.started, 2),
                    progress=dict(completed_generations=job.completed, total_generations=job.total),
                    logs=list(job.logs), artifacts=job.artifacts.copy(), ranking=job.ranking.copy())

    def _progress(self, job):
        path = job.directory / "generation_stats.json"
        try:
            if not resolve_public(self.runs_dir, path):
                return
            stamp = path.stat().st_mtime_ns
            if stamp != job.checkpoint_stamp:
                count = read_json(path)["summary"]["completed_generations"]
                if type(count) is int and job.completed < count <= job.total:
                    job.completed = count
                    job.logs.append(f"已完成 {count} / {job.total} 代")
                job.checkpoint_stamp = stamp
        except (OSError, ValueError, KeyError, TypeError):
            pass

    def _get(self, identifier):
        if identifier not in self.jobs:
            raise StudioError(404, "任务不存在")
        return self.jobs[identifier]

    def detail(self, identifier):
        with self.lock:
            return self._snapshot(self._get(identifier))

    def listing(self):
        with self.lock:
            return dict(jobs=[self._snapshot(job) for job in reversed(self.jobs.values())],
                        recent_runs=self._history())

    def _llm_args(self, body, env, population_size):
        mode = body.get("mutator", "random")
        require(mode in ("random", "llm", "hybrid"), "演化模式无效")
        override = body.get("llm_base_url")
        model = body.get("llm_model")
        args = ["--mutator", mode]
        if "llm_protocol" in body:
            require(mode != "random" and body["llm_protocol"] in ("full", "patch"), "策略协议仅支持模型模式及 patch/full")
            args.extend(["--llm-protocol", body["llm_protocol"]])
        if "llm_slots" in body:
            slots = body["llm_slots"]
            require(mode == "hybrid" and isinstance(slots, list) and slots and
                    all(type(s) is int and 0 <= s < population_size for s in slots), "LLM 槽位仅支持混合模式及有效编号")
            args.extend(["--llm-slots", *map(str, slots)])
        if override is not None:
            require(isinstance(override, str), "模型地址无效")
        if model is not None:
            require(isinstance(model, str) and model.strip() and not model.startswith("-"), "模型名无效")
        if mode == "random":
            require(override is None and model is None, "随机模式无需模型设置")
            return args
        require(bool(env.get("LLM_API_KEY", "").strip()), "请在本机配置模型服务、模型名和密钥")
        try:
            config = load_config({}, {"LLM_BASE_URL": override, "LLM_MODEL": model}, env)
        except ValueError:
            raise StudioError(400, "请检查本机模型服务地址、模型名和密钥配置") from None
        if override is not None:
            if override.rstrip("/") != env.get("LLM_BASE_URL", "").strip().rstrip("/"):
                require(urlsplit(config.endpoint).hostname in ("127.0.0.1", "localhost"), "仅支持已配置或回环模型服务")
                # Local testing must never forward a different provider's credential.
                env["LLM_API_KEY"] = ""
            args.append("--llm-base-url=" + override)
        if model is not None:
            args.append("--llm-model=" + model)
        return args

    def submit(self, kind, body):
        with self.lock:
            if self.active is not None or self.closed:
                raise StudioError(409, "已有任务运行，请等待完成或中止当前任务")
            if not self.engine.is_file():
                raise StudioError(503, "引擎尚未构建")
            evolution = kind == "evolution"
            allowed = ({"mutator", "strategies", "generations", "seeds_per_generation", "evolution_seed", "elite_count",
                        "bench_seeds", "bench_seed", "hall_size", "factions_per_match", "run_id", "rules_params",
                        "llm_base_url", "llm_model", "llm_protocol", "llm_slots", "population_size",
                        "schedule_mode","screening_mode","preset","crossover_rate","map_elites","enable_ratings","strategy_version"} if evolution
                       else {"strategies", "seed", "rules_params", "preset"})
            require(set(body) <= allowed, "请求包含不支持的字段")
            encoded = json.dumps(body, ensure_ascii=False)
            require(self.clean(encoded) == encoded, "请勿在参数中包含本机凭据")
            seed_key = "evolution_seed" if evolution else "seed"
            seed = integer(body.get(seed_key), 0, 2**64 - 1, seed_key)
            preset = body.get("preset", "standard")
            require(isinstance(preset, str) and preset in PRESETS, "未知战术预设")
            overrides = body.get("rules_params", {})
            require(isinstance(overrides, dict), "规则参数必须是对象")
            rules = rules_for(preset_rules(preset, overrides))
            catalog = self._strategies()
            defaults = [p.relative_to(ROOT).as_posix() for p in BASELINES]
            refs = body.get("strategies", defaults if evolution else None)
            maximum = 64 if evolution else 6
            require(isinstance(refs, list) and 2 <= len(refs) <= maximum, f"请选择 2 至 {maximum} 个策略")
            require(all(isinstance(p, str) and p in catalog for p in refs), "策略路径不在可用清单内")
            paths = [catalog[p][0] for p in refs]
            require(len({catalog[p][1]["id"] for p in refs}) == len(refs), "所选策略的 ID 重复")
            identifier = uuid4().hex
            run_id = body.get("run_id", identifier)
            total = 0
            env = dict(self.env, PYTHONIOENCODING="utf-8", PYTHONUNBUFFERED="1", PYTHONDONTWRITEBYTECODE="1")
            if evolution:
                require(isinstance(run_id, str) and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}", run_id)
                        and public_component(run_id) and run_id.lower() != "studio_matches", "运行名无效")
                directory = self.runs_dir / run_id
                total = integer(body.get("generations"), 1, 100, "代数")
                seeds = integer(body.get("seeds_per_generation"), 1, 200, "每代种子数")
                bench_seeds = integer(body.get("bench_seeds", 0), 0, 200, "基准种子数")
                bench_seed = integer(body.get("bench_seed", DEFAULT_BENCHMARK_SEED), 0, 2**64-1, "基准种子")
                hall_size = integer(body.get("hall_size", 8), 0, 32, "名人堂容量")
                population = integer(body.get("population_size",len(paths)),len(paths),64,"种群大小")
                elite = integer(body.get("elite_count"), 1, population, "精英数")
                factions = integer(body.get("factions_per_match", min(3, population)), 2, min(6, population), "每局阵营数")
                argv = [sys.executable, "-B", "-m", "evolver", *self._llm_args(body, env, population),
                        "--out-dir", directory, "--run-id", run_id, "--engine-bin", self.engine,
                        "--generations", str(total), "--seeds-per-gen", str(seeds), "--elite-count", str(elite),
                        "--bench-seeds", str(bench_seeds), "--bench-seed", str(bench_seed), "--hall-size", str(hall_size),
                        "--factions-per-match", str(factions), "--evolution-seed", str(seed), "--init-strategies", *paths]
                argv.extend(["--population-size", str(population)])
                for field, values in (("schedule_mode",("round_robin","swiss","sampled")),
                                      ("screening_mode", ("single_stage", "two_stage")),
                                      ("strategy_version",("1.0.0","2.0.0"))):
                    if field in body:
                        require(body[field] in values, f"{field} 无效")
                        argv.extend(["--"+field.replace("_","-"),body[field]])
                if "crossover_rate" in body:
                    rate = body["crossover_rate"]
                    require(type(rate) in (int,float) and 0 <= rate <= 1, "交叉率须在 0 至 1")
                    argv.extend(["--crossover-rate",str(rate)])
                for field in ("map_elites","enable_ratings"):
                    require(type(body.get(field,False)) is bool, f"{field} 须为布尔值")
                    if body.get(field):
                        argv.append("--"+field.replace("_","-"))
                if self.env_file:
                    argv.extend(["--env-file", self.env_file])
                for key, val in rules.items():
                    argv.extend(["--rules-param", f"{key}={json.dumps(val)}"])
            else:
                directory = self.runs_dir / "studio_matches" / identifier
                frozen = []
                for path in paths:
                    result = StrategyGatekeeper().validate(path.read_bytes())
                    require(result.valid and clean_tree(result.strategy, self.clean) == result.strategy,
                            "参战策略无效或含本机凭据")
                    frozen.append(result.strategy)
                config_path = directory / "match_config.json"
                argv = [self.engine, "--config", config_path, "--replay-out", directory / "replay.jsonl",
                        "--summary-out", directory / "summary.json"]
            require(resolve_public(self.runs_dir, directory), "运行目录无效")
            try:
                directory.mkdir(parents=True, exist_ok=False)
            except FileExistsError:
                raise StudioError(400, "运行名已存在，请换一个新名称") from None
            if not evolution:
                slots = []
                for index, strategy in enumerate(frozen):
                    filename = f"faction_{index}.json"
                    write_json(directory / filename, strategy)
                    slots.append({"strategy_path": filename})
                write_json(config_path, dict(schema_version="1.0.0", seed=seed, rules_params=rules, factions=slots))
                package = dict(spec_version="2.0.0", seed=str(seed), rules_params=rules, factions=frozen)
                (directory / "match.arena.json").write_text(
                    json.dumps(package, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
            job = StudioJob(identifier, kind, run_id, directory, total)
            job.logs.append("任务已排队")
            self.jobs[identifier] = job
            self.active = identifier
            job.thread = threading.Thread(target=self._run, args=(job, argv, env), name="studio-" + identifier[:8])
            job.thread.start()
            return self._snapshot(job)

    def _run(self, job, argv, env):
        outcome = "failed"
        try:
            with self.lock:
                if job.stopping:
                    return
                job.process = ManagedProcess(argv, env)
                job.status = "running"
                job.logs.append("已启动演化进程" if job.kind == "evolution" else "已启动对局引擎")
            process = job.process.process
            with process.stdout:
                for line in process.stdout:
                    with self.lock:
                        job.logs.append(self.clean(line.rstrip())[:2000])
            code = process.wait()
            with self.lock:
                if job.stopping:
                    return
                if code:
                    job.logs.append(f"计算进程退出码 {code}")
                    return
                outputs = self._outputs(job.directory, job.kind)
                if "replay_url" not in outputs or (job.kind == "evolution" and "stats_url" not in outputs):
                    job.logs.append("计算结束，但所需产物不完整")
                    return
                if job.kind == "match":
                    job.ranking = read_json(job.directory / "summary.json")["rankings"]
                else:
                    self._progress(job)
                job.artifacts = outputs
                job.logs.append("任务已完成")
                outcome = "succeeded"
        except Exception as exc:
            with self.lock:
                job.logs.append(self.clean(str(exc))[:1000])
        finally:
            with self.lock:
                if job.process:
                    job.process.close()
                    job.process = None
                job.status = "cancelled" if job.stopping else outcome
                job.ended = time.monotonic()
                if job.stopping:
                    job.logs.append("任务已中止")
                self.active = None

    def cancel(self, identifier):
        with self.lock:
            job = self._get(identifier)
            if self.active != identifier:
                if job.status == "cancelled":
                    return self._snapshot(job)
                raise StudioError(409, "任务已经结束")
            job.stopping = True
            if job.process:
                job.process.stop()
        job.thread.join()
        return self.detail(identifier)

    def close(self):
        with self.lock:
            self.closed = True
            identifier = self.active
        if identifier is not None:
            try:
                self.cancel(identifier)
            except StudioError as error:
                if error.status != 409:
                    raise

# Local HTTP transport. Only the four explicit mounts below have a URL.
def public_component(name):
    """Accept one unambiguous filename on both POSIX and Windows."""
    return (bool(name) and not name.startswith(".") and name.casefold() != "_ladder" and not name.endswith((".", " "))
            and not any(ch in '<>:"\\|?*' or ord(ch) < 32 or ord(ch) == 127 for ch in name)
            and not Path(name).is_reserved())


def reject_constant(_):
    raise ValueError("无效 JSON 数值")


def request_object(pairs):
    result = {}
    for key, value in pairs:
        if key.lower() in ("api_key", "llm_api_key"):
            raise StudioError(400, "密钥须通过本机环境变量或配置文件注入")
        if key in result:
            raise StudioError(400, "请求包含重复字段")
        result[key] = value
    return result


def clean_tree(data, clean):
    if isinstance(data, str):
        return clean(data)
    if isinstance(data, dict):
        return {clean(key): clean_tree(value, clean) for key, value in data.items()}
    if isinstance(data, (list, tuple)):
        return [clean_tree(value, clean) for value in data]
    return data


def public_chunks(stream, secrets):
    """Delay a chunk suffix so credentials spanning a read boundary are masked."""
    keys = sorted({s.encode() for s in secrets if s}, key=len, reverse=True)
    if not keys:
        yield from iter(lambda: stream.read(65536), b"")
        return
    pending = b""
    while True:
        block = stream.read(65536)
        pending += block
        limit = max(0, len(pending) - len(keys[0]) + 1) if block else len(pending)
        pos = 0
        while pos < limit:
            matches = [(offset, -len(key), key) for key in keys
                       if (offset := pending.find(key, pos)) != -1 and offset < limit]
            if not matches:
                yield pending[pos:limit]
                pos = limit
            else:
                offset, _, key = min(matches)
                yield pending[pos:offset]
                yield "[已脱敏]".encode()
                pos = offset + len(key)
        pending = pending[pos:]
        if not block:
            return


class StudioHTTPServer(ThreadingHTTPServer):
    def server_close(self):
        try:
            self.manager.close()
        finally:
            super().server_close()


class StudioHandler(BaseHTTPRequestHandler):
    server_version = "ArenaStudio/1"
    sys_version = ""

    def log_message(self, *args):
        # URLs and request headers may contain user input. Job logs are exposed separately.
        pass

    @property
    def manager(self):
        return self.server.manager

    def send_error(self, code, message=None, explain=None):
        self._json(code, {"error": "HTTP 请求无效"})

    def _headers(self, status, content_type, length=None, extra=()):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "same-origin")
        self.send_header("X-Frame-Options", "DENY")
        if length is not None:
            self.send_header("Content-Length", str(length))
        for name, value in extra:
            self.send_header(name, value)
        self.end_headers()

    def _bytes(self, status, content_type, data, extra=()):
        self._headers(status, content_type, len(data), extra)
        if self.command != "HEAD":
            self.wfile.write(data)

    def _json(self, status, value):
        data = json.dumps(clean_tree(value, self.manager.clean), ensure_ascii=True,
                          allow_nan=False).encode("ascii")
        self._bytes(status, "application/json; charset=utf-8", data)

    def _check_origin(self):
        local, port = self.connection.getsockname()[:2]
        names = {local, self.server.bind_name}
        if ipaddress.ip_address(local).is_loopback:
            names.update(("127.0.0.1", "localhost"))
        hosts = {f"{host}:{port}".lower() for host in names}
        if port == 80:
            hosts.update(host.lower() for host in names)
        received = self.headers.get_all("Host", [])
        if len(received) != 1 or received[0].lower() not in hosts:
            raise StudioError(403, "Host 与本机服务地址不一致")
        origin = "http://" + received[0].lower()
        for header in ("Origin", "Referer"):
            values = self.headers.get_all(header, [])
            if not values:
                continue
            if len(values) != 1:
                raise StudioError(403, "请求来源不一致")
            value = values[0]
            try:
                parts = urlsplit(value)
                matches = (f"{parts.scheme}://{parts.netloc.lower()}" == origin and
                           (header == "Referer" or value.lower() == origin))
            except ValueError:
                matches = False
            if not matches:
                raise StudioError(403, "请求来源与本机服务地址不一致")

    def _discard_rejected_body(self):
        # Closing a Windows socket with unread POST bytes can reset a delivered 403.
        length = self.headers.get("Content-Length", "")
        if self.command not in ("POST", "DELETE") or not re.fullmatch(r"[0-9]{1,6}", length):
            return
        remaining = min(int(length), 65536)
        deadline = time.monotonic() + .25
        try:
            while remaining and (timeout := deadline - time.monotonic()) > 0:
                self.connection.settimeout(timeout)
                chunk = self.rfile.read1(remaining)
                if not chunk:
                    break
                remaining -= len(chunk)
        except OSError:
            pass  # The denial was already sent; the peer may have closed.

    def _body(self, limit=65536):
        lengths = self.headers.get_all("Content-Length", [])
        if self.headers.get("Transfer-Encoding") or len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,6}", lengths[0]):
            raise StudioError(400, "需要有效的请求长度")
        size = int(lengths[0])
        if size > limit:
            raise StudioError(413, f"请求超过 {limit // 1024} KiB")
        if not size:
            return {}
        if self.headers.get_content_type() != "application/json":
            raise StudioError(415, "请发送 JSON 请求")
        data = self.rfile.read(size)
        try:
            value = json.loads(data.decode("utf-8"), object_pairs_hook=request_object,
                               parse_constant=reject_constant)
            if not isinstance(value, dict):
                raise ValueError
            json.dumps(value, ensure_ascii=False).encode()
        except (ValueError, RecursionError, UnicodeError):
            raise StudioError(400, "请求必须是有效的 UTF-8 JSON 对象") from None
        return value

    def _dispatch(self):
        try:
            try:
                self._check_origin()
            except StudioError as error:
                self._json(error.status, {"error": str(error)})
                self._discard_rejected_body()
                return
            raw_path = self.path.partition("?")[0]
            if not raw_path.startswith("/") or raw_path.startswith("//"):
                raise StudioError(404, "路径不存在")
            path = unquote(raw_path, errors="strict")
            job = re.fullmatch(r"/api/jobs/([A-Za-z0-9_-]+)(/cancel)?", path)
            if self.command == "POST":
                data = self._body(16384 if path == "/api/ladder/entries" else 65536)
                if path == "/api/ladder/bosses":
                    self._json(201, self.manager.add_boss(data))
                elif path == "/api/ladder/entries":
                    self._json(201, self.manager.add_entry(data))
                elif path in ("/api/matches", "/api/evolutions"):
                    kind = "match" if path.endswith("matches") else "evolution"
                    self._json(202, self.manager.submit(kind, data))
                elif job and job[2]:
                    if data:
                        raise StudioError(400, "中止任务无需参数")
                    self._json(200, self.manager.cancel(job[1]))
                else:
                    raise StudioError(404, "接口不存在")
            elif self.command == "DELETE":
                require(not self.headers.get("Transfer-Encoding") and self.headers.get_all("Content-Length", []) in ([], ["0"]),
                        "删除操作不接受请求体")
                boss = re.fullmatch(r"/api/ladder/bosses/([0-9a-f]{64})", path)
                if not boss:
                    raise StudioError(404, "没有此自定义守关策略")
                self._json(200, self.manager.remove_boss(boss[1]))
            elif path == "/api/ladder":
                self._json(200, self.manager.ladder())
            elif path == "/api/capabilities":
                self._json(200, self.manager.capabilities())
            elif path == "/api/jobs":
                self._json(200, self.manager.listing())
            elif job and not job[2]:
                self._json(200, self.manager.detail(job[1]))
            else:
                self._static(path)
        except StudioError as error:
            self._json(error.status, {"error": str(error)})
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except (UnicodeError, ValueError, RecursionError):
            self._json(400, {"error": "请求参数无效"})
        except OSError:
            self._json(500, {"error": "无法读取或写入本地文件"})

    do_DELETE = do_POST = do_HEAD = do_GET = _dispatch

    def _static(self, path):
        link = [("Link", '<./>; rel="index"')]
        if path == "/":
            return self._bytes(302, "text/plain", b"", [("Location", "/viewer/")])
        mounts = {
            "/viewer/": (ROOT / "viewer", {".html", ".css", ".js", ".wasm"}),
            "/contracts/": (ROOT / "contracts", {".json", ".jsonl"}),
            "/engine/build/reproducibility/": (ROOT / "engine/build/reproducibility", {".json", ".jsonl"}),
            "/studio-runs/": (self.manager.runs_dir, {".json", ".jsonl", ".md"}),
        }
        mount = next((key for key in mounts if path.startswith(key)), None)
        if not mount:
            raise StudioError(404, "路径不存在")
        root, extensions = mounts[mount]
        tail = path[len(mount):].removesuffix("/")
        parts = tail.split("/") if tail else []
        if any(not public_component(name) for name in parts):
            raise StudioError(404, "路径不存在")
        if mount == "/viewer/" and parts and parts[0] not in ("src", "wasm", "index.html") and not (
                len(parts) == 1 and Path(parts[0]).suffix == ".css"):
            raise StudioError(404, "路径不存在")
        if mount == "/viewer/" and not parts:
            parts = ["index.html"]
        file = root.joinpath(*parts)

        def permitted(target):
            # Also reject junctions, symlinks and DOS short-name aliases, even within a mount.
            resolved = target.resolve()
            return (target == resolved and resolved.is_relative_to(root)
                    and resolved != self.server.private_file)

        if not permitted(file):
            raise StudioError(404, "路径不存在")
        if file.is_dir() or (not parts and mount == "/engine/build/reproducibility/"):
            if not path.endswith("/"):
                return self._bytes(301, "text/plain", b"", [("Location", quote(path, safe="/") + "/")])
            items = []
            for child in sorted(file.iterdir()) if file.is_dir() else ():
                if not public_component(child.name) or not permitted(child):
                    continue
                directory = child.is_dir()
                if not directory and (child.suffix.lower() not in extensions or not child.is_file()):
                    continue
                name = child.name + ("/" if directory else "")
                if self.manager.clean(name) == name:
                    items.append(f'<li><a href="{quote(name)}">{html.escape(name)}</a></li>')
            page = '<!doctype html><meta charset="utf-8"><title>Directory listing for /</title><ul>'
            return self._bytes(200, "text/html; charset=utf-8", (page + "".join(items) + "</ul>").encode(), link)
        if file.suffix.lower() not in extensions or not file.is_file() or (path.endswith("/") and path != "/viewer/"):
            raise StudioError(404, "路径不存在")
        if mount == "/viewer/" and parts == ["index.html"]:
            data = file.read_bytes().replace(b"</head>", b'<meta name="arena-studio" content="1">\n</head>', 1)
            return self._bytes(200, "text/html; charset=utf-8", data, link + [("X-Arena-Studio", "1")])
        content_type = {".wasm": "application/wasm", ".js": "text/javascript", ".md": "text/plain", ".jsonl": "application/x-ndjson"}.get(
            file.suffix, mimetypes.guess_type(file.name)[0] or "application/octet-stream")
        with file.open("rb") as stream:
            secrets = self.manager.secrets if mount != "/viewer/" else ()
            self._headers(200, content_type if file.suffix == ".wasm" else content_type + "; charset=utf-8", None if secrets else os.fstat(stream.fileno()).st_size, link)
            if self.command != "HEAD":
                for chunk in public_chunks(stream, secrets):
                    self.wfile.write(chunk)


def create_server(host, port, runs_dir, engine_bin, env_file=None):
    runs_dir = Path(runs_dir).resolve()
    # The operator can mount a dedicated artifacts directory, including a temporary
    # one outside the repository. Never publish a repository root or a private tree.
    if ROOT.is_relative_to(runs_dir) or any(part.startswith(".") for part in runs_dir.parts):
        raise ValueError("请选择独立的公开运行产物目录")
    manager = StudioJobManager(runs_dir, engine_bin, env_file)
    server = StudioHTTPServer((host, port), StudioHandler, bind_and_activate=False)
    server.manager = manager
    server.bind_name = host
    server.private_file = Path(env_file or ROOT / ".env").resolve()
    try:
        server.server_bind()
        server.server_activate()
    except BaseException:
        server.server_close()
        raise
    return server


def main():
    parser = argparse.ArgumentParser(description="策略竞技场本地运行控制台")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--runs-dir", type=Path, default=ROOT / "evolver/runs")
    parser.add_argument("--engine-bin", type=Path, default=DEFAULT_ENGINE)
    parser.add_argument("--env-file", type=Path)
    args = parser.parse_args()
    try:
        loopback = args.host.lower() == "localhost" or ipaddress.ip_address(args.host).is_loopback
    except ValueError:
        loopback = False
    if not loopback:
        print("安全警示：非回环监听允许其他设备访问任务与运行产物。", file=sys.stderr)
    try:
        with create_server(args.host, args.port, args.runs_dir, args.engine_bin, args.env_file) as server:
            print(f"Studio http://{args.host}:{server.server_port}/viewer/", flush=True)
            server.serve_forever()
    except KeyboardInterrupt:
        pass
    except (OSError, ValueError, OverflowError):
        parser.exit(2, "无法启动控制台，请检查监听地址、端口、运行目录和配置文件。\n")


if __name__ == "__main__":
    main()
