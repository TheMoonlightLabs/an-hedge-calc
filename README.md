# HedgeCalc — Tail-Latency & Cost Hedging Calculator

HedgeCalc is a self-contained Cloudflare Worker utility for modeling **hedged requests** (backup calls fired after a configurable delay) against real API latency percentiles (`p50`, `p95`, `p99`), traffic (`QPS`), and per-request pricing.

## Features
- **Tail-Latency Reduction**: Models hedged `p50`, `p95`, and `p99` using a piecewise CDF + exponential tail.
- **QPS & Cost Amplification**: Computes exact extra request load (`+Load %`), effective QPS, and monthly dollar overhead.
- **Pareto Frontier Sweep**: Evaluates hedge delays from `p50` to `p99` and highlights the optimal sweet spot.
- **Presets**: Includes presets for Company Enrichment APIs, WHOIS telemetry, and Edge LLM shards.

## Endpoints
- `GET /` — Responsive dark/light web calculator
- `GET /health` — Returns `{"ok":true}`
- `POST /api/calculate` — Computes hedged latency, QPS amplification, cost delta, and delay sweep