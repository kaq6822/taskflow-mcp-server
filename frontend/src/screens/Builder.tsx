import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { ApiError, ConsumesArtifact, JobParam, Step, api } from '../api/client';
import { isCommandArray } from '../api/command';
import { JobScheduleFields } from '../components/JobSchedule';
import { DagView } from '../components/dag/WorkflowViz';
import { useT } from '../i18n/useT';
import { useStore } from '../store/store';
import { YamlRender } from './JobDetail';

type View = 'canvas' | 'yaml' | 'form';

type Draft = {
  id: string;
  name: string;
  description: string;
  owner: string;
  tags: string[];
  schedule: string;
  schedule_enabled: boolean;
  schedule_timezone: string;
  timeout: number;
  concurrency: number;
  on_failure: 'STOP' | 'CONTINUE' | 'RETRY' | 'ROLLBACK';
  consumes_artifacts: ConsumesArtifact[];
  params: JobParam[];
  steps: Step[];
};

const EMPTY: Draft = {
  id: '',
  name: '',
  description: '',
  owner: 'admin',
  tags: [],
  schedule: 'manual',
  schedule_enabled: false,
  schedule_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  timeout: 600,
  concurrency: 1,
  on_failure: 'STOP',
  consumes_artifacts: [],
  params: [],
  steps: [
    { id: 'greet', cmd: ['echo', 'hello from taskflow'], timeout: 10, on_failure: 'STOP', deps: [] },
  ],
};

