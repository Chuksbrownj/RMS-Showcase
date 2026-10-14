const fs = require('fs');
const path = require('path');

const htmlPath = path.join(__dirname, '..', 'frontend', 'index.html');
let c = fs.readFileSync(htmlPath, 'utf8');

const startMarker = '  <!-- App Launch Animated Splash Screen';
const endMarker   = '</div>\r\n\r\n  <!-- Pull to Refresh';

const startIdx = c.indexOf(startMarker);
const endIdx   = c.indexOf(endMarker);

if (startIdx === -1 || endIdx === -1) {
  console.error('Markers not found. start=' + startIdx + ' end=' + endIdx);
  process.exit(1);
}

// Build the new splash block — avoid & in JS string by encoding it
const amp = '&';
const newSplash = [
  '  <!-- App Launch Cinematic Splash Screen (UJ Kitchen ' + amp + ' Bar) -->',
  '  <div id="app-splash-screen" class="app-splash-overlay">',
  '',
  '    <!-- Film grain texture overlay -->',
  '    <div class="splash-grain"></div>',
  '',
  '    <!-- Spotlight / ambient glow -->',
  '    <div class="splash-bg-glow"></div>',
  '',
  '    <!-- Ember particle canvas -->',
  '    <canvas class="splash-canvas" id="splash-canvas"></canvas>',
  '',
  '    <!-- White impact flash (fires when logo slams in) -->',
  '    <div class="splash-impact-flash" id="splash-flash"></div>',
  '',
  '    <div class="splash-card">',
  '',
  '      <div class="splash-logo-container">',
  '        <div class="splash-shockwave" id="splash-shockwave"></div>',
  '        <div class="splash-logo-halo"></div>',
  '        <img class="splash-logo-img" id="splash-logo"',
  '             src="/img/uj-kitchen-bar-logo.png" alt="UJ Kitchen ' + amp + 'amp; Bar">',
  '        <div class="splash-light-sweep" id="splash-sweep"></div>',
  '      </div>',
  '',
  '      <div class="splash-text-wrap">',
  '        <!-- Letter spans injected by splash.js -->',
  '        <h1 class="splash-brand-heading" id="splash-brand-heading" aria-label="UJ Kitchen and Bar"></h1>',
  '        <p class="splash-tagline" id="splash-tagline">',
  '          Your home of <span class="highlight">healthy meals</span> and <span class="highlight">premium entertainment</span>',
  '        </p>',
  '      </div>',
  '',
  '    </div>',
  '',
  '    <div class="splash-progress-track">',
  '      <div class="splash-progress-bar"></div>',
  '    </div>',
  '    <div class="splash-tap-hint">Tap anywhere to enter</div>',
  '',
  '    <!-- Iris wipe exit: black circle expands from centre -->',
  '    <div class="splash-iris-wipe" id="splash-iris"></div>',
  '',
  '  </div>'
].join('\r\n');

// Replace from start to the closing tag (before Pull to Refresh)
c = c.substring(0, startIdx) + newSplash + '\r\n\r\n  <!-- Pull to Refresh' + c.substring(endIdx + endMarker.length);

fs.writeFileSync(htmlPath, c, 'utf8');
console.log('Splash HTML replaced successfully.');
