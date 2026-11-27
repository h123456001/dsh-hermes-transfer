"""Read-only check using the installed Hermes official Codex parser.

Usage: <Hermes Python> test/verify-hermes-parser.py <input-rollout> <Hermes-export> <DSH-rollout>
"""
import importlib.metadata
import json
import sys
from pathlib import Path

from hermes_cli.foreign_sessions import parse_codex_session


def main():
    if len(sys.argv) != 4:
        raise SystemExit(__doc__)
    source, exported, returned = (Path(value).resolve() for value in sys.argv[1:])
    original = parse_codex_session(source)
    roundtrip = parse_codex_session(returned)
    rows = [json.loads(line) for line in exported.read_text(encoding="utf-8-sig").splitlines() if line.strip()]
    assert len(rows) == 1, "Expected one real Hermes CLI export"
    row = rows[0]
    visible = [{"role": m["role"], "content": m["content"]} for m in row["messages"] if m["role"] in ("user", "assistant")]
    assert original["turns"] == visible == roundtrip["turns"], "Visible roundtrip content changed"
    assert row["api_call_count"] == 0, "The isolated session recorded a model call"
    assert any("中文" in turn["content"] and "🧪" in turn["content"] and "E:\\中文目录\\file.txt" in turn["content"] for turn in visible)
    assert any("[ran tool: test_tool]" in turn["content"] for turn in visible)
    assert any("```js\n" in turn["content"] for turn in visible)
    try:
        version = importlib.metadata.version("hermes-agent")
    except importlib.metadata.PackageNotFoundError:
        version = "unregistered distribution"
    print(json.dumps({"hermesDistribution": version, "parserModule": sys.modules[parse_codex_session.__module__].__file__, "hermesSessionId": row["id"], "turns": len(visible), "chineseEmojiCodeAndToolNames": True, "apiCalls": row["api_call_count"], "officialParserRoundtrip": True}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