export function Builder() {
  const t = useT();
  const selectedJobId = useStore((s) => s.selectedJobId);
  const jobs = useStore((s) => s.jobs);
  const setSelectedJobId = useStore((s) => s.setSelectedJobId);
  const refreshJobs = useStore((s) => s.refreshJobs);
  const setScreen = useStore((s) => s.setScreen);
  const pushToast = useStore((s) => s.pushToast);

  const existing = selectedJobId ? jobs.find((j) => j.id === selectedJobId) : null;

  const [draft, setDraft] = useState<Draft>(
    existing
      ? {
          id: existing.id,
          name: existing.name,
          description: existing.description,
          owner: existing.owner,
          tags: existing.tags,
          schedule: existing.schedule,
          schedule_enabled: existing.schedule_enabled,
          schedule_timezone: existing.schedule_timezone,
          timeout: existing.timeout,
          concurrency: existing.concurrency,
          on_failure: existing.on_failure as Draft['on_failure'],
          consumes_artifacts: existing.consumes_artifacts ?? [],
          params: existing.params ?? [],
          steps: existing.steps,
        }
      : EMPTY
  );
  const [view, setView] = useState<View>('canvas');
  const [selStep, setSelStep] = useState<string | null>(draft.steps[0]?.id ?? null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (existing) {
      setDraft({
        id: existing.id,
        name: existing.name,
        description: existing.description,
        owner: existing.owner,
        tags: existing.tags,
        schedule: existing.schedule,
        schedule_enabled: existing.schedule_enabled,
        schedule_timezone: existing.schedule_timezone,
        timeout: existing.timeout,
        concurrency: existing.concurrency,
        on_failure: existing.on_failure as Draft['on_failure'],
        consumes_artifacts: existing.consumes_artifacts ?? [],
        params: existing.params ?? [],
        steps: existing.steps,
      });
    } else {
      setDraft(EMPTY);
    }
    setDirty(false);
  }, [selectedJobId]);

  const step = draft.steps.find((s) => s.id === selStep) || draft.steps[0];

  const validation = useMemo(() => validateDraft(draft, t, !!existing), [draft, t, existing]);

  const save = async () => {
    if (!validation.ok) {
      pushToast(t.toast_validation_fail(validation.errors[0]), 'err');
      return;
    }
    setSaving(true);
    try {
      if (existing) {
        await api.updateJob(existing.id, draft);
        pushToast(t.toast_save_ok);
      } else {
        const created = await api.createJob(draft);
        setSelectedJobId(created.id);
        pushToast(t.toast_job_created);
      }
      await refreshJobs();
      setDirty(false);
    } catch (e) {
      if (e instanceof ApiError) {
        pushToast(t.toast_save_fail(JSON.stringify(e.detail)), 'err');
      } else {
        pushToast(t.toast_save_fail(String(e)), 'err');
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      <div className="page-head">
        <h1>{draft.id || t.new_job_title}</h1>
        <span className="sub">Workflow editor</span>
        {dirty && <span className="chip warn">unsaved</span>}
        <div
          className="tabs"
          style={{ marginLeft: 16, marginBottom: -15, borderBottom: 'none', background: 'transparent' }}
        >
          {(['canvas', 'yaml', 'form'] as const).map((k) => (
            <div key={k} className={`tab ${view === k ? 'active' : ''}`} onClick={() => setView(k)}>
              {k}
            </div>
          ))}
        </div>
        <div className="spacer" />
        <button className="btn ghost sm" onClick={() => setScreen(existing ? 'detail' : 'dashboard')}>
          {t.btn_back}
        </button>
        <button className="btn primary sm" onClick={save} disabled={saving}>
          {saving ? t.saving : t.save}
        </button>
      </div>

      {view === 'canvas' && (
        <CanvasView
          draft={draft}
          setDraft={(u) => {
            setDraft(u);
            setDirty(true);
          }}
          step={step}
          selStep={selStep}
          setSelStep={setSelStep}
          isExisting={!!existing}
        />
      )}
      {view === 'yaml' && (
        <YamlView
          draft={draft}
          validation={validation}
        />
      )}
      {view === 'form' && (
        <FormView
          draft={draft}
          setDraft={(u) => {
            setDraft(u);
            setDirty(true);
          }}
          step={step}
          selStep={selStep}
          setSelStep={setSelStep}
          isExisting={!!existing}
        />
      )}
    </div>
  );
}

type ValidationResult = { ok: boolean; errors: string[] };
function validateDraft(
  d: Draft,
  t: ReturnType<typeof useT>,
  isExisting: boolean
): ValidationResult {
  const errs: string[] = [];
  const stateCommands = new Set(['cd', 'pushd', 'popd']);
  if (!isExisting && !/^[a-z][a-z0-9-]{1,}$/.test(d.id)) errs.push(t.err_id_format);
  if (!d.name) errs.push(t.err_name_required);
  if (d.schedule_enabled) {
    const missing = d.params.filter((param) => param.default === null).map((param) => param.name);
    if (missing.length) errs.push(t.schedule_missing_defaults(missing.join(', ')));
    if (d.schedule.trim().split(/\s+/).length !== 5 || !d.schedule_timezone.trim()) {
      errs.push(t.schedule_invalid);
    }
  }

  // Mirrors backend/app/services/artifacts.py validate_consumes so the panel
  // flags a bad alias before the save round-trip.
  const aliases = new Set<string>();
  for (const c of d.consumes_artifacts) {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(c.alias)) errs.push(t.err_alias_format(c.alias));
    else if (aliases.has(c.alias.toUpperCase())) errs.push(t.err_alias_dup(c.alias));
    aliases.add(c.alias.toUpperCase());
    // The alphabet alone would let `a..b` through, which _validate_component
    // rejects with a separate `".." in value` check.
    if (!/^[A-Za-z0-9._-]+$/.test(c.name) || c.name.includes('..'))
      errs.push(t.err_artifact_name_format(c.name));
  }

  // Mirrors backend/app/services/params.py validate_params. Patterns are
  // Python regexes, so they are left to the backend rather than compiled here.
  const paramNames = new Set<string>();
  for (const p of d.params) {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(p.name)) errs.push(t.err_param_format(p.name));
    else if (paramNames.has(p.name.toUpperCase())) errs.push(t.err_param_dup(p.name));
    paramNames.add(p.name.toUpperCase());
  }

  const ids = new Set<string>();
  for (const s of d.steps) {
    if (!s.id) errs.push(t.err_step_id_required);
    else if (ids.has(s.id)) errs.push(t.err_step_id_dup(s.id));
    ids.add(s.id);
    if (!isCommandArray(s.cmd) || s.cmd.length === 0) {
      errs.push(`${s.id}: ${t.invalid_command}`);
    } else {
      const head = s.cmd[0].split('/').filter(Boolean).at(-1);
      if (head && stateCommands.has(head)) errs.push(t.err_state_command(head));
    }
    if (s.cwd !== undefined && s.cwd !== null && !s.cwd.trim()) errs.push(`${s.id}: cwd must be non-empty`);
    for (const field of ['success_contains', 'failure_contains'] as const) {
      const patterns = s[field] || [];
      if (!Array.isArray(patterns) || patterns.some((p) => typeof p !== 'string' || !p)) {
        errs.push(`${s.id}: ${field} must be non-empty strings`);
      }
    }
  }
  for (const s of d.steps) {
    for (const dep of s.deps || []) {
      if (dep === s.id) {
        errs.push(t.err_dep_self_ref(s.id));
      } else if (!ids.has(dep)) {
        errs.push(t.err_dep_unknown(s.id, dep));
      }
    }
  }

  // Cycle detection — mirrors backend/app/engine/dag.py DFS coloring so the
  // validation panel flags cycles before the save round-trip.
  const byId: Record<string, Step> = Object.fromEntries(d.steps.map((s) => [s.id, s]));
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color: Record<string, number> = {};
  for (const s of d.steps) color[s.id] = WHITE;
  let cycleReported = false;
  const visit = (sid: string, stack: string[]): boolean => {
    if (cycleReported) return true;
    if (color[sid] === GRAY) {
      const start = stack.indexOf(sid);
      const path = [...stack.slice(start), sid].join(' → ');
      errs.push(t.err_dep_cycle(path));
      cycleReported = true;
      return true;
    }
    if (color[sid] === BLACK) return false;
    color[sid] = GRAY;
    stack.push(sid);
    for (const dep of byId[sid]?.deps || []) {
      if (!byId[dep] || dep === sid) continue;
      if (visit(dep, stack)) return true;
    }
    stack.pop();
    color[sid] = BLACK;
    return false;
  };
  for (const s of d.steps) {
    if (color[s.id] === WHITE && visit(s.id, [])) break;
  }

  return { ok: errs.length === 0, errors: errs };
}

