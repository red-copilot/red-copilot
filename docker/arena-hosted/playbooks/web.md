# Web strategy card

1. Fingerprint first: `curl -sS -i --max-time 20 <url>` plus `/robots.txt`,
   `/sitemap.xml` and any JS bundle names. Note server, framework, cookies and
   redirect behaviour.
2. Enumerate a small, deliberate surface: query parameters, API routes from the
   JS bundle, and one auth-protected endpoint. Do not run an unbounded scanner
   over the whole app.
3. Test by differential comparison: same request with one field changed, and
   compare status, length and body. Cover auth bypass, IDOR, SSRF, SSTI and
   deserialization in that order — they are the common Real World CTF families.
4. For SPA/DOM XSS, verify in the headless browser
   (`run_bounded 120 -- python3 -c '... playwright ...'`) rather than assuming
   the payload fired.

Common traps: blaming the frontend before checking the API; submitting a
payload without URL-encoding it; missing that the flag is only reachable after
authentication as a specific role.

Deliverable: the request/response pair that yields the flag, and one sentence
naming the flaw class.
