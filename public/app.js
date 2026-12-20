'use strict';
const $ = (id) => document.getElementById(id);

const isMobileDevice = /android|iphone|ipad|mobile/i.test(navigator.userAgent);
const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
const isStandalone =
  window.matchMedia('(display-mode: standalone)').matches ||
  window.navigator.standalone === true;

const savedName = (() => {
  try {
    return localStorage.getItem('smartpdv_station_name') || '';
  } catch {
    return '';
  }
})();

let stationName = savedName || (isMobileDevice ? 'Celular Alarme' : 'Computador');
let myStation = {
  name: stationName,
  deviceType: isMobileDevice ? 'mobile' : 'desktop',
  control: !isMobileDevice,
};
let socket = null;
let pdvs = [];
let stations = [];
let selected = null;
let opening = null;
let audio = null;
let alarmTimer = null;
let reconnectTimer = null;
let alarmArmed = false;
let alarmConfig = { enabled: true, repeat_seconds: 10 };
let lastPending = false;
let lastMove = 0;
let peripherals = { keyboard: true, mouse: true };
let knownPending = new Set();
let deferredInstallPrompt = null;

const cards = new Map();

$('station-name-input').value = stationName;

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

function updateInstallButton() {
  const btn = $('pwa-install-btn');
  if (!btn) return;
  if (isStandalone) {
    btn.hidden = true;
    return;
  }
  if (deferredInstallPrompt) {
    btn.textContent = 'Instalar App';
    btn.hidden = false;
  } else if (isIOS) {
    btn.textContent = 'Instalar no iPhone';
    btn.hidden = false;
  } else {
    btn.hidden = true;
  }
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
  } else if (isIOS) {
    $('ios-install-dialog').showModal();
  }
};
$('ios-install-close').onclick = () => $('ios-install-dialog').close();
updateInstallButton();

function syncOnlineBanner() {
  $('offline-banner').hidden = navigator.onLine;
}
window.addEventListener('online', syncOnlineBanner);
window.addEventListener('offline', syncOnlineBanner);
syncOnlineBanner();

function showToast(text) {
  const toast = $('status-toast');
  toast.textContent = text;
  toast.hidden = false;
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => {
    toast.hidden = true;
  }, 5000);
}

function send(data) {
  if (socket?.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(data));
  return true;
}

$('station-name-input').addEventListener('change', () => {
  const next = $('station-name-input').value.trim().slice(0, 32) || (isMobileDevice ? 'Celular Alarme' : 'Computador');
  stationName = next;
  $('station-name-input').value = next;
  try {
    localStorage.setItem('smartpdv_station_name', next);
  } catch {
    // Ignore storage restriction.
  }
  send({ type: 'station_update', name: stationName });
});

function input(event) {
  if (event.kind === 'release') keyboard.cancel();
  else if (!['key', 'key_sequence'].includes(event.kind)) keyboard.flush();
  if (selected === null || !myStation.control) return;
  if (['key', 'key_sequence'].includes(event.kind) && !peripherals.keyboard) return;
  if (['mouse', 'wheel'].includes(event.kind) && !peripherals.mouse) return;
  send({ type: 'input', number: selected, event });
}

const keyboard = new TimedNumericKeys(
  input,
  () =>
    myStation.control &&
    peripherals.keyboard &&
    selected !== null &&
    pdvs.some((p) => p.number === selected && p.online && p.active && p.timed_keys),
);

function updateControls() {
  const canControl = myStation.control && selected !== null;
  $('windows-key').disabled = !peripherals.keyboard || !canControl;
  const disabled = [
    !myStation.control && 'No celular apenas o alarme fica ativo',
    !peripherals.keyboard && 'Teclado desativado na configuração da Central',
    !peripherals.mouse && 'Mouse desativado na configuração da Central',
  ].filter(Boolean);
  $('control-help').textContent = [
    ...disabled,
    'Clique na imagem para enviar teclado e mouse · Esc no PDV; na tela cheia, o navegador pode sair',
  ].join(' · ');
}

function playBellStrike(ctx, startTime, baseFreq, volume) {
  const partials = [
    { mult: 1.0, amp: 1.0, decay: 0.72 },
    { mult: 2.02, amp: 0.42, decay: 0.45 },
    { mult: 3.01, amp: 0.18, decay: 0.25 },
  ];
  for (const p of partials) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(baseFreq * p.mult, startTime);
    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(volume * p.amp, startTime + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + p.decay);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(startTime);
    osc.stop(startTime + p.decay + 0.02);
  }
}

