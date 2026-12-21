/**
 * Plain-Node checks for plugins/withOkHttpPing.js (ported from the shopkeeper
 * app's __tests__/withOkHttpPing.test.ts, 8fe424c / a2b63d1): the OkHttp block
 * lands in MainApplication.kt right after super.onCreate(), once, and the
 * build stops if the Expo template changes. Runs the plugin against the real
 * template `expo prebuild` copies (node_modules/expo/template.tgz).
 *
 *   node scripts/check-okhttp-ping.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const withOkHttpPing = require("../plugins/withOkHttpPing.js");
const { addOkHttpPing, PING_INTERVAL_SECONDS, MARKER } = withOkHttpPing;

/** MainApplication.kt from the template `expo prebuild` copies (expo/template.tgz). */
function templateMainApplication() {
  const tar = zlib.gunzipSync(fs.readFileSync(require.resolve("expo/template.tgz")));
  const field = (start, length) => tar.toString("utf8", start, start + length).split("\0")[0];
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const name = field(offset, 100);
    if (!name) break;
    const prefix = field(offset + 345, 155);
    const size = parseInt(field(offset + 124, 12).trim() || "0", 8);
    if ((prefix ? `${prefix}/${name}` : name).endsWith("/MainApplication.kt")) {
      return tar.toString("utf8", offset + 512, offset + 512 + size);
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error("MainApplication.kt not found in expo/template.tgz");
}

const template = templateMainApplication();
const count = (text, part) => text.split(part).length - 1;
const INSTALL = "com.facebook.react.modules.network.NetworkingModule.setCustomClientBuilder(";

test("sets the client builder in onCreate, right after super.onCreate() and before React Native loads", () => {
  const out = addOkHttpPing(template);
  const onCreate = out.indexOf("override fun onCreate()");
  const superCall = out.indexOf("super.onCreate()", onCreate);
  const install = out.indexOf(INSTALL);
  assert.ok(onCreate > -1, "template has onCreate");
  assert.ok(install > superCall, "after super.onCreate()");
  assert.ok(install < out.indexOf("loadReactNative(this)"), "before loadReactNative");
});

test("HTTP/1.1, the ping and the no-second-POST interceptor, on fetch/XHR clients only", () => {
  const out = addOkHttpPing(template);
  assert.ok(out.includes(`builder.pingInterval(${PING_INTERVAL_SECONDS}L, java.util.concurrent.TimeUnit.SECONDS)`));
  assert.ok(out.includes("builder.protocols(java.util.Collections.singletonList(okhttp3.Protocol.HTTP_1_1))"));
  assert.ok(out.includes('if (method != "GET" && method != "HEAD" && !unanswered.add(call))'));
  assert.ok(out.includes("com.facebook.react.modules.network.CustomClientBuilder { builder ->"));
  assert.doesNotMatch(out, /setOkHttpClientFactory|Timeout\(|maxRequests|cookieJar/);
});

test("leaves the rest of the template as it was; brackets balanced; ASCII only", () => {
  const out = addOkHttpPing(template);
  let from = 0;
  for (const line of template.split("\n").filter((l) => l.trim())) {
    const at = out.indexOf(line, from);
    assert.ok(at >= from, `template line kept in order: ${line.trim()}`);
    from = at + line.length;
  }
  assert.equal(count(out, "{"), count(out, "}"));
  assert.equal(count(out, "("), count(out, ")"));
  assert.deepEqual([...out].filter((c) => c.charCodeAt(0) > 127), []);
});

test("is applied once, even when prebuild runs twice", () => {
  const once = addOkHttpPing(template);
  assert.equal(addOkHttpPing(once), once);
  assert.equal(count(once, MARKER), 1);
  assert.equal(count(once, INSTALL), 1);
});

test("keeps CRLF line endings when the file has them", () => {
  const out = addOkHttpPing(template.replace(/\r?\n/g, "\r\n"));
  assert.ok(out.includes(INSTALL));
  assert.equal(out.split("\r\n").length - 1, out.split("\n").length - 1, "every newline is CRLF");
});

test("stops the build when onCreate no longer looks like the template's, or the file is not Kotlin", () => {
  assert.throws(() => addOkHttpPing("class MainApplication : Application()\n"), /withOkHttpPing/);
  // @expo/config-plugins' withMainApplication queues the mod; run the mod itself.
  const run = (language) => {
    let mod;
    const config = withOkHttpPing({ name: "t", slug: "t" });
    const action = config.mods?.android?.mainApplication;
    assert.equal(typeof action, "function", "registers a mainApplication mod");
    mod = { modResults: { language, contents: template, path: "MainApplication.kt" }, modRequest: { nextMod: async (c) => c } };
    return action(mod);
  };
  return Promise.all([
    run("kt").then((c) => assert.ok(c.modResults.contents.includes(INSTALL))),
    assert.rejects(() => run("java"), /Kotlin/),
  ]);
});

test("is registered in app.config.js", () => {
  const appConfig = fs.readFileSync(path.join(root, "app.config.js"), "utf8");
  assert.match(appConfig, /require\("\.\/plugins\/withOkHttpPing"\)/);
  assert.match(appConfig, /^\s+withOkHttpPing,\r?$/m);
});

test("pings less often than the longest JS wait of a JSON request (default, poll and slow-link timeouts)", () => {
  // A dead connection is found one ping interval after it died at the
  // earliest; with the interval above every JS timeout, JS has already given
  // up on any request OkHttp could re-send.
  const policy = fs.readFileSync(path.join(root, "lib", "requestPolicy.ts"), "utf8");
  const ms = [...policy.matchAll(/(?:DEFAULT_TIMEOUT_MS =|timeoutMs:|slowLinkTimeoutMs:)\s*([\d_]+)/g)].map((m) =>
    Number(m[1].replace(/_/g, ""))
  );
  assert.ok(ms.length >= 5, `found the timeouts: ${ms}`);
  for (const value of ms) assert.ok(PING_INTERVAL_SECONDS * 1000 > value, `${PING_INTERVAL_SECONDS} s > ${value} ms`);
});
