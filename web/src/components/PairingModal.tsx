import React, { useEffect, useRef, useState } from 'react';
import type { Html5Qrcode } from 'html5-qrcode';
import {
  QrCode,
  Link2,
  X,
  ShieldCheck,
  DoorOpen,
  Lock,
  KeyRound,
  ChevronDown,
  ChevronUp,
  ArrowLeft,
} from 'lucide-react';
import { parsePairingInput, type PairingPayload } from '@agy-mobile/shared';
import { useI18n } from '../lib/i18n';
import { AgyLogo } from './AgyLogo';

interface PairingModalProps {
  open: boolean;
  onClose?: () => void;
  onPaired: (payload: PairingPayload) => void;
  canDismiss: boolean;
  notice?: string;
  onDismissNotice?: () => void;
}

export const PairingModal: React.FC<PairingModalProps> = ({
  open,
  onClose,
  onPaired,
  canDismiss,
  notice,
  onDismissNotice,
}) => {
  const { t } = useI18n();
  const [mode, setMode] = useState<'form' | 'qr' | 'link'>('form');
  const [linkText, setLinkText] = useState('');
  const [error, setError] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);

  const [name, setName] = useState('');
  const [serverUrl, setServerUrl] = useState(
    typeof window !== 'undefined' ? window.location.origin : 'http://localhost:8787'
  );
  const [roomCode, setRoomCode] = useState('');
  const [roomPin, setRoomPin] = useState('');
  const [e2eeKey, setE2eeKey] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [qrLoading, setQrLoading] = useState(false);

  const qrScannerRef = useRef<Html5Qrcode | null>(null);
  const scannerElId = canDismiss ? 'agy-qr-reader-modal' : 'agy-qr-reader-onboard';

  useEffect(() => {
    if (!open || mode !== 'qr') return;
    setError('');
    setQrLoading(true);
    let active = true;
    let scanner: Html5Qrcode | null = null;

    void (async () => {
      try {
        const { Html5Qrcode: Html5QrcodeCtor } = await import('html5-qrcode');
        if (!active) return;

        scanner = new Html5QrcodeCtor(scannerElId);
        qrScannerRef.current = scanner;

        await scanner.start(
          { facingMode: 'environment' },
          { fps: 10, qrbox: { width: 230, height: 230 } },
          (decodedText) => {
            if (!active || !scanner) return;
            const parsed = parsePairingInput(decodedText);
            if (parsed) {
              active = false;
              void scanner.stop().catch(() => {});
              onPaired(parsed);
            } else {
              setError(t('invalidLink'));
            }
          },
          () => {}
        );
      } catch {
        if (active) setError(t('cameraError'));
      } finally {
        if (active) setQrLoading(false);
      }
    })();

    return () => {
      active = false;
      setQrLoading(false);
      const current = qrScannerRef.current || scanner;
      if (current?.isScanning) {
        void current.stop().catch(() => {});
      }
      qrScannerRef.current = null;
    };
  }, [open, mode, scannerElId]);

  if (!open) return null;

  const handleImportLink = (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const parsed = parsePairingInput(linkText);
    if (!parsed) {
      setError(t('invalidLink'));
      return;
    }
    onPaired(parsed);
  };

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const suffix = roomCode.trim().toUpperCase().replace(/^AGY-/, '').replace(/[^A-Z0-9]/g, '');
    const formattedCode = suffix ? `AGY-${suffix}` : '';
    if (!formattedCode || !roomPin.trim()) {
      setError(t('invalidLink'));
      return;
    }
    onPaired({
      code: formattedCode,
      pin: roomPin.trim(),
      key: e2eeKey.trim() || undefined,
      server: serverUrl.trim() || window.location.origin,
      token: accessToken.trim() || undefined,
      name: name.trim() || undefined,
    });
  };

  const innerContent = (
    <div className="w-full max-w-[390px] mx-auto px-5 py-6 flex flex-col">
      {canDismiss && onClose && (
        <div className="flex justify-end mb-1">
          <button
            type="button"
            onClick={onClose}
            className="w-9 h-9 rounded-full bg-[#1C1E22] border border-white/[0.08] text-slate-300 hover:text-white flex items-center justify-center"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {mode === 'form' && (
        <>
          <div className="flex flex-col items-center text-center mb-7 mt-2">
            <div className="mb-4">
              <AgyLogo size={56} />
            </div>
            <h1 className="text-2xl font-bold tracking-tight text-white">{t('appName')}</h1>
            <p className="text-sm text-slate-400 mt-1">{t('tagline')}</p>
            <div className="inline-flex items-center gap-1.5 mt-3 px-2.5 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/25 text-emerald-400 text-[11px] font-medium">
              <ShieldCheck className="w-3.5 h-3.5" />
              <span>{t('e2eeBadge')}</span>
            </div>
          </div>

          {notice && (
            <div className="mb-4 p-3 rounded-xl bg-amber-500/15 border border-amber-500/35 text-amber-200 text-xs flex items-start justify-between gap-2">
              <span>{notice}</span>
              {onDismissNotice && (
                <button
                  type="button"
                  onClick={onDismissNotice}
                  className="text-amber-300/80 hover:text-amber-100 shrink-0"
                  aria-label="Dismiss"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          )}

          {error && (
            <div className="mb-4 p-3 rounded-xl bg-red-500/15 border border-red-500/35 text-red-200 text-xs">
              {error}
            </div>
          )}

          <form onSubmit={handleManualSubmit} className="space-y-4">
            <div>
              <label className="block text-[11px] font-semibold tracking-wider text-slate-400 mb-1.5">
                {t('roomCode')}
              </label>
              <div className="flex items-center gap-3 rounded-2xl bg-[#1C1E22] px-3.5 h-12 border border-transparent focus-within:border-blue-500 transition">
                <DoorOpen className="w-4 h-4 text-[#3B82F6] shrink-0" />
                <div className="flex items-center flex-1 min-w-0">
                  <span className="text-sm font-mono font-semibold text-slate-400 select-none shrink-0">AGY-</span>
                  <input
                    value={roomCode}
                    onChange={(e) => setRoomCode(e.target.value.toUpperCase().replace(/^AGY-/, '').replace(/[^A-Z0-9]/g, ''))}
                    placeholder="XXXXXX"
                    autoCapitalize="characters"
                    autoCorrect="off"
                    spellCheck={false}
                    required
                    className="w-full min-w-0 bg-transparent text-sm font-mono text-white placeholder-slate-500 focus:outline-none"
                  />
                </div>
              </div>
            </div>

            <div>
              <label className="block text-[11px] font-semibold tracking-wider text-slate-400 mb-1.5">
                {t('roomPin')}
              </label>
              <div className="flex items-center gap-3 rounded-2xl bg-[#1C1E22] px-3.5 h-12 border border-transparent focus-within:border-blue-500 transition">
                <Lock className="w-4 h-4 text-[#3B82F6] shrink-0" />
                <input
                  value={roomPin}
                  onChange={(e) => setRoomPin(e.target.value)}
                  placeholder="6-digit PIN"
                  inputMode="numeric"
                  required
                  className="w-full bg-transparent text-sm font-mono text-white placeholder-slate-500 focus:outline-none"
                />
              </div>
            </div>

            <div className="pt-0.5">
              <button
                type="button"
                onClick={() => setShowAdvanced((v) => !v)}
                className="inline-flex items-center gap-1.5 text-xs text-slate-400 hover:text-slate-200 transition"
              >
                {showAdvanced ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                <span>{t('serverSettingsToggle')}</span>
              </button>

              {showAdvanced && (
                <div className="mt-2.5 p-3 rounded-2xl bg-[#141518] border border-white/[0.08] space-y-2.5">
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">{t('serverUrl')}</label>
                    <input
                      value={serverUrl}
                      onChange={(e) => setServerUrl(e.target.value)}
                      required
                      className="w-full rounded-xl bg-[#1C1E22] border border-white/[0.06] px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-blue-500"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">{t('accessToken')}</label>
                    <input
                      type="password"
                      value={accessToken}
                      onChange={(e) => setAccessToken(e.target.value)}
                      className="w-full rounded-xl bg-[#1C1E22] border border-white/[0.06] px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-blue-500"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">{t('pcName')}</label>
                    <input
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="Home PC"
                      className="w-full rounded-xl bg-[#1C1E22] border border-white/[0.06] px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-blue-500"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">{t('e2eeKey')}</label>
                    <div className="flex items-center gap-2 rounded-xl bg-[#1C1E22] border border-white/[0.06] px-3 py-2 focus-within:border-blue-500">
                      <KeyRound className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                      <input
                        value={e2eeKey}
                        onChange={(e) => setE2eeKey(e.target.value)}
                        placeholder="Auto ECDH (optional)"
                        className="w-full bg-transparent text-xs font-mono text-slate-100 placeholder-slate-500 focus:outline-none"
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>

            <div className="pt-2 space-y-3">
              <button
                type="submit"
                className="w-full h-12 rounded-full bg-[#2563EB] hover:bg-blue-500 text-white font-semibold text-sm transition shadow-lg shadow-blue-950/50"
              >
                {t('connectMyPc')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setError('');
                  setMode('qr');
                }}
                className="w-full h-12 rounded-full border border-[#2563EB] text-[#3B82F6] hover:bg-blue-500/10 font-medium text-sm flex items-center justify-center gap-2 transition"
              >
                <QrCode className="w-4 h-4" />
                <span>{t('scanQrConnect')}</span>
              </button>
            </div>
          </form>

          <button
            type="button"
            onClick={() => {
              setError('');
              setMode('link');
            }}
            className="mt-4 text-xs text-slate-400 hover:text-slate-200 inline-flex items-center justify-center gap-1.5"
          >
            <Link2 className="w-3.5 h-3.5" />
            <span>{t('pasteLinkLink')}</span>
          </button>
        </>
      )}

      {mode === 'qr' && (
        <div className="space-y-4">
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => setMode('form')}
              className="w-9 h-9 rounded-full bg-[#1C1E22] border border-white/[0.08] text-slate-300 hover:text-white flex items-center justify-center"
            >
              <ArrowLeft className="w-4 h-4" />
            </button>
            <h2 className="text-base font-semibold text-white">{t('scanQrConnect')}</h2>
          </div>

          {error && (
            <div className="p-3 rounded-xl bg-red-500/15 border border-red-500/35 text-red-200 text-xs">
              {error}
            </div>
          )}

          <div className="relative w-full min-h-[280px] rounded-2xl overflow-hidden bg-[#141518] border border-white/10">
            <div id={scannerElId} className="w-full min-h-[280px]" />
            {qrLoading && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[#141518]/80 text-xs text-slate-300">
                {t('loading')}
              </div>
            )}
          </div>
          <p className="text-xs text-center text-slate-400">{t('cameraHint')}</p>
        </div>
      )}

      {mode === 'link' && (
        <div className="space-y-4">
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => setMode('form')}
              className="w-9 h-9 rounded-full bg-[#1C1E22] border border-white/[0.08] text-slate-300 hover:text-white flex items-center justify-center"
            >
              <ArrowLeft className="w-4 h-4" />
            </button>
            <h2 className="text-base font-semibold text-white">{t('pasteLink')}</h2>
          </div>

          {error && (
            <div className="p-3 rounded-xl bg-red-500/15 border border-red-500/35 text-red-200 text-xs">
              {error}
            </div>
          )}

          <form onSubmit={handleImportLink} className="space-y-3">
            <textarea
              rows={4}
              value={linkText}
              onChange={(e) => setLinkText(e.target.value)}
              placeholder={t('pasteLinkPlaceholder')}
              className="w-full rounded-2xl bg-[#1C1E22] border border-white/10 px-3.5 py-3 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-blue-500"
            />
            <button
              type="submit"
              className="w-full h-12 rounded-full bg-[#2563EB] hover:bg-blue-500 text-white font-semibold text-sm"
            >
              {t('importLink')}
            </button>
          </form>
        </div>
      )}
    </div>
  );

  if (!canDismiss) {
    return (
      <div className="min-h-full w-full bg-[#0A0B0D] flex items-center justify-center overflow-y-auto safe-top safe-bottom">
        {innerContent}
      </div>
    );
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/80 backdrop-blur-sm"
      onClick={(e) => {
        if (e.target === e.currentTarget && onClose) onClose();
      }}
    >
      <div className="agy-sheet-enter w-full sm:max-w-md bg-[#101216] border-t sm:border border-white/10 rounded-t-[24px] sm:rounded-2xl shadow-2xl max-h-[92vh] overflow-y-auto safe-bottom">
        {innerContent}
      </div>
    </div>
  );
};
