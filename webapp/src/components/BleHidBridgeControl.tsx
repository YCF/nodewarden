import { createPortal } from 'preact/compat';
import { useEffect, useRef, useState } from 'preact/hooks';
import { Bluetooth, BluetoothConnected, BluetoothOff, RefreshCw, X } from 'lucide-preact';
import { useDialogLifecycle } from '@/components/ConfirmDialog';
import { t } from '@/lib/i18n';
import {
  AUTH,
  BLE_HID_OPEN_PANEL_EVENT,
  OTP_LEN,
  authenticateBleHid,
  connectBleHid,
  disconnectBleHid,
  getBleHidState,
  pingBleHid,
  refreshBleGrantedDevices,
  retryBleHid,
  sendTextToPc,
  setAutoEnter,
  stopBleHid,
  subscribeBleHid,
  toggleDelaySend,
  type BleHidState,
} from '@/lib/ble-hid-bridge';

export default function BleHidBridgeControl() {
  const [state, setState] = useState<BleHidState>(getBleHidState);
  const [open, setOpen] = useState(false);
  const [otp, setOtp] = useState('');
  const [manualText, setManualText] = useState('');
  const otpRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    refreshBleGrantedDevices();
    return subscribeBleHid(() => setState(getBleHidState()));
  }, []);

  useEffect(() => {
    const onOpen = () => setOpen(true);
    window.addEventListener(BLE_HID_OPEN_PANEL_EVENT, onOpen);
    return () => window.removeEventListener(BLE_HID_OPEN_PANEL_EVENT, onOpen);
  }, []);

  useDialogLifecycle(open, () => setOpen(false));

  useEffect(() => {
    if (!open || state.connected || !otpRef.current) return;
    const timer = window.setTimeout(() => otpRef.current?.focus(), 50);
    return () => window.clearTimeout(timer);
  }, [open, state.connected]);

  useEffect(() => {
    if (!state.connected) setOtp('');
  }, [state.connected]);

  const verified = state.auth === AUTH.VERIFIED;
  const locked = state.auth === AUTH.LOCKED;

  async function submitOtp() {
    const ok = await authenticateBleHid(otp);
    if (ok) setOtp('');
  }

  const connectLabel = state.connected
    ? t('txt_ble_hid_disconnect')
    : state.hasGranted
      ? t('txt_ble_hid_reconnect')
      : t('txt_ble_hid_connect');

  return (
    <>
      <button
        type="button"
        className={`btn ${state.connected ? 'btn-secondary' : 'btn-primary'} small ble-bridge-connect-btn`}
        title={connectLabel}
        aria-label={connectLabel}
        onClick={() => (state.connected ? disconnectBleHid() : void connectBleHid().then((ok) => { if (ok) setOpen(true); }))}
      >
        {state.connected ? <BluetoothConnected size={14} className="btn-icon" /> : <Bluetooth size={14} className="btn-icon" />}
        <span className="ble-bridge-label">{connectLabel}</span>
      </button>
      {state.connected && (
        <button
          type="button"
          className="btn btn-secondary small ble-bridge-panel-btn"
          title={t('txt_ble_hid_panel_title')}
          aria-label={t('txt_ble_hid_panel_title')}
          onClick={() => setOpen(true)}
        >
          <BluetoothConnected size={14} className="btn-icon" />
          <span className="ble-bridge-label">{t('txt_ble_hid_panel_title')}</span>
        </button>
      )}

      {open && typeof document !== 'undefined' && createPortal(
        <div className="dialog-mask open" onClick={(event) => event.target === event.currentTarget && setOpen(false)}>
          <section className="dialog-card ble-hid-dialog open" role="dialog" aria-modal="true" aria-label={t('txt_ble_hid_panel_title')}>
            <div className="password-history-head">
              <h3 className="dialog-title">{t('txt_ble_hid_panel_title')}</h3>
              <button type="button" className="password-history-close" aria-label={t('txt_close')} onClick={() => setOpen(false)}>
                <X size={18} />
              </button>
            </div>

            <div className="ble-hid-chips">
              <span className={`chip ${state.connected ? 'on' : ''}`}>
                {state.connected ? <BluetoothConnected size={13} /> : <BluetoothOff size={13} />}
                {state.connected ? '蓝牙已连接' : '蓝牙未连接'}
              </span>
              <span className={`chip ${state.usb ? 'on' : ''}`}>
                {state.usb ? '电脑已就绪' : '等待识别'}
              </span>
              <span className={`chip ${state.devState === 2 ? 'busy' : ''}`}>
                {['设备空闲', '设备接收中', '正在输入'][state.devState] || '未知'}
              </span>
            </div>

            {!state.supported && (
              <p className="detail-sub">当前浏览器不支持 Web Bluetooth，请用手机 Chrome / Edge 通过 HTTPS 打开。</p>
            )}
            {state.supported && !state.secure && (
              <p className="detail-sub">当前页面不是安全来源（HTTPS），浏览器会禁用蓝牙。</p>
            )}

            {state.connected && !verified && (
              <div className="ble-hid-field">
                <label className="ble-hid-label" for="ble-hid-otp">{t('txt_ble_hid_otp_label')}</label>
                <div className="ble-hid-row">
                  <input
                    id="ble-hid-otp"
                    ref={otpRef}
                    className="ble-hid-input"
                    type="text"
                    inputMode="numeric"
                    maxLength={OTP_LEN}
                    placeholder="6 位数字"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellcheck={false}
                    disabled={locked}
                    value={otp}
                    onInput={(e) => {
                      const v = (e.currentTarget.value || '').replace(/\D/g, '').slice(0, OTP_LEN);
                      setOtp(v);
                      if (v.length === OTP_LEN && !state.busy && !state.authing) void submitOtp();
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void submitOtp();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="btn btn-primary small"
                    disabled={locked || state.busy}
                    onClick={() => void submitOtp()}
                  >
                    {locked ? '已锁定' : t('txt_ble_hid_verify')}
                  </button>
                </div>
              </div>
            )}

            {state.connected && verified && (
              <>
                <p className="detail-sub">验证通过。可在保险箱条目的用户名、密码等复制按钮旁点击「{t('txt_ble_hid_output_to_pc')}」。</p>
                <label className="ble-hid-check">
                  <input
                    type="checkbox"
                    checked={state.autoEnter}
                    onChange={(e) => setAutoEnter(!!e.currentTarget.checked)}
                  />
                  <span>{t('txt_ble_hid_auto_enter')}</span>
                </label>
                <div className="ble-hid-field">
                  <label className="ble-hid-label" for="ble-hid-manual-text">手动输入到电脑</label>
                  <input
                    id="ble-hid-manual-text"
                    className="ble-hid-input"
                    type="text"
                    maxLength={256}
                    placeholder="英文、数字、符号"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellcheck={false}
                    value={manualText}
                    onInput={(e) => setManualText(e.currentTarget.value || '')}
                  />
                  <div className="actions ble-hid-row">
                    <button
                      type="button"
                      className="btn btn-primary small"
                      disabled={state.busy || !manualText}
                      onClick={() => void sendTextToPc(manualText)}
                    >
                      立即输入
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary small"
                      disabled={state.busy || !manualText}
                      onClick={() => void toggleDelaySend(manualText)}
                    >
                      {state.delayLeft > 0 ? `取消倒计时（${state.delayLeft}s）` : '3 秒后输入'}
                    </button>
                  </div>
                </div>
              </>
            )}

            {state.progressActive && (
              <div className="ble-hid-progress">
                <div className="ble-hid-progress-track">
                  <div className="ble-hid-progress-bar" style={{ width: `${Math.round(state.progressRatio * 100)}%` }} />
                </div>
                <span>{state.progressLabel}</span>
              </div>
            )}

            <div className="actions ble-hid-row">
              <button type="button" className="btn btn-secondary small" disabled={!state.connected} onClick={() => void pingBleHid()}>
                <RefreshCw size={14} className="btn-icon" /> 刷新状态
              </button>
              {state.busy && (
                <button type="button" className="btn btn-danger small" onClick={stopBleHid}>
                  {t('txt_ble_hid_stop')}
                </button>
              )}
              {state.canRetry && (
                <button type="button" className="btn btn-primary small" onClick={() => void retryBleHid()}>
                  {t('txt_ble_hid_retry')}
                </button>
              )}
              <button type="button" className="btn btn-secondary small" onClick={() => setOpen(false)}>
                {t('txt_close')}
              </button>
            </div>
          </section>
        </div>,
        document.body
      )}
    </>
  );
}