function FieldLabel({
  children,
  help,
  required = false,
}: {
  children: ReactNode;
  help: string;
  required?: boolean;
}) {
  return (
    <label className="field-label">
      <span>
        {children}
        {required && <span className="req" aria-label="required">*</span>}
      </span>
      <HelpTooltip content={help} />
    </label>
  );
}

type TooltipPosition = {
  left: number;
  top: number;
  width: number;
  placement: 'top' | 'bottom';
};

function HelpTooltip({ content }: { content: string }) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<TooltipPosition | null>(null);

  useLayoutEffect(() => {
    if (!open) return;

    const updatePosition = () => {
      const anchor = anchorRef.current;
      if (!anchor) return;

      const rect = anchor.getBoundingClientRect();
      const margin = 12;
      const width = Math.max(180, Math.min(280, window.innerWidth - margin * 2));
      const minLeft = margin + width / 2;
      const maxLeft = window.innerWidth - margin - width / 2;
      const center = rect.left + rect.width / 2;
      const left = Math.min(Math.max(center, minLeft), maxLeft);
      const spaceBelow = window.innerHeight - rect.bottom;
      const placement = spaceBelow < 150 && rect.top > spaceBelow ? 'top' : 'bottom';
      const top = placement === 'bottom' ? rect.bottom + 8 : rect.top - 8;

      setPosition({ left, top, width, placement });
    };

    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, content]);

  const tooltip =
    open && position && typeof document !== 'undefined'
      ? createPortal(
          <div
            className={`field-tooltip ${position.placement}`}
            role="tooltip"
            style={{
              left: position.left,
              top: position.top,
              width: position.width,
            }}
          >
            {content}
          </div>,
          document.body
        )
      : null;

  return (
    <>
      <span
        ref={anchorRef}
        className="field-help"
        tabIndex={0}
        aria-label={content}
        onMouseEnter={() => setOpen(true)}
        onMouseLeave={() => setOpen(false)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
      >
        ?
      </span>
      {tooltip}
    </>
  );
}