function playAlarmTone(force = false) {
  if (!alarmArmed && !force) return;
  if (!alarmConfig.enabled && !force) return;

  if (isMobileDevice && typeof navigator.vibrate === 'function') {
    navigator.vibrate([450, 120, 450, 120, 650]);
  }

  if (!audio || audio.state !== 'running') return;
  const now = audio.currentTime;

  if (isMobileDevice) {
    [980, 1580, 980, 1580, 980, 1580].forEach((f, i) => {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      const t = now + i * 0.14;
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(f, t);
      gain.gain.setValueAtTime(0.3, t);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.13);
      osc.connect(gain);
      gain.connect(audio.destination);
      osc.start(t);
      osc.stop(t + 0.135);
    });
  } else {
    // Campainha fina dupla no computador
    playBellStrike(audio, now, 2093, 0.22);
    playBellStrike(audio, now + 0.28, 2637, 0.24);
  }
}

async function notifySystem(title, body) {
  if (!alarmArmed || !('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    if ('serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg && typeof reg.showNotification === 'function') {
        await reg.showNotification(title, {
          body,
          icon: '/pwa-192x192.png',
          badge: '/pwa-192x192.png',
          tag: 'smartpdv-alert',
          renotify: true,
        });
        return;
      }
    }
    new Notification(title, { body, icon: '/pwa-192x192.png' });
  } catch {
    // Ignore blocked notifications.
  }
}

function updateAlarm() {
  const pendingPdvs = pdvs.filter((p) => p.online && p.pending);
  const current = new Set(pendingPdvs.map((p) => `${p.number}:${p.requested_at}`));
  const pending = current.size > 0;
  const hasNewCall = [...current].some((id) => !knownPending.has(id));
  knownPending = current;

  if (hasNewCall && pending) {
    playAlarmTone();
    const nums = pendingPdvs.map((p) => `PDV ${String(p.number).padStart(2, '0')}`).join(', ');
    notifySystem('Liberação solicitada!', `${nums} acionou F11 no caixa.`);
  }

  if (pending && !lastPending) {
    if (!hasNewCall) playAlarmTone();
    clearInterval(alarmTimer);
    alarmTimer = setInterval(
      () => playAlarmTone(),
      Math.max(5, alarmConfig.repeat_seconds) * 1000,
    );
  }
  if (!pending) {
    clearInterval(alarmTimer);
    alarmTimer = null;
  }
  lastPending = pending;
}

function agentVersion(p) {
  return p?.agent_version
    ? `Agent conectado: ${p.agent_version}`
    : 'Agent sem versão informada';
}

function renderStations() {
  const container = $('stations-list');
  container.replaceChildren();
  if (!stations.length) {
    container.textContent = 'Nenhum aparelho conectado';
    return;
  }
  for (const st of stations) {
    const chip = document.createElement('span');
    chip.className = 'station-chip' + (st.alarmActive ? ' armed' : '');
    const icon = st.deviceType === 'mobile' ? '📱' : '🖥️';
    const role = st.control ? 'Liberação' : 'Só alarme';
    const sound = st.alarmActive ? '🔊' : '🔇';
    chip.textContent = `${icon} ${st.name} (${role}) ${sound}`;
    container.append(chip);
  }
}

function render() {
  const onlineCount = pdvs.filter((p) => p.online).length;
  const pendingCount = pdvs.filter((p) => p.pending && p.online).length;
  $('summary').textContent = `${onlineCount}/${pdvs.length} PDVs online · ${pendingCount} solicitações`;

  for (const p of pdvs) {
    if (!cards.has(p.number)) {
      const card = document.createElement('button');
      card.type = 'button';
      const title = document.createElement('h2');
      const img = document.createElement('img');
      const info = document.createElement('p');
      img.alt = `Miniatura do PDV ${p.number}`;
      card.append(title, img, info);
      card.onclick = () => {
        if (p.online && myStation.control) openRemote(p.number);
      };
      $('cards').append(card);
      cards.set(p.number, { card, title, img, info });
    }

    const { card, title, img, info } = cards.get(p.number);
    card.className =
      'card' + (!p.online ? ' offline' : p.pending ? ' pending' : p.active ? ' active' : '');
    title.textContent = `PDV ${String(p.number).padStart(2, '0')}`;
    info.textContent =
      (!p.online
        ? 'Desconectado'
        : p.pending
          ? 'LIBERAÇÃO SOLICITADA (F11)'
          : p.active
            ? `Atendimento · ${p.supervisor}`
            : 'Online · Disponível') +
      ' · ' +
      agentVersion(p);

    if (p.thumbnail) img.src = 'data:image/jpeg;base64,' + p.thumbnail;
    else img.removeAttribute('src');

    card.disabled = !p.online || !myStation.control;
  }

  if (selected !== null) {
    const p = pdvs.find((x) => x.number === selected);
    $('agent-version').textContent = agentVersion(p);
    if (!p?.online || (!p.active && !p.pending)) {
      keyboard.cancel();
      selected = null;
      updateControls();
      if ($('remote').open) $('remote').close();
    } else if (p.thumbnail) {
      $('screen').src = 'data:image/jpeg;base64,' + p.thumbnail;
    }
  }

  renderStations();
  updateAlarm();
}

