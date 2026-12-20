import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express, { type Request, type Response, type NextFunction } from 'express';
import QRCode from 'qrcode';
import * as webpush from 'web-push';
import type { PushSubscription } from 'web-push';
import { WebSocketServer, WebSocket } from 'ws';
import {
  APP_VERSION,
  SimulatedAgent,
  SimulatedDesktop,
  type InputEvent,
} from './simulatedDesktop.js';
import { validSequence } from './timedKeys.js';
import { buildWindowsTrayInstallerCmd } from './windowsTrayInstaller.js';

type DeviceType = 'desktop' | 'mobile';

interface PdvRegistration {
  number: number;
  computer_id: string;
  token_hash: string;
}

interface PdvState {
  number: number;
  online: boolean;
  pending: boolean;
  active: boolean;
  thumbnail: string | null;
  connected_at: string | null;
  requested_at: string | null;
  supervisor: string | null;
  attended_at: string | null;
  owner: number | null;
  agent_version: string | null;
  keyboard_protocol: string | null;
  timed_keys: boolean;
}

interface ConnectedStation {
  id: number;
  name: string;
  deviceType: DeviceType;
  control: boolean;
  alarmActive: boolean;
  connectedAt: string;
}

interface PeripheralsConfig {
  keyboard: boolean;
  mouse: boolean;
}

interface AttendanceLogEntry {
  pdv: number;
  requested_at: string;
  supervisor: string | null;
  attended_at: string | null;
  result: string;
}

const VALID_RESULTS = new Set([
  'Concluído',
  'Liberado',
  'Cancelado',
  'Alternância de PDV',
  'Supervisor desconectado',
  'PDV desconectado',
]);

function nowIso(): string {
  return new Date().toISOString();
}

function tokenHash(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf-8').digest('hex');
}

function sanitizeStationName(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 32);
  return cleaned || fallback;
}

function parseDeviceType(raw: unknown): DeviceType {
  return raw === 'mobile' ? 'mobile' : 'desktop';
}

function getLocalLanAddresses(port: number): string[] {
  const urls: string[] = [];
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal) {
        urls.push(`http://${entry.address}:${port}`);
      }
    }
  }
  return urls;
}

function validPeripherals(settings: unknown): PeripheralsConfig | null {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    return null;
  }
  const rec = settings as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (keys.length !== 2 || !('keyboard' in rec) || !('mouse' in rec)) {
    return null;
  }
  if (typeof rec.keyboard !== 'boolean' || typeof rec.mouse !== 'boolean') {
    return null;
  }
  return { keyboard: rec.keyboard, mouse: rec.mouse };
}

function validInput(event: unknown): event is InputEvent {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    return false;
  }
  const rec = event as Record<string, unknown>;
  if (rec.kind === 'key_sequence') {
    return validSequence(event);
  }
  if (rec.kind === 'release') {
    return true;
  }
  if (rec.kind === 'wheel') {
    return typeof rec.delta === 'number' && (rec.delta === -120 || rec.delta === 120);
  }
  if (rec.kind === 'mouse') {
    const button = rec.button === undefined ? 0 : rec.button;
    return (
      (rec.action === 'move' || rec.action === 'down' || rec.action === 'up') &&
      (button === 0 || button === 2) &&
      typeof rec.x === 'number' &&
      rec.x >= 0 &&
      rec.x <= 1 &&
      typeof rec.y === 'number' &&
      rec.y >= 0 &&
      rec.y <= 1
    );
  }
  const code = rec.code === undefined ? '' : rec.code;
  return (
    rec.kind === 'key' &&
    (rec.action === 'down' || rec.action === 'up') &&
    typeof rec.key === 'string' &&
    rec.key.length <= 24 &&
    typeof code === 'string' &&
    code.length <= 32 &&
    (!code || /^[A-Za-z0-9]+$/.test(code))
  );
}

export class DevelopmentCentral {
  readonly app = express();
  readonly server: http.Server;
  private readonly port: number;
  private readonly publicDir: string;
  private readonly dashboardWss = new WebSocketServer({ noServer: true, maxPayload: 8192 });
  private readonly agentWss = new WebSocketServer({ noServer: true, maxPayload: 1_500_000 });

