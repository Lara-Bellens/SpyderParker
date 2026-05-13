/* =====================================================
   SpyderParker Dashboard — ThingSpeak Integration
   =====================================================

   HOW TO CONFIGURE:
   1. Open ThingSpeak (https://thingspeak.com)
   2. Find your channel and copy the Channel ID and Read API Key
   3. Fill in CHANNEL_ID and API_KEY below
   4. Set the field numbers to match your ThingSpeak channel:
      - FIELD_DISTANCE : ultrasonic sensor reading (in cm)
      - FIELD_LED      : LED color as a string or hex value
      - FIELD_CAM_URL  : direct URL to latest camera image (or leave null)
   ===================================================== */

const THINGSPEAK = {
  CHANNEL_ID:     'YOUR_CHANNEL_ID',      // e.g. '2345678'
  API_KEY:        'YOUR_READ_API_KEY',    // e.g. 'ABCDEF1234567890'
  FIELD_DISTANCE: 1,   // ThingSpeak field number for distance
  FIELD_LED:      2,   // ThingSpeak field number for LED color
  FIELD_CAM_URL:  null // set to a field number if you store an image URL
};

const REFRESH_INTERVAL_MS = 15000; // how often to poll (ms)
const MAX_DISTANCE_CM     = 100;   // gauge full-scale

// Known LED color map (extend to match your robot's values)
const LED_COLOR_MAP = {
  'red':     { hex: '#ff2244', name: 'Red' },
  'green':   { hex: '#44ff88', name: 'Green' },
  'blue':    { hex: '#44aaff', name: 'Blue' },
  'white':   { hex: '#ffffff', name: 'White' },
  'yellow':  { hex: '#ffee44', name: 'Yellow' },
  'orange':  { hex: '#ff8833', name: 'Orange' },
  'purple':  { hex: '#cc44ff', name: 'Purple' },
  'cyan':    { hex: '#44ddff', name: 'Cyan' },
  'off':     { hex: '#111111', name: 'Off'   },
};

// ── State ────────────────────────────────────────────────
const state = {
  distances: [],
  configured: false,
  lastFetch: null
};

// ── DOM refs ─────────────────────────────────────────────
const $ = id => document.getElementById(id);
const el = {
  statusPill:    $('connectionStatus'),
  statusLabel:   $('connectionStatus').querySelector('.status-label'),
  distanceValue: $('distanceValue'),
  distanceBar:   $('distanceBar'),
  distanceTime:  $('distanceTime'),
  gaugeFill:     $('gaugeFill'),
  ledOrb:        $('ledOrb'),
  ledColorName:  $('ledColorName'),
  ledHex:        $('ledHex'),
  ledRaw:        $('ledRaw'),
  ledPalette:    $('ledPalette'),
  cameraImg:     $('cameraImg'),
  cameraTime:    $('cameraTime'),
  cameraBadge:   $('cameraBadge'),
  statMin:       $('statMin'),
  statMax:       $('statMax'),
  statAvg:       $('statAvg'),
  statCount:     $('statCount'),
  statInterval:  $('statInterval'),
  footerTime:    $('footerTime'),
  configBanner:  $('configBanner')
};

