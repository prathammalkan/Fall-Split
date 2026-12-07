import { createCanvas } from 'canvas';
import { writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const BG = '#09090b';
const ACCENT = '#ea580c';

function drawBolt(ctx, x, y, w, h) {
  ctx.fillStyle = ACCENT;
  ctx.beginPath();
  ctx.moveTo(x + w * 0.6, y);
  ctx.lineTo(x + w * 0.2, y + h * 0.46);
  ctx.lineTo(x + w * 0.5, y + h * 0.46);
  ctx.lineTo(x + w * 0.4, y + h);
  ctx.lineTo(x + w * 0.8, y + h * 0.54);
  ctx.lineTo(x + w * 0.5, y + h * 0.54);
  ctx.closePath();
  ctx.fill();
}

function renderSquareIcon(size, transparentBg = false) {
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext('2d');
  if (!transparentBg) {
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, size, size);
  }
  const pad = size * (transparentBg ? 0.27 : 0.22);
  drawBolt(ctx, pad, pad, size - pad * 2, size - pad * 2);
  return canvas.toBuffer('image/png');
}

function renderRoundIcon(size) {
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = BG;
  ctx.beginPath();
  ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
  ctx.closePath();
  ctx.fill();
  const pad = size * 0.24;
  drawBolt(ctx, pad, pad, size - pad * 2, size - pad * 2);
  return canvas.toBuffer('image/png');
}

function renderSplash(width, height) {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = BG;
  ctx.fillRect(0, 0, width, height);
  const logoSize = Math.round(Math.min(width, height) * 0.22);
  drawBolt(ctx, (width - logoSize) / 2, (height - logoSize) / 2, logoSize, logoSize);
  return canvas.toBuffer('image/png');
}

const androidDensities = [
  ['mdpi', 48, 108, 320, 480],
  ['hdpi', 72, 162, 480, 800],
  ['xhdpi', 96, 216, 720, 1280],
  ['xxhdpi', 144, 324, 960, 1600],
  ['xxxhdpi', 192, 432, 1280, 1920],
];

for (const [density, launcherSize, fgSize, portW, portH] of androidDensities) {
  const mipmapDir = join('android', 'app', 'src', 'main', 'res', `mipmap-${density}`);
  if (existsSync(mipmapDir)) {
    writeFileSync(join(mipmapDir, 'ic_launcher.png'), renderSquareIcon(launcherSize, false));
    writeFileSync(join(mipmapDir, 'ic_launcher_round.png'), renderRoundIcon(launcherSize));
    writeFileSync(join(mipmapDir, 'ic_launcher_foreground.png'), renderSquareIcon(fgSize, true));
  }
  const portDir = join('android', 'app', 'src', 'main', 'res', `drawable-port-${density}`);
  if (existsSync(portDir)) {
    writeFileSync(join(portDir, 'splash.png'), renderSplash(portW, portH));
  }
  const landDir = join('android', 'app', 'src', 'main', 'res', `drawable-land-${density}`);
  if (existsSync(landDir)) {
    writeFileSync(join(landDir, 'splash.png'), renderSplash(portH, portW));
  }
}

writeFileSync(
  join('android', 'app', 'src', 'main', 'res', 'drawable', 'splash.png'),
  renderSplash(1080, 1920)
);

const iosIconPath = join(
  'ios',
  'App',
  'App',
  'Assets.xcassets',
  'AppIcon.appiconset',
  'AppIcon-512@2x.png'
);
writeFileSync(iosIconPath, renderSquareIcon(1024, false));

const iosSplashPath = join(
  'ios',
  'App',
  'App',
  'Assets.xcassets',
  'Splash.imageset',
  'splash-2732x2732.png'
);
if (existsSync(join('ios', 'App', 'App', 'Assets.xcassets', 'Splash.imageset'))) {
  for (const name of ['splash-2732x2732.png', 'splash-2732x2732-1.png', 'splash-2732x2732-2.png']) {
    const p = join('ios', 'App', 'App', 'Assets.xcassets', 'Splash.imageset', name);
    if (existsSync(p)) {
      writeFileSync(p, renderSplash(1366, 1366));
    }
  }
}
void iosSplashPath;
console.log('Generated branded Android & iOS icons and splash assets.');