  private readonly pdvs: PdvRegistration[] = [];
  private readonly state = new Map<number, PdvState>();
  private readonly agents = new Map<number, WebSocket>();
  private readonly viewers = new Map<WebSocket, ConnectedStation>();
  private readonly desktops = new Map<number, SimulatedDesktop>();
  private readonly simulatedAgents = new Map<number, SimulatedAgent>();
  private readonly attendanceLogs: AttendanceLogEntry[] = [];
  private readonly pushSubscriptions = new Map<string, PushSubscription>();
  private vapidPublicKey = '';
  private pushRepeatTimer: NodeJS.Timeout | null = null;

  private nextViewerId = 1;
  private readonly serverVersion = Date.now();
  private peripherals: PeripheralsConfig = { keyboard: true, mouse: true };
  private readonly alarm = { enabled: true, repeat_seconds: 10 };
  private readonly dashboardConfig = { columns: 3 };

  constructor(port: number, publicDir: string) {
    this.port = port;
    this.publicDir = publicDir;
    this.server = http.createServer(this.app);

    for (const num of [1, 2]) {
      const computerId = crypto.randomUUID();
      const token = crypto.randomBytes(32).toString('base64url');
      this.pdvs.push({
        number: num,
        computer_id: computerId,
        token_hash: tokenHash(token),
      });
      this.state.set(num, {
        number: num,
        online: false,
        pending: false,
        active: false,
        thumbnail: null,
        connected_at: null,
        requested_at: null,
        supervisor: null,
        attended_at: null,
        owner: null,
        agent_version: null,
        keyboard_protocol: null,
        timed_keys: false,
      });
      const desktop = new SimulatedDesktop(num);
      this.desktops.set(num, desktop);
      this.simulatedAgents.set(
        num,
        new SimulatedAgent({ number: num, computerId, token, port: this.port }, desktop),
      );
    }

    this.initWebPush();
    this.configureHttp();
    this.configureWebSockets();
  }

  private initWebPush(): void {
    const keyPath = path.join(os.tmpdir(), 'smartpdv-vapid.json');
    let keys: { publicKey: string; privateKey: string } | null = null;
    try {
      if (fs.existsSync(keyPath)) {
        const parsed = JSON.parse(fs.readFileSync(keyPath, 'utf-8')) as {
          publicKey?: string;
          privateKey?: string;
        };
        if (parsed.publicKey && parsed.privateKey) {
          keys = { publicKey: parsed.publicKey, privateKey: parsed.privateKey };
        }
      }
    } catch {
      keys = null;
    }
    if (!keys) {
      keys = webpush.generateVAPIDKeys();
      try {
        fs.writeFileSync(keyPath, JSON.stringify(keys), { mode: 0o600 });
      } catch {
        // Ignore if tmpdir is read-only; keep keys in memory
      }
    }
    this.vapidPublicKey = keys.publicKey;
    webpush.setVapidDetails('mailto:central@smartpdv.local', keys.publicKey, keys.privateKey);
    this.loadPushSubscriptions();
  }

  private getPushSubsPath(): string {
    return path.join(os.tmpdir(), 'smartpdv-push-subs.json');
  }

  private loadPushSubscriptions(): void {
    try {
      const p = this.getPushSubsPath();
      if (!fs.existsSync(p)) return;
      const list = JSON.parse(fs.readFileSync(p, 'utf-8')) as PushSubscription[];
      if (!Array.isArray(list)) return;
      for (const sub of list) {
        if (sub?.endpoint && sub?.keys?.p256dh && sub?.keys?.auth) {
          this.pushSubscriptions.set(sub.endpoint, sub);
        }
      }
    } catch {
      // Ignore corrupt cache file
    }
  }

  private savePushSubscriptions(): void {
    try {
      fs.writeFileSync(
        this.getPushSubsPath(),
        JSON.stringify(Array.from(this.pushSubscriptions.values())),
        { mode: 0o600 },
      );
    } catch {
      // Ignore if tmpdir is read-only
    }
  }

  private resolvePublicOrigin(req: Request): { baseOrigin: string; lanOrigins: string[]; isPreviewHost: boolean } {
    const proto = req.headers['x-forwarded-proto']
      ? String(req.headers['x-forwarded-proto']).split(',')[0].trim()
      : req.protocol;
    const rawHost = req.headers['x-forwarded-host']
      ? String(req.headers['x-forwarded-host']).split(',')[0].trim()
      : req.get('host') || `localhost:${this.port}`;
    const host = /^[A-Za-z0-9._:-]{1,255}$/.test(rawHost)
      ? rawHost
      : `localhost:${this.port}`;

    const lanOrigins = getLocalLanAddresses(this.port);
    const isLocalhost = host.startsWith('localhost') || host.startsWith('127.0.0.1');
    const isPreviewHost = host.startsWith('ais-dev-');

    const baseOrigin =
      isLocalhost && lanOrigins.length > 0
        ? lanOrigins[0]
        : `${proto === 'https' ? 'https' : 'http'}://${host}`;

    return { baseOrigin, lanOrigins, isPreviewHost };
  }

