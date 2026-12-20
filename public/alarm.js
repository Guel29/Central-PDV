'use strict';
const $ = (id) => document.getElementById(id);

const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
const isStandalone =
  window.matchMedia('(display-mode: standalone)').matches ||
  window.navigator.standalone === true;

const ARMED_KEY = 'smartpdv_alarm_armed';
let stationName = isStandalone ? 'Celular App' : 'Celular Alarme';
let socket = null;
let pdvs = [];
let audio = null;
let alarmArmed = localStorage.getItem(ARMED_KEY) !== '0';
let alarmTimer = null;
let heartbeatTimer = null;
let reconnectTimer = null;
let wakeLock = null;
let lastPending = false;
let knownPending = new Set();
let deferredInstallPrompt = null;
let swRegistration = null;
let pushSubscribed = false;

// --- Lock-screen HTML5 Media Session WAV Audio Engine ---
const alarmPlayer = $('alarm-player');
let mediaUnlocked = false;
let playerMode = 'stopped'; // 'stopped' | 'keepalive' | 'siren'

function encodePcm16Wav(samples, sampleRate) {
  const numSamples = samples.length;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);
  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 2, true);
  for (let i = 0; i < numSamples; i++) {
    view.setInt16(44 + i * 2, samples[i], true);
  }
  return URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
}

function createSilentKeepaliveWavUrl() {
  const sampleRate = 8000;
  const samples = new Int16Array(sampleRate); // 1 second
  // 1 LSB (-90 dB): completely inaudible to human ears, keeps OS audio session active with screen off
  for (let i = 0; i < samples.length; i++) {
    samples[i] = i % 2 === 0 ? 1 : -1;
  }
  return encodePcm16Wav(samples, sampleRate);
}

function createUrgencySirenWavUrl() {
  const sampleRate = 22050;
  const stepSeconds = 0.16;
  const steps = 12; // 1.92 seconds looping urgent siren
  const totalSamples = Math.floor(sampleRate * stepSeconds * steps);
  const samples = new Int16Array(totalSamples);
  let phase = 0;

  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    const stepIdx = Math.floor(t / stepSeconds);
    const localT = t - stepIdx * stepSeconds;
    const progress = localT / stepSeconds;
    const isPause = stepIdx === 6 || stepIdx === 11;
    if (isPause) {
      samples[i] = 0;
      continue;
    }
    const isHigh = stepIdx % 2 === 1;
    const freq = isHigh ? 1640 - 180 * progress : 960 + 260 * progress;
    phase += (2 * Math.PI * freq) / sampleRate;
    // Rich urgent sawtooth-like wave (fundamental + 2nd & 3rd harmonics)
    const raw =
      0.65 * Math.sin(phase) +
      0.24 * Math.sin(2 * phase) +
      0.11 * Math.sin(3 * phase);
    const env = Math.min(1, localT * 80) * Math.max(0, 1 - Math.max(0, (progress - 0.85) / 0.15));
    samples[i] = Math.max(-32767, Math.min(32767, Math.round(raw * env * 29000)));
  }
  return encodePcm16Wav(samples, sampleRate);
}

const silentWavUrl = createSilentKeepaliveWavUrl();
const sirenWavUrl = createUrgencySirenWavUrl();

function updateMediaSessionMetadata(ringing, pendingLabel) {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: ringing
        ? `🚨 URGÊNCIA: ${pendingLabel || 'Caixa chamando!'}`
        : 'Smart PDV Alarme · Monitorando',
      artist: ringing ? 'Atenda no computador agora' : 'Conectado (toca mesmo com tela fechada)',
      album: 'SmartCentral',
      artwork: [
        { src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png' },
        { src: '/pwa-512x512.png', sizes: '512x512', type: 'image/png' },
      ],
    });
    navigator.mediaSession.playbackState = alarmArmed ? 'playing' : 'none';
  } catch {
    // Ignore unsupported MediaSession implementations
  }
}