function openRemote(number) {
  input({ kind: 'release' });
  if (selected !== null && selected !== number) {
    send({ type: 'end', number: selected, result: 'Alternância de PDV' });
  }
  selected = null;
  updateControls();
  opening = number;
  send({ type: 'start', number });
}

function showRemote(number) {
  selected = number;
  $('remote-title').textContent = `PDV ${String(number).padStart(2, '0')} · Atendimento em ${myStation.name}`;
  $('input-status').textContent = 'Entrada remota: aguardando teclado';
  updateControls();
  $('switch').replaceChildren(
    ...pdvs
      .filter((p) => p.online)
      .map((p) => new Option(`PDV ${String(p.number).padStart(2, '0')}`, p.number, false, p.number === number)),
  );
  const p = pdvs.find((x) => x.number === number);
  $('agent-version').textContent = agentVersion(p);
  if (p?.thumbnail) $('screen').src = 'data:image/jpeg;base64,' + p.thumbnail;
  if (!$('remote').open) $('remote').showModal();
  $('screen').focus();
}

function endRemote() {
  input({ kind: 'release' });
  if (selected !== null) send({ type: 'end', number: selected, result: 'Concluído' });
  selected = null;
  updateControls();
  if ($('remote').open) $('remote').close();
  if (document.fullscreenElement) document.exitFullscreen();
}

function connectWebSocket() {
  clearTimeout(reconnectTimer);
  const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  socket = new WebSocket(`${wsProto}//${location.host}/dashboard`);

  socket.onopen = () => {
    $('connection').textContent = `● Conectado · ${wsProto === 'wss:' ? 'Seguro' : 'Rede local'}`;
    socket.send(
      JSON.stringify({
        type: 'hello',
        name: stationName,
        deviceType: isMobileDevice ? 'mobile' : 'desktop',
        control: !isMobileDevice,
        alarmActive: alarmArmed,
      }),
    );
  };

  socket.onmessage = (e) => {
    const data = JSON.parse(e.data);
    if (data.type === 'welcome') {
      myStation = data.station;
      updateControls();
    } else if (data.type === 'state') {
      pdvs = data.pdvs;
      stations = data.stations || [];
      alarmConfig = data.alarm;
      peripherals = data.peripherals || { keyboard: true, mouse: true };
      if (!peripherals.keyboard) keyboard.cancel();
      updateControls();
      $('cards').style.setProperty('--columns', Math.max(1, Math.min(8, data.dashboard.columns || 3)));
      render();
    } else if (data.type === 'opened') {
      showRemote(data.number);
      opening = null;
    } else if (data.type === 'alarm_test') {
      playAlarmTone(true);
    } else if (data.type === 'error') {
      opening = null;
      updateControls();
      if ($('remote').open) $('input-status').textContent = data.message;
      else showToast(data.message);
    } else if (data.type === 'input_status' && selected === data.number) {
      $('input-status').textContent = data.accepted
        ? 'Windows aceitou a entrada · confirme o resultado no aplicativo'
        : `Windows recusou a entrada remota (código ${data.error_code})`;
    } else if (data.type === 'frame') {
      const p = pdvs.find((x) => x.number === data.number);
      if (!p) return;
      p.thumbnail = data.jpeg;
      const src = 'data:image/jpeg;base64,' + data.jpeg;
      if (cards.has(p.number)) cards.get(p.number).img.src = src;
      if (selected === p.number) $('screen').src = src;
    }
  };

  socket.onclose = () => {
    clearInterval(alarmTimer);
    keyboard.cancel();
    lastPending = false;
    selected = null;
    updateControls();
    if ($('remote').open) $('remote').close();
    $('connection').textContent = 'Reconectando à Central...';
    for (const { card, info } of cards.values()) {
      card.className = 'card offline';
      card.disabled = true;
      info.textContent = 'Conexão com a Central perdida';
    }
    reconnectTimer = setTimeout(connectWebSocket, 2500);
  };
}

// Single toggle button for PC fine bell chime
$('audio').onclick = async () => {
  if (!alarmArmed) {
    audio ||= new (window.AudioContext || window.webkitAudioContext)();
    await audio.resume();
    alarmArmed = true;
    $('audio').textContent = '🔊 Campainha ativa (clique para silenciar)';
    if ('Notification' in window && Notification.permission === 'default') {
      await Notification.requestPermission().catch(() => {});
    }
    send({ type: 'alarm_status', alarmActive: true });
    playAlarmTone(true);
  } else {
    alarmArmed = false;
    $('audio').textContent = 'Ativar campainha';
    send({ type: 'alarm_status', alarmActive: false });
  }
};

