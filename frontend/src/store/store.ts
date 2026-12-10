import { create } from 'zustand';
import { persist } from 'zustand/middleware';

import { ApiError, api, Artifact, AuditEvent, Job, Key, Run, RunStep } from '../api/client';
import { subscribeRun } from '../api/sse';
import { Lang, translations } from '../i18n/translations';

export type Screen =
  | 'dashboard'
  | 'detail'
  | 'builder'
  | 'monitor'
  | 'logs'
  | 'artifacts'
  | 'audit'
  | 'mcp'
  | 'account';

export type Toast = { id: string; msg: string; kind: 'ok' | 'err' | 'info' };

export type RunPrompt = { jobId: string; initial: Record<string, string> };

type LiveRun = {
  id: number;
  job: string;
  order: string[];
  stepStates: Record<string, { state: string; elapsed: number; logs: { ts: string; lvl: string; text: string }[] }>;
  currentIdx: number;
  dur: number;
  status: 'RUNNING' | 'SUCCESS' | 'FAILED' | 'TIMEOUT';
};

type State = {
  screen: Screen;
  selectedJobId: string | null;
  selectedRunId: number | null;
  selectedArtifactId: number | null;

  jobs: Job[];
  runs: Run[];
  artifacts: Artifact[];
  audit: AuditEvent[];
  keys: Key[];

  liveRun: LiveRun | null;
  /** Open while the operator fills in a Job's run params before triggering. */
  runPrompt: RunPrompt | null;
  toasts: Toast[];
  lang: Lang;
  canManage: boolean;

  setScreen: (s: Screen) => void;
  setSelectedJobId: (id: string | null) => void;
  setSelectedRunId: (id: number | null) => void;
  setSelectedArtifactId: (id: number | null) => void;
  setLang: (l: Lang) => void;

  refreshJobs: () => Promise<unknown>;
  refreshRuns: () => Promise<unknown>;
  refreshArtifacts: () => Promise<unknown>;
  refreshAudit: () => Promise<unknown>;
  refreshKeys: () => Promise<unknown>;
  refreshAll: () => Promise<unknown>;

  /** Without `params`, a Job that declares params opens the prompt instead. */
  startRun: (jobId: string, params?: Record<string, string>) => Promise<void>;
  /** Open the prompt with `initial` values over the Job's defaults (re-run). */
  promptRun: (jobId: string, initial?: Record<string, string>) => void;
  closeRunPrompt: () => void;
  cancelRun: (runId?: number) => Promise<void>;
  deleteJob: (jobId: string) => Promise<void>;

  pushToast: (msg: string, kind?: Toast['kind']) => void;
  dismissToast: (id: string) => void;
};

/** Surface the backend's structured error body — an artifact that is missing,
 *  still scanning, or bound to the wrong alias arrives as {error, message},
 *  and "HTTP 404" alone would not tell the operator which artifact failed. */
function describeError(e: unknown): string {
  if (e instanceof ApiError) {
    // ApiError.detail holds the whole parsed body, and FastAPI nests
    // HTTPException(detail=…) one level deep as {"detail": …}. Unwrap that level
    // before reading `error`, or the structured message is never seen.
    const body = e.detail;
    const d = (
      body && typeof body === 'object' && 'detail' in body
        ? (body as { detail: unknown }).detail
        : body
    ) as { error?: string; message?: string } | string | undefined;
    if (d && typeof d === 'object' && d.error) {
      return d.message ? `${d.error}: ${d.message}` : d.error;
    }
    return typeof d === 'string' && d ? d : e.message;
  }
  return e instanceof Error ? e.message : String(e);
}

function detectInitialLang(): Lang {
  if (typeof navigator === 'undefined') return 'ko';
  const languages = [...(navigator.languages || []), navigator.language]
    .filter(Boolean)
    .map((lang) => lang.toLowerCase());
  return languages.some((lang) => lang === 'ko' || lang.startsWith('ko-')) ? 'ko' : 'en';
}

let activeRunStreamId: number | null = null;
let closeActiveRunStream: (() => void) | null = null;

function replaceActiveRunStream(runId: number, close: () => void) {
  closeActiveRunStream?.();
  activeRunStreamId = runId;
  closeActiveRunStream = close;
}

function closeRunStream(runId: number) {
  if (activeRunStreamId !== runId) return;
  closeActiveRunStream?.();
  activeRunStreamId = null;
  closeActiveRunStream = null;
}