if ('mediaSession' in navigator) {
  try {
    navigator.mediaSession.setActionHandler('play', async () => {
      alarmArmed = true;
      localStorage.setItem(ARMED_KEY, '1');
      await unlockAllAudio();
      send({ type: 'alarm_status', alarmActive: true });
      render();
    });
    navigator.mediaSession.setActionHandler('pause', () => {
      // Keep alarm armed unless user pauses from inside the app; only silence if no PDV pending
      const hasPending = pdvs.some((p) => p.online && p.pending);
      if (hasPending) {
        syncMediaAlarm(true);
      }
    });
  } catch {
    // Ignore unsupported MediaSession action handlers
  }
}

function isAudioReady() {
  return mediaUnlocked || Boolean(audio && audio.state === 'running');
}

async function syncMediaAlarm(ringing, pendingLabel = '') {
  if (!alarmPlayer) return;
  if (!alarmArmed) {
    if (playerMode !== 'stopped') {
      alarmPlayer.pause();
      playerMode = 'stopped';
    }
    updateMediaSessionMetadata(false);
    return;
  }

  const desiredMode = ringing ? 'siren' : 'keepalive';
  const desiredSrc = ringing ? sirenWavUrl : silentWavUrl;
  updateMediaSessionMetadata(ringing, pendingLabel);

  if (playerMode !== desiredMode || alarmPlayer.paused) {
    try {
      if (alarmPlayer.src !== desiredSrc) {
        alarmPlayer.src = desiredSrc;
        alarmPlayer.load();
      }
      alarmPlayer.loop = true;
      alarmPlayer.muted = false;
      alarmPlayer.volume = 1.0;
      await alarmPlayer.play();
      mediaUnlocked = true;
      playerMode = desiredMode;
    } catch {
      // Autoplay blocked until first screen touch
    }
  }
}

async function unlockAllAudio() {
  try {
    audio ||= new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state !== 'running') {
      await audio.resume();
    }
  } catch {
    // WebAudio waits for gesture
  }
  const pendingPdvs = pdvs.filter((p) => p.online && p.pending);
  const label = pendingPdvs.map((p) => `PDV ${String(p.number).padStart(2, '0')}`).join(', ');
  await syncMediaAlarm(pendingPdvs.length > 0, label);
  return isAudioReady();
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function registerServiceWorkerAndPush(requestPerm = false) {
  if (!('serviceWorker' in navigator)) return false;
  try {
    swRegistration ||= await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
  } catch {
    return false;
  }

  if (!('Notification' in window)) return false;
  if (requestPerm && Notification.permission === 'default') {
    try {
      await Notification.requestPermission();
    } catch {
      // Ignore denied permission
    }
  }
  if (Notification.permission !== 'granted') return false;

  if (!('PushManager' in window) || !swRegistration?.pushManager) return false;
  try {
    const keyRes = await fetch('/api/push/vapid-public-key');
    if (!keyRes.ok) return false;
    const { publicKey } = await keyRes.json();
    if (!publicKey) return false;

    let sub = await swRegistration.pushManager.getSubscription();
    if (!sub) {
      sub = await swRegistration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
    }
    const saveRes = await fetch('/api/push/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: sub.toJSON(), stationName }),
    });
    pushSubscribed = saveRes.ok;
    updateStatusLabels();
    return pushSubscribed;
  } catch {
    return false;
  }
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (event) => {
    if (event.data?.type === 'push_urgency') {
      ensureConnected();
      if (alarmArmed) {
        void syncMediaAlarm(true);
        playUrgencyAlarm(true);
      }
    }
  });
}

function updateInstallButton() {
  const btn = $('pwa-install-btn');
  if (isStandalone) {
    btn.hidden = true;
    return;
  }
  btn.textContent = isIOS ? 'Instalar no iPhone' : 'Instalar no Celular';
  btn.hidden = false;
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  updateInstallButton();
});
window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  $('pwa-install-btn').hidden = true;
});

