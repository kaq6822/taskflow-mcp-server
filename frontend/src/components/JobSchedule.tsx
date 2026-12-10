import { useEffect, useId, useState } from 'react';

import { ApiError, api, type Job, type JobParam } from '../api/client';
import { useT } from '../i18n/useT';
import { useStore } from '../store/store';

type Schedule = Pick<Job, 'schedule' | 'schedule_enabled' | 'schedule_timezone'>;
type Frequency = 'daily' | 'weekly' | 'custom';

function readPreset(expression: string): { frequency: Frequency; time: string; day: string } {
  const match = /^(\d{1,2}) (\d{1,2}) \* \* ([0-6]|\*)$/.exec(expression.trim().replace(/\s+/g, ' '));
  if (match && Number(match[1]) < 60 && Number(match[2]) < 24) {
    return {
      frequency: match[3] === '*' ? 'daily' : 'weekly',
      time: `${match[2].padStart(2, '0')}:${match[1].padStart(2, '0')}`,
      day: match[3] === '*' ? '1' : match[3],
    };
  }
  return { frequency: expression === 'manual' ? 'daily' : 'custom', time: '09:00', day: '1' };
}

function toCron(time: string, day: string) {
  const [hour, minute] = time.split(':').map(Number);
  return `${minute} ${hour} * * ${day}`;
}

function useSchedulePreview({ schedule, schedule_enabled, schedule_timezone }: Schedule) {
  const [preview, setPreview] = useState<{
    schedule: string;
    zone: string;
    dates: string[];
    error: 'invalid' | 'unavailable' | null;
  } | null>(null);
  useEffect(() => {
    if (!schedule_enabled) {
      setPreview(null);
      return;
    }
    const controller = new AbortController();
    async function refresh() {
      try {
        const dates = await api.previewSchedule(schedule, schedule_timezone, controller.signal);
        if (!controller.signal.aborted) {
          setPreview({ schedule, zone: schedule_timezone, dates, error: null });
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setPreview({
            schedule, zone: schedule_timezone, dates: [],
            error: error instanceof ApiError && [400, 422].includes(error.status)
              ? 'invalid'
              : 'unavailable',
          });
        }
      }
    }
    const debounce = window.setTimeout(refresh, 250);
    const timer = window.setInterval(refresh, 15_000);
    return () => {
      controller.abort();
      window.clearTimeout(debounce);
      window.clearInterval(timer);
    };
  }, [schedule_enabled, schedule, schedule_timezone]);
  return schedule_enabled && preview?.schedule === schedule && preview.zone === schedule_timezone
    ? preview
    : null;
}

