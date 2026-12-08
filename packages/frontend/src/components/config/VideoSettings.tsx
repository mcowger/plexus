import { Save } from 'lucide-react';
import { useEffect, useState } from 'react';

import { useToast } from '../../contexts/ToastContext';
import { api } from '../../lib/api';
import { Button } from '../ui/Button';
import { Disclosure } from '../ui/Disclosure';
import { validateVideoSetting, type VideoSettingKey } from './video-settings';

const FIELDS: {
  key: VideoSettingKey;
  id: string;
  label: string;
  hint: string;
}[] = [
  {
    key: 'pollIntervalSeconds',
    id: 'videoPollIntervalSeconds',
    label: 'Poll Interval (seconds)',
    hint: '— how often pending video jobs are checked, 2–600s',
  },
  {
    key: 'maxJobMinutes',
    id: 'videoMaxJobMinutes',
    label: 'Max Job Duration (minutes)',
    hint: '— jobs running longer are failed, 5–1440 min',
  },
];

export function VideoSettings() {
  const toast = useToast();
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<Record<VideoSettingKey, string>>({
    pollIntervalSeconds: '',
    maxJobMinutes: '',
  });
  const [inputs, setInputs] = useState<Record<VideoSettingKey, string>>({
    pollIntervalSeconds: '',
    maxJobMinutes: '',
  });

  useEffect(() => {
    api
      .getVideoConfig()
      .then((cfg) => {
        const next = {
          pollIntervalSeconds: String(cfg.pollIntervalSeconds),
          maxJobMinutes: String(cfg.maxJobMinutes),
        };
        setSaved(next);
        setInputs(next);
        setLoaded(true);
      })
      .catch((e: unknown) => {
        console.error('Failed to load video config:', e);
        toast.error('Failed to load video settings');
      });
  }, [toast]);

  const validations = {
    pollIntervalSeconds: validateVideoSetting('pollIntervalSeconds', inputs.pollIntervalSeconds),
    maxJobMinutes: validateVideoSetting('maxJobMinutes', inputs.maxJobMinutes),
  };
  const allValid = validations.pollIntervalSeconds.valid && validations.maxJobMinutes.valid;
  const dirtyKeys = FIELDS.filter(({ key }) => inputs[key] !== saved[key]).map(({ key }) => key);

  const handleSave = async () => {
    if (!allValid || dirtyKeys.length === 0) return;
    const updates: Partial<Record<VideoSettingKey, number>> = {};
    for (const key of dirtyKeys) {
      const v = validations[key];
      if (v.valid) updates[key] = v.value;
    }
    setSaving(true);
    try {
      const updated = await api.patchVideoConfig(updates);
      const next = {
        pollIntervalSeconds: String(updated.pollIntervalSeconds),
        maxJobMinutes: String(updated.maxJobMinutes),
      };
      setSaved(next);
      setInputs(next);
      toast.success('Video settings saved');
    } catch (e) {
      toast.error((e as Error).message, 'Failed to save video settings');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Disclosure
      title="Video Settings"
      defaultOpen={false}
      extra={
        <Button
          variant="primary"
          size="sm"
          onClick={handleSave}
          isLoading={saving}
          disabled={!loaded || !allValid || dirtyKeys.length === 0}
          leftIcon={<Save size={14} />}
        >
          Save
        </Button>
      }
    >
      <div className="flex flex-col gap-3">
        {FIELDS.map(({ key, id, label, hint }) => {
          const validation = validations[key];
          return (
            <div key={key} className="flex flex-col gap-1">
              <label htmlFor={id} className="font-body text-text text-[12px] font-medium">
                {label} <span className="text-text-muted font-normal">{hint}</span>
              </label>
              <input
                id={id}
                type="number"
                step={1}
                value={inputs[key]}
                onChange={(event) => setInputs((prev) => ({ ...prev, [key]: event.target.value }))}
                className="text-text bg-bg-subtle border-border-glass focus:border-primary placeholder:text-text-muted h-[27px] w-48 rounded-sm border px-2 py-0 font-mono text-[12px] leading-none outline-none"
              />
              {!validation.valid && inputs[key] !== '' && (
                <span className="text-warning text-[11px]">{validation.error}</span>
              )}
            </div>
          );
        })}
      </div>
    </Disclosure>
  );
}
