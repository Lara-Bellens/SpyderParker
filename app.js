/* =====================================================
   SpyderParker Dashboard — ThingSpeak Integration
   =====================================================

   HOW TO CONFIGURE:
   1. Open ThingSpeak (https://thingspeak.com)
   2. Find your channel and copy the Channel ID and Read API Key
   3. Fill in CHANNEL_ID and API_KEY below
   4. Set each FIELD_* number to match your ThingSpeak channel fields:
      - FIELD_DISTANCE   : ultrasonic sensor reading (in cm)
      - FIELD_LED        : LED color as a string (e.g. "red", "cyan")
      - FIELD_BATTERY    : battery percentage (0–100)
      - FIELD_CAM_STATUS : camera on/off — robot sends 1 (active) or 0 (inactive)

   CAMERA STREAM (live video — dynamic IP via ThingSpeak status field):
   Because the Pi's IP address can change, the recommended approach is to
   have the Pi publish its own stream URL inside the ThingSpeak status field
   alongside the other sensor data. The dashboard then reads that URL
   automatically on every poll — no manual config needed when the IP changes.

   On the Raspberry Pi, send a status string like:
     "Stream:http://192.168.1.123:8000/?action=stream"
   or combined with other values:
     "LED:00ff00|Stream:http://192.168.1.123:8000/?action=stream"

   The dashboard parses the "Stream:" segment from data.status on every
   ThingSpeak response and uses it as the live camera src automatically.

   FALLBACK — static URL (optional):
   If you prefer a fixed address or the Pi doesn't send a status field,
   set CAMERA_STREAM_URL below. The status-field URL always takes priority.
   ===================================================== */

const THINGSPEAK = {
  CHANNEL_ID:       '3385602',
  API_KEY:          '4ROL5J1O8FGQ5U5O',
  FIELD_DISTANCE:   3,
  FIELD_LED:        1,
  FIELD_BATTERY:    2,
  FIELD_CAM_STATUS: 4   // field that receives 1 (active) or 0 (inactive)
};

// Optional static fallback stream URL (used only if the Pi doesn't send one
// via the ThingSpeak status field). Example: 'http://192.168.1.42:8080/?action=stream'
const CAMERA_STREAM_URL = null;

const REFRESH_INTERVAL_MS  = 15000;
const MAX_DISTANCE_CM      = 100;
const HISTORY_POINTS       = 50;
const BATTERY_CRIT_THRESH  = 10;

const LED_COLOR_MAP = {
  'red':    { hex: '#ff2244', name: 'Red'    },
  'green':  { hex: '#44ff88', name: 'Green'  },
  'blue':   { hex: '#44aaff', name: 'Blue'   },
  'white':  { hex: '#ffffff', name: 'White'  },
  'yellow': { hex: '#ffee44', name: 'Yellow' },
  'orange': { hex: '#ff8833', name: 'Orange' },
  'purple': { hex: '#cc44ff', name: 'Purple' },
  'cyan':   { hex: '#44ddff', name: 'Cyan'   },
  'off':    { hex: '#111111', name: 'Off'    },
};

// ── State ────────────────────────────────────────────
const state = {
  distances:          [],    // { value, time }
  batteries:          [],    // { value, time }
  lastBatteryPct:     null,
  shutoffToastShown:  false,
  configured:         false,
  lastFeedTimestamp:  null,  // ISO string of last ThingSpeak created_at
  dynamicStreamUrl:   null   // stream URL parsed from ThingSpeak status field
};

// ── DOM refs ─────────────────────────────────────────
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
  distanceGraph: $('distanceGraph'),
  batteryGraph:  $('batteryGraph'),
  batteryBadge:  $('batteryBadge'),
  batteryTime:   $('batteryTime'),
  footerTime:    $('footerTime'),
  configBanner:  $('configBanner'),
  toastContainer:$('toastContainer')
};

