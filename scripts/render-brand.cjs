// Run with node scripts/render-brand.cjs after editing apps/brand/woney.json.
// The cutout and outlined Newsreader 600 lettering match the original website
// masthead at 32px, with -0.06em tracking. No installed fonts are required.
const fs = require("node:fs");
const path = require("node:path");
const sharp = require("sharp");
const { mark, letters, markTransform, viewBox, ink, paper } = require("../apps/brand/woney.json");
const web = "apps/web/public/";
const mobile = "apps/mobile/assets/";

function save(file, data) {
  fs.writeFileSync(path.resolve(__dirname, "..", file), data);
}

function svg(box, content) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box}"><title>Woney</title>${content}</svg>\n`;
}

function logo(color) {
  return `<g fill="${color}"><path transform="${markTransform}" d="${mark}"/><path d="${letters}"/></g>`;
}

function tile(width, radius = 0, transparent = false) {
  // Centre the 42 × 29 mark on a 100-unit square. Adaptive icons need extra mask clearance.
  const background = transparent ? "" : `<rect width="100" height="100" rx="${radius}" fill="${ink}"/>`;
  return svg("0 0 100 100", background +
    `<path transform="translate(50 50) scale(${width / 42}) translate(-22 -17.5)" fill="${paper}" d="${mark}"/>`);
}

function centered(width, height, logoWidth) {
  return svg(`0 0 ${width} ${height}`, `<rect width="100%" height="100%" fill="${ink}"/>
    <g transform="translate(${width / 2} ${height / 2}) scale(${logoWidth / 132}) translate(-66 -17)">${logo(paper)}</g>`);
}

function png(source, width, opaque = false) {
  const image = sharp(Buffer.from(source), { density: 144 }).resize({ width });
  return (opaque ? image.removeAlpha() : image).png({ compressionLevel: 9 }).toBuffer();
}

async function generate() {
  const horizontal = svg(viewBox, logo(ink));
  save(web + "brand/woney-logo.svg", horizontal);
  save(web + "brand/woney-logo.png", await png(horizontal, 2640));
  save(web + "brand/woney-mark.svg", svg("0 0 44 36", `<path fill="${ink}" d="${mark}"/>`));
  save(web + "brand/woney-share.png", await png(centered(1200, 630, 700), 1200, true));

  const icon = await png(tile(64), 1024, true);
  save(web + "brand/woney-icon.png", icon);
  save(mobile + "icon.png", icon);
  save(mobile + "adaptive-icon.png", await png(tile(50, 0, true), 1024));
  save(mobile + "splash-icon.png", await png(tile(64, 0, true), 1024));
  save(mobile + "splash.png", await png(centered(1284, 2778, 758), 1284, true));

  const apple = await png(tile(64), 180, true);
  save(web + "brand/woney-favicon-180.png", apple);
  save("apps/web/src/app/apple-icon.png", apple);
  const sizes = [16, 32, 48];
  const frames = await Promise.all(sizes.map(size => png(tile(74, 22), size)));
  for (const [i, size] of sizes.entries()) save(web + `brand/woney-favicon-${size}.png`, frames[i]);
  const favicon = await png(tile(74, 22), 512);
  save(web + "brand/woney-favicon-512.png", favicon);
  save(web + "icon.png", favicon);
  save("apps/web/src/app/icon.png", favicon);

  // Windows ICO directory followed by one PNG frame per resolution.
  const header = Buffer.alloc(6 + 16 * frames.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);
  let offset = header.length;
  for (const [i, frame] of frames.entries()) {
    const entry = 6 + i * 16;
    header[entry] = header[entry + 1] = sizes[i];
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(frame.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += frame.length;
  }
  save(web + "favicon.ico", Buffer.concat([header, ...frames]));
}

generate().catch(error => { console.error(error); process.exitCode = 1; });