  private async sendPendingPushSummary(): Promise<void> {
    if (this.pushSubscriptions.size === 0) return;
    const pendingPdvs = Array.from(this.state.values()).filter((p) => p.online && p.pending);
    if (pendingPdvs.length === 0) return;

    const labels = pendingPdvs.map((p) => `PDV ${String(p.number).padStart(2, '0')}`).join(', ');
    const payload = JSON.stringify({
      title: `🚨 URGÊNCIA: ${labels} precisa de liberação!`,
      body: `${labels} acionou F11. Atenda em um computador conectado.`,
      url: '/alarm',
      pdvs: pendingPdvs.map((p) => p.number),
    });

    let pruned = false;
    await Promise.all(
      Array.from(this.pushSubscriptions.entries()).map(async ([endpoint, subscription]) => {
        try {
          await webpush.sendNotification(subscription, payload, {
            TTL: 30,
            urgency: 'high',
          });
        } catch (err: unknown) {
          const status = (err as { statusCode?: number })?.statusCode;
          if (status === 404 || status === 410) {
            this.pushSubscriptions.delete(endpoint);
            pruned = true;
          }
        }
      }),
    );
    if (pruned) this.savePushSubscriptions();
  }

  private syncUrgencyPushLoop(): void {
    const hasPending = Array.from(this.state.values()).some((p) => p.online && p.pending);
    if (hasPending && !this.pushRepeatTimer) {
      this.pushRepeatTimer = setInterval(() => {
        void this.sendPendingPushSummary();
      }, 8_000);
    } else if (!hasPending && this.pushRepeatTimer) {
      clearInterval(this.pushRepeatTimer);
      this.pushRepeatTimer = null;
    }
  }

  private configureHttp(): void {
    this.app.set('trust proxy', 1);
    this.app.use(express.json({ limit: '2mb' }));

    this.app.use((_req: Request, res: Response, next: NextFunction) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');
      next();
    });

    // Direct passwordless SmartCentral dashboard for any computer or mobile device
    this.app.get('/', (_req: Request, res: Response) => {
      const htmlPath = path.join(this.publicDir, 'index.html');
      const html = fs.readFileSync(htmlPath, 'utf-8');
      res.type('text/html; charset=utf-8').send(html);
    });

    // Dedicated Mobile / Secondary-PC Alarm & Quick-Release view
    this.app.get('/alarm', (_req: Request, res: Response) => {
      res.sendFile(path.join(this.publicDir, 'alarm.html'));
    });

    // Public frontend & PWA assets
    const staticFiles = [
      'app.js',
      'alarm.js',
      'timed-keys.js',
      'style.css',
      'manifest.json',
      'alarm-manifest.json',
      'sw.js',
      'icon.svg',
      'pwa-192x192.png',
      'pwa-512x512.png',
      'pwa-maskable-512x512.png',
      'apple-touch-icon.png',
    ];
    for (const file of staticFiles) {
      this.app.get(`/${file}`, (_req: Request, res: Response) => {
        res.sendFile(path.join(this.publicDir, file));
      });
    }

    // Health endpoint
    this.app.get('/health', (_req: Request, res: Response) => {
      res.json({
        status: 'ok',
        storage: 'in-memory',
        transport: 'http',
        version: APP_VERSION,
        multi_station: true,
        direct_access: true,
      });
    });

    // Generate direct QR Code + URL + LAN addresses for opening on another PC or mobile phone
    this.app.get('/api/stations/qr', async (req: Request, res: Response) => {
      const mode = req.query.mode === 'desktop' ? 'desktop' : 'mobile';
      const targetPath = mode === 'desktop' ? '/' : '/alarm';
      const { baseOrigin, lanOrigins, isPreviewHost } = this.resolvePublicOrigin(req);

      const connectUrl = `${baseOrigin}${targetPath}`;
      const qrDataUrl = await QRCode.toDataURL(connectUrl, {
        width: 240,
        margin: 2,
        color: { dark: '#080d14', light: '#ffffff' },
      });

      res.json({
        mode,
        targetPath,
        connectUrl,
        isPreviewHost,
        lanUrls: lanOrigins.map((u) => `${u}${targetPath}`),
        qrDataUrl,
      });
    });