function formatDate(date: string, zone: string, lang: string) {
  try {
    return new Date(date).toLocaleString(lang, {
      timeZone: zone,
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      weekday: 'short',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return date;
  }
}

function weekdayName(day: number, lang: string) {
  return new Date(Date.UTC(2024, 0, 7 + day)).toLocaleDateString(lang, {
    weekday: 'long',
    timeZone: 'UTC',
  });
}

export function JobScheduleFields({
  value,
  params,
  onChange,
}: {
  value: Schedule;
  params: JobParam[];
  onChange: (value: Partial<Schedule>) => void;
}) {
  const t = useT();
  const lang = useStore((s) => s.lang);
  const id = useId();
  const preset = readPreset(value.schedule);
  const [frequency, setFrequency] = useState<Frequency>(preset.frequency);
  const [zones, setZones] = useState<string[]>([]);
  const preview = useSchedulePreview(value);
  const enabled = value.schedule_enabled;
  const missing = params.filter((param) => param.default === null).map((param) => param.name);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    api.scheduleTimezones(controller.signal).then(setZones).catch(() => {});
    return () => controller.abort();
  }, [enabled]);

  return (
    <div className="col" style={{ gap: 8 }}>
      <label htmlFor={`${id}-mode`}>{t.schedule_mode}</label>
      <select
        className="select"
        id={`${id}-mode`}
        value={enabled ? 'scheduled' : 'manual'}
        onChange={(event) => {
          const activate = event.target.value === 'scheduled';
          onChange({
            schedule_enabled: activate,
            schedule: activate && value.schedule === 'manual' ? toCron('09:00', '*') : value.schedule,
          });
        }}
      >
        <option value="manual">{t.schedule_manual}</option>
        <option value="scheduled">{t.schedule_enabled}</option>
      </select>
      {!enabled && value.schedule !== 'manual' && (
        <span className="mono-s dim">{t.schedule_saved} <code>{value.schedule}</code></span>
      )}
      {enabled && (
        <>
          <label htmlFor={`${id}-frequency`}>{t.schedule_frequency}</label>
          <select
            className="select"
            id={`${id}-frequency`}
            value={frequency}
            onChange={(event) => {
              const next = event.target.value as Frequency;
              setFrequency(next);
              if (next !== 'custom') {
                onChange({ schedule: toCron(preset.time, next === 'daily' ? '*' : preset.day) });
              }
            }}
          >
            <option value="daily">{t.schedule_daily}</option>
            <option value="weekly">{t.schedule_weekly}</option>
            <option value="custom">{t.schedule_custom}</option>
          </select>
          {frequency === 'custom' ? (
            <>
              <label htmlFor={`${id}-cron`}>{t.schedule_cron}</label>
              <input
                id={`${id}-cron`}
                className="input mono sm"
                value={value.schedule}
                placeholder="0 9 * * MON"
                maxLength={100}
                onChange={(event) => onChange({ schedule: event.target.value })}
              />
              <span className="mono-s dim">{t.help_job_schedule}</span>
            </>
          ) : (
            <>
              {frequency === 'weekly' && (
                <>
                  <label htmlFor={`${id}-day`}>{t.schedule_weekday}</label>
                  <select
                    className="select"
                    id={`${id}-day`}
                    value={preset.day}
                    onChange={(event) => onChange({ schedule: toCron(preset.time, event.target.value) })}
                  >
                    {[1, 2, 3, 4, 5, 6, 0].map((day) => (
                      <option key={day} value={day}>{weekdayName(day, lang)}</option>
                    ))}
                  </select>
                </>
              )}
              <label htmlFor={`${id}-time`}>{t.schedule_time}</label>
              <input
                type="time"
                id={`${id}-time`}
                className="input sm"
                value={preset.time}
                onChange={(event) => {
                  if (event.target.value) {
                    onChange({
                      schedule: toCron(event.target.value, frequency === 'daily' ? '*' : preset.day),
                    });
                  }
                }}
              />
            </>
          )}
          <label htmlFor={`${id}-zone`}>{t.schedule_timezone}</label>
          <input
            id={`${id}-zone`}
            className="input mono sm"
            list={`${id}-zones`}
            value={value.schedule_timezone}
            maxLength={100}
            onChange={(event) => onChange({ schedule_timezone: event.target.value })}
          />
          <datalist id={`${id}-zones`}>
            {zones.map((zone) => <option key={zone} value={zone} />)}
          </datalist>
          <span className="mono-s dim">{t.schedule_policy}</span>
          {missing.length > 0 && (
            <span role="alert" className="mono-s" style={{ color: 'var(--err)' }}>
              {t.schedule_missing_defaults(missing.join(', '))}
            </span>
          )}
          <div aria-live="polite">
            {preview?.error ? (
              <span className="mono-s" style={{ color: 'var(--err)' }}>
                {preview.error === 'invalid' ? t.schedule_invalid : t.schedule_preview_error}
              </span>
            ) : preview ? (
              <>
                <div>{t.schedule_next_three}</div>
                <ol className="mono-s" style={{ margin: '4px 0', paddingInlineStart: 20 }}>
                  {preview.dates.map((date) => (
                    <li key={date}>{formatDate(date, value.schedule_timezone, lang)}</li>
                  ))}
                </ol>
              </>
            ) : (
              <span className="mono-s dim">{t.schedule_preview_loading}</span>
            )}
          </div>
        </>
      )}
    </div>
  );
}

export function JobScheduleSummary({ job }: { job: Job }) {
  const t = useT();
  const lang = useStore((s) => s.lang);
  const preview = useSchedulePreview(job);
  const preset = readPreset(job.schedule);
  const pattern = preset.frequency === 'daily'
    ? `${t.schedule_daily} ${preset.time}`
    : preset.frequency === 'weekly'
      ? `${t.schedule_weekly} ${weekdayName(Number(preset.day), lang)} ${preset.time}`
      : job.schedule;

  return (
    <>
      <div className="k">{t.schedule_mode}</div>
      <div className="v">{job.schedule_enabled ? t.schedule_enabled : t.schedule_manual}</div>
      {job.schedule_enabled && (
        <>
          <div className="k">{t.schedule_frequency}</div>
          <div className="v">{pattern}</div>
          <div className="k">{t.schedule_timezone}</div>
          <div className="v">{job.schedule_timezone}</div>
          <div className="k">{t.schedule_next}</div>
          <div className="v">
            {preview?.dates[0]
              ? formatDate(preview.dates[0], job.schedule_timezone, lang)
              : preview?.error ? t.schedule_preview_error : t.schedule_preview_loading}
          </div>
        </>
      )}
    </>
  );
}
