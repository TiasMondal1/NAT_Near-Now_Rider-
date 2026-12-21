/**
 * Generates the rider app's Android launcher foreground, splash mark and
 * status-bar notification glyph from the rider's own logo (the saffron
 * "doorway n" with a location pin, assets/brand/source/rider-icon-512.png,
 * a copy of assets/images/icon.png). Adapted from the shopkeeper app's
 * scripts/generate-adaptive-icon.js and generate-notification-icon.js; the
 * rider keeps its own mark, never the shopkeeper's.
 *
 *   node scripts/generate-rider-icons.js
 *
 * Writes:
 *   assets/images/adaptive-icon.png  the mark inside Android's 66% safe circle, transparent
 *   assets/images/splash-icon.png    the mark alone, smaller, transparent (splash paints the cream)
 *   assets/notification-icon.png     white silhouette of the mark, 96x96 (Android tints it)
 *
 * The source is a 512 px tile on cream, not a separate transparent mark, so
 * the mark is lifted off the cream here: a pixel's opacity follows how far its
 * colour is from the cream. The pin's cream centre becomes a hole, which is
 * what both the cream launcher background and the notification glyph want.
 * Replace the source with a 1024 px original when one exists; a new native
 * build is needed before any of this shows on a phone.
 */
const path = require("path");
const sharp = require("sharp");

const ROOT = path.join(__dirname, "..");
const SRC = path.join(ROOT, "assets", "brand", "source", "rider-icon-512.png");
/** The tile's cream (sampled), also app.config.js's splash / adaptive background and Colors.bg. */
const CREAM = { r: 0xfb, g: 0xf6, b: 0xee };
const CLEAR = { r: 0, g: 0, b: 0, alpha: 0 };
const CANVAS = 512;

/** The mark on transparent, trimmed to its bounding box. */
async function liftMark() {
  const { data, info } = await sharp(SRC).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const out = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i += 4) {
    const dr = data[i] - CREAM.r;
    const dg = data[i + 1] - CREAM.g;
    const db = data[i + 2] - CREAM.b;
    const dist = Math.sqrt(dr * dr + dg * dg + db * db);
    // Cream (and the tile's own anti-aliased rim) -> clear; strong colour -> solid.
    const a = Math.max(0, Math.min(1, (dist - 10) / 40)) * (data[i + 3] / 255);
    out[i] = data[i];
    out[i + 1] = data[i + 1];
    out[i + 2] = data[i + 2];
    out[i + 3] = Math.round(a * 255);
  }
  return sharp(out, { raw: { width: info.width, height: info.height, channels: 4 } })
    .png()
    .toBuffer()
    .then((png) => sharp(png).trim().toBuffer({ resolveWithObject: true }));
}

/** The mark scaled so its bounding box's corners sit within `diameter` of the centre. */
async function markOn(mark, canvas, diameter) {
  const { width, height } = mark.info;
  const scale = diameter / Math.hypot(width, height);
  const w = Math.round(width * scale);
  const h = Math.round(height * scale);
  const art = await sharp(mark.data).resize(w, h).toBuffer();
  return sharp({ create: { width: canvas, height: canvas, channels: 4, background: CLEAR } })
    .composite([{ input: art, left: Math.round((canvas - w) / 2), top: Math.round((canvas - h) / 2) }])
    .png();
}

async function main() {
  const out = (...p) => path.join(ROOT, ...p);
  const mark = await liftMark();
  // Launcher foreground: Android masks a 108dp canvas to its central 72dp (66.7%).
  await (await markOn(mark, CANVAS, CANVAS * 0.66)).toFile(out("assets", "images", "adaptive-icon.png"));
  // Splash: smaller, on the cream app.config.js paints behind it.
  await (await markOn(mark, CANVAS, CANVAS * 0.5)).toFile(out("assets", "images", "splash-icon.png"));
  // Notification glyph: alpha only (Android discards colour and tints it).
  const SIZE = 96;
  const alpha = await sharp(mark.data)
    .extractChannel("alpha")
    // Solid shape: soft edges stay, faint cream fringe goes.
    .linear(1.4, -40)
    .resize(SIZE - 8, SIZE - 8, { fit: "contain", background: CLEAR })
    .extend({ top: 4, bottom: 4, left: 4, right: 4, background: CLEAR })
    .toBuffer();
  await sharp({ create: { width: SIZE, height: SIZE, channels: 3, background: { r: 255, g: 255, b: 255 } } })
    .joinChannel(alpha)
    .png()
    .toFile(out("assets", "notification-icon.png"));
  console.log("Rider icons written: adaptive-icon.png, splash-icon.png, notification-icon.png");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