    // Downloadable 1-click Windows System Tray alarm installer (icon next to the clock)
    const serveTrayInstaller = (req: Request, res: Response) => {
      const { baseOrigin } = this.resolvePublicOrigin(req);
      const script = buildWindowsTrayInstallerCmd(baseOrigin);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', 'attachment; filename="Instalar-Alarme-SmartPDV.cmd"');
      res.send(script);
    };
    this.app.get('/download/alarme-pc', serveTrayInstaller);
    this.app.get('/api/downloads/pc-tray-installer', serveTrayInstaller);

    // Broadcast test alarm to ALL connected PCs and mobile phones
    this.app.post('/api/alarm/test', (req: Request, res: Response) => {
      const body = req.body as Record<string, unknown>;
      const from = sanitizeStationName(body?.from, 'Central');
      this.broadcast({
        type: 'alarm_test',
        from,
        at: nowIso(),
      });
      res.json({ ok: true, recipients: this.viewers.size });
    });

    // Background Web Push endpoints for installed mobile alarm PWA
    this.app.get('/api/push/vapid-public-key', (_req: Request, res: Response) => {
      res.json({ publicKey: this.vapidPublicKey });
    });

    this.app.post('/api/push/subscribe', (req: Request, res: Response) => {
      const body = req.body as { subscription?: PushSubscription };
      const sub = body?.subscription;
      if (
        !sub ||
        typeof sub.endpoint !== 'string' ||
        !sub.endpoint.startsWith('https://') ||
        !sub.keys ||
        typeof sub.keys.p256dh !== 'string' ||
        typeof sub.keys.auth !== 'string'
      ) {
        res.status(400).json({ error: 'Inscrição push inválida' });
        return;
      }
      this.pushSubscriptions.set(sub.endpoint, {
        endpoint: sub.endpoint,
        keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
      });
      this.savePushSubscriptions();
      res.json({ ok: true, subscribed: this.pushSubscriptions.size });
    });

    // Laboratory operator panel routes (direct access)
    this.app.get('/dev/operator', (_req: Request, res: Response) => {
      res.sendFile(path.join(this.publicDir, 'operator.html'));
    });

    this.app.get('/dev/panel.js', (_req: Request, res: Response) => {
      res.sendFile(path.join(this.publicDir, 'panel.js'));
    });

    this.app.get('/dev/reload.js', (_req: Request, res: Response) => {
      res.sendFile(path.join(this.publicDir, 'reload.js'));
    });

    this.app.get('/dev/version', (_req: Request, res: Response) => {
      res.json({ version: this.serverVersion });
    });

    this.app.get('/dev/state', (_req: Request, res: Response) => {
      const pdvs = Array.from(this.desktops.entries()).map(([num, desktop]) => {
        const s = this.state.get(num)!;
        return {
          ...desktop.snapshot(),
          online: s.online,
          active: s.active,
          pending: s.pending,
        };
      });
      res.json({ pdvs });
    });

    this.app.post('/dev/action', (req: Request, res: Response) => {
      const body = req.body as Record<string, unknown>;
      const num = Number(body?.number);
      const action = body?.action;
      const desktop = this.desktops.get(num);
      const agent = this.simulatedAgents.get(num);

      if (!desktop || !agent || typeof action !== 'string') {
        res.status(400).json({ error: 'Mensagem inválida' });
        return;
      }

      if (action === 'request') {
        desktop.request();
      } else if (action === 'disconnect') {
        agent.stop();
      } else if (action === 'connect') {
        if (!agent.isRunning()) {
          agent.start();
        }
      } else if (action === 'reset') {
        desktop.reset();
      } else {
        res.status(400).json({ error: 'Comando inválido' });
        return;
      }

      res.json({ ok: true });
    });