$('pwa-install-btn').onclick = async () => {
  if (deferredInstallPrompt) {
    await deferredInstallPrompt.prompt();
    const choice = await deferredInstallPrompt.userChoice;
    if (choice.outcome === 'accepted') {
      deferredInstallPrompt = null;
      $('pwa-install-btn').hidden = true;
    }
    return;
  }
  const title = $('install-guide-title');
  const body = $('install-guide-body');
  body.replaceChildren();
  const steps = isIOS
    ? [
        ['1. Toque no botão ', 'Compartilhar', ' na barra do Safari.'],
        ['2. Toque em ', 'Adicionar à Tela de Início', '.'],
        ['3. Abra o ícone ', 'PDV Alarme', ' na tela inicial — ele já abre conectado.'],
      ]
    : [
        ['1. Toque no menu do navegador (', '⋮', ' no canto superior).'],
        ['2. Toque em ', 'Instalar aplicativo', ' ou Adicionar à tela inicial.'],
        ['3. Abra o ícone ', 'PDV Alarme', ' — ele já entra conectado para tocar mesmo com a tela fechada.'],
      ];
  title.textContent = isIOS ? 'Instalar no iPhone / iPad' : 'Instalar no Celular';
  steps.forEach(([before, bold, after], idx) => {
    body.append(document.createTextNode(before));
    const strong = document.createElement('strong');
    strong.textContent = bold;
    body.append(strong, document.createTextNode(after));
    if (idx < steps.length - 1) body.append(document.createElement('br'));
  });
  $('install-guide-dialog').showModal();
};
$('install-guide-close').onclick = () => $('install-guide-dialog').close();
updateInstallButton();

function syncOnlineBanner() {
  $('offline-banner').hidden = navigator.onLine;
  if (navigator.onLine) {
    ensureConnected();
  }
}
window.addEventListener('online', syncOnlineBanner);
window.addEventListener('offline', syncOnlineBanner);
syncOnlineBanner();

async function requestWakeLock() {
  if (!('wakeLock' in navigator) || !alarmArmed) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => {
      wakeLock = null;
    });
  } catch {
    // Ignore when unsupported or screen is locked
  }
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    ensureConnected();
    if (alarmArmed) {
      requestWakeLock();
      unlockAllAudio().then(() => updateStatusLabels());
    }
  } else if (alarmArmed) {
    // Keep Media Session alive when locking screen
    const pendingPdvs = pdvs.filter((p) => p.online && p.pending);
    void syncMediaAlarm(pendingPdvs.length > 0);
  }
});
window.addEventListener('pageshow', () => {
  ensureConnected();
  if (alarmArmed) requestWakeLock();
});
window.addEventListener('focus', () => {
  ensureConnected();
});

// Unlock audio, lock-screen Media Session, Wake Lock & Push on the very first touch anywhere
async function handleFirstGestureUnlock() {
  if (!alarmArmed) return;
  const unlocked = await unlockAllAudio();
  await requestWakeLock();
  await registerServiceWorkerAndPush(true);
  updateStatusLabels();
  if (unlocked) {
    document.removeEventListener('pointerdown', handleFirstGestureUnlock, true);
    document.removeEventListener('touchstart', handleFirstGestureUnlock, true);
  }
}
document.addEventListener('pointerdown', handleFirstGestureUnlock, true);
document.addEventListener('touchstart', handleFirstGestureUnlock, true);

function send(data) {
  if (socket?.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(data));
  return true;
}

function playUrgencyAlarm(force = false) {
  if (!alarmArmed && !force) return;

  if (typeof navigator.vibrate === 'function') {
    navigator.vibrate([450, 120, 450, 120, 750]);
  }
  if (!audio || audio.state !== 'running') return;

  const now = audio.currentTime;
  for (let i = 0; i < 6; i++) {
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    const t = now + i * 0.16;
    const isHigh = i % 2 === 1;
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(isHigh ? 1620 : 980, t);
    osc.frequency.linearRampToValueAtTime(isHigh ? 1420 : 1220, t + 0.14);
    gain.gain.setValueAtTime(0.35, t);
    gain.gain.exponentialRampToValueAtTime(0.002, t + 0.15);
    osc.connect(gain);
    gain.connect(audio.destination);
    osc.start(t);
    osc.stop(t + 0.155);
  }
}