// ── Helpers ──────────────────────────────────────────
function formatTime(dateStr) {
  if (!dateStr) return '—';
  return new Date(dateStr).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
function clamp(v, lo, hi) { return Math.min(Math.max(v, lo), hi); }
function isConfigured() {
  return THINGSPEAK.CHANNEL_ID !== 'YOUR_CHANNEL_ID' && THINGSPEAK.API_KEY !== 'YOUR_READ_API_KEY';
}

// ── Toast ─────────────────────────────────────────────
function showToast(msg, type = 'warning', duration = 0) {
  const t = document.createElement('div');
  t.className = `toast toast--${type}`;
  t.innerHTML = `<span class="toast-icon">${type === 'danger' ? '🔴' : '⚠️'}</span><span class="toast-msg">${msg}</span>`;
  if (duration > 0) {
    const bar = document.createElement('div');
    bar.className = 'toast-progress';
    bar.style.animationDuration = `${duration}ms`;
    t.appendChild(bar);
    setTimeout(() => t.classList.add('toast--hide'), duration - 300);
    setTimeout(() => t.remove(), duration);
  }
  el.toastContainer.appendChild(t);
  return t;
}

// ── LED palette ───────────────────────────────────────
function buildPalette() {
  el.ledPalette.innerHTML = '';
  Object.entries(LED_COLOR_MAP).forEach(([key, { hex, name }]) => {
    const sw = document.createElement('div');
    sw.className = 'palette-swatch';
    sw.style.cssText = `background:${hex};box-shadow:0 0 6px ${hex}`;
    sw.title = name;
    el.ledPalette.appendChild(sw);
  });
}

// ── LED helpers ───────────────────────────────────────
// Returns true if the hex colour is too dark to read text against
function isTooDark(hex) {
  const h = hex.replace('#', '');
  const r = parseInt(h.slice(0,2), 16);
  const g = parseInt(h.slice(2,4), 16);
  const b = parseInt(h.slice(4,6), 16);
  return (0.299*r + 0.587*g + 0.114*b) < 50;
}

// ── Update LED ────────────────────────────────────────
function updateLED(raw) {
  el.ledRaw.textContent = raw || '—';
  if (!raw) return;
  const key = raw.trim().toLowerCase().replace(/[^a-z]/g, '');
  let hex, name;
  if (/^#?[0-9a-f]{3,6}$/i.test(raw.trim())) {
    hex  = raw.trim().startsWith('#') ? raw.trim() : `#${raw.trim()}`;
    name = 'Custom';
  } else if (LED_COLOR_MAP[key]) {
    ({ hex, name } = LED_COLOR_MAP[key]);
  } else {
    hex = '#888888'; name = raw;
  }
  el.ledOrb.style.background = hex;
  el.ledOrb.style.boxShadow  = hex === '#111111' || isTooDark(hex)
    ? '0 0 8px rgba(255,255,255,0.08)'
    : `0 0 18px ${hex}, 0 0 40px ${hex}44`;

  // Use a visible fallback colour for text when the LED colour is near-black
  const textColor = isTooDark(hex) ? 'rgba(180,210,230,0.7)' : hex;
  const textShadow = isTooDark(hex) ? 'none' : `0px 0px 3px ${hex}aa`;
  el.ledColorName.textContent = name;
  el.ledColorName.style.color = textColor;
  el.ledColorName.style.textShadow = textShadow;
  el.ledHex.textContent = hex.toUpperCase();
  el.ledHex.style.color = textColor;
  document.querySelectorAll('.palette-swatch').forEach((sw, i) => {
    sw.classList.toggle('active', Object.keys(LED_COLOR_MAP)[i] === key);
  });
}

// ── Update distance gauge ─────────────────────────────
function updateDistance(cm, timeStr) {
  if (cm === null || isNaN(cm)) { el.distanceValue.textContent = '—'; return; }
  const val = parseFloat(cm);
  const pct = clamp(val / MAX_DISTANCE_CM, 0, 1);
  const arc = 283;
  el.distanceValue.textContent = val.toFixed(1);
  if (timeStr) el.distanceTime.textContent = formatTime(timeStr);

  const gaugeColor = val < 20 ? 'rgb(230,166,255)' : val < 50 ? '#ffe066' : 'rgb(180,230,180)';
  el.gaugeFill.style.stroke = gaugeColor;
  el.gaugeFill.style.strokeDashoffset = arc - pct * arc;
  el.distanceBar.style.width = `${pct * 100}%`;
  el.distanceBar.style.background = `linear-gradient(90deg,${gaugeColor},${gaugeColor}88)`;

  state.distances.push({ value: val, time: timeStr || new Date().toISOString() });
  const vals = state.distances.map(d => d.value);
  const mn = Math.min(...vals), mx = Math.max(...vals);
  const av = vals.reduce((a, b) => a + b, 0) / vals.length;
  el.statMin.textContent   = mn.toFixed(1);
  el.statMax.textContent   = mx.toFixed(1);
  el.statAvg.textContent   = av.toFixed(1);
  el.statCount.textContent = vals.length;

  drawDistanceGraph();
}

// ── Update battery ────────────────────────────────────
function updateBattery(pct, timeStr) {
  if (pct === null || isNaN(pct)) return;
  const val = parseFloat(pct);
  state.batteries.push({ value: val, time: timeStr || new Date().toISOString() });
  state.lastBatteryPct = val;

  el.batteryBadge.textContent = `${val.toFixed(0)}%`;
  el.batteryBadge.style.color = val > 50 ? '#4ade80' : val > 20 ? '#fb923c' : '#f43f5e';
  el.batteryBadge.style.borderColor = el.batteryBadge.style.color;
  if (timeStr) el.batteryTime.textContent = formatTime(timeStr);

  // Critical battery toast (shown once, persists)
  if (val <= BATTERY_CRIT_THRESH && !state.shutoffToastShown) {
    state.shutoffToastShown = true;
    showToast(
      `⚡ Battery critically low at <strong>${val.toFixed(0)}%</strong> — SpyderParker may shut down at any moment.`,
      'danger',
      0
    );
  }

  drawBatteryGraph();
}

// ── Update camera ─────────────────────────────────────
// status: 1 = camera active on robot, 0 = inactive, null = unknown
function updateCamera(status, time) {
  const isActive = status === 1 || status === '1';
  // Dynamic URL from ThingSpeak status field takes priority over static fallback
  const streamUrl = state.dynamicStreamUrl || CAMERA_STREAM_URL;

  if (isActive && streamUrl) {
    // Live stream from Pi — browsers display MJPEG natively in <img>
    if (el.cameraImg.src !== streamUrl) {
      el.cameraImg.src = streamUrl;
    }
    el.cameraTime.textContent = formatTime(time);
    el.cameraBadge.textContent = 'LIVE';
    el.cameraBadge.classList.remove('offline');
  } else if (isActive && !streamUrl) {
    // Robot reports camera on but no stream URL received yet
    el.cameraImg.src = 'https://placehold.co/640x360/0b2531/a0d2e9?text=Awaiting+Stream+URL';
    el.cameraTime.textContent = formatTime(time);
    el.cameraBadge.textContent = 'ACTIVE';
    el.cameraBadge.classList.remove('offline');
  } else {
    // Camera off or unknown
    el.cameraImg.src = 'https://placehold.co/640x360/0b2531/a0d2e9?text=No+Feed';
    el.cameraTime.textContent = '—';
    el.cameraBadge.textContent = 'NO FEED';
    el.cameraBadge.classList.add('offline');
  }
}

// ── Connection status ─────────────────────────────────
function setStatus(online, label) {
  el.statusPill.classList.toggle('online',  online);
  el.statusPill.classList.toggle('offline', !online);
  el.statusLabel.textContent = label;
}

// ──────────────────────────────────────────────────────
// GRAPHS
// ──────────────────────────────────────────────────────

function resizeCanvas(canvas) {
  const rect = canvas.parentElement.getBoundingClientRect();
  canvas.width  = rect.width  || 400;
  canvas.height = rect.height || 160;
}

// ── Distance line graph ───────────────────────────────
function drawDistanceGraph() {
  const canvas = el.distanceGraph;
  resizeCanvas(canvas);
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  const PAD = { top: 14, right: 10, bottom: 28, left: 38 };

  ctx.clearRect(0, 0, W, H);

  const data = state.distances.slice(-HISTORY_POINTS);
  if (data.length < 2) {
    ctx.fillStyle = 'rgba(160,210,233,0.35)';
    ctx.font = '12px "Courier New", monospace';
    ctx.textAlign = 'center';
    ctx.fillText('Waiting for data…', W / 2, H / 2);
    return;
  }

  const vals   = data.map(d => d.value);
  const minVal = Math.max(0, Math.min(...vals) - 5);
  const maxVal = Math.min(MAX_DISTANCE_CM + 10, Math.max(...vals) + 10);
  const rangeY = maxVal - minVal || 1;

  const gW = W - PAD.left - PAD.right;
  const gH = H - PAD.top  - PAD.bottom;

  const xOf = i => PAD.left + (i / (data.length - 1)) * gW;
  const yOf = v => PAD.top  + gH - ((v - minVal) / rangeY) * gH;

  // zone bands (danger < 20)
  const dangerY = yOf(20);
  const warnY   = yOf(50);

  const zoneDanger = ctx.createLinearGradient(0, dangerY, 0, H - PAD.bottom);
  zoneDanger.addColorStop(0, 'rgba(230,166,255,0.04)');
  zoneDanger.addColorStop(1, 'rgba(230,166,255,0.10)');
  ctx.fillStyle = zoneDanger;
  ctx.fillRect(PAD.left, Math.max(PAD.top, dangerY), gW, H - PAD.bottom - Math.max(PAD.top, dangerY));

  // grid lines
  ctx.strokeStyle = 'rgba(160,210,233,0.1)';
  ctx.lineWidth = 1;
  [0, 25, 50, 75, 100].forEach(v => {
    if (v < minVal || v > maxVal) return;
    const y = yOf(v);
    ctx.beginPath(); ctx.moveTo(PAD.left, y); ctx.lineTo(W - PAD.right, y); ctx.stroke();
    ctx.fillStyle = 'rgba(160,210,233,0.4)';
    ctx.font = '9px "Courier New", monospace';
    ctx.textAlign = 'right';
    ctx.fillText(v, PAD.left - 4, y + 3);
  });

  // axis
  ctx.strokeStyle = 'rgba(160,210,233,0.2)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(PAD.left, PAD.top); ctx.lineTo(PAD.left, H - PAD.bottom);
  ctx.lineTo(W - PAD.right, H - PAD.bottom);
  ctx.stroke();

  // time labels on x-axis (first & last)
  ctx.fillStyle = 'rgba(160,210,233,0.4)';
  ctx.font = '9px "Courier New", monospace';
  ctx.textAlign = 'left';
  ctx.fillText(formatTime(data[0].time), PAD.left, H - PAD.bottom + 12);
  ctx.textAlign = 'right';
  ctx.fillText(formatTime(data[data.length - 1].time), W - PAD.right, H - PAD.bottom + 12);

  // area fill under line
  const gradient = ctx.createLinearGradient(0, PAD.top, 0, H - PAD.bottom);
  gradient.addColorStop(0, 'rgba(180,230,180,0.25)');
  gradient.addColorStop(1, 'rgba(180,230,180,0.01)');
  ctx.beginPath();
  ctx.moveTo(xOf(0), yOf(data[0].value));
  data.forEach((d, i) => ctx.lineTo(xOf(i), yOf(d.value)));
  ctx.lineTo(xOf(data.length - 1), H - PAD.bottom);
  ctx.lineTo(xOf(0), H - PAD.bottom);
  ctx.closePath();
  ctx.fillStyle = gradient;
  ctx.fill();

  // line
  ctx.beginPath();
  ctx.lineJoin = 'round';
  ctx.lineWidth = 2;
  data.forEach((d, i) => {
    const color = d.value < 20 ? 'rgb(230,166,255)' : d.value < 50 ? '#ffe066' : 'rgb(180,230,180)';
    if (i === 0) {
      ctx.strokeStyle = color;
      ctx.beginPath();
      ctx.moveTo(xOf(i), yOf(d.value));
    } else {
      ctx.lineTo(xOf(i), yOf(d.value));
      const nextColor = data[i].value < 20 ? 'rgb(230,166,255)' : data[i].value < 50 ? '#ffe066' : 'rgb(180,230,180)';
      if (nextColor !== ctx.strokeStyle || i === data.length - 1) {
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(xOf(i), yOf(d.value));
        ctx.strokeStyle = nextColor;
      }
    }
  });
  ctx.stroke();

  // dots on each point
  data.forEach((d, i) => {
    const color = d.value < 20 ? 'rgb(230,166,255)' : d.value < 50 ? '#ffe066' : 'rgb(180,230,180)';
    ctx.beginPath();
    ctx.arc(xOf(i), yOf(d.value), 2.5, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.shadowColor = color;
    ctx.shadowBlur = 6;
    ctx.fill();
    ctx.shadowBlur = 0;
  });

  // latest value label
  const last = data[data.length - 1];
  const lx = xOf(data.length - 1), ly = yOf(last.value);
  ctx.fillStyle = 'rgb(180,230,180)';
  ctx.font = 'bold 11px "Courier New", monospace';
  ctx.textAlign = 'right';
  ctx.shadowColor = 'rgba(180,238,180,0.7)';
  ctx.shadowBlur = 4;
  ctx.fillText(`${last.value.toFixed(1)} cm`, lx - 4, ly - 5);
  ctx.shadowBlur = 0;
}

// ── Battery bar graph ─────────────────────────────────
function drawBatteryGraph() {
  const canvas = el.batteryGraph;
  resizeCanvas(canvas);
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  const PAD = { top: 14, right: 10, bottom: 28, left: 38 };

  ctx.clearRect(0, 0, W, H);

  const data = state.batteries.slice(-HISTORY_POINTS);
  if (data.length === 0) {
    ctx.fillStyle = 'rgba(160,210,233,0.35)';
    ctx.font = '12px "Courier New", monospace';
    ctx.textAlign = 'center';
    ctx.fillText('Waiting for data…', W / 2, H / 2);
    return;
  }

  const gW = W - PAD.left - PAD.right;
  const gH = H - PAD.top  - PAD.bottom;
  const xOf = i => PAD.left + (i / Math.max(data.length - 1, 1)) * gW;
  const yOf = v => PAD.top  + gH - (clamp(v, 0, 100) / 100) * gH;

  // zone background bands
  // red zone: 0–20
  const redGrad = ctx.createLinearGradient(0, yOf(20), 0, H - PAD.bottom);
  redGrad.addColorStop(0, 'rgba(244,63,94,0.06)');
  redGrad.addColorStop(1, 'rgba(244,63,94,0.14)');
  ctx.fillStyle = redGrad;
  ctx.fillRect(PAD.left, yOf(20), gW, H - PAD.bottom - yOf(20));

  // orange zone: 20–50
  const orangeGrad = ctx.createLinearGradient(0, yOf(50), 0, yOf(20));
  orangeGrad.addColorStop(0, 'rgba(251,146,60,0.04)');
  orangeGrad.addColorStop(1, 'rgba(251,146,60,0.08)');
  ctx.fillStyle = orangeGrad;
  ctx.fillRect(PAD.left, yOf(50), gW, yOf(20) - yOf(50));

  // grid lines at 0, 20, 50, 100
  [[0,'rgba(244,63,94,0.5)'], [20,'rgba(251,146,60,0.5)'], [50,'rgba(74,222,128,0.4)'], [100,'rgba(160,210,233,0.2)']].forEach(([v, col]) => {
    const y = yOf(v);
    ctx.strokeStyle = col;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath(); ctx.moveTo(PAD.left, y); ctx.lineTo(W - PAD.right, y); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = col;
    ctx.font = '9px "Courier New", monospace';
    ctx.textAlign = 'right';
    ctx.fillText(`${v}%`, PAD.left - 4, y + 3);
  });

  // axis
  ctx.strokeStyle = 'rgba(160,210,233,0.2)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(PAD.left, PAD.top); ctx.lineTo(PAD.left, H - PAD.bottom);
  ctx.lineTo(W - PAD.right, H - PAD.bottom);
  ctx.stroke();

  if (data.length < 2) {
    // single bar
    const v = data[0].value;
    const barColor = v > 50 ? '#4ade80' : v > 20 ? '#fb923c' : '#f43f5e';
    const bx = PAD.left + gW * 0.3, bw = gW * 0.4;
    const by = yOf(v), bh = H - PAD.bottom - by;
    const grad = ctx.createLinearGradient(0, by, 0, H - PAD.bottom);
    grad.addColorStop(0, barColor);
    grad.addColorStop(1, barColor + '44');
    ctx.fillStyle = grad;
    ctx.fillRect(bx, by, bw, bh);

    ctx.fillStyle = barColor;
    ctx.font = 'bold 13px "Courier New", monospace';
    ctx.textAlign = 'center';
    ctx.shadowColor = barColor; ctx.shadowBlur = 6;
    ctx.fillText(`${v.toFixed(0)}%`, bx + bw / 2, by - 5);
    ctx.shadowBlur = 0;
  } else {
    // area + line
    const areaGrad = ctx.createLinearGradient(0, PAD.top, 0, H - PAD.bottom);
    const lastVal = data[data.length - 1].value;
    const topColor = lastVal > 50 ? 'rgba(74,222,128,0.3)' : lastVal > 20 ? 'rgba(251,146,60,0.3)' : 'rgba(244,63,94,0.3)';
    areaGrad.addColorStop(0, topColor);
    areaGrad.addColorStop(1, 'rgba(0,0,0,0.01)');

    ctx.beginPath();
    ctx.moveTo(xOf(0), yOf(data[0].value));
    data.forEach((d, i) => ctx.lineTo(xOf(i), yOf(d.value)));
    ctx.lineTo(xOf(data.length - 1), H - PAD.bottom);
    ctx.lineTo(xOf(0), H - PAD.bottom);
    ctx.closePath();
    ctx.fillStyle = areaGrad;
    ctx.fill();

    ctx.beginPath();
    ctx.lineWidth = 2.5;
    ctx.lineJoin = 'round';
    data.forEach((d, i) => {
      const color = d.value > 50 ? '#4ade80' : d.value > 20 ? '#fb923c' : '#f43f5e';
      if (i === 0) { ctx.strokeStyle = color; ctx.moveTo(xOf(i), yOf(d.value)); }
      else {
        ctx.lineTo(xOf(i), yOf(d.value));
        const nc = data[i].value > 50 ? '#4ade80' : data[i].value > 20 ? '#fb923c' : '#f43f5e';
        if (nc !== ctx.strokeStyle || i === data.length - 1) {
          ctx.stroke(); ctx.beginPath();
          ctx.moveTo(xOf(i), yOf(d.value)); ctx.strokeStyle = nc;
        }
      }
    });
    ctx.stroke();

    data.forEach((d, i) => {
      const color = d.value > 50 ? '#4ade80' : d.value > 20 ? '#fb923c' : '#f43f5e';
      ctx.beginPath();
      ctx.arc(xOf(i), yOf(d.value), 2.5, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.shadowColor = color; ctx.shadowBlur = 6;
      ctx.fill(); ctx.shadowBlur = 0;
    });

    // latest label
    const last = data[data.length - 1];
    const lColor = last.value > 50 ? '#4ade80' : last.value > 20 ? '#fb923c' : '#f43f5e';
    ctx.fillStyle = lColor;
    ctx.font = 'bold 11px "Courier New", monospace';
    ctx.textAlign = 'right';
    ctx.shadowColor = lColor; ctx.shadowBlur = 4;
    ctx.fillText(`${last.value.toFixed(0)}%`, xOf(data.length - 1) - 4, yOf(last.value) - 5);
    ctx.shadowBlur = 0;

    // time labels
    ctx.fillStyle = 'rgba(160,210,233,0.4)';
    ctx.font = '9px "Courier New", monospace';
    ctx.shadowBlur = 0;
    ctx.textAlign = 'left';
    ctx.fillText(formatTime(data[0].time), PAD.left, H - PAD.bottom + 12);
    ctx.textAlign = 'right';
    ctx.fillText(formatTime(data[data.length - 1].time), W - PAD.right, H - PAD.bottom + 12);
  }
}

// ──────────────────────────────────────────────────────
// THINGSPEAK FETCH
// ──────────────────────────────────────────────────────

async function fetchHistory() {
  if (!isConfigured()) return;
  try {
    const url = `https://api.thingspeak.com/channels/${THINGSPEAK.CHANNEL_ID}/feeds.json?api_key=${THINGSPEAK.API_KEY}&results=${HISTORY_POINTS}`;
    const res = await fetch(url);
    if (!res.ok) return;
    const data = await res.json();
    const feeds = data.feeds || [];

    feeds.forEach(f => {
      const fDist = `field${THINGSPEAK.FIELD_DISTANCE}`;
      const fBat  = `field${THINGSPEAK.FIELD_BATTERY}`;
      if (f[fDist] !== null && !isNaN(parseFloat(f[fDist]))) {
        state.distances.push({ value: parseFloat(f[fDist]), time: f.created_at });
      }
      if (f[fBat] !== null && !isNaN(parseFloat(f[fBat]))) {
        state.batteries.push({ value: parseFloat(f[fBat]), time: f.created_at });
      }
    });

    // update stats from history
    if (state.distances.length) {
      const vals = state.distances.map(d => d.value);
      el.statMin.textContent   = Math.min(...vals).toFixed(1);
      el.statMax.textContent   = Math.max(...vals).toFixed(1);
      el.statAvg.textContent   = (vals.reduce((a,b)=>a+b,0)/vals.length).toFixed(1);
      el.statCount.textContent = vals.length;
    }
    if (state.batteries.length) {
      const last = state.batteries[state.batteries.length - 1];
      updateBattery(last.value, last.time);
    }

    drawDistanceGraph();
    drawBatteryGraph();
  } catch(e) {
    console.warn('History fetch failed:', e);
  }
}

async function fetchLatest() {
  if (!isConfigured()) {
    setStatus(false, 'Not configured');
    el.configBanner.style.display = 'flex';
    loadDemoData();
    return;
  }
  el.configBanner.style.display = 'none';
  setStatus(false, 'Fetching…');
  try {
    const url = `https://api.thingspeak.com/channels/${THINGSPEAK.CHANNEL_ID}/feeds/last.json?api_key=${THINGSPEAK.API_KEY}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();

    const fDist = `field${THINGSPEAK.FIELD_DISTANCE}`;
    const fLed  = `field${THINGSPEAK.FIELD_LED}`;
    const fBat  = `field${THINGSPEAK.FIELD_BATTERY}`;
    const fCam  = `field${THINGSPEAK.FIELD_CAM_STATUS}`;

    // Parse dynamic stream URL from ThingSpeak status field
    // Pi sends e.g. "Stream:http://192.168.1.x:8080/?action=stream"
    // or "LED:00ff00|Stream:http://192.168.1.x:8080/?action=stream"
    if (data.status && data.status.includes('Stream:')) {
      const streamPart = data.status.split('|').find(p => p.startsWith('Stream:'));
      if (streamPart) state.dynamicStreamUrl = streamPart.slice('Stream:'.length).trim();
    }

    const isNew = data.created_at !== state.lastFeedTimestamp;

    if (isNew) {
      // Fresh data point — update history and graphs
      state.lastFeedTimestamp = data.created_at;
      updateDistance(data[fDist], data.created_at);
      updateBattery(data[fBat], data.created_at);
    }

    // LED and camera always reflect the latest known state
    updateLED(data[fLed]);
    updateCamera(data[fCam] !== undefined ? Number(data[fCam]) : null, data.created_at);

    setStatus(true, isNew ? 'Live' : 'No new data');
  } catch(err) {
    console.error('ThingSpeak fetch failed:', err);
    setStatus(false, 'Error');
  }
}

// ── Demo data (no ThingSpeak configured) ─────────────
const DEMO_SESSION_START = Date.now() - HISTORY_POINTS * REFRESH_INTERVAL_MS;

function loadDemoData() {
  // pre-fill history with simulated readings
  if (state.distances.length === 0) {
    let dist = 55, bat = 78;
    for (let i = 0; i < HISTORY_POINTS; i++) {
      const t = new Date(DEMO_SESSION_START + i * REFRESH_INTERVAL_MS).toISOString();
      dist = clamp(dist + (Math.random() - 0.48) * 12, 5, 98);
      bat  = clamp(bat  - Math.random() * 0.6, 8, 100);
      state.distances.push({ value: parseFloat(dist.toFixed(1)), time: t });
      state.batteries.push({ value: parseFloat(bat.toFixed(1)),  time: t });
    }
  }

  // latest reading
  const last = state.distances[state.distances.length - 1];
  updateDistance(last.value, last.time);

  const demoColors = ['green','cyan','purple','blue'];
  updateLED(demoColors[Math.floor(Math.random() * demoColors.length)]);
  el.ledRaw.textContent += ' (demo)';

  const lastBat = state.batteries[state.batteries.length - 1];
  updateBattery(lastBat.value, lastBat.time);

  updateCamera(0, null);

  // update stat counts
  const vals = state.distances.map(d => d.value);
  el.statMin.textContent   = Math.min(...vals).toFixed(1);
  el.statMax.textContent   = Math.max(...vals).toFixed(1);
  el.statAvg.textContent   = (vals.reduce((a,b)=>a+b,0)/vals.length).toFixed(1);
  el.statCount.textContent = vals.length;

  drawDistanceGraph();
  drawBatteryGraph();
}

// ── Footer clock ──────────────────────────────────────
function updateClock() {
  el.footerTime.textContent = new Date().toLocaleString();
}

// ── Redraw graphs on resize ───────────────────────────
let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { drawDistanceGraph(); drawBatteryGraph(); }, 120);
});

// ── Init ──────────────────────────────────────────────
(async function init() {
  buildPalette();
  el.statInterval.textContent = (REFRESH_INTERVAL_MS / 1000).toFixed(0);
  updateClock();
  setInterval(updateClock, 1000);

  if (isConfigured()) {
    await fetchHistory();
  }

  await fetchLatest();
  setInterval(fetchLatest, REFRESH_INTERVAL_MS);
})();
