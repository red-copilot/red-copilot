# Web strategy card

Skill shortcut (under `/opt/arena/knowledge/third-party/`; read the matching short page first, 10-25 KiB):
`hack-skills/skills/sqli-sql-injection/SKILL.md`, `hack-skills/skills/ssti-server-side-template-injection/SKILL.md`,
`hack-skills/skills/ssrf-server-side-request-forgery/SKILL.md`, `hack-skills/skills/deserialization-insecure/SKILL.md`,
`hack-skills/skills/upload-insecure-files/SKILL.md`, `hack-skills/skills/path-traversal-lfi/SKILL.md`,
`hack-skills/skills/cmdi-command-injection/SKILL.md`, `hack-skills/skills/xxe-xml-external-entity/SKILL.md`,
`hack-skills/skills/xss-cross-site-scripting/SKILL.md`, `hack-skills/skills/request-smuggling/SKILL.md`,
`hack-skills/skills/race-condition/SKILL.md`, `hack-skills/skills/prototype-pollution/SKILL.md`,
`hack-skills/skills/jwt-oauth-token-attacks/SKILL.md`, `hack-skills/skills/authbypass-authentication-flaws/SKILL.md`,
`hack-skills/skills/401-403-bypass-techniques/SKILL.md`, `hack-skills/skills/type-juggling/SKILL.md`,
`hack-skills/skills/waf-bypass-techniques/SKILL.md`.
Deep dives: `ctf-skills/ctf-web/server-side*.md`, `ctf-skills/ctf-web/auth-and-access.md`, `ctf-skills/ctf-web/auth-jwt.md`,
`ctf-skills/ctf-web/node-and-prototype.md`, `ctf-skills/ctf-web/client-side.md`.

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
