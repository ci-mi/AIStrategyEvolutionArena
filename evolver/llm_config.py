"""Configuration for OpenAI-compatible endpoints. Never mutate the process environment."""
import math
import os
import re
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit

from .common import ROOT


def dotenv(path=None):
    source = Path(path) if path is not None else ROOT / ".env"
    if path is None and not source.exists():
        return {}
    if not source.is_file():
        raise ValueError("找不到指定的 .env 文件")
    values = {}
    for number, line in enumerate(source.read_text(encoding="utf-8-sig").splitlines(), 1):
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        match = re.fullmatch(r"(?:export\s+)?([A-Za-z_][A-Za-z_0-9]*)\s*=\s*(.*)", line)
        if not match:
            raise ValueError(f".env 第 {number} 行格式无效")
        key, value = match.groups()
        if value.startswith(("'", '"')):
            quoted = re.fullmatch(r"""(["'])(.*?)\1\s*(?:#.*)?""", value)
            if not quoted:
                raise ValueError(f".env 第 {number} 行引号无效")
            value = quoted[2]
        else:
            value = re.split(r"\s+#", value, 1)[0].strip()
        values[key] = value
    return values


@dataclass(frozen=True)
class LLMConfig:
    endpoint: str
    model: str
    api_key: str = field(repr=False)
    timeout: float = 60.0
    max_tokens: int = 2048
    temperature: float = 0.7
    max_total_tokens: int = 100000
    json_mode: str = "auto"
    http_retries: int = 2
    protocol: str = 'patch'
    input_cost_per_1m: float = 0.0
    output_cost_per_1m: float = 0.0


def load_config(file_values, overrides, environ=None):
    values = {**file_values, **(os.environ if environ is None else environ),
              **{k: v for k, v in overrides.items() if v is not None}}
    url = values.get("LLM_BASE_URL", "").strip().rstrip("/")
    try:
        parts = urlsplit(url)
        valid = (parts.scheme in ("http", "https") and parts.hostname and not parts.username
                 and not parts.password and not parts.query and not parts.fragment
                 and not re.search(r"[\s\\]", url))
        _ = parts.port
    except ValueError:
        valid = False
    if not valid:
        raise ValueError("LLM_BASE_URL 必须是有效的 HTTP(S) 服务地址")
    key = values.get("LLM_API_KEY", "").strip()
    if re.search(r"[\x00-\x1f\x7f]", key) or (key and not key.isascii()):
        raise ValueError("LLM_API_KEY 包含无效字符")
    if not key and parts.hostname not in ("localhost", "127.0.0.1", "::1"):
        raise ValueError("远程端点需要 LLM_API_KEY")
    model = values.get("LLM_MODEL", "").strip()
    if not 1 <= len(model) <= 128 or key and key in model:
        raise ValueError("LLM_MODEL 需要 1 至 128 个字符且不能包含凭据")
    def number(name, default, cast, valid):
        try:
            result = cast(values.get(name, default))
            if math.isfinite(result) and valid(result):
                return result
        except (TypeError, ValueError, OverflowError):
            pass
        raise ValueError(f"{name} 数值无效")
    mode = values.get("LLM_JSON_MODE", "auto")
    if mode not in ("auto", "on", "off"):
        raise ValueError("LLM_JSON_MODE 需要 auto、on 或 off")
    protocol = values.get("LLM_PROTOCOL", "patch")
    if protocol not in ("patch", "full"):
        raise ValueError("LLM_PROTOCOL 需要 patch 或 full")
    endpoint = url if url.endswith("/chat/completions") else url + "/chat/completions"
    return LLMConfig(endpoint, model, key,
                     number("LLM_TIMEOUT_SEC", 60, float, lambda n: n > 0),
                     number("LLM_MAX_TOKENS", 2048, int, lambda n: n >= 128),
                     number("LLM_TEMPERATURE", 0.7, float, lambda n: 0 <= n <= 2),
                     number("LLM_MAX_TOTAL_TOKENS", 100000, int, lambda n: n >= 0),
                     mode, number("LLM_HTTP_RETRIES", 2, int, lambda n: 0 <= n <= 10), protocol,
                     number("LLM_INPUT_COST_PER_1M", 0, float, lambda n: n >= 0),
                     number("LLM_OUTPUT_COST_PER_1M", 0, float, lambda n: n >= 0))
