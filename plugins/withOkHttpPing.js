/**
 * Expo config plugin: makes the app's HTTP requests ping their HTTP/2
 * connections, so a connection that died silently is closed instead of being
 * reused by request after request.
 *
 * Why (OkHttp 4.12.0, the version this app ships; checked against its source):
 *  - React Native builds its OkHttp client with no read/write timeouts and no
 *    ping (OkHttpClientProvider.createClientBuilder).
 *  - The API (Vercel) and Supabase answer over HTTP/2, so all requests to one
 *    host share one pooled connection.
 *  - OkHttp stops using a pooled HTTP/2 connection only when it has been shut
 *    down or a "degraded" ping is more than 1 s overdue, and it sends that
 *    ping only after a stream read/write timeout, which never fires when the
 *    timeouts are 0.
 *  - A JS abort (our request timeouts) cancels just that one stream
 *    (RST_STREAM CANCEL), which OkHttp deliberately does not count against
 *    the connection. So after a silent drop (carrier NAT, Wi-Fi with no
 *    upstream) every request, the retry of "Go offline" included, goes back
 *    onto the same dead socket and waits for its own timeout. That lasts until
 *    the kernel gives up retransmitting (15 min or more), the phone changes
 *    network, or nothing uses the connection for 5 min, which the app's
 *    polling never allows.
 *
 * With pingInterval, OkHttp sends a PING on each HTTP/2 connection every
 * PING_INTERVAL_SECONDS. If the last one is still unanswered when the next is
 * due, it closes the connection: requests on it fail, and later requests open
 * a new one. A dead connection is gone 35-70 s after it died.
 *
 * Why 35 s: OkHttp re-sends a request that failed this way on a new connection
 * (GETs; POSTs no longer, see below) unless the call was already cancelled. A dead connection is
 * found one full interval after it died at the earliest, so with an interval
 * above the JS timeout of the JSON GETs (apiFetch: 30 s at most, in slow-link
 * mode, lib/requestPolicy.ts) JS has already given up on any read the server
 * could have received. Keep it above that (scripts/check-okhttp-ping.mjs).
 * Some POSTs wait longer (the multipart document upload waits 60 s); the
 * interceptor below is what keeps those from being sent twice.
 *
 * Copied from the shopkeeper app (near-now-store_owner, 8fe424c). The rider
 * runs more traffic at once while online (offer / active-order polls,
 * location sends, the COD poll), so one stuck shared HTTP/2 connection hurt
 * it even more.
 *
 * That holds only while the app is open. The JS abort is a JS timer, and RN
 * pauses JS timers while the app is in the background, so a POST sent just
 * before the phone is locked could stay open and be sent again on a new
 * connection: an offer accepted twice, a delivery marked done twice.
 * So a network interceptor stops OkHttp from sending a POST (any method but
 * GET/HEAD) a second time once an earlier try reached a connection and got no
 * answer; the call fails and the app's own code decides what to do.
 *
 * Why not retryOnConnectionFailure(false): that also turns off trying the
 * host's next IP address when one is unreachable and the silent retry on a
 * stale pooled connection, for GETs and Supabase reads too, and reads are
 * safe to send again. A try that failed
 * before the server could act on it (connection already shut down, stream
 * refused) is still retried, POSTs included.
 *
 * HTTP/1.1 only (V3, 2026-12-10). A shop owner's activity log showed every
 * request stalling together for 10-30 s on every network while the server
 * (the same backend the rider uses)
 * answered the same requests in 0.2-0.5 s, and several stalled requests
 * finishing in the same second: one shared HTTP/2 connection getting stuck.
 * Over HTTP/1.1 each request in flight has its own connection, so one stall
 * does not hold up the rest, and a request our timeout cancels has its socket
 * closed (Http1ExchangeCodec.cancel), so "Try again" starts on a fresh
 * connection instead of the stuck one. The cost is a TLS handshake per new
 * connection; idle ones are still kept and reused. The ping above then has
 * nothing to ping (HTTP/1.1 has no PING) and stays for any HTTP/2 use.
 *
 * Scope, kept narrow on purpose: NetworkingModule.setCustomClientBuilder is
 * applied to the per-request client of every fetch/XHR, so API and Supabase
 * calls. Image loading (Fresco), the HTTP cache, cookies and WebSockets
 * (Supabase realtime) are untouched, unlike a global OkHttpClientFactory.
 */
const { withMainApplication } = require("@expo/config-plugins");

// V2 added the no-repeat interceptor for POSTs. V3 adds HTTP/1.1 (see below).
const MARKER = "NEARNOW_OKHTTP_PING_V3";
const PING_INTERVAL_SECONDS = 35;