function finishedRunUpdate(state: State, run: Run): Partial<State> {
  const runs = [...state.runs.filter((entry) => entry.id !== run.id), run]
    .sort((a, b) => b.id - a.id)
    .slice(0, 50);
  if (state.liveRun?.id !== run.id) return { runs };
  closeRunStream(run.id);
  return { runs, liveRun: null, selectedRunId: run.id };
}

export const useStore = create<State>()(
  persist(
    (set, get) => ({
      screen: 'dashboard',
      selectedJobId: null,
      selectedRunId: null,
      selectedArtifactId: null,

      jobs: [],
      runs: [],
      artifacts: [],
      audit: [],
      keys: [],

      liveRun: null,
      runPrompt: null,
      toasts: [],
      lang: detectInitialLang(),

      canManage: true,
      setScreen: (s) => set({ screen: s }),
      setSelectedJobId: (id) => set({ selectedJobId: id }),
      setSelectedRunId: (id) => set({ selectedRunId: id }),
      setSelectedArtifactId: (id) => set({ selectedArtifactId: id }),
      setLang: (l) => set({ lang: l }),

      refreshJobs: async () => set({ jobs: await api.listJobs() }),
      refreshRuns: async () => set({ runs: await api.listRuns({ limit: 50 }) }),
      refreshArtifacts: async () => set({ artifacts: await api.listArtifacts() }),
      refreshAudit: async () => set({ audit: await api.listAudit({ limit: 200 }) }),
      refreshKeys: async () => set({ keys: await api.listKeys() }),
      refreshAll: async () => {
        const [jobs, runs, artifacts, audit, keys] = await Promise.all([
          api.listJobs(),
          api.listRuns({ limit: 50 }),
          api.listArtifacts(),
          api.listAudit({ limit: 200 }),
          get().canManage ? api.listKeys() : Promise.resolve([]),
        ]);
        set({ jobs, runs, artifacts, audit, keys });
      },

      pushToast: (msg, kind = 'ok') => {
        const id = Math.random().toString(36).slice(2);
        set({ toasts: [...get().toasts, { id, msg, kind }] });
        setTimeout(() => get().dismissToast(id), 3500);
      },
      dismissToast: (id) => set({ toasts: get().toasts.filter((t) => t.id !== id) }),

      promptRun: (jobId, initial = {}) => {
        const declared = get().jobs.find((j) => j.id === jobId)?.params ?? [];
        const values: Record<string, string> = {};
        // Only declared names: a re-run of an older run must not carry a param
        // the Job has since dropped, which the backend rejects as UNKNOWN_PARAM.
        for (const p of declared) values[p.name] = initial[p.name] ?? p.default ?? '';
        set({ runPrompt: { jobId, initial: values } });
      },
      closeRunPrompt: () => set({ runPrompt: null }),

      startRun: async (jobId: string, params?: Record<string, string>) => {
        if (params === undefined && (get().jobs.find((j) => j.id === jobId)?.params?.length ?? 0) > 0) {
          get().promptRun(jobId);
          return;
        }
        try {
          const run = await api.startRun(jobId, params ? { params } : {});
          const live: LiveRun = {
            id: run.id,
            job: run.job_id,
            order: run.order,
            stepStates: Object.fromEntries(
              run.order.map((id) => [id, { state: 'PENDING', elapsed: 0, logs: [] }])
            ),
            currentIdx: 0,
            dur: 0,
            status: 'RUNNING',
          };
          set({ liveRun: live, runPrompt: null });
          get().pushToast(translations[get().lang].toast_run_started(run.id));

          let checkingStatus = false;
          const checkStatus = async () => {
            if (checkingStatus || get().liveRun?.id !== run.id) return;
            checkingStatus = true;
            try {
              const current = await api.getRun(run.id);
              if (current.status === 'RUNNING' || get().liveRun?.id !== run.id) return;
              set((state) => finishedRunUpdate(state, current));
              get().pushToast(
                translations[get().lang].toast_run_done(current.id, current.status),
                current.status === 'SUCCESS' ? 'ok' : 'err'
              );
              void get().refreshAudit().catch(() => {});
            } catch {
              // A later reconnect or finish event can still update the Run.
            } finally {
              checkingStatus = false;
            }
          };

          const close = subscribeRun(run.id, (ev) => {
            const cur = get().liveRun;
            if (ev.event === 'run.finished') {
              const status = (ev.data.status || 'SUCCESS') as LiveRun['status'];
              closeRunStream(run.id);
              if (cur?.id === run.id) {
                set({
                  liveRun: null,
                  selectedRunId: run.id,
                });
                get().pushToast(
                  translations[get().lang].toast_run_done(run.id, status),
                  status === 'SUCCESS' ? 'ok' : 'err'
                );
              }
              get().refreshRuns();
              get().refreshAudit();
              return;
            }
            if (!cur || cur.id !== run.id) return;
            if (ev.event === 'step.started') {
              const next = { ...cur, stepStates: { ...cur.stepStates } };
              next.currentIdx = cur.order.indexOf(ev.data.step_id);
              next.stepStates[ev.data.step_id] = {
                ...(next.stepStates[ev.data.step_id] || { state: 'PENDING', elapsed: 0, logs: [] }),
                state: 'RUNNING',
              };
              set({ liveRun: next });
            } else if (ev.event === 'step.log') {
              const next = { ...cur, stepStates: { ...cur.stepStates } };
              const s = { ...(next.stepStates[ev.data.step_id] || { state: 'RUNNING', elapsed: 0, logs: [] }) };
              s.logs = [...s.logs, { ts: ev.data.ts, lvl: ev.data.lvl, text: ev.data.text }];
              next.stepStates[ev.data.step_id] = s;
              set({ liveRun: next });
            } else if (ev.event === 'step.finished') {
              const next = { ...cur, stepStates: { ...cur.stepStates } };
              const s = { ...(next.stepStates[ev.data.step_id] || { state: 'RUNNING', elapsed: 0, logs: [] }) };
              s.state = ev.data.state;
              s.elapsed = ev.data.elapsed_sec;
              next.stepStates[ev.data.step_id] = s;
              set({ liveRun: next });
            }
          }, checkStatus);
          replaceActiveRunStream(run.id, close);
        } catch (e: unknown) {
          get().pushToast(translations[get().lang].toast_run_start_fail(describeError(e)), 'err');
        }
      },

      cancelRun: async (runId?: number) => {
        const live = get().liveRun;
        const targetId = runId ?? live?.id;
        if (!targetId) return;
        try {
          await api.cancelRun(targetId);
          if (get().liveRun?.id === targetId) {
            closeRunStream(targetId);
            set({ liveRun: null, selectedRunId: targetId });
          }
          get().pushToast(translations[get().lang].toast_run_cancelled, 'err');
          get().refreshRuns();
          get().refreshAudit();
        } catch (e) {
          if (e instanceof ApiError && e.status === 404) {
            const run = await api.getRun(targetId).catch(() => null);
            if (run && run.status !== 'RUNNING') {
              const current = get().liveRun;
              set((state) => finishedRunUpdate(state, run));
              if (live?.id !== targetId || current?.id === targetId) {
                get().pushToast(translations[get().lang].toast_run_already_finished, 'info');
              }
              void get().refreshAudit().catch(() => {});
              return;
            }
          }
          const msg = e instanceof Error ? e.message : String(e);
          get().pushToast(translations[get().lang].toast_run_cancel_fail(msg), 'err');
        }
      },

      deleteJob: async (jobId: string) => {
        if (get().liveRun?.job === jobId) {
          get().pushToast(translations[get().lang].toast_job_delete_running, 'err');
          return;
        }
        try {
          await api.deleteJob(jobId);
          set({
            jobs: get().jobs.filter((j) => j.id !== jobId),
            runs: get().runs.filter((r) => r.job_id !== jobId),
            selectedJobId: null,
            selectedRunId: null,
            screen: 'dashboard',
          });
          get().pushToast(translations[get().lang].toast_job_deleted(jobId));
          get().refreshJobs();
          get().refreshRuns();
          get().refreshAudit();
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          get().pushToast(translations[get().lang].toast_job_delete_fail(msg), 'err');
        }
      },
    }),
    {
      name: 'taskflow-ui',
      partialize: (s) => ({
        screen: s.screen,
        selectedJobId: s.selectedJobId,
        selectedRunId: s.selectedRunId,
        selectedArtifactId: s.selectedArtifactId,
        lang: s.lang,
      }),
    }
  )
);

export type StepState = RunStep['state'];
