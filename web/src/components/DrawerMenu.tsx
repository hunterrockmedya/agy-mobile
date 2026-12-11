import React, { useEffect } from 'react';
import { X } from 'lucide-react';
import { AgyLogo } from './AgyLogo';
import { useI18n } from '../lib/i18n';

interface DrawerMenuProps {
  open: boolean;
  onClose: () => void;
  children: React.ReactNode;
}

export const DrawerMenu: React.FC<DrawerMenuProps> = ({ open, onClose, children }) => {
  const { t } = useI18n();

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex bg-black/75 backdrop-blur-sm"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside className="w-[88vw] max-w-sm h-full bg-[#101216] border-r border-white/10 flex flex-col overflow-hidden shadow-2xl">
        <div className="flex items-center justify-between px-4 py-3.5 border-b border-white/[0.08] safe-top shrink-0">
          <div className="flex items-center gap-2.5">
            <AgyLogo size={24} />
            <span className="font-semibold text-base text-white">{t('appName')}</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-9 h-9 rounded-full bg-[#1C1E22] border border-white/[0.08] text-slate-300 hover:text-white flex items-center justify-center"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="flex-1 overflow-hidden">{children}</div>
      </aside>
    </div>
  );
};
