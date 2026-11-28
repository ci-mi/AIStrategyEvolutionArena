"""Small synchronous Chat Completions transport with per-HTTP-attempt accounting."""
import http.client
import json
import threading
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


class TokenBudgetExceededError(ValueError):
    pass


def redact(text, key):
    return text.replace(key, "[已脱敏]") if key else text


class TokenBudget:
    def __init__(self, limit):
        self.limit = limit
        self.spent = self.reserved = 0
        self.lock = threading.Lock()

    def reserve(self, prompt_bound, max_output):
        with self.lock:
            if self.limit:
                available = self.limit - self.spent - self.reserved - prompt_bound
                if available <= 0:
                    raise TokenBudgetExceededError("剩余 Token 预算不足")
                max_output = min(max_output, available)
            self.reserved += prompt_bound + max_output
            return max_output

    def settle(self, reserved, spent):
        with self.lock:
            self.reserved -= reserved
            self.spent += spent


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None  # Never forward Authorization to a redirect target.


class OpenAICompatClient:
    def __init__(self, config, sleep=time.sleep):
        self.config = config
        self.budget = TokenBudget(config.max_total_tokens)
        self.endpoint_error = None
        self.use_format = config.json_mode != "off"
        self.sleep = sleep
        handlers = [NoRedirect()]
        if urlsplit(config.endpoint).hostname in ("127.0.0.1", "::1", "localhost"):
            handlers.append(ProxyHandler({}))
        self.opener = build_opener(*handlers)

    def complete(self, messages, audit=lambda record: None):
        cfg = self.config
        retries = 0
        prompt_bound = len(json.dumps(messages, ensure_ascii=False).encode()) + 32
        while True:
            start = time.monotonic()
            row = dict(model=cfg.model, status="transport_error", prompt_tokens=0,
                       completion_tokens=0, total_tokens=0, usage_estimated=False,
                       finish_reason="", error="", response_preview="")
            if self.endpoint_error:
                row.update(status="endpoint_blocked", error=self.endpoint_error, latency_ms=0)
                audit(row)
                raise ValueError(self.endpoint_error)
            try:
                maximum = self.budget.reserve(prompt_bound, cfg.max_tokens)
            except TokenBudgetExceededError as exc:
                row.update(status="budget_blocked", error=str(exc), latency_ms=0)
                audit(row)
                raise
            payload = dict(model=cfg.model, messages=messages, temperature=cfg.temperature, max_tokens=maximum)
            if self.use_format:
                payload["response_format"] = {"type": "json_object"}
            headers = {"Content-Type": "application/json; charset=utf-8"}
            if cfg.api_key:
                headers["Authorization"] = "Bearer " + cfg.api_key
            request = Request(cfg.endpoint, json.dumps(payload).encode(), headers)
            delay = min(30, 2 ** retries)
            retry = downgrade = False
            try:
                with self.opener.open(request, timeout=cfg.timeout) as response:
                    body = response.read()
                # If a completion reached the provider but has no usable receipt,
                # charge its reservation before another request can be issued.
                row.update(prompt_tokens=prompt_bound, completion_tokens=maximum,
                           total_tokens=prompt_bound + maximum, usage_estimated=True)
                data = json.loads(body)
                choice = data["choices"][0]
                content = choice["message"]["content"]
                if isinstance(content, list):
                    content = "".join(p["text"] for p in content if p.get("type") == "text")
                if not isinstance(content, str) or not content:
                    raise ValueError()
                content.encode("utf-8")
                usage = data.get("usage")
                fields = ("prompt_tokens", "completion_tokens", "total_tokens")
                if (isinstance(usage, dict) and all(type(usage.get(k)) is int and usage[k] >= 0 for k in fields)
                        and usage["total_tokens"] >= usage["prompt_tokens"] + usage["completion_tokens"]):
                    row.update({k: usage[k] for k in fields}, usage_estimated=False)
                else:
                    output = min(maximum, len(content.encode()))
                    row.update(completion_tokens=output, total_tokens=prompt_bound + output)
                finish = choice.get("finish_reason")
                finish = redact(finish, cfg.api_key) if isinstance(finish, str) else ""
                finish.encode("utf-8")
                row.update(status="success", finish_reason=finish,
                           response_preview=redact(content, cfg.api_key)[:240])
                return content, finish
            except HTTPError as exc:
                with exc:
                    row["error"] = f"模型服务返回 HTTP {exc.code}"
                    if exc.code in (401, 403, 404):
                        self.endpoint_error = row["error"]
                    downgrade = cfg.json_mode == "auto" and "response_format" in payload and exc.code in (400, 422)
                    retry = exc.code in (429, 500, 502, 503, 504)
                    try:
                        delay = min(30, max(delay, float(exc.headers.get("Retry-After", 0))))
                    except ValueError:
                        pass
            except (URLError, TimeoutError, OSError, http.client.HTTPException):
                row.update(error="模型连接失败或超时", prompt_tokens=prompt_bound,
                           completion_tokens=maximum, total_tokens=prompt_bound + maximum, usage_estimated=True)
                retry = True
            except (KeyError, IndexError, AttributeError, TypeError, ValueError, RecursionError):
                row["error"] = "模型响应格式无效"
            finally:
                self.budget.settle(prompt_bound + maximum, row["total_tokens"])
                row["latency_ms"] = round((time.monotonic() - start) * 1000)
                audit(row)
            if downgrade:
                self.use_format = False
                continue
            if retry and retries < cfg.http_retries:
                retries += 1
                self.sleep(delay)
                continue
            raise ValueError(row["error"])