function CanvasView({
  draft,
  setDraft,
  step,
  selStep,
  setSelStep,
  isExisting,
}: {
  draft: Draft;
  setDraft: (d: Draft) => void;
  step: Step;
  selStep: string | null;
  setSelStep: (id: string) => void;
  isExisting: boolean;
}) {
  const t = useT();
  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: '180px 1fr 320px',
        minHeight: 'calc(100vh - 96px)',
      }}
    >
      <div style={{ borderRight: '1px solid var(--line)', padding: 10, background: 'var(--bg-2)' }}>
        <div className="ctitle">{t.palette}</div>
        <button
          className="btn sm ghost"
          style={{ width: '100%', marginBottom: 4 }}
          onClick={() => {
            const newId = `step_${draft.steps.length + 1}`;
            setDraft({
              ...draft,
              steps: [
                ...draft.steps,
                { id: newId, cmd: ['echo', newId], timeout: 10, on_failure: 'STOP', deps: [] },
              ],
            });
            setSelStep(newId);
          }}
        >
          {t.add_step}
        </button>
      </div>
      <div style={{ padding: 14 }}>
        <DagView
          job={draft}
          selectedStep={selStep}
          onStepClick={(id) => setSelStep(id)}
        />
        <div className="mono-s dim" style={{ marginTop: 8 }}>
          {t.canvas_cmd_hint}
        </div>
      </div>
      <div
        style={{
          borderLeft: '1px solid var(--line)',
          padding: 12,
          background: 'var(--bg-2)',
          overflow: 'auto',
        }}
      >
        <Inspector draft={draft} setDraft={setDraft} step={step} setSelStep={setSelStep} />
        <div className="hr" />
        <MetaEditor draft={draft} setDraft={setDraft} isExisting={isExisting} />
      </div>
    </div>
  );
}

function Inspector({
  draft,
  setDraft,
  step,
  setSelStep,
}: {
  draft: Draft;
  setDraft: (d: Draft) => void;
  step: Step;
  setSelStep: (id: string) => void;
}) {
  const t = useT();
  const patch = (u: Partial<Step>) => {
    setDraft({ ...draft, steps: draft.steps.map((s) => (s.id === step.id ? { ...s, ...u } : s)) });
  };
  const deleteStep = () => {
    setDraft({
      ...draft,
      steps: draft.steps
        .filter((s) => s.id !== step.id)
        .map((s) => ({ ...s, deps: (s.deps || []).filter((d) => d !== step.id) })),
    });
  };
  const storedCmdText = JSON.stringify(step.cmd) ?? '';
  const [cmdText, setCmdText] = useState(storedCmdText);
  useEffect(() => setCmdText(storedCmdText), [step.id, storedCmdText]);
  const listText = (items: string[] | undefined) => (items || []).join('\n');
  const parseList = (value: string) =>
    value
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);

  return (
    <div>
      <div className="ctitle">Inspector · {step.id}</div>
      <div className="col" style={{ gap: 8 }}>
        <div>
          <FieldLabel help={t.help_step_id} required>
            ID
          </FieldLabel>
          <input
            className="input mono sm"
            value={step.id}
            onChange={(e) => {
              const newId = e.target.value;
              setDraft({
                ...draft,
                steps: draft.steps.map((s) =>
                  s.id === step.id ? { ...s, id: newId } : {
                    ...s,
                    deps: (s.deps || []).map((d) => (d === step.id ? newId : d)),
                  }
                ),
              });
              setSelStep(newId);
            }}
          />
        </div>
        <div>
          <FieldLabel help={t.help_step_cmd} required>
            Command (argv — shell=False)
          </FieldLabel>
          <input
            className="input mono sm"
            value={cmdText}
            onChange={(e) => setCmdText(e.target.value)}
            onBlur={() => {
              try {
                const parsed = JSON.parse(cmdText);
                if (Array.isArray(parsed)) patch({ cmd: parsed });
              } catch {
                setCmdText(storedCmdText);
              }
            }}
          />
        </div>
        <div className="split s2" style={{ gap: 8 }}>
          <div>
            <FieldLabel help={t.help_step_timeout}>Timeout (s)</FieldLabel>
            <input
              className="input mono sm"
              type="number"
              value={step.timeout}
              onChange={(e) => patch({ timeout: Number(e.target.value) })}
            />
          </div>
          <div>
            <FieldLabel help={t.help_step_on_failure}>On failure</FieldLabel>
            <select
              className="select"
              style={{ fontSize: 11 }}
              value={step.on_failure}
              onChange={(e) => patch({ on_failure: e.target.value as Step['on_failure'] })}
            >
              <option>STOP</option>
              <option>CONTINUE</option>
              <option>RETRY</option>
              <option>ROLLBACK</option>
            </select>
          </div>
        </div>
        <div>
          <FieldLabel help={t.help_step_cwd}>Working directory (cwd)</FieldLabel>
          <input
            className="input mono sm"
            value={step.cwd || ''}
            placeholder="default: TASKFLOW_STEP_CWD"
            onChange={(e) => patch({ cwd: e.target.value || null })}
          />
        </div>
        <div>
          <FieldLabel help={t.help_step_success_contains}>
            Success output contains (one per line)
          </FieldLabel>
          <textarea
            className="input mono sm"
            style={{ minHeight: 54, resize: 'vertical' }}
            value={listText(step.success_contains)}
            placeholder="Deploy complete"
            onChange={(e) => patch({ success_contains: parseList(e.target.value) })}
          />
        </div>
        <div>
          <FieldLabel help={t.help_step_failure_contains}>
            Failure output contains (one per line)
          </FieldLabel>
          <textarea
            className="input mono sm"
            style={{ minHeight: 54, resize: 'vertical' }}
            value={listText(step.failure_contains)}
            placeholder="ERROR"
            onChange={(e) => patch({ failure_contains: parseList(e.target.value) })}
          />
        </div>
        <div>
          <FieldLabel help={t.help_step_deps}>Depends on (comma-separated step ids)</FieldLabel>
          <input
            className="input mono sm"
            value={(step.deps || []).join(',')}
            onChange={(e) =>
              patch({
                deps: e.target.value
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean),
              })
            }
          />
        </div>
      </div>
      <div className="row" style={{ marginTop: 8 }}>
        <button className="btn sm danger" style={{ marginLeft: 'auto' }} onClick={deleteStep}>
          {t.delete_step}
        </button>
      </div>
    </div>
  );
}