// `override fun onCreate() {` followed by its `super.onCreate()` line, as in
// the SDK 54 template (node_modules/expo/template.tgz).
const ON_CREATE = /(override fun onCreate\(\)\s*\{[ \t]*\r?\n)([ \t]*)super\.onCreate\(\)[ \t]*(\r?\n)/;

// The block V1 of this plugin added, exactly. `expo prebuild` without --clean
// (scripts/build-apk-with-env.js) keeps an old android/ folder: left in, V1's
// ping-only builder would run after V2's and replace it, dropping the POST guard.
const OLD_MARKER = "NEARNOW_OKHTTP_PING_V1";
const V1_BLOCK =
  /^[ \t]*\/\/ NEARNOW_OKHTTP_PING_V1 \(plugins\/withOkHttpPing\.js\):[^\r\n]*\r?\n[ \t]*\/\/ fetch\/XHR[^\r\n]*\r?\n[ \t]*com\.facebook\.react\.modules\.network\.NetworkingModule\.setCustomClientBuilder\([ \t]*\r?\n[ \t]*com\.facebook\.react\.modules\.network\.CustomClientBuilder \{ builder ->[ \t]*\r?\n[ \t]*builder\.pingInterval\([^\r\n]*\r?\n[ \t]*\}\)[ \t]*\r?\n/m;

/**
 * Add the ping to a MainApplication.kt (exported for tests). Idempotent.
 * Throws when onCreate no longer looks like the template's, so a release is
 * never built without the fix while everyone believes it is in.
 */
function addOkHttpPing(contents) {
  if (contents.includes(OLD_MARKER)) {
    contents = contents.replace(V1_BLOCK, "");
    if (contents.includes(OLD_MARKER)) {
      throw new Error(
        "[withOkHttpPing] android/ still has an older OkHttp ping block this plugin cannot remove. " +
          "Run `npm run prebuild:android` (it uses --clean) and build again."
      );
    }
  }
  // V2's block, from its marker comment to the closing "})" line. Left in, it
  // would run after V3's builder and replace it, dropping HTTP/1.1.
  const V2_BLOCK = /^[ \t]*\/\/ NEARNOW_OKHTTP_PING_V2 [\s\S]*?^[ \t]*\}\)[ \t]*\r?\n/m;
  if (contents.includes("NEARNOW_OKHTTP_PING_V2")) {
    contents = contents.replace(V2_BLOCK, "");
    if (contents.includes("NEARNOW_OKHTTP_PING_V2")) {
      throw new Error(
        "[withOkHttpPing] android/ still has an older OkHttp block this plugin cannot remove. " +
          "Run `npm run prebuild:android` (it uses --clean) and build again."
      );
    }
  }
  if (contents.includes(MARKER)) return contents;
  if (!ON_CREATE.test(contents)) {
    throw new Error(
      "[withOkHttpPing] MainApplication.kt has no `override fun onCreate() { super.onCreate()` - " +
        "the Expo template changed. Update plugins/withOkHttpPing.js or remove it from app.config.js."
    );
  }
  // Fully qualified names, so the template's import block is left alone.
  // ASCII only: this is Kotlin source.
  return contents.replace(
    ON_CREATE,
    (_match, opening, indent, eol) =>
      `${opening}${indent}super.onCreate()${eol}` +
      `${indent}// ${MARKER} (plugins/withOkHttpPing.js): HTTP/2 PING every ${PING_INTERVAL_SECONDS} s on${eol}` +
      `${indent}// fetch/XHR connections, so one that died silently is closed, not reused.${eol}` +
      `${indent}com.facebook.react.modules.network.NetworkingModule.setCustomClientBuilder(${eol}` +
      `${indent}    com.facebook.react.modules.network.CustomClientBuilder { builder ->${eol}` +
      `${indent}      builder.pingInterval(${PING_INTERVAL_SECONDS}L, java.util.concurrent.TimeUnit.SECONDS)${eol}` +
      `${indent}      // HTTP/1.1: one connection per request, so a stalled one holds up only${eol}` +
      `${indent}      // its own request, and cancelling it (our timeouts) closes that socket.${eol}` +
      `${indent}      builder.protocols(java.util.Collections.singletonList(okhttp3.Protocol.HTTP_1_1))${eol}` +
      `${indent}      // Calls whose last try reached a connection and got no answer.${eol}` +
      `${indent}      val unanswered = java.util.Collections.synchronizedSet(${eol}` +
      `${indent}          java.util.Collections.newSetFromMap(java.util.WeakHashMap<okhttp3.Call, Boolean>()))${eol}` +
      `${indent}      builder.addNetworkInterceptor { chain ->${eol}` +
      `${indent}        val call = chain.call()${eol}` +
      `${indent}        val method = chain.request().method${eol}` +
      `${indent}        if (method != "GET" && method != "HEAD" && !unanswered.add(call)) {${eol}` +
      `${indent}          // The server may have it already: never send it twice.${eol}` +
      `${indent}          throw java.net.ProtocolException("Not sending " + method + " again after a failed try")${eol}` +
      `${indent}        }${eol}` +
      `${indent}        val response = try {${eol}` +
      `${indent}          chain.proceed(chain.request())${eol}` +
      `${indent}        } catch (e: java.io.IOException) {${eol}` +
      `${indent}          // Shut-down connection or refused stream: the server never acted on it.${eol}` +
      `${indent}          if (e.javaClass.simpleName == "ConnectionShutdownException" ||${eol}` +
      `${indent}              e.message?.endsWith("REFUSED_STREAM") == true) unanswered.remove(call)${eol}` +
      `${indent}          throw e${eol}` +
      `${indent}        }${eol}` +
      `${indent}        // Answered: a redirect may send it on.${eol}` +
      `${indent}        unanswered.remove(call)${eol}` +
      `${indent}        response${eol}` +
      `${indent}      }${eol}` +
      `${indent}    })${eol}`
  );
}

module.exports = function withOkHttpPing(config) {
  return withMainApplication(config, (mod) => {
    if (mod.modResults.language !== "kt") {
      throw new Error("[withOkHttpPing] expected a Kotlin MainApplication, got " + mod.modResults.language);
    }
    mod.modResults.contents = addOkHttpPing(mod.modResults.contents);
    return mod;
  });
};
module.exports.addOkHttpPing = addOkHttpPing;
module.exports.PING_INTERVAL_SECONDS = PING_INTERVAL_SECONDS;
module.exports.MARKER = MARKER;
