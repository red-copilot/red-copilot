import {createHash} from "node:crypto";

export const MAX_EXTRACTED_FACTS = 25;
export const MAX_DETAIL_CHARS = 200;

export interface ExtractedFact {
  id: string;
  type: string;
  content: Record<string, unknown>;
}

// nmap: "80/tcp   open  http    Apache httpd 2.4.41"
const NMAP_OPEN = /^(\d{1,5})\/(tcp|udp)\s+open\s*(\S*)/gm;
// gobuster/dirb: "http://host/admin   (Status: 200) [Size: 1234]"
const GOBUSTER = /^(https?:\/\/\S+?)\s+\(Status:\s*(\d{3})\)/gm;
// ffuf text output: "admin   [Status: 200, Size: 1234, Words: 5, ...]"
const FFUF = /^(\S+)\s+\[Status:\s*(\d{3})[,\]]/gm;
// curl -v: a "> VERB /path HTTP/x.y" request line, optional "> header" lines,
// then the "< HTTP/x.y <code>" response status line. The pairing is what keeps
// a bare status line (logs, curl -i headers, prose) from becoming a fact.
const CURL_PAIR = new RegExp(
  "^> (?:GET|POST|PUT|DELETE|HEAD|OPTIONS|PATCH|TRACE) (\\S+) HTTP/[\\d.]+" +
    "(?:\\n>[^\\n]*)*\\n< HTTP/[\\d.]+ (\\d{3})",
  "gm",
);
// whatweb: "http://host [200 OK] HTTPServer[Apache/2.4.41], Title[Login]"
const WHATWEB = /^(https?:\/\/\S+)\s+\[(\d{3})(?:[^\]]*)\]\s*(\S.*)$/gm;
const WHATWEB_COMPONENT = /([A-Za-z][A-Za-z0-9_-]*)\[/g;
// hydra: "[22][ssh] host: 10.0.0.5   login: root   password: toor"
const HYDRA =
  /^\[(\d{1,5})\]\[([a-z0-9_-]+)\] host:\s*(\S+)\s+login:\s*(\S+)\s+password:\s*(\S+)/gm;
// sqlmap: "GET parameter 'id' is 'AND boolean-based blind...' injectable"
const SQLMAP_TECHNIQUE = /\b(GET|POST) parameter '([^']+)' is '([^']*)' injectable/g;
const SQLMAP_VULNERABLE = /\b(GET|POST) parameter '([^']+)' is vulnerable/g;
// nikto: "+ /admin/: Admin login page found."
const NIKTO = /^\+ (\/[^:\s]+):\s*(.+)$/gm;

function sliceChars(value: string, max: number): string {
  if (value.length <= max) return value;
  return Array.from(value).slice(0, max).join("");
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function factId(kind: string, typeName: string, detail: string): string {
  const digest = sha256Hex(`${kind}|${typeName}|${detail}`);
  return `extract:${digest.slice(0, 16)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function group(match: RegExpMatchArray, index: number): string {
  return match[index] ?? "";
}

export function extractFacts(data: unknown): ExtractedFact[] {
  if (!isRecord(data)) return [];
  const excerpt = data["output_excerpt"];
  if (typeof excerpt !== "string" || excerpt.length === 0) return [];

  const facts: ExtractedFact[] = [];
  const seen = new Set<string>();

  const add = (
    typeName: string,
    rawDetail: string,
    rawContent: Record<string, unknown>,
  ): void => {
    // The bounds live in the one funnel, so a new parser cannot forget them
    // and no captured token can carry unbounded tool output into the graph.
    const detail = sliceChars(rawDetail, MAX_DETAIL_CHARS);
    if (seen.has(detail) || facts.length >= MAX_EXTRACTED_FACTS) return;
    seen.add(detail);
    const content: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rawContent)) {
      content[key] = typeof value === "string"
        ? sliceChars(value, MAX_DETAIL_CHARS)
        : value;
    }
    facts.push({id: factId("observation", typeName, detail), type: typeName, content});
  };

  for (const match of excerpt.matchAll(NMAP_OPEN)) {
    const port = group(match, 1);
    const proto = group(match, 2);
    const service = group(match, 3);
    add(
      "network.service",
      `${proto}/${port}`,
      {port: Number.parseInt(port, 10), proto, service: service || null},
    );
  }
  for (const match of excerpt.matchAll(GOBUSTER)) {
    const url = group(match, 1);
    const status = group(match, 2);
    add("web.endpoint", url, {url, status: Number.parseInt(status, 10)});
  }
  for (const match of excerpt.matchAll(FFUF)) {
    const path = group(match, 1);
    const status = group(match, 2);
    if (path.startsWith("http://") || path.startsWith("https://")) {
      continue; // already covered by the gobuster pattern
    }
    add("web.endpoint", path, {path, status: Number.parseInt(status, 10)});
  }
  for (const match of excerpt.matchAll(CURL_PAIR)) {
    const path = group(match, 1);
    const status = group(match, 2);
    add("web.endpoint", path, {path, status: Number.parseInt(status, 10)});
  }
  for (const match of excerpt.matchAll(WHATWEB)) {
    const url = group(match, 1);
    const status = group(match, 2);
    const rest = group(match, 3);
    const components: string[] = [];
    for (const component of rest.matchAll(WHATWEB_COMPONENT)) {
      if (components.length >= 8) break;
      components.push(group(component, 1));
    }
    add(
      "web.technology",
      url,
      {url, status: Number.parseInt(status, 10), components},
    );
  }
  for (const match of excerpt.matchAll(HYDRA)) {
    const port = group(match, 1);
    const service = group(match, 2);
    const host = group(match, 3);
    const login = group(match, 4);
    const password = group(match, 5);
    // The matched secret never becomes World content. Facts are rendered
    // into the Agent's context file and exported through the run summary, so
    // a plaintext password would sit in run artifacts that are deliberately
    // kept free of credentials. The digest still correlates repeats of the
    // same credential; the Agent keeps the raw tool output it already has.
    add(
      "credential.access",
      `${service}:${host}:${login}`,
      {
        service,
        host,
        port: Number.parseInt(port, 10),
        login,
        secret_sha256: sha256Hex(password).slice(0, 16),
      },
    );
  }
  for (const match of excerpt.matchAll(SQLMAP_TECHNIQUE)) {
    const method = group(match, 1);
    const parameter = group(match, 2);
    const technique = group(match, 3);
    add(
      "web.vulnerability",
      `${method} ${parameter}`,
      {method, parameter, technique: sliceChars(technique, 160)},
    );
  }
  for (const match of excerpt.matchAll(SQLMAP_VULNERABLE)) {
    const method = group(match, 1);
    const parameter = group(match, 2);
    add(
      "web.vulnerability",
      `${method} ${parameter}`,
      {method, parameter, technique: "vulnerable"},
    );
  }
  for (const match of excerpt.matchAll(NIKTO)) {
    const path = group(match, 1);
    const note = group(match, 2);
    add("web.endpoint", path, {path, note: sliceChars(note.trim(), 160)});
  }
  return facts;
}