// ── Helpers ──────────────────────────────────────────────
function formatTime(dateStr) {
  if (!dateStr) return '—';
  const d = new Date(dateStr);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function clamp(val, min, max) {
  return Math.min(Math.max(val, min), max);
}

// Build ThingSpeak API URL for the latest feed entry
function buildUrl() {
  const base = `https://api.thingspeak.com/channels/${THINGSPEAK.CHANNEL_ID}/feeds/last.json`;
  return THINGSPEAK.API_KEY ? `${base}?api_key=${THINGSPEAK.API_KEY}` : base;
}

function isConfigured() {
  return (
    THINGSPEAK.CHANNEL_ID !== 'YOUR_CHANNEL_ID' &&
    THINGSPEAK.API_KEY    !== 'YOUR_READ_API_KEY'
  );
}

// ── LED palette swatches ─────────────────────────────────
function buildPalette() {
  el.ledPalette.innerHTML = '';
  Object.entries(LED_COLOR_MAP).forEach(([key, { hex, name }]) => {
    const sw = document.createElement('div');
    sw.className = 'palette-swatch';
    sw.style.background = hex;
    sw.style.boxShadow = `0 0 6px ${hex}`;
    sw.title = name;
    el.ledPalette.appendChild(sw);
  });
}

// ── Update LED display ───────────────────────────────────
function updateLED(raw) {
  el.ledRaw.textContent = raw || '—';
  if (!raw) return;

  const key = raw.trim().toLowerCase().replace(/[^a-z]/g, '');
  let hex, name;

  // check if raw is already a hex color (#rrggbb / #rgb)
  if (/^#?[0-9a-f]{3,6}$/i.test(raw.trim())) {
    hex  = raw.trim().startsWith('#') ? raw.trim() : `#${raw.trim()}`;
    name = 'Custom';
  } else if (LED_COLOR_MAP[key]) {
    ({ hex, name } = LED_COLOR_MAP[key]);
  } else {
    hex  = '#888888';
    name = raw;
  }

  el.ledOrb.style.background  = hex;
  el.ledOrb.style.boxShadow   = `0 0 18px ${hex}, 0 0 40px ${hex}44`;
  el.ledColorName.textContent  = name;
  el.ledColorName.style.color  = hex;
  el.ledColorName.style.textShadow = `0px 0px 3px ${hex}aa`;
  el.ledHex.textContent        = hex.toUpperCase();

  // highlight matching swatch
  document.querySelectorAll('.palette-swatch').forEach((sw, i) => {
    const swKey = Object.keys(LED_COLOR_MAP)[i];
    sw.classList.toggle('active', swKey === key);
  });
}

// ── Update distance gauge & bar ──────────────────────────
function updateDistance(cm) {
  if (cm === null || isNaN(cm)) {
    el.distanceValue.textContent = '—';
    return;
  }
  const val  = parseFloat(cm);
  const pct  = clamp(val / MAX_DISTANCE_CM, 0, 1);
  const arc  = 283; // circumference of the semi-circle path

  el.distanceValue.textContent = val.toFixed(1);

  // gauge colour: green → yellow → pink based on proximity
  const gaugeColor = val < 20
    ? 'rgb(230, 166, 255)'  // pink — close / danger
    : val < 50
      ? '#ffe066'            // yellow — moderate
      : 'rgb(180, 230, 180)';// green — safe

  el.gaugeFill.style.stroke          = gaugeColor;
  el.gaugeFill.style.strokeDashoffset = arc - pct * arc;

  // bar
  el.distanceBar.style.width      = `${pct * 100}%`;
  el.distanceBar.style.background = `linear-gradient(90deg, ${gaugeColor}, ${gaugeColor}88)`;

  // accumulate stats
  state.distances.push(val);
  const mins = Math.min(...state.distances).toFixed(1);
  const maxs = Math.max(...state.distances).toFixed(1);
  const avg  = (state.distances.reduce((a, b) => a + b, 0) / state.distances.length).toFixed(1);
  el.statMin.textContent   = mins;
  el.statMax.textContent   = maxs;
  el.statAvg.textContent   = avg;
  el.statCount.textContent = state.distances.length;
}

// ── Update camera ────────────────────────────────────────
function updateCamera(url, time) {
  if (url) {
    el.cameraImg.src    = url;
    el.cameraTime.textContent = formatTime(time);
    el.cameraBadge.textContent = 'LIVE';
    el.cameraBadge.classList.remove('offline');
  } else {
    el.cameraTime.textContent = '—';
    el.cameraBadge.textContent = 'NO FEED';
    el.cameraBadge.classList.add('offline');
  }
}

// ── Set connection status ────────────────────────────────
function setStatus(online, label) {
  el.statusPill.classList.toggle('online',  online);
  el.statusPill.classList.toggle('offline', !online);
  el.statusLabel.textContent = label;
}

// ── Fetch from ThingSpeak ────────────────────────────────
async function fetchData() {
  if (!isConfigured()) {
    setStatus(false, 'Not configured');
    el.configBanner.style.display = 'flex';
    loadDemoData();
    return;
  }

  el.configBanner.style.display = 'none';
  setStatus(false, 'Fetching…');

  try {
    const res  = await fetch(buildUrl());
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();

    state.lastFetch = data.created_at;
    const fieldDist = `field${THINGSPEAK.FIELD_DISTANCE}`;
    const fieldLed  = `field${THINGSPEAK.FIELD_LED}`;
    const fieldCam  = THINGSPEAK.FIELD_CAM_URL ? `field${THINGSPEAK.FIELD_CAM_URL}` : null;

    updateDistance(data[fieldDist]);
    el.distanceTime.textContent = formatTime(data.created_at);

    updateLED(data[fieldLed]);
    updateCamera(fieldCam ? data[fieldCam] : null, data.created_at);

    setStatus(true, 'Live');
  } catch (err) {
    console.error('ThingSpeak fetch failed:', err);
    setStatus(false, 'Error');
  }
}

// ── Demo / placeholder data (shown before config) ────────
function loadDemoData() {
  const demoDist = (20 + Math.random() * 60).toFixed(1);
  updateDistance(demoDist);
  el.distanceTime.textContent = formatTime(new Date().toISOString());

  const demoColors = ['green', 'cyan', 'purple', 'blue'];
  const pick = demoColors[Math.floor(Math.random() * demoColors.length)];
  updateLED(pick);
  el.ledRaw.textContent = pick + ' (demo)';

  updateCamera(null, null);
}

// ── Footer clock ─────────────────────────────────────────
function updateClock() {
  el.footerTime.textContent = new Date().toLocaleString();
}

// ── Init ─────────────────────────────────────────────────
(function init() {
  buildPalette();
  el.statInterval.textContent = (REFRESH_INTERVAL_MS / 1000).toFixed(0);
  updateClock();
  setInterval(updateClock, 1000);

  fetchData();
  setInterval(fetchData, REFRESH_INTERVAL_MS);
})();
