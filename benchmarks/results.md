# Loopback legacy promotion reads

Run: 2026-12-14T15:12:06.158172+00:00 · Windows-11-10.0.26300-SP0 · 12 logical CPUs · Node v24.24.0, Python 3.12.10

120 promotions; 3 paired trials; 480 timed requests per batch. Each metric is the median of batch metrics; RSS is the median of sampled batch peaks. Upstream counts and errors are summed across batches.

## warm_catalog — `/api/promotions/list`

- Node, c=1: 1738 req/s (range 1335–2002), avg 0.57 ms, p95 1.18 ms, p99 1.41 ms, 135.0 MiB RSS, 0/1440 errors; upstream OAuth/search/detail/unexpected: 0/0/0/0.
- Node, c=16: 3015 req/s (range 2386–3501), avg 5.11 ms, p95 7.55 ms, p99 9.15 ms, 149.9 MiB RSS, 0/1440 errors; upstream OAuth/search/detail/unexpected: 0/0/0/0.
- Python, c=1: 791 req/s (range 758–800), avg 1.26 ms, p95 2.12 ms, p99 2.58 ms, 111.8 MiB RSS, 0/1440 errors; upstream OAuth/search/detail/unexpected: 0/0/0/0.
- Python, c=16: 871 req/s (range 763–933), avg 18.16 ms, p95 21.74 ms, p99 24.22 ms, 112.5 MiB RSS, 0/1440 errors; upstream OAuth/search/detail/unexpected: 0/0/0/0.

## detail_no_catalog — `/api/promotions/get`

- Node, c=1: 1064 req/s (range 1037–1379), avg 0.94 ms, p95 1.71 ms, p99 1.97 ms, 133.1 MiB RSS, 0/1440 errors; upstream OAuth/search/detail/unexpected: 0/0/1440/0.
- Node, c=16: 2606 req/s (range 2250–2938), avg 5.82 ms, p95 10.21 ms, p99 12.40 ms, 141.2 MiB RSS, 0/1440 errors; upstream OAuth/search/detail/unexpected: 0/0/1440/0.
- Python, c=1: 772 req/s (range 742–790), avg 1.29 ms, p95 2.19 ms, p99 2.68 ms, 111.5 MiB RSS, 0/1440 errors; upstream OAuth/search/detail/unexpected: 0/0/1440/0.
- Python, c=16: 894 req/s (range 884–908), avg 17.76 ms, p95 19.77 ms, p99 20.91 ms, 112.4 MiB RSS, 0/1440 errors; upstream OAuth/search/detail/unexpected: 0/0/1440/0.

See `README.md` for methodology and caveats, and the JSON for per-batch evidence.
