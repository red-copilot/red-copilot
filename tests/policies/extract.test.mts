import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {test} from "node:test";
import {
  MAX_DETAIL_CHARS,
  MAX_EXTRACTED_FACTS,
  extractFacts,
} from "../../src/harness/extract/logic.mts";
import {RpcEngine, encodeError} from "../../src/harness/extract/rpc.mts";

const excerpt = (value: string) => extractFacts({output_excerpt: value});

test("extract rejects missing or malformed excerpts", () => {
  assert.deepEqual(extractFacts(null), []);
  assert.deepEqual(extractFacts([]), []);
  assert.deepEqual(extractFacts({}), []);
  assert.deepEqual(extractFacts({output_excerpt: 1}), []);
  assert.deepEqual(extractFacts({output_excerpt: ""}), []);
});

test("extract parses recon tools, bounds details and keeps secrets hashed", () => {
  const output = [
    "80/tcp   open  http    Apache httpd 2.4.41",
    "",
    "http://host/admin   (Status: 200) [Size: 12]",
    "secret   [Status: 403, Size: 1]",
    "https://host/login [Status: 200, Size: 1]",
    "> GET /admin HTTP/1.1",
    "> Host: 10.0.0.5",
    "< HTTP/1.1 403 Forbidden",
    "> POST /x HTTP/2.0",
    "< HTTP/2.0 201 Created",
    "http://10.0.0.5 [200 OK] HTTPServer[Apache/2.4.41], Title[Login]",
    "[22][ssh] host: 10.0.0.5   login: root   password: toor",
    "GET parameter 'id' is 'AND boolean-based blind' injectable",
    "POST parameter 'q' is vulnerable",
    "+ /admin/: Admin login page found.   ",
  ].join("\n");
  const facts = excerpt(output);
  const byType = (type: string) => facts.filter((fact) => fact.type === type);

  const services = byType("network.service");
  assert.deepEqual(services[0]?.content, {port: 80, proto: "tcp", service: "http"});
  assert.deepEqual(excerpt("53/udp open")[0]?.content, {
    port: 53,
    proto: "udp",
    service: null,
  });

  const endpoints = byType("web.endpoint");
  assert.deepEqual(
    endpoints.map((fact) => fact.content),
    [
      {url: "http://host/admin", status: 200},
      {path: "secret", status: 403},
      {path: "/admin", status: 403},
      {path: "/x", status: 201},
      {path: "/admin/", note: "Admin login page found."},
    ],
  );

  const technology = byType("web.technology");
  assert.deepEqual(technology[0]?.content.components, ["HTTPServer", "Title"]);

  const credentials = byType("credential.access");
  assert.equal(credentials.length, 1);
  const credential = credentials[0]?.content;
  assert.equal(credential?.["service"], "ssh");
  assert.equal(credential?.["port"], 22);
  assert.equal("password" in (credential ?? {}), false);
  assert.equal(
    credential?.["secret_sha256"],
    createHash("sha256").update("toor", "utf8").digest("hex").slice(0, 16),
  );
  const idDigest = createHash("sha256")
    .update("observation|credential.access|ssh:10.0.0.5:root", "utf8")
    .digest("hex")
    .slice(0, 16);
  assert.equal(credentials[0]?.id, `extract:${idDigest}`);

  const vulnerabilities = byType("web.vulnerability");
  assert.deepEqual(
    vulnerabilities.map((fact) => fact.content),
    [
      {method: "GET", parameter: "id", technique: "AND boolean-based blind"},
      {method: "POST", parameter: "q", technique: "vulnerable"},
    ],
  );
});

test("extract bounds components, notes, details and total facts", () => {
  const components = Array.from({length: 10}, (_, index) => `C${index}[x]`).join(", ");
  const whatweb = excerpt(`http://host [200 OK] ${components}`);
  assert.equal((whatweb[0]?.content["components"] as string[]).length, 8);

  const longNote = "n".repeat(400);
  const noteFacts = excerpt(`+ /long/:   ${longNote}   `);
  assert.equal((noteFacts[0]?.content["note"] as string).length, 160);

  const longPath = "p".repeat(MAX_DETAIL_CHARS + 50);
  const longFacts = excerpt(`${longPath} [Status: 200]`);
  assert.equal(String(longFacts[0]?.content["path"]).length, MAX_DETAIL_CHARS);

  const unicode = "😀".repeat(MAX_DETAIL_CHARS + 20);
  const unicodeFacts = excerpt(`+ /u/: ${unicode}\n`);
  assert.equal(Array.from(unicodeFacts[0]?.content["note"] as string).length, 160);

  const sqlmap = excerpt(`GET parameter 'id' is '${"t".repeat(300)}' injectable`);
  assert.equal((sqlmap[0]?.content["technique"] as string).length, 160);

  const duplicates = excerpt(
    "http://host/admin   (Status: 200) [Size: 1]\n" +
      "> GET http://host/admin HTTP/1.1\n" +
      "< HTTP/1.1 200 OK\n",
  );
  assert.equal(duplicates.filter((fact) => fact.type === "web.endpoint").length, 1);

  const many = Array.from(
    {length: MAX_EXTRACTED_FACTS * 3},
    (_, index) => `${index + 1}/tcp open unknown`,
  ).join("\n");
  assert.equal(excerpt(many).length, MAX_EXTRACTED_FACTS);

  const repeatedCredential = excerpt(
    "[22][ssh] host: 10.0.0.5   login: root   password: toor\n" +
      "[22][ssh] host: 10.0.0.5   login: root   password: hunter2\n",
  ).filter((fact) => fact.type === "credential.access");
  assert.equal(repeatedCredential.length, 1);
});

test("extract RPC dispatches and encodes errors", () => {
  const engine = new RpcEngine();
  assert.deepEqual(engine.handle("ping", {}), {ok: true});
  assert.deepEqual(
    engine.handle("extract", {data: {output_excerpt: "80/tcp open http\n"}}),
    excerpt("80/tcp open http\n"),
  );
  assert.deepEqual(engine.handle("extract", null), []);
  assert.throws(() => engine.handle("bogus", {}), /unknown operation/);
  assert.deepEqual(encodeError(new Error("boom")), {name: "Error", message: "boom"});
  assert.deepEqual(encodeError("text"), {name: "Error", message: "text"});
});
