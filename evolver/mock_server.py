"""Loopback Chat Completions fixture. Run with python -m evolver.mock_server."""
import argparse
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def proposal(payload):
    lines = payload["messages"][-1]["content"].splitlines()
    def item(prefix):
        return json.loads(next(line[len(prefix):] for line in lines if line.startswith(prefix)))
    target = item("目标=")
    child = item("主父代=")
    child.update(parent_ids=[child["id"]], generation=target["generation"], id=target["id"],
                 rationale="依据本代规则命中情况调整首条规则权重，测试其对存活与均分的影响。")
    rule = child["rules"][0]
    rule["weight"] = rule["weight"] % 100 + 1
    changes = {"weight": rule["weight"]}
    if child["schema_version"] == "2.0.0":
        changes["set_reg"] = (rule.get("set_reg", 0) + 1) % 1001
        rule.update(changes)
    if "协议=patch" in lines:
        return {"rationale": child["rationale"], "operations": [
            {"op": "modify", "rule_id": rule["id"], **changes}]}
    return child


def completion(content, finish="stop", prompt_tokens=42):
    text = content if isinstance(content, str) else "".join(part["text"] for part in content)
    tokens = max(1, (len(text.encode("utf-8")) + 3) // 4)
    return {"choices": [{"message": {"role": "assistant", "content": content}, "finish_reason": finish}],
            "usage": {"prompt_tokens": prompt_tokens, "completion_tokens": tokens, "total_tokens": prompt_tokens + tokens}}


def mock_reply(payload, number):
    prompt_bytes = sum(len(m["content"].encode("utf-8")) for m in payload["messages"])
    return 200, {}, completion(json.dumps(proposal(payload), ensure_ascii=False), prompt_tokens=(prompt_bytes + 3) // 4)


def server(port=0, reply=mock_reply, expected_key=None):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            if self.path != "/v1/chat/completions":
                self.send_error(404)
                return
            if self.headers.get("Content-Type") != "application/json; charset=utf-8":
                self.send_error(415)
                return
            if expected_key is not None and self.headers.get("Authorization") != "Bearer " + expected_key:
                self.send_error(401)
                return
            try:
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                self.server.requests.append(request)
                status, headers, data = reply(request, len(self.server.requests))
            except (ValueError, KeyError, IndexError, StopIteration, TypeError):
                status, headers, data = 400, {}, {"error": "invalid mock request"}
            body = json.dumps(data, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            for name, value in headers.items():
                self.send_header(name, value)
            self.end_headers()
            try:
                self.wfile.write(body)
            except OSError:
                pass  # Timeout test deliberately disconnects its first client.
    httpd = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    httpd.requests = []
    return httpd


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="本机离线策略师 HTTP Mock")
    parser.add_argument("--port", type=int, default=8766)
    with server(parser.parse_args().port) as httpd:
        print(f"Mock 服务 http://127.0.0.1:{httpd.server_port}/v1", flush=True)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass
