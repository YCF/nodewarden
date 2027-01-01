/*
 * Web Bluetooth HID bridge (ported from web/app.js)
 *
 * Phone browser --Web Bluetooth--> WardenKey (ESP32-S3) --USB HID--> computer
 * Printable ASCII only (letters, digits, symbols); protocol constants must match the firmware.
 */
import { dispatchAppNotify } from '@/lib/app-notify';

export const BLE_HID_OPEN_PANEL_EVENT = 'nodewarden:ble-hid-open-panel';

/* ---------- Constants shared with the firmware ---------- */
const SERVICE_UUID = '0000ffe5-0000-1000-8000-00805f9b34fb';
const RX_UUID = '0000ffe6-0000-1000-8000-00805f9b34fb'; // phone -> device (write)
const TX_UUID = '0000ffe7-0000-1000-8000-00805f9b34fb'; // device -> phone (notify/read)

const CMD = { START: 0x01, DATA: 0x02, COMMIT: 0x03, ABORT: 0x04, PING: 0x05, AUTH: 0x06 } as const;
const RSP = { ACK: 0x80, STATUS: 0x81, READY: 0x82, AUTH_OK: 0x83, ERROR: 0x8e } as const;
export const AUTH = { UNVERIFIED: 0, VERIFIED: 1, LOCKED: 2 } as const;

export const TEXT_MAX = 256;
export const OTP_LEN = 6;
const CHUNK = 17;
const WINDOW = 5;
const ACK_TIMEOUT = 400;
const MAX_TRIES = 5;
const UNSUPPORTED = /[^\x20-\x7e]/;
const FLAG_ENTER = 0x01;
const AUTO_ENTER_STORAGE_KEY = 'bhb_enter';

const ERROR_TEXT: Record<number, string> = {
  1: '设备不认识该指令',
  2: '数据包序号错误',
  3: '设备正在输入上一个密码，请稍后再试或先停止',
  4: '数据不完整，请重新发送',
  5: '校验失败，请重新发送',
  6: `密码过长，最多 ${TEXT_MAX} 个字符`,
  7: '电脑尚未就绪：请确认设备已正确连接后再试',
  8: '设备尚未准备好接收数据',
  9: '密码中有不支持的字符（只能输入英文、数字和符号）',
  10: `请先在设备上查看 ${OTP_LEN} 位验证码并验证`,
  11: '验证码连续输错次数过多，本次连接已锁定，请断开重连获取新验证码',
};

/* ---------- Minimal Web Bluetooth type declarations (missing from the DOM lib) ---------- */
interface BleCharacteristic {
  value?: DataView;
  startNotifications(): Promise<BleCharacteristic>;
  addEventListener(type: string, listener: (event: { target?: { value?: unknown } }) => void): void;
  writeValueWithoutResponse(value: Uint8Array): Promise<void>;
  writeValue(value: Uint8Array): Promise<void>;
  readValue(): Promise<DataView>;
}
interface BleService {
  getCharacteristic(uuid: string): Promise<BleCharacteristic>;
}
interface BleGattServer {
  connect(): Promise<BleGattServer>;
  disconnect(): void;
  getPrimaryService(uuid: string): Promise<BleService>;
}
interface BleDevice {
  gatt: { connect(): Promise<BleGattServer>; disconnect(): void };
  addEventListener(type: string, listener: () => void): void;
}
interface WebBluetooth {
  getDevices?: () => Promise<BleDevice[]>;
  requestDevice(options: { filters: Array<{ services: string[] }>; optionalServices: string[] }): Promise<BleDevice>;
}

function getBluetooth(): WebBluetooth | undefined {
  return (navigator as Navigator & { bluetooth?: WebBluetooth }).bluetooth;
}

function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof DataView) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return new Uint8Array(0);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function toast(text: string, type: 'success' | 'error' | 'warning' = 'success'): void {
  dispatchAppNotify(type, text);
}

/* ---------- State ---------- */
export interface BleHidState {
  connected: boolean;
  busy: boolean;
  authing: boolean;
  auth: number;
  usb: number;
  devState: number;
  done: number;
  total: number;
  progressActive: boolean;
  progressRatio: number;
  progressLabel: string;
  delayLeft: number;
  canRetry: boolean;
  autoEnter: boolean;
  supported: boolean;
  secure: boolean;
  hasGranted: boolean;
}

type Waiter = {
  pred: (msg: BleEvent) => boolean;
  resolve: (msg: BleEvent) => void;
  reject: (err: Error) => void;
  timer: number;
};
type BleEvent =
  | { type: 'ack'; seq: number }
  | { type: 'ready'; flags: number; total: number; usb: number }
  | { type: 'status'; state: number }
  | { type: 'authok'; ok: number }
  | { type: 'error'; code: number; detail: number };

function readAutoEnter(): boolean {
  try {
    return window.localStorage.getItem(AUTO_ENTER_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

const S = {
  device: null as BleDevice | null,
  rx: null as BleCharacteristic | null,
  tx: null as BleCharacteristic | null,
  connected: false,
  busy: false,
  authing: false,
  stopRequested: false,
  dev: { state: 0, usb: 0, auth: 0, done: 0, total: 0 },
  waiters: new Set<Waiter>(),
  acked: new Set<number>(),
  retryCommit: null as (() => Promise<void>) | null,
  delayTimer: null as number | null,
  delayLeft: 0,
  autoEnter: readAutoEnter(),
  hasGranted: false,
  progressActive: false,
  progressRatio: 0,
  progressLabel: '',
};

const listeners = new Set<() => void>();

function snapshot(): BleHidState {
  return {
    connected: S.connected,
    busy: S.busy,
    authing: S.authing,
    auth: S.dev.auth,
    usb: S.dev.usb,
    devState: S.dev.state,
    done: S.dev.done,
    total: S.dev.total,
    progressActive: S.progressActive,
    progressRatio: S.progressRatio,
    progressLabel: S.progressLabel,
    delayLeft: S.delayLeft,
    canRetry: !!S.retryCommit,
    autoEnter: S.autoEnter,
    supported: typeof navigator !== 'undefined' && !!getBluetooth(),
    secure: typeof window !== 'undefined' && window.isSecureContext,
    hasGranted: S.hasGranted,
  };
}

export function refreshBleGrantedDevices(): void {
  const bt = getBluetooth();
  if (!bt?.getDevices) return;
  void bt.getDevices().then((devices) => {
    S.hasGranted = devices.length > 0;
    emitState();
  }).catch(() => {
    // Ignore failures while reading the granted-device list
  });
}

let currentState: BleHidState = snapshot();

export function getBleHidState(): BleHidState {
  return currentState;
}

export function subscribeBleHid(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emitState(): void {
  currentState = snapshot();
  for (const listener of listeners) listener();
}

export function openBleHidPanel(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new Event(BLE_HID_OPEN_PANEL_EVENT));
}

/* ---------- Event waiting ---------- */
function waitEvent(pred: (msg: BleEvent) => boolean, timeoutMs: number, what = '设备响应'): Promise<BleEvent> {
  return new Promise((resolve, reject) => {
    const waiter: Waiter = {
      pred,
      resolve,
      reject,
      timer: 0,
    };
    waiter.timer = window.setTimeout(() => {
      S.waiters.delete(waiter);
      reject(new Error(`等待${what}超时`));
    }, timeoutMs);
    S.waiters.add(waiter);
  });
}

function emit(msg: BleEvent): void {
  for (const waiter of [...S.waiters]) {
    if (waiter.pred(msg)) {
      window.clearTimeout(waiter.timer);
      S.waiters.delete(waiter);
      waiter.resolve(msg);
    }
  }
}

function failAll(err: Error): void {
  for (const waiter of [...S.waiters]) {
    window.clearTimeout(waiter.timer);
    S.waiters.delete(waiter);
    waiter.reject(err);
  }
}

function setProgress(active: boolean, ratio: number, label = ''): void {
  S.progressActive = active;
  S.progressRatio = Math.max(0, Math.min(1, ratio));
  S.progressLabel = label;
}

/* ---------- Device notification handling ---------- */
function onNotify(event: { target?: { value?: unknown } }): void {
  const d = toBytes(event.target?.value);
  if (!d.length) return;
  switch (d[0]) {
    case RSP.ACK:
      S.acked.add(d[1]);
      emit({ type: 'ack', seq: d[1] });
      break;
    case RSP.READY:
      emit({ type: 'ready', flags: d[1], total: d[2] | (d[3] << 8), usb: d[4] });
      break;
    case RSP.STATUS:
      Object.assign(S.dev, {
        state: d[1],
        usb: d[2],
        auth: d[3] !== undefined ? d[3] : S.dev.auth,
        done: d[4] | (d[5] << 8),
        total: d[6] | (d[7] << 8),
      });
      emitState();
      emit({ type: 'status', state: d[1] });
      break;
    case RSP.AUTH_OK:
      if (d[1]) {
        S.dev.auth = AUTH.VERIFIED;
        emitState();
      }
      emit({ type: 'authok', ok: d[1] });
      break;
    case RSP.ERROR: {
      const message = ERROR_TEXT[d[1]] || '未知错误';
      toast(message, 'error');
      emit({ type: 'error', code: d[1], detail: d[2] || 0 });
      break;
    }
    default:
      break;
  }
}

async function writeBytes(bytes: Uint8Array): Promise<void> {
  if (!S.connected || !S.rx) throw new Error('设备未连接');
  try {
    await S.rx.writeValueWithoutResponse(bytes);
  } catch (e) {
    if ((e as DOMException).name === 'NotSupportedError') await S.rx.writeValue(bytes);
    else throw e;
  }
}

/* ---------- Connection ---------- */
export async function connectBleHid(): Promise<boolean> {
  const bt = getBluetooth();
  if (!bt) {
    toast('当前浏览器不支持 Web Bluetooth，请用手机 Chrome 或 Edge 打开', 'error');
    return false;
  }
  if (S.connected) {
    S.device?.gatt?.disconnect();
    return false;
  }
  try {
    let device = S.device;
    if (!device && bt.getDevices) {
      const granted = await bt.getDevices();
      S.hasGranted = granted.length > 0;
      device = granted[0];
    }
    if (!device) {
      device = await bt.requestDevice({
        filters: [{ services: [SERVICE_UUID] }],
        optionalServices: [SERVICE_UUID],
      });
    }
    await connectDevice(device);
    return true;
  } catch (e) {
    const err = e as Error;
    toast(err.name === 'NotFoundError' ? '已取消选择设备' : `连接失败：${err.message}`, 'error');
    S.connected = false;
    emitState();
    return false;
  }
}

async function connectDevice(device: BleDevice): Promise<void> {
  S.device = device;
  device.addEventListener('gattserverdisconnected', onDisconnected);
  let server: BleGattServer | null = null;
  for (let attempt = 1; !server; attempt++) {
    try {
      server = await device.gatt.connect();
    } catch (e) {
      if (attempt >= 3) throw e;
      await sleep(600);
    }
  }
  const service = await server!.getPrimaryService(SERVICE_UUID);
  S.rx = await service.getCharacteristic(RX_UUID);
  S.tx = await service.getCharacteristic(TX_UUID);
  await S.tx.startNotifications();
  S.tx.addEventListener('characteristicvaluechanged', onNotify);
  S.connected = true;
  emitState();
  toast('蓝牙已连接');
  try {
    onNotify({ target: { value: await S.tx.readValue() } });
  } catch {
    // Failing to read the status snapshot is not fatal
  }
  if (!S.dev.usb) toast('电脑尚未就绪，请确认设备已正确连接', 'warning');
  if (S.dev.auth !== AUTH.VERIFIED) openBleHidPanel();
}

function onDisconnected(): void {
  const wasBusy = S.busy;
  clearBleDelay();
  S.connected = false;
  S.rx = S.tx = null;
  S.dev = { state: 0, usb: 0, auth: 0, done: 0, total: 0 };
  failAll(new Error('蓝牙连接已断开'));
  S.busy = false;
  S.authing = false;
  S.retryCommit = null;
  setProgress(false, 0);
  emitState();
  toast('蓝牙已断开', 'warning');
  if (wasBusy) toast('连接断开，本次发送已中止', 'error');
}

export function disconnectBleHid(): void {
  S.device?.gatt?.disconnect();
}

export async function pingBleHid(): Promise<void> {
  if (!S.connected) return;
  try {
    await writeBytes(new Uint8Array([CMD.PING]));
  } catch (e) {
    toast((e as Error).message, 'error');
  }
}

/* ---------- OTP verification ---------- */
export async function authenticateBleHid(code: string): Promise<boolean> {
  const trimmed = String(code || '').trim();
  if (!S.connected || S.busy || S.authing) return false;
  if (S.dev.auth === AUTH.VERIFIED) return true;
  if (!new RegExp(`^\\d{${OTP_LEN}}$`).test(trimmed)) {
    toast(`请输入设备上显示的 ${OTP_LEN} 位数字验证码`, 'error');
    return false;
  }
  S.authing = true;
  emitState();
  try {
    const bytes = new Uint8Array(1 + OTP_LEN);
    bytes[0] = CMD.AUTH;
    for (let i = 0; i < OTP_LEN; i++) bytes[1 + i] = trimmed.charCodeAt(i);
    await writeBytes(bytes);
    const m = await waitEvent((x) => x.type === 'authok' || x.type === 'error', 2000, '验证码响应');
    if (m.type === 'error') return false;
    if (m.type !== 'authok') return true;
    if (!m.ok) {
      toast('验证码错误，已刷新验证码，请查看新码', 'error');
      return false;
    }
    S.dev.auth = AUTH.VERIFIED;
    emitState();
    toast('验证通过');
    return true;
  } catch (e) {
    toast((e as Error).message, 'error');
    return false;
  } finally {
    S.authing = false;
    emitState();
  }
}

/* ---------- Sending ---------- */
function validateText(text: string): string | null {
  if (!text) return '内容为空';
  const bad = text.search(UNSUPPORTED);
  if (bad >= 0) return `第 ${bad + 1} 个字符不是英文、数字或符号，无法输入`;
  if (text.length > TEXT_MAX) return ERROR_TEXT[6];
  return null;
}

async function abort(): Promise<void> {
  try {
    await writeBytes(new Uint8Array([CMD.ABORT]));
  } catch {
    // The device may already be disconnected
  }
}

function commitError(m: BleEvent & { type: 'error' }): Error {
  if (m.code === 7) {
    S.retryCommit = retryCommit;
    return new Error(ERROR_TEXT[7] + '，然后点击「重试输入」');
  }
  return new Error(ERROR_TEXT[m.code] || `设备错误 ${m.code}`);
}

async function commitAndWait(): Promise<void> {
  await writeBytes(new Uint8Array([CMD.COMMIT]));
  const first = await waitEvent((m) => (m.type === 'status' && m.state === 2) || m.type === 'error', 3000, '设备开始输入');
  if (first.type === 'error') throw commitError(first);
  while (S.dev.state === 2) {
    if (S.stopRequested) {
      await abort();
      return;
    }
    const m = await waitEvent((x) => x.type === 'status' || x.type === 'error', 15000, '输入进度');
    if (m.type === 'error') throw commitError(m);
    setProgress(true, S.dev.total ? S.dev.done / S.dev.total : 1, `正在输入 ${S.dev.done}/${S.dev.total} 字符`);
    emitState();
  }
  setProgress(false, 0);
  emitState();
}

async function retryCommit(): Promise<void> {
  S.retryCommit = null;
  S.busy = true;
  S.stopRequested = false;
  emitState();
  try {
    await commitAndWait();
    if (!S.stopRequested) toast('密码已输入完成');
  } catch (e) {
    toast((e as Error).message, 'error');
  } finally {
    S.busy = false;
    setProgress(false, 0);
    emitState();
  }
}

async function sendBytes(bytes: Uint8Array, flags: number): Promise<void> {
  const nseq = Math.ceil(bytes.length / CHUNK);
  const sum = bytes.reduce((a, b) => (a + b) & 0xffff, 0);
  const start = new Uint8Array([CMD.START, flags, bytes.length & 0xff, bytes.length >> 8, sum & 0xff, sum >> 8]);
  let ready: BleEvent | null = null;
  for (let i = 0; i < 3 && !ready; i++) {
    await writeBytes(start);
    try {
      const m = await waitEvent((x) => x.type === 'ready' || x.type === 'error', 1500, '设备就绪');
      if (m.type === 'error') throw new Error(ERROR_TEXT[m.code] || '设备拒绝');
      ready = m;
    } catch (e) {
      if (i >= 2 || !(e as Error).message.includes('超时')) throw e;
    }
  }

  S.acked = new Set();
  const tries = new Array<number>(nseq).fill(0);
  const sentAt = new Array<number>(nseq).fill(0);
  while (S.acked.size < nseq) {
    if (S.stopRequested) {
      await abort();
      return;
    }
    let sent = 0;
    const now = performance.now();
    for (let seq = 0; seq < nseq && sent < WINDOW; seq++) {
      if (S.acked.has(seq)) continue;
      if (sentAt[seq] && now - sentAt[seq] < ACK_TIMEOUT) continue;
      if (tries[seq] >= MAX_TRIES) throw new Error(`数据包 ${seq} 多次未确认，请靠近设备后重新发送`);
      tries[seq]++;
      sentAt[seq] = now;
      const end = Math.min((seq + 1) * CHUNK, bytes.length);
      await writeBytes(new Uint8Array([CMD.DATA, seq, ...bytes.subarray(seq * CHUNK, end)]));
      sent++;
    }
    setProgress(true, S.acked.size / nseq, `正在传输 ${S.acked.size}/${nseq} 包`);
    emitState();
    if (S.acked.size >= nseq) break;
    try {
      await waitEvent((m) => m.type === 'ack' || m.type === 'error', 60, '确认');
    } catch {
      // No new ACK within 60ms: loop back and retransmit the timed-out packets
    }
  }
  await commitAndWait();
}

export async function sendTextToPc(text: string, options?: { autoEnter?: boolean }): Promise<boolean> {
  clearBleDelay();
  if (!S.connected) {
    toast('请先点击顶部「连接蓝牙设备」并验证验证码', 'error');
    openBleHidPanel();
    return false;
  }
  if (S.busy) return false;
  if (S.dev.auth !== AUTH.VERIFIED) {
    toast(ERROR_TEXT[10], 'error');
    openBleHidPanel();
    return false;
  }
  const invalid = validateText(text);
  if (invalid) {
    toast(invalid, 'error');
    return false;
  }
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  const flags = (options?.autoEnter ?? S.autoEnter) ? FLAG_ENTER : 0;

  S.busy = true;
  S.stopRequested = false;
  S.retryCommit = null;
  emitState();
  try {
    await sendBytes(bytes, flags);
    if (!S.stopRequested) toast('已输出到电脑');
    return !S.stopRequested;
  } catch (e) {
    toast((e as Error).message, 'error');
    return false;
  } finally {
    S.busy = false;
    setProgress(false, 0);
    emitState();
  }
}

export function stopBleHid(): void {
  S.stopRequested = true;
  void abort().finally(() => {
    S.dev.state = 0;
    emit({ type: 'status', state: 0 });
    emitState();
  });
}

export async function retryBleHid(): Promise<void> {
  if (S.retryCommit) await retryCommit();
}

/* ---------- Delayed send ---------- */
export function clearBleDelay(): void {
  if (S.delayTimer !== null) {
    window.clearInterval(S.delayTimer);
    S.delayTimer = null;
    S.delayLeft = 0;
    emitState();
  }
}

export async function toggleDelaySend(text: string): Promise<void> {
  if (S.delayTimer !== null) {
    clearBleDelay();
    toast('已取消延迟发送', 'warning');
    return;
  }
  if (!S.connected || S.busy) return;
  if (S.dev.auth !== AUTH.VERIFIED) {
    toast(ERROR_TEXT[10], 'error');
    openBleHidPanel();
    return;
  }
  const invalid = validateText(text);
  if (invalid) {
    toast(invalid, 'error');
    return;
  }
  S.delayLeft = 3;
  emitState();
  toast('3 秒后开始输入', 'warning');
  S.delayTimer = window.setInterval(() => {
    S.delayLeft--;
    if (S.delayLeft <= 0) {
      clearBleDelay();
      void sendTextToPc(text);
    } else {
      emitState();
    }
  }, 1000);
}

export function setAutoEnter(enabled: boolean): void {
  S.autoEnter = enabled;
  try {
    window.localStorage.setItem(AUTO_ENTER_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // ignore
  }
  emitState();
}
