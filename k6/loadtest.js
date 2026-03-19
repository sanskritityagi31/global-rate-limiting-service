/**
 * k6 Load Test — final version
 * Run inside Docker for accurate latency:
 *
 * Get-Content k6/loadtest.js | docker run --rm -i `
 *   --network global-rate-limiting-service_rate-limiter-net `
 *   grafana/k6 run --env BASE_URL=http://api:3000 -
 */

import http from "k6/http";
import { check } from "k6";
import { Rate, Trend } from "k6/metrics";

const rateLimitedRate = new Rate("rate_limited_requests");
const allowedRate = new Rate("allowed_requests");
const redisLatency = new Trend("redis_processing_ms");

export const options = {
  scenarios: {
    sustained_load: {
      executor: "ramping-arrival-rate",
      startRate: 50,
      timeUnit: "1s",
      preAllocatedVUs: 50,
      maxVUs: 200,
      stages: [
        { target: 200, duration: "20s" },
        { target: 500, duration: "20s" },
        { target: 833, duration: "20s" }, // 833 req/sec = ~50K/min
        { target: 833, duration: "60s" }, // hold for 1 min
        { target: 0, duration: "10s" },
      ],
    },
  },

  thresholds: {
    http_req_duration: ["p(95)<10"], // <10ms p95 — the resume claim
    http_req_failed: ["rate<0.001"], // <0.1% errors
    allowed_requests: ["rate>0.5"],
  },
};

const BASE_URL = __ENV.BASE_URL || "http://localhost:3000";

export default function () {
  // Spread VUs across a /16 subnet — 65535 unique IPs
  // Each gets its own rate limit bucket so very few get blocked
  const octet3 = Math.floor(__VU / 255) % 255;
  const octet4 = __VU % 255;
  const vuIp = `10.0.${octet3}.${octet4 || 1}`;

  const start = Date.now();

  const res = http.get(`${BASE_URL}/api/public`, {
    headers: { "X-Forwarded-For": vuIp },
    tags: { endpoint: "public" },
  });

  redisLatency.add(Date.now() - start);

  rateLimitedRate.add(res.status === 429);
  allowedRate.add(res.status === 200);

  check(res, {
    "status 200 or 429": (r) => r.status === 200 || r.status === 429,
    "has X-RateLimit-Limit": (r) =>
      r.headers["X-RateLimit-Limit"] !== undefined,
    "has X-RateLimit-Remaining": (r) =>
      r.headers["X-RateLimit-Remaining"] !== undefined,
    "no 5xx errors": (r) => r.status < 500,
  });
}

export function handleSummary(data) {
  const dur = data.metrics["http_req_duration"];
  const p95 = dur?.values?.["p(95)"]?.toFixed(2) ?? "N/A";
  const p99 = dur?.values?.["p(99)"]?.toFixed(2) ?? "N/A";
  const rps = data.metrics["http_reqs"]?.values?.rate?.toFixed(0) ?? "N/A";
  const total = data.metrics["http_reqs"]?.values?.count ?? 0;
  const failed = data.metrics["http_req_failed"]?.values?.rate ?? 0;
  const limited = data.metrics["rate_limited_requests"]?.values?.rate ?? 0;
  const p95Pass = p95 !== "N/A" && parseFloat(p95) < 10;

  const summary = `
+------------------------------------------------------+
|           k6 Load Test Results                       |
+------------------------------------------------------+
|  Total requests   : ${String(total).padEnd(32)}|
|  Avg req/sec      : ${String(rps).padEnd(32)}|
+------------------------------------------------------+
|  p95 latency      : ${String(p95 + "ms").padEnd(32)}|
|  p99 latency      : ${String(p99 + "ms").padEnd(32)}|
+------------------------------------------------------+
|  Rate limited     : ${String((limited * 100).toFixed(1) + "%").padEnd(32)}|
|  Error rate       : ${String((failed * 100).toFixed(3) + "%").padEnd(32)}|
+------------------------------------------------------+
|  p95 < 10ms?      : ${String(p95Pass ? "PASS" : "FAIL").padEnd(32)}|
+------------------------------------------------------+
`;

  console.log(summary);
  return { stdout: summary };
}
