# model-oracle

Check what models an OpenAI-compatible API **really** serves — and whether each one actually works.

One file, no dependencies. Point it at a base URL and a key; it lists the models, pings every one,
then fingerprints the output against the public [ModelBank](https://modelbank.ai/verify) reference
library (70 models) and writes a report you can send to anyone.

```
MODEL                         VERDICT       REAL                            TOP%   FAM%   API RETURNED
deepseek-v4.1-flash-1017      MATCH         deepseek-v4.1-flash             41.4%  96.1%  deepseek-v4.1-flash
gemini-3.6-flash              MATCH         gemini-3.6-flash                36.3%  98%    gemini-3.6-flash
glm-5.3                       SWAPPED       qwen3.8-flash                   61.2%  69.1%  zhipu/glm-5.3:free
```

## Requirements

- Node.js 18+ (uses built-in `fetch`). No `npm install`.
- Internet access on first run: the fingerprint library (≈1.5 MB) is downloaded from
  `modelbank.ai` and cached in `~/.cache/model-oracle` (override with `--cache`).

## Quick start

```bash
# any provider with an OpenAI-compatible endpoint
node model-oracle.js --base https://api.example.com/v1 --key sk-...

# known presets (openai, openrouter, deepseek, groq, together, mistral, xai, fireworks,
# perplexity, ollama, lmstudio, vllm)
node model-oracle.js --preset openrouter --key sk-or-...

# only some models, faster
node model-oracle.js --base https://api.example.com/v1 --key sk-... --models gpt-4o,claude-sonnet-5

# local server without a key, one model at a time
node model-oracle.js --preset ollama --auth none --concurrency 1
```

PowerShell:

```powershell
node .\model-oracle.js --base https://api.example.com/v1 --key sk-... --out audit
```

Env vars work too: `BASE_URL`, `API_KEY`.

## Options

| flag | meaning |
|---|---|
| `--base URL` | OpenAI-compatible base URL (adds `/v1` if the path is empty) |
| `--preset NAME` | shorthand for a well-known base URL |
| `--key KEY` | API key (or env `API_KEY`) |
| `--auth bearer\|api-key\|none` | auth header style (default `bearer`) |
| `--header "Name: value"` | extra header, repeatable |
| `--models a,b,c` | check only these ids |
| `--models-file FILE` | one id per line |
| `--all` | default: use everything `GET /models` returns |
| `--include REGEX` / `--exclude REGEX` | filter the catalogue |
| `--count N` | integers per fingerprint prompt (default 150, min usable is 80) |
| `--max-tokens N` | max_tokens for fingerprint calls (default 4000) |
| `--timeout MS` | per-request timeout (default 180000) |
| `--concurrency N` | models checked in parallel (default 3) |
| `--attempts N` | retries per prompt on 429/5xx (default 6) |
| `--stream auto\|always\|never` | `auto` = plain request, retry with SSE if output is short |
| `--out NAME` | output base name (default `model-oracle-report`) |
| `--force` | re-check models already present in the report |
| `--refresh-assets` | re-download the fingerprint library |
| `--list` | print model ids and exit |
| `--quiet` | less console output |

## Output

`--out audit` writes three files:

- `audit.html` — self-contained report with colour badges and a filter box. **This is the file to share.**
- `audit.csv` — one row per model, opens in Excel / Google Sheets.
- `audit.json` — machine-readable, includes top-5 candidates and family shares.

The key is never written to any output file.

## Verdicts

| verdict | meaning |
|---|---|
| **MATCH** | the exact listed model is the top match in the library |
| **SAME FAMILY** | right model family, different version/size |
| **SWAPPED** | a different model family answers |
| **MIXED** | the two runs disagree — a router behind one name sends requests to different models |
| **REPLAY/SPOOF** | the endpoint returned the **same canned numbers** to every prompt (even a 5-number request), i.e. the fingerprint was deliberately poisoned; the "real model" column cannot be trusted |
| **WEAK** | only one usable answer, verdict is a guess |
| **NO REFERENCE** | claimed family is not in the library (e.g. llama, mistral); real model is still shown |
| **NO DATA** | the endpoint did not return a usable batch (dead, 4xx/5xx, or reasoning eats all tokens) |

Extra columns:

- **API RETURNED** — the `model` field from the response. A different name (or a `:free` / `vendor/` prefix)
  usually reveals the upstream pool.
- **Notes** — hidden system prompt (`prompt_tokens > 300` on a 15-token request), output that does not look
  like an LLM, API alias, "fingerprint came from the reasoning channel".

## How it works

1. `GET /models` → candidate list (unless `--models` is given).
2. Availability: one tiny chat request per model → alive / HTTP status / latency / reported model / usage.
3. Fingerprint: two requests, each asking for N random integers 1–355, "one at a time, no patterns".
   Models have stable biases in how they pick such numbers.
4. Anti-spoof probe: if both answers open with the same numbers, a third request asks for just 5 numbers.
   If those 5 are the same again, the endpoint is replaying a list planted in its hidden prompt and the
   verdict becomes **REPLAY/SPOOF**.
5. The numbers are matched against 70 reference models with a frequency + positional ranker
   (`verify-core.js` + `bank.json` + `rk.bin` from modelbank.ai).
6. Verdict is derived from top-1 probability, family share, and whether the two runs agree.

Each model costs about 5 small requests (roughly 2–4K output tokens total).

## Caveats

- It is a statistical consistency check, not proof. Re-run a suspicious model later: a router may
  hit a real model on one run and a substitute on the next.
- Models that refuse, return only reasoning, or cap output below ~80 numbers end up as **WEAK / NO DATA**.
  Try raising `--max-tokens`, or `--stream always`, or lowering `--count`.
- Very slow gateways (60–120 s per answer) may need `--timeout 300000` and `--concurrency 1`.
- The reference library only knows the models ModelBank has measured. Anything else gets **NO REFERENCE**
  (the top guessed name is still printed).

Credits: fingerprint library and assets belong to [modelbank.ai](https://modelbank.ai/verify).
This tool only automates calling it across a whole catalogue.