// Direct QR Code modal
async function loadQr() {
  const mode = $('qr-mode').value;
  const isTray = mode === 'tray';
  $('tray-download-box').hidden = !isTray;
  $('qr-result').hidden = isTray;
  if (isTray) return;
  const r = await fetch(`/api/stations/qr?mode=${encodeURIComponent(mode)}`);
  if (!r.ok) return;
  const data = await r.json();
  $('qr-img').src = data.qrDataUrl;
  $('qr-url').value = data.connectUrl;
  const previewNote = $('qr-preview-note');
  if (data.isPreviewHost) {
    previewNote.textContent =
      'Este link é a prévia privada de testes (pede conta Google). Ao publicar o app ou rodar no computador da loja (Wi-Fi local), o celular entra direto sem e-mail e sem senha.';
    previewNote.hidden = false;
  } else {
    previewNote.hidden = true;
  }
  const lanContainer = $('qr-lan-list');
  lanContainer.replaceChildren();
  if (data.lanUrls?.length) {
    const label = document.createElement('div');
    label.textContent = 'Na rede Wi-Fi / LAN local:';
    lanContainer.append(label);
    for (const u of data.lanUrls) {
      const line = document.createElement('div');
      const codeEl = document.createElement('code');
      codeEl.textContent = u;
      line.append(codeEl);
      lanContainer.append(line);
    }
  }
}

$('connect-device').onclick = async () => {
  await loadQr();
  $('connect-dialog').showModal();
};
$('qr-mode').onchange = loadQr;
$('connect-close').onclick = () => $('connect-dialog').close();

$('copy-qr-url').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('qr-url').value);
    $('copy-qr-url').textContent = 'Copiado!';
    setTimeout(() => {
      $('copy-qr-url').textContent = 'Copiar link';
    }, 2000);
  } catch {
    $('qr-url').select();
  }
};

// Remote screen pointer/keyboard/wheel events
$('windows-key').onpointerdown = (e) => e.preventDefault();
$('windows-key').onclick = () => {
  input({ kind: 'release' });
  for (const action of ['down', 'up']) input({ kind: 'key', key: 'Meta', code: 'MetaLeft', action });
  $('screen').focus();
};
$('close').onclick = endRemote;
$('remote').addEventListener('cancel', (e) => {
  e.preventDefault();
  endRemote();
});
$('switch').onchange = (e) => openRemote(Number(e.target.value));
$('fullscreen').onclick = async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await $('remote-content').requestFullscreen();
  } catch {
    showToast('Tela cheia indisponível neste navegador');
  }
};
document.addEventListener('fullscreenchange', () => {
  $('fullscreen').textContent = document.fullscreenElement ? 'Sair da tela cheia' : 'Tela cheia';
});

const screen = $('screen');
function point(e, action) {
  const r = screen.getBoundingClientRect();
  const ratio = (screen.naturalWidth || 16) / (screen.naturalHeight || 9);
  let width = r.width;
  let height = width / ratio;
  if (height > r.height) {
    height = r.height;
    width = height * ratio;
  }
  const x = (e.clientX - r.left - (r.width - width) / 2) / width;
  const y = (e.clientY - r.top - (r.height - height) / 2) / height;
  if ((x < 0 || x > 1 || y < 0 || y > 1) && action !== 'up') return;
  input({
    kind: 'mouse',
    action,
    x: Math.max(0, Math.min(1, x)),
    y: Math.max(0, Math.min(1, y)),
    button: e.button === 2 ? 2 : 0,
  });
}
screen.onpointermove = (e) => {
  if (performance.now() - lastMove > 35) {
    point(e, 'move');
    lastMove = performance.now();
  }
};
screen.onpointerdown = (e) => {
  e.preventDefault();
  screen.focus();
  screen.setPointerCapture(e.pointerId);
  point(e, 'down');
};
screen.onpointerup = (e) => {
  e.preventDefault();
  point(e, 'up');
};
screen.oncontextmenu = (e) => e.preventDefault();
for (const action of ['down', 'up']) {
  screen.addEventListener('key' + action, (e) => {
    e.preventDefault();
    keyboard.key(e, action);
  });
}
screen.onblur = () => input({ kind: 'release' });
screen.onpointercancel = () => input({ kind: 'release' });
window.addEventListener('blur', () => input({ kind: 'release' }));
document.addEventListener('visibilitychange', () => {
  if (document.hidden) input({ kind: 'release' });
});
screen.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    input({ kind: 'wheel', delta: e.deltaY < 0 ? 120 : -120 });
  },
  { passive: false },
);

connectWebSocket();
