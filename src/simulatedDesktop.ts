import WebSocket from 'ws';
import { renderSimulatedDesktopJpeg } from './jpegRenderer.js';
import type { KeySequenceEvent } from './timedKeys.js';

export const APP_VERSION = '1.0.11';

export type InputEvent =
  | { kind: 'release' }
  | { kind: 'wheel'; delta: number }
  | { kind: 'mouse'; action: 'move' | 'down' | 'up'; x: number; y: number; button?: number }
  | { kind: 'key'; action: 'down' | 'up'; key: string; code?: string }
  | KeySequenceEvent;

export interface DesktopSnapshot {
  number: number;
  text: string;
  approved: boolean;
  cursor: [number, number];
}

export class SimulatedDesktop {
  readonly number: number;
  readonly keyboardProtocol = 'scan-code-v1';
  readonly timedKeys = 'numeric-v1';
  private call = false;
  text = '';
  approved = false;
  cursor: [number, number] = [0.5, 0.5];

  constructor(number: number) {
    this.number = number;
  }

  request(): void {
    this.call = true;
  }

  consumeRequest(): boolean {
    const result = this.call;
    this.call = false;
    return result;
  }

  reset(): void {
    this.text = '';
    this.approved = false;
  }

  input(event: InputEvent): boolean {
    if (event.kind === 'mouse') {
      this.cursor = [event.x, event.y];
      if (
        event.action === 'down' &&
        event.x >= 0.68 &&
        event.x <= 0.95 &&
        event.y >= 0.73 &&
        event.y <= 0.9
      ) {
        this.approved = true;
      }
      return true;
    }

    if (event.kind === 'key' && event.action === 'down') {
      this.applyKeyDown(event.key);
      return true;
    }

    if (event.kind === 'key_sequence') {
      for (const item of event.events) {
        if (item.action === 'down') {
          this.applyKeyDown(item.key);
        }
      }
      return true;
    }

    return event.kind === 'wheel' || event.kind === 'key';
  }

  private applyKeyDown(key: string): void {
    if (key === 'Backspace') {
      this.text = this.text.slice(0, -1);
    } else if (key.length === 1) {
      this.text = (this.text + key).slice(-60);
    } else if (key === 'Enter') {
      this.approved = true;
    }
  }

  release(): void {
    // No physical keys held in simulated mode.
  }

  snapshot(): DesktopSnapshot {
    return {
      number: this.number,
      text: this.text,
      approved: this.approved,
      cursor: [this.cursor[0], this.cursor[1]],
    };
  }

  capture(active: boolean): Buffer {
    return renderSimulatedDesktopJpeg(this.snapshot(), active);
  }
}

export interface AgentCredentials {
  number: number;
  computerId: string;
  token: string;
  port: number;
}

export class SimulatedAgent {
  private readonly credentials: AgentCredentials;
  readonly desktop: SimulatedDesktop;
  private ws: WebSocket | null = null;
  private running = false;
  private pending = false;
  private active = false;
  private delayMs = 500;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private loopTimer: ReturnType<typeof setInterval> | null = null;
  private lastFrameAt = 0;
  private lastInputStatus: string | null = null;
  private lastInputReportAt = 0;

  constructor(credentials: AgentCredentials, desktop: SimulatedDesktop) {
    this.credentials = credentials;
    this.desktop = desktop;
  }

  isRunning(): boolean {
    return this.running;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.delayMs = 500;
    this.connect();
  }

  stop(): void {
    this.running = false;
    this.active = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.loopTimer) {
      clearInterval(this.loopTimer);
      this.loopTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore close errors during shutdown.
      }
      this.ws = null;
    }
  }

  private connect(): void {
    if (!this.running) return;
    const url = `ws://127.0.0.1:${this.credentials.port}/agent`;
    const ws = new WebSocket(url, {
      headers: {
        Authorization: `Bearer ${this.credentials.token}`,
        'X-Computer-ID': this.credentials.computerId,
        'X-SmartPDV-Version': APP_VERSION,
        'X-SmartPDV-Keyboard': this.desktop.keyboardProtocol,
        'X-SmartPDV-Timed-Keys': this.desktop.timedKeys,
      },
    });
    this.ws = ws;

    ws.on('open', () => {
      this.delayMs = 500;
      this.lastFrameAt = 0;
      if (this.pending && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'request' }));
      }
      this.startLoop(ws);
    });

    ws.on('message', (raw) => {
      try {
        const data = JSON.parse(raw.toString('utf-8')) as Record<string, unknown>;
        if (data.type === 'session') {
          this.lastInputStatus = null;
          this.lastInputReportAt = 0;
          this.active = Boolean(data.active);
          this.desktop.release();
          if (this.active) {
            this.pending = false;
          }
          this.lastFrameAt = 0;
        } else if (data.type === 'input' && this.active && data.event) {
          const accepted = this.desktop.input(data.event as InputEvent);
          if (accepted) {
            const now = Date.now();
            const statusKey = 'true:0';
            if (statusKey !== this.lastInputStatus || now - this.lastInputReportAt >= 2000) {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'input_status', accepted: true, error_code: 0 }));
              }
              this.lastInputStatus = statusKey;
              this.lastInputReportAt = now;
            }
            // Push an updated frame quickly on input when active
            this.lastFrameAt = 0;
          }
        }
      } catch {
        // Ignore malformed messages.
      }
    });

    const handleClose = () => {
      if (this.loopTimer) {
        clearInterval(this.loopTimer);
        this.loopTimer = null;
      }
      this.active = false;
      this.desktop.release();
      if (this.ws === ws) {
        this.ws = null;
      }
      if (this.running) {
        const wait = this.delayMs;
        this.delayMs = Math.min(this.delayMs * 2, 5000);
        this.reconnectTimer = setTimeout(() => this.connect(), wait);
      }
    };

    ws.on('close', handleClose);
    ws.on('error', () => {
      // Handled by close event.
    });
  }

  private startLoop(ws: WebSocket): void {
    if (this.loopTimer) {
      clearInterval(this.loopTimer);
    }
    this.loopTimer = setInterval(() => {
      if (!this.running || ws.readyState !== WebSocket.OPEN) return;
      if (this.desktop.consumeRequest() && !this.active) {
        this.pending = true;
        ws.send(JSON.stringify({ type: 'request' }));
      }
      const intervalMs = this.active ? 250 : 2000;
      const now = Date.now();
      if (now - this.lastFrameAt >= intervalMs) {
        const jpegBuf = this.desktop.capture(this.active);
        ws.send(JSON.stringify({ type: 'frame', jpeg: jpegBuf.toString('base64') }));
        this.lastFrameAt = now;
      }
    }, 60);
  }
}
