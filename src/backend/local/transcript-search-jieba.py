#!/usr/bin/env python3
"""Persistent JSON-lines bridge to jieba.cut_for_search."""
import json
import sys
import time
import unicodedata

import jieba

WORK_BUDGET_SECONDS = 5.0
COOLDOWN_SECONDS = 1.0


def serve(
    input_stream,
    output_stream,
    process_time,
    sleep,
    work_budget_seconds,
    cooldown_seconds,
):
    accumulated_cpu_seconds = 0.0
    for line in input_stream:
        started_at = process_time()
        request = None
        try:
            request = json.loads(line)
            request_id = request["id"]
            texts = request["texts"]
            if not isinstance(texts, list) or not all(isinstance(text, str) for text in texts):
                raise TypeError("texts must be a list of strings")
            tokens = [
                list(
                    jieba.cut_for_search(
                        unicodedata.normalize("NFKC", text).lower(), HMM=True
                    )
                )
                for text in texts
            ]
            response = {"id": request_id, "tokens": tokens}
        except Exception as error:
            response = {
                "id": request.get("id") if isinstance(request, dict) else None,
                "error": f"{type(error).__name__}: {error}",
            }
        output_stream.write(
            json.dumps(response, ensure_ascii=False, separators=(",", ":")) + "\n"
        )
        output_stream.flush()
        accumulated_cpu_seconds += max(0.0, process_time() - started_at)
        if accumulated_cpu_seconds >= work_budget_seconds:
            sleep(cooldown_seconds)
            accumulated_cpu_seconds = 0.0


def main():
    serve(
        sys.stdin,
        sys.stdout,
        time.process_time,
        time.sleep,
        WORK_BUDGET_SECONDS,
        COOLDOWN_SECONDS,
    )


if __name__ == "__main__":
    main()