function MetaEditor({
  draft,
  setDraft,
  isExisting,
}: {
  draft: Draft;
  setDraft: (d: Draft) => void;
  isExisting: boolean;
}) {
  const t = useT();
  const consumes = draft.consumes_artifacts;
  const patchConsume = (i: number, patch: Partial<ConsumesArtifact>) =>
    setDraft({
      ...draft,
      consumes_artifacts: consumes.map((c, j) => (j === i ? { ...c, ...patch } : c)),
    });
  const params = draft.params;
  const patchParam = (i: number, patch: Partial<JobParam>) =>
    setDraft({
      ...draft,
      params: params.map((p, j) => (j === i ? { ...p, ...patch } : p)),
    });
  return (
    <div>
      <div className="ctitle">{t.job_meta}</div>
      <div className="col" style={{ gap: 8 }}>
        <div>
          <FieldLabel help={t.help_job_id} required>
            ID (kebab-case)
          </FieldLabel>
          <input
            className="input mono sm"
            value={draft.id}
            onChange={(e) => setDraft({ ...draft, id: e.target.value })}
            disabled={isExisting}
            title={isExisting ? t.job_id_locked_hint : undefined}
          />
          {isExisting && (
            <div className="mono-s dim" style={{ marginTop: 4 }}>
              {t.job_id_locked_hint}
            </div>
          )}
        </div>
        <div>
          <FieldLabel help={t.help_job_name} required>
            Name
          </FieldLabel>
          <input
            className="input sm"
            value={draft.name}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          />
        </div>
        <div>
          <FieldLabel help={t.help_job_owner}>Owner</FieldLabel>
          <input
            className="input sm"
            value={draft.owner}
            onChange={(e) => setDraft({ ...draft, owner: e.target.value })}
          />
        </div>
        <JobScheduleFields
          key={draft.id}
          value={draft}
          params={draft.params}
          onChange={(patch) => setDraft({ ...draft, ...patch })}
        />
        <div className="split s2" style={{ gap: 8 }}>
          <div>
            <FieldLabel help={t.help_job_timeout}>Timeout (s)</FieldLabel>
            <input
              className="input mono sm"
              type="number"
              value={draft.timeout}
              onChange={(e) => setDraft({ ...draft, timeout: Number(e.target.value) })}
            />
          </div>
          <div>
            <FieldLabel help={t.help_job_concurrency}>Concurrency</FieldLabel>
            <input
              className="input mono sm"
              type="number"
              value={draft.concurrency}
              onChange={(e) => setDraft({ ...draft, concurrency: Number(e.target.value) })}
              disabled
              title={t.job_concurrency_locked_hint}
            />
          </div>
        </div>
        <div className="mono-s dim" style={{ marginTop: -4 }}>
          {t.job_concurrency_locked_hint}
        </div>
        <div>
          <FieldLabel help={t.help_job_on_failure}>On failure</FieldLabel>
          <select
            className="select"
            style={{ fontSize: 11 }}
            value={draft.on_failure}
            onChange={(e) => setDraft({ ...draft, on_failure: e.target.value as Draft['on_failure'] })}
          >
            <option>STOP</option>
            <option>CONTINUE</option>
            <option>RETRY</option>
            <option>ROLLBACK</option>
          </select>
        </div>
        <div>
          <FieldLabel help={t.help_job_tags}>Tags (comma)</FieldLabel>
          <input
            className="input mono sm"
            value={draft.tags.join(',')}
            onChange={(e) =>
              setDraft({ ...draft, tags: e.target.value.split(',').map((tg) => tg.trim()).filter(Boolean) })
            }
          />
        </div>
        <div>
          <FieldLabel help={t.help_job_consumes_artifacts}>
            Consumes artifacts (optional)
          </FieldLabel>
          <div className="col" style={{ gap: 6 }}>
            {consumes.map((c, i) => (
              <div key={i} style={{ display: 'flex', gap: 6 }}>
                <input
                  className="input mono sm"
                  style={{ flex: '0 0 32%' }}
                  placeholder={t.consumes_alias_ph}
                  value={c.alias}
                  onChange={(e) => patchConsume(i, { alias: e.target.value })}
                />
                <input
                  className="input mono sm"
                  style={{ flex: 1 }}
                  placeholder={t.consumes_name_ph}
                  value={c.name}
                  onChange={(e) => patchConsume(i, { name: e.target.value })}
                />
                <button
                  className="btn sm danger"
                  title={t.consumes_remove}
                  onClick={() =>
                    setDraft({
                      ...draft,
                      consumes_artifacts: consumes.filter((_, j) => j !== i),
                    })
                  }
                >
                  ×
                </button>
              </div>
            ))}
            <button
              className="btn sm"
              style={{ alignSelf: 'flex-start' }}
              onClick={() =>
                setDraft({
                  ...draft,
                  consumes_artifacts: [...consumes, { alias: '', name: '' }],
                })
              }
            >
              + {t.consumes_add}
            </button>
            {consumes.some((c) => c.alias.trim()) && (
              <div className="mono-s dim">
                {consumes
                  .filter((c) => c.alias.trim())
                  .map((c) => `ARTIFACT_${c.alias.toUpperCase()}_PATH`)
                  .join(' · ')}
              </div>
            )}
          </div>
        </div>
        <div>
          <FieldLabel help={t.help_job_params}>Run params (optional)</FieldLabel>
          <div className="col" style={{ gap: 6 }}>
            {params.map((p, i) => (
              <div key={i} style={{ display: 'flex', gap: 6 }}>
                <input
                  className="input mono sm"
                  style={{ flex: '0 0 28%' }}
                  placeholder={t.params_name_ph}
                  value={p.name}
                  onChange={(e) => patchParam(i, { name: e.target.value })}
                />
                <input
                  className="input mono sm"
                  style={{ flex: '0 0 28%' }}
                  placeholder={t.params_default_ph}
                  value={p.default ?? ''}
                  // Empty default = required at trigger time.
                  onChange={(e) =>
                    patchParam(i, { default: e.target.value.trim() ? e.target.value : null })
                  }
                />
                <input
                  className="input mono sm"
                  style={{ flex: 1 }}
                  placeholder={t.params_pattern_ph}
                  value={p.pattern ?? ''}
                  onChange={(e) => patchParam(i, { pattern: e.target.value || null })}
                />
                <button
                  className="btn sm danger"
                  title={t.consumes_remove}
                  onClick={() =>
                    setDraft({ ...draft, params: params.filter((_, j) => j !== i) })
                  }
                >
                  ×
                </button>
              </div>
            ))}
            <button
              className="btn sm"
              style={{ alignSelf: 'flex-start' }}
              onClick={() =>
                setDraft({
                  ...draft,
                  params: [...params, { name: '', default: null, pattern: null }],
                })
              }
            >
              + {t.params_add}
            </button>
            {params.some((p) => p.name.trim()) && (
              <div className="mono-s dim">
                {params
                  .filter((p) => p.name.trim())
                  .map((p) => `PARAM_${p.name.toUpperCase()}`)
                  .join(' · ')}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function YamlView({
  draft,
  validation,
}: {
  draft: Draft;
  validation: ValidationResult;
}) {
  const t = useT();
  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: '1fr 320px',
        minHeight: 'calc(100vh - 96px)',
      }}
    >
      <div style={{ padding: 14 }}>
        <div
          className="row"
          style={{ alignItems: 'center', gap: 8, marginBottom: 8 }}
        >
          <span className="chip">{t.yaml_readonly_badge}</span>
          <span className="mono-s dim">{t.yaml_readonly_hint}</span>
        </div>
        <div className="console" style={{ minHeight: 400 }}>
          <YamlRender job={draft as any} />
        </div>
      </div>
      <div style={{ borderLeft: '1px solid var(--line)', padding: 12, background: 'var(--bg-2)' }}>
        <div className="ctitle">{t.validation_panel}</div>
        {validation.ok ? (
          <div className="col mono-s" style={{ gap: 5 }}>
            <div>
              <span style={{ color: 'var(--ok)' }}>✓</span> {t.validation_unique_ids}
            </div>
            <div>
              <span style={{ color: 'var(--ok)' }}>✓</span> {t.validation_deps_valid}
            </div>
            <div>
              <span style={{ color: 'var(--ok)' }}>✓</span> {t.validation_argv}
            </div>
          </div>
        ) : (
          <div className="col mono-s" style={{ gap: 3, color: 'var(--err)' }}>
            {validation.errors.map((e, i) => (
              <div key={i}>
                <span>✗</span> {e}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function FormView({
  draft,
  setDraft,
  step,
  selStep,
  setSelStep,
  isExisting,
}: {
  draft: Draft;
  setDraft: (d: Draft) => void;
  step: Step;
  selStep: string | null;
  setSelStep: (id: string) => void;
  isExisting: boolean;
}) {
  const t = useT();
  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: '220px 1fr',
        minHeight: 'calc(100vh - 96px)',
      }}
    >
      <div style={{ borderRight: '1px solid var(--line)', padding: 10, background: 'var(--bg-2)' }}>
        <div className="ctitle">Steps</div>
        {draft.steps.map((st, i) => (
          <div
            key={st.id}
            onClick={() => setSelStep(st.id)}
            style={{
              padding: '6px 8px',
              borderRadius: 4,
              cursor: 'pointer',
              background: selStep === st.id ? 'var(--accent-soft)' : 'transparent',
              marginBottom: 2,
            }}
          >
            <div className="mono-s dim">{String(i + 1).padStart(2, '0')}</div>
            <div className="mono" style={{ fontSize: 11, fontWeight: 600 }}>
              {st.id}
            </div>
          </div>
        ))}
        <button
          className="btn sm ghost"
          style={{ marginTop: 8, width: '100%' }}
          onClick={() => {
            const newId = `step_${draft.steps.length + 1}`;
            setDraft({
              ...draft,
              steps: [
                ...draft.steps,
                { id: newId, cmd: ['echo', newId], timeout: 10, on_failure: 'STOP', deps: [] },
              ],
            });
            setSelStep(newId);
          }}
        >
          {t.add_step}
        </button>
      </div>
      <div style={{ padding: 18, maxWidth: 680 }}>
        <h2 style={{ margin: '0 0 16px', fontSize: 15, fontWeight: 600 }}>
          Step · <span className="mono">{step.id}</span>
        </h2>
        <Inspector draft={draft} setDraft={setDraft} step={step} setSelStep={setSelStep} />
        <div className="hr" />
        <MetaEditor draft={draft} setDraft={setDraft} isExisting={isExisting} />
      </div>
    </div>
  );
}