async function showSystemNotification(title, body) {
  if (!alarmArmed || !('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    const reg = swRegistration || (await navigator.serviceWorker?.getRegistration());
    if (reg && typeof reg.showNotification === 'function') {
      await reg.showNotification(title, {
        body,
        icon: '/pwa-192x192.png',
        badge: '/pwa-192x192.png',
        silent: false,
        vibrate: [500, 120, 500, 120, 800],
        tag: 'smartpdv-mobile-urgency',
        renotify: true,
        requireInteraction: true,
        data: { url: '/alarm' },
      });
      return;
    }
    new Notification(title, { body, icon: '/pwa-192x192.png' });
  } catch {
    // Ignore blocked notifications
  }
}

function updateStatusLabels() {
  const btn = $('arm-alarm-btn');
  const bgStatus = $('background-status');
  const notifBlocked = 'Notification' in window && Notification.permission === 'denied';

  if (!alarmArmed) {
    btn.textContent = 'ATIVAR ALARME DE URGÊNCIA';
    btn.className = 'primary big-btn';
    bgStatus.textContent = 'Alarme silenciado neste celular.';
    bgStatus.style.color = '#8ea9c4';
    return;
  }

  if (!isAudioReady()) {
    btn.textContent = '🔔 TOQUE AQUI PARA ATIVAR (TELA DESLIGADA / APP FECHADO)';
    btn.className = 'primary big-btn';
  } else {
    btn.textContent = '🔊 ALARME ATIVO (TOCA COM TELA DESLIGADA E APP FECHADO)';
    btn.className = 'accent big-btn';
  }

  if (pushSubscribed) {
    bgStatus.textContent =
      '● Alerta em segundo plano ATIVO: toca e vibra a cada 8s mesmo com a tela desligada e o app fechado.';
    bgStatus.style.color = '#72ff96';
  } else if (notifBlocked) {
    bgStatus.textContent =
      '⚠ Notificações bloqueadas neste celular: libere nas configurações do navegador para tocar com o app fechado.';
    bgStatus.style.color = '#ffd479';
  } else if (isIOS && !isStandalone) {
    bgStatus.textContent =
      'No iPhone, toque em "Instalar no iPhone" acima e abra pela Tela de Início para tocar com o app fechado.';
    bgStatus.style.color = '#ffd479';
  } else {
    bgStatus.textContent =
      'Toque no botão acima e permita Notificações para receber o alerta mesmo com o app fechado e tela desligada.';
    bgStatus.style.color = '#9ec5e6';
  }
}

function render() {
  const pendingPdvs = pdvs.filter((p) => p.online && p.pending);
  const hero = $('alarm-hero');
  const pendingList = $('pending-list');
  pendingList.replaceChildren();
  updateStatusLabels();

  const pendingNums = pendingPdvs.map((p) => `PDV ${String(p.number).padStart(2, '0')}`).join(', ');

  if (pendingPdvs.length > 0) {
    hero.classList.add('ringing');
    $('hero-title').textContent = `🚨 URGÊNCIA: ${pendingPdvs.length} CAIXA(S) PRECISAM DE LIBERAÇÃO!`;
    $('hero-subtitle').textContent =
      'Atenda em um computador conectado. O alarme para automaticamente quando o caixa for atendido.';
    for (const p of pendingPdvs) {
      const item = document.createElement('div');
      item.className = 'alarm-pending-item';
      const label = document.createElement('strong');
      label.textContent = `🚨 PDV ${String(p.number).padStart(2, '0')} PRECISA DE LIBERAÇÃO`;
      const note = document.createElement('span');
      note.textContent = 'Aguardando computador';
      item.append(label, note);
      pendingList.append(item);
    }
  } else {
    hero.classList.remove('ringing');
    $('hero-title').textContent = alarmArmed
      ? 'Conectado · Aguardando chamados dos caixas'
      : 'Alarme silenciado';
    $('hero-subtitle').textContent = alarmArmed
      ? 'Pode bloquear a tela: quando um caixa acionar F11, a sirene de urgência vai tocar neste celular.'
      : 'Toque no botão abaixo para reativar o alarme de urgência.';
  }

  const summaryEl = $('pdv-summary-list');
  summaryEl.replaceChildren();
  for (const p of pdvs) {
    const card = document.createElement('div');
    card.className =
      'card' + (!p.online ? ' offline' : p.pending ? ' pending' : p.active ? ' active' : '');
    const h2 = document.createElement('h2');
    h2.textContent = `PDV ${String(p.number).padStart(2, '0')}`;
    const status = document.createElement('p');
    status.textContent = !p.online
      ? 'Offline'
      : p.pending
        ? '🚨 PRECISANDO DE LIBERAÇÃO (F11)'
        : p.active
          ? `Em atendimento: ${p.supervisor}`
          : 'Online · Disponível';
    card.append(h2, status);
    summaryEl.append(card);
  }

  const current = new Set(pendingPdvs.map((p) => `${p.number}:${p.requested_at}`));
  const pending = current.size > 0;
  const hasNew = [...current].some((id) => !knownPending.has(id));
  knownPending = current;

  // Keep lock-screen Media Session synchronized (loud siren while pending, silent keepalive when idle)
  void syncMediaAlarm(pending, pendingNums);

  if (hasNew && pending) {
    playUrgencyAlarm();
    showSystemNotification('🚨 URGÊNCIA: Liberação de caixa!', `${pendingNums} precisa de liberação agora.`);
  }
  if (pending && !lastPending) {
    if (!hasNew) playUrgencyAlarm();
    clearInterval(alarmTimer);
    alarmTimer = setInterval(() => {
      if (typeof navigator.vibrate === 'function') {
        navigator.vibrate([450, 120, 450, 120, 750]);
      }
      if (alarmPlayer.paused) {
        playUrgencyAlarm();
      }
    }, 3500);
  }
  if (!pending) {
    clearInterval(alarmTimer);
    alarmTimer = null;
  }
  lastPending = pending;
}

$('arm-alarm-btn').onclick = async () => {
  if (alarmArmed && !isAudioReady()) {
    await unlockAllAudio();
    await requestWakeLock();
    await registerServiceWorkerAndPush(true);
    send({ type: 'alarm_status', alarmActive: true });
    playUrgencyAlarm(true);
    render();
    return;
  }

  if (!alarmArmed) {
    alarmArmed = true;
    localStorage.setItem(ARMED_KEY, '1');
    await unlockAllAudio();
    await requestWakeLock();
    await registerServiceWorkerAndPush(true);
    send({ type: 'alarm_status', alarmActive: true });
    playUrgencyAlarm(true);
    render();
  } else {
    alarmArmed = false;
    localStorage.setItem(ARMED_KEY, '0');
    await syncMediaAlarm(false);
    if (wakeLock) {
      await wakeLock.release().catch(() => {});
      wakeLock = null;
    }
    send({ type: 'alarm_status', alarmActive: false });
    render();
  }
};

function ensureConnected() {
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    return;
  }
  connectWs();
}