    this.app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
      console.error('[SmartPDV] HTTP error:', err.message);
      res.status(400).json({ error: 'Mensagem inválida' });
    });
  }

  private configureWebSockets(): void {
    this.server.on('upgrade', (request, socket, head) => {
      const pathname = new URL(request.url || '/', 'http://localhost').pathname;

      if (pathname === '/dashboard') {
        this.dashboardWss.handleUpgrade(request, socket, head, (ws) => {
          this.handleDashboardConnection(ws);
        });
        return;
      }

      if (pathname === '/agent') {
        const identifier = request.headers['x-computer-id'];
        const authHeader = request.headers.authorization || '';
        const rawToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
        const digest = tokenHash(rawToken);
        const pdv = this.pdvs.find((p) => {
          if (p.computer_id !== identifier) return false;
          const a = Buffer.from(p.token_hash, 'utf-8');
          const b = Buffer.from(digest, 'utf-8');
          return a.length === b.length && crypto.timingSafeEqual(a, b);
        });

        if (!pdv) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        if (this.agents.has(pdv.number)) {
          socket.write('HTTP/1.1 409 Conflict\r\n\r\n');
          socket.destroy();
          return;
        }

        this.agentWss.handleUpgrade(request, socket, head, (ws) => {
          this.handleAgentConnection(ws, request, pdv.number);
        });
        return;
      }

      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
    });
  }

  private inputAllowed(event: InputEvent): boolean {
    if (event.kind === 'release') return true;
    const key = event.kind === 'key' || event.kind === 'key_sequence' ? 'keyboard' : 'mouse';
    return this.peripherals[key];
  }

  private sendJson(ws: WebSocket, payload: unknown): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  private getPublicStations() {
    return Array.from(this.viewers.values()).map((v) => ({
      id: v.id,
      name: v.name,
      deviceType: v.deviceType,
      control: v.control,
      alarmActive: v.alarmActive,
      connectedAt: v.connectedAt,
    }));
  }

  private broadcast(payload: unknown): void {
    const serialized = JSON.stringify(payload);
    for (const ws of Array.from(this.viewers.keys())) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(serialized);
      }
    }
  }

  private publish(): void {
    this.syncUrgencyPushLoop();
    const stations = this.getPublicStations();
    const fullPdvs = Array.from(this.state.values()).map(({ owner: _owner, ...rest }) => rest);
    const litePdvs = fullPdvs.map((p) => ({ ...p, thumbnail: null }));

    const fullPayload = JSON.stringify({
      type: 'state',
      pdvs: fullPdvs,
      stations,
      alarm: this.alarm,
      dashboard: this.dashboardConfig,
      peripherals: this.peripherals,
    });
    const litePayload = JSON.stringify({
      type: 'state',
      pdvs: litePdvs,
      stations,
      alarm: this.alarm,
      dashboard: this.dashboardConfig,
      peripherals: this.peripherals,
    });

    for (const [ws, station] of this.viewers.entries()) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(station.control ? fullPayload : litePayload);
      }
    }
  }

  private endSession(s: PdvState, result: string): void {
    if (!s.active) return;
    if (s.requested_at) {
      this.attendanceLogs.push({
        pdv: s.number,
        requested_at: s.requested_at,
        supervisor: s.supervisor,
        attended_at: s.attended_at,
        result: VALID_RESULTS.has(result) ? result : 'Concluído',
      });
      if (this.attendanceLogs.length > 500) {
        this.attendanceLogs.shift();
      }
    }
    const agentWs = this.agents.get(s.number);
    if (agentWs && agentWs.readyState === WebSocket.OPEN) {
      this.sendJson(agentWs, { type: 'session', active: false });
    }
    s.active = false;
    s.owner = null;
    s.supervisor = null;
    s.attended_at = null;
    if (!s.pending) {
      s.requested_at = null;
    }
  }

  private handleDashboardConnection(ws: WebSocket): void {
    const id = this.nextViewerId++;
    const station: ConnectedStation = {
      id,
      name: `Posto ${id}`,
      deviceType: 'desktop',
      control: true,
      alarmActive: false,
      connectedAt: nowIso(),
    };
    this.viewers.set(ws, station);
    this.sendJson(ws, {
      type: 'welcome',
      station: {
        id: station.id,
        name: station.name,
        deviceType: station.deviceType,
        control: station.control,
      },
    });
    this.publish();

    ws.on('message', (raw) => {
      try {
        const data = JSON.parse(raw.toString('utf-8')) as Record<string, unknown>;
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          throw new Error('Comando inválido');
        }

        if (data.type === 'hello' || data.type === 'station_update') {
          if (data.deviceType !== undefined) {
            station.deviceType = parseDeviceType(data.deviceType);
          }
          if (data.name !== undefined) {
            const fallback =
              station.deviceType === 'mobile' ? `Celular ${station.id}` : `Computador ${station.id}`;
            station.name = sanitizeStationName(data.name, fallback);
          }
          // Mobile phones are strictly alarm-only; computers have release control unless muted to alarm-only.
          station.control =
            station.deviceType === 'mobile'
              ? false
              : typeof data.control === 'boolean'
                ? data.control
                : true;
          if (typeof data.alarmActive === 'boolean') {
            station.alarmActive = data.alarmActive;
          }
          this.sendJson(ws, {
            type: 'welcome',
            station: {
              id: station.id,
              name: station.name,
              deviceType: station.deviceType,
              control: station.control,
            },
          });
          this.publish();
          return;
        }

        if (data.type === 'ping') {
          this.sendJson(ws, { type: 'pong', at: Date.now() });
          return;
        }

        if (data.type === 'alarm_status') {
          station.alarmActive = Boolean(data.alarmActive);
          this.publish();
          return;
        }

        if (data.type === 'alarm_test') {
          this.broadcast({
            type: 'alarm_test',
            from: station.name,
            at: nowIso(),
          });
          return;
        }

        if (data.type === 'peripherals') {
          const settings = validPeripherals(data.settings);
          if (!station.control || !settings) {
            throw new Error('Autorizações inválidas');
          }
          const previous = this.peripherals;
          this.peripherals = settings;
          if (
            (previous.keyboard && !settings.keyboard) ||
            (previous.mouse && !settings.mouse)
          ) {
            for (const [num, agentWs] of this.agents.entries()) {
              const s = this.state.get(num);
              if (s?.active && agentWs.readyState === WebSocket.OPEN) {
                this.sendJson(agentWs, { type: 'input', event: { kind: 'release' } });
              }
            }
          }
          this.publish();
          this.sendJson(ws, { type: 'peripherals_saved' });
          return;
        }

        if (
          data.type !== 'start' &&
          data.type !== 'end' &&
          data.type !== 'input' &&
          data.type !== 'quick_approve'
        ) {
          throw new Error('Comando inválido');
        }

        const num = Number(data.number);
        const s = this.state.get(num);
        if (!s) {
          throw new Error('PDV desconhecido');
        }

        const agentWs = this.agents.get(num);
        if (!station.control || !agentWs) {
          this.sendJson(ws, {
            type: 'error',
            message: !station.control
              ? 'Este aparelho está em modo somente alarme'
              : 'PDV indisponível no momento',
          });
          return;
        }

        if (data.type === 'quick_approve') {
          if (s.active) {
            this.sendJson(ws, {
              type: 'error',
              message: `PDV ${s.number} já está em atendimento em ${s.supervisor || 'outro computador'}`,
            });
            return;
          }
          if (!this.peripherals.keyboard) {
            this.sendJson(ws, {
              type: 'error',
              message: 'Teclado desativado na configuração da Central',
            });
            return;
          }
          const requestedAt = s.requested_at || nowIso();
          const attendedAt = nowIso();
          this.sendJson(agentWs, { type: 'session', active: true });
          this.sendJson(agentWs, {
            type: 'input',
            event: { kind: 'key', action: 'down', key: 'Enter', code: 'Enter' },
          });
          this.sendJson(agentWs, {
            type: 'input',
            event: { kind: 'key', action: 'up', key: 'Enter', code: 'Enter' },
          });
          this.sendJson(agentWs, { type: 'session', active: false });
          s.pending = false;
          s.requested_at = null;
          this.attendanceLogs.push({
            pdv: s.number,
            requested_at: requestedAt,
            supervisor: station.name,
            attended_at: attendedAt,
            result: 'Liberado',
          });
          this.broadcast({
            type: 'released_notice',
            number: s.number,
            by: station.name,
            at: attendedAt,
          });
          this.publish();
          return;
        }

        if (data.type === 'start' && !s.active) {
          this.sendJson(agentWs, { type: 'session', active: true });
          s.active = true;
          s.pending = false;
          s.supervisor = station.name;
          s.attended_at = nowIso();
          s.owner = station.id;
          this.sendJson(ws, { type: 'opened', number: s.number });
          this.publish();
        } else if (data.type === 'start') {
          this.sendJson(ws, {
            type: 'error',
            message: `PDV ${s.number} já está em atendimento em ${s.supervisor || 'outro computador'}`,
          });
        } else if (data.type === 'end' && s.owner === station.id) {
          const result = typeof data.result === 'string' ? data.result : 'Concluído';
          this.endSession(s, result);
          this.publish();
        } else if (data.type === 'input' && s.owner === station.id) {
          const event = data.event;
          if (
            validInput(event) &&
            this.inputAllowed(event) &&
            (event.kind !== 'key_sequence' || s.timed_keys)
          ) {
            this.sendJson(agentWs, { type: 'input', event });
          }
        }
      } catch {
        this.sendJson(ws, { type: 'error', message: 'Comando inválido' });
      }
    });

    ws.on('close', () => {
      this.viewers.delete(ws);
      for (const s of this.state.values()) {
        if (s.owner === station.id) {
          this.endSession(s, 'Supervisor desconectado');
        }
      }
      this.publish();
    });
  }

  private handleAgentConnection(ws: WebSocket, req: http.IncomingMessage, num: number): void {
    this.agents.set(num, ws);
    const s = this.state.get(num)!;

    const rawVersion = String(req.headers['x-smartpdv-version'] || '');
    const version = /^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$/.test(rawVersion) ? rawVersion : null;
    const protocol = req.headers['x-smartpdv-keyboard'];

    s.online = true;
    s.connected_at = nowIso();
    s.agent_version = version;
    s.timed_keys = req.headers['x-smartpdv-timed-keys'] === 'numeric-v1';
    s.keyboard_protocol = protocol === 'scan-code-v1' ? 'scan-code-v1' : null;
    this.publish();

    let lastFrameAt = 0;

    ws.on('message', (raw) => {
      try {
        const data = JSON.parse(raw.toString('utf-8')) as Record<string, unknown>;
        if (data.type === 'request' && !s.pending) {
          s.pending = true;
          s.requested_at = nowIso();
          this.publish();
          void this.sendPendingPushSummary();
        } else if (data.type === 'input_status' && s.active) {
          const accepted = data.accepted;
          const code = data.error_code;
          if (
            typeof accepted === 'boolean' &&
            typeof code === 'number' &&
            Number.isInteger(code) &&
            code >= 0 &&
            code <= 65535
          ) {
            for (const [viewerWs, entry] of this.viewers.entries()) {
              if (entry.id === s.owner && viewerWs.readyState === WebSocket.OPEN) {
                this.sendJson(viewerWs, {
                  type: 'input_status',
                  number: num,
                  accepted,
                  error_code: code,
                });
              }
            }
          }
        } else if (data.type === 'frame') {
          const now = Date.now();
          const minInterval = s.active ? 150 : 1000;
          if (now - lastFrameAt < minInterval) return;

          const frame = data.jpeg;
          if (typeof frame === 'string' && frame.length < 1_400_000) {
            const buf = Buffer.from(frame, 'base64');
            if (buf.length < 2 || buf[0] !== 0xff || buf[1] !== 0xd8) {
              return;
            }
            s.thumbnail = frame;
            lastFrameAt = now;
            const framePayload = JSON.stringify({ type: 'frame', number: num, jpeg: frame });
            for (const [viewerWs, station] of this.viewers.entries()) {
              if (station.control && viewerWs.readyState === WebSocket.OPEN) {
                viewerWs.send(framePayload);
              }
            }
          }
        }
      } catch {
        // Ignore malformed agent frames/messages.
      }
    });

    ws.on('close', () => {
      if (this.agents.get(num) === ws) {
        this.agents.delete(num);
      }
      this.endSession(s, 'PDV desconectado');
      s.online = false;
      s.active = false;
      s.thumbnail = null;
      s.connected_at = null;
      s.agent_version = null;
      s.keyboard_protocol = null;
      s.timed_keys = false;
      this.publish();
    });
  }

  start(): Promise<void> {
    return new Promise((resolve) => {
      this.server.listen(this.port, '0.0.0.0', () => {
        for (const agent of this.simulatedAgents.values()) {
          agent.start();
        }
        resolve();
      });
    });
  }

  stop(): void {
    if (this.pushRepeatTimer) {
      clearInterval(this.pushRepeatTimer);
      this.pushRepeatTimer = null;
    }
    for (const agent of this.simulatedAgents.values()) {
      agent.stop();
    }
    for (const ws of this.viewers.keys()) {
      ws.close();
    }
    for (const ws of this.agents.values()) {
      ws.close();
    }
    this.server.close();
  }
}
