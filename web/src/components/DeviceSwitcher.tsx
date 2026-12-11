import React from 'react';
import { Monitor, Plus, Trash2, Check } from 'lucide-react';
import type { SavedDevice } from '@agy-mobile/shared';
import { useI18n } from '../lib/i18n';
import { BottomSheet } from './BottomSheet';

interface DeviceSwitcherProps {
  open: boolean;
  devices: SavedDevice[];
  activeDeviceId: string | null;
  onClose: () => void;
  onSelect: (id: string) => void;
  onRemove: (id: string) => void;
  onAddNew: () => void;
}

export const DeviceSwitcher: React.FC<DeviceSwitcherProps> = ({
  open,
  devices,
  activeDeviceId,
  onClose,
  onSelect,
  onRemove,
  onAddNew,
}) => {
  const { t } = useI18n();

  return (
    <BottomSheet open={open} onClose={onClose} title={t('devices')}>
      <div className="p-4 space-y-3">
        <div className="space-y-2 max-h-72 overflow-y-auto">
          {devices.map((d) => {
            const isActive = d.id === activeDeviceId;
            return (
              <div
                key={d.id}
                className={`flex items-center justify-between p-3 rounded-2xl border transition ${
                  isActive
                    ? 'bg-blue-600/15 border-blue-500/60'
                    : 'bg-[#0B0C0E] border-white/[0.08] hover:border-white/20'
                }`}
              >
                <button
                  type="button"
                  onClick={() => {
                    onSelect(d.id);
                    onClose();
                  }}
                  className="flex items-center gap-3 text-left flex-1 min-w-0"
                >
                  <Monitor className={`w-5 h-5 shrink-0 ${isActive ? 'text-blue-400' : 'text-slate-400'}`} />
                  <div className="min-w-0">
                    <div className="font-medium text-sm text-white truncate flex items-center gap-1.5">
                      {d.name}
                      {isActive && <Check className="w-3.5 h-3.5 text-emerald-400" />}
                    </div>
                    <div className="text-xs text-slate-400 font-mono truncate">
                      {d.roomCode} · {d.serverUrl.replace(/^https?:\/\//, '')}
                    </div>
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => onRemove(d.id)}
                  className="p-2 text-slate-500 hover:text-red-400 rounded-lg"
                  title={t('deletePc')}
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            );
          })}
        </div>

        <button
          type="button"
          onClick={() => {
            onClose();
            onAddNew();
          }}
          className="w-full h-11 flex items-center justify-center gap-2 rounded-full bg-[#2563EB] hover:bg-blue-500 text-white text-sm font-semibold"
        >
          <Plus className="w-4 h-4" />
          {t('addPc')}
        </button>
      </div>
    </BottomSheet>
  );
};