function connectWs() {
  clearTimeout(reconnectTimer);
  clearInterval(heartbeatTimer);
  const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  socket = new WebSocket(`${wsProto}//${location.host}/dashboard`);

  socket.onopen = () => {
    $('connection').textContent = '● Conectado à Central';
    socket.send(
      JSON.stringify({
        type: 'hello',
        name: stationName,
        deviceType: 'mobile',
        control: false,
        alarmActive: alarmArmed,
      }),
    );
    heartbeatTimer = setInterval(() => {
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'ping' }));
      }
    }, 15000);
  };

  socket.onmessage = (e) => {
    const data = JSON.parse(e.data);
    if (data.type === 'pong') return;
    if (data.type === 'state') {
      pdvs = data.pdvs;
      render();
    } else if (data.type === 'alarm_test') {
      playUrgencyAlarm(true);
    }
  };

  socket.onclose = () => {
    clearInterval(alarmTimer);
    clearInterval(heartbeatTimer);
    $('connection').textContent = 'Reconectando...';
    reconnectTimer = setTimeout(connectWs, 2000);
  };

  socket.onerror = () => {
    try {
      socket.close();
    } catch {
      // Ignore close error
    }
  };
}

registerServiceWorkerAndPush(false);
if (alarmArmed) {
  unlockAllAudio().then(() => updateStatusLabels());
  requestWakeLock();
}
connectWs();
render();
