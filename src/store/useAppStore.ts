/**
 * Global app store (Zustand).
 *
 * The store is a thin cache over `services/api.ts`: it holds the loaded
 * snapshot and exposes actions that call the API and then reconcile local
 * state. Screens read from here; they never touch the API directly for writes
 * that should update the UI.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';

import { applyLocale, deviceLocale, i18n, isSupported, type Locale } from '@/i18n';
import api, { type NewEvent, type NewPlan, type NewWorkout } from '@/services/api';
import * as auth from '@/services/auth';
import { USE_MOCK_API } from '@/services/config';
import { ApiError, getTokenSync, loadToken, setUnauthorizedHandler } from '@/services/session';
import type {
  Athlete,
  CoachAthlete,
  GarminMetrics,
  GarminStatus,
  GarminSyncResult,
  HuaweiStatus,
  HuaweiSyncResult,
  ID,
  ISODate,
  Message,
  MessageThread,
  RaceEvent,
  ThresholdValues,
  TrainingPlan,
  Workout,
} from '@/types/domain';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Map a raw backend Garmin error onto user-facing text and, where relevant,
 * a change to the MFA step:
 *   - `require` — the session died and Garmin has sent a fresh code
 *   - `clear`   — the MFA window closed; send the user back to the login form
 */
function garminMessage(e: unknown): { text: string; mfa: 'require' | 'clear' | null } {
  if (e instanceof ApiError) {
    const m = e.message.toLowerCase();
    if (m.includes('mfa_required')) {
      return { text: i18n.t('errors.sessionEnded'), mfa: 'require' };
    }
    if (m.includes('expired') || m.includes('was lost') || m.includes('start over')) {
      return { text: i18n.t('errors.windowClosed'), mfa: 'clear' };
    }
    if (e.status === 429) return { text: e.message, mfa: null }; // already readable
    if (m.includes('not_connected')) {
      return { text: i18n.t('errors.garminNotConnected'), mfa: null };
    }
  }
  return { text: errText(e), mfa: null };
}

/**
 * Map a raw backend Huawei error onto user-facing text. `reconnect` is true
 * when the stored Huawei authorization is dead and the user must link again.
 */
export function huaweiMessage(e: unknown): { text: string; reconnect: boolean } {
  if (e instanceof ApiError) {
    const m = e.message.toLowerCase();
    if (m.includes('huawei_reconnect_required')) {
      return { text: i18n.t('errors.huaweiReconnect'), reconnect: true };
    }
    if (m.includes('huawei_not_configured')) {
      return { text: i18n.t('errors.huaweiNotConfigured'), reconnect: false };
    }
    if (m.includes('huawei_not_connected')) {
      return { text: i18n.t('errors.huaweiNotConnected'), reconnect: false };
    }
    if (m.includes('huawei_forbidden')) {
      return { text: i18n.t('errors.huaweiForbidden'), reconnect: false };
    }
    if (e.status >= 500) return { text: i18n.t('errors.huaweiUnavailable'), reconnect: false };
  }
  // fetch rejects with a TypeError when the network is down or the request is aborted.
  if (e instanceof TypeError) return { text: i18n.t('errors.network'), reconnect: false };
  return { text: errText(e), reconnect: false };
}

interface SessionState {
  /** JWT (or the mock placeholder). `null` = signed out. */
  token: string | null;
  /** True once the initial token check has run — gate waits for this. */
  ready: boolean;
  /** Last auth error, for the login screen. */
  error: string | null;
  busy: boolean;
}

interface GarminState {
  /** Last fetched connection status. `null` until first load. */
  status: GarminStatus | null;
  /** Initial status fetch in flight. */
  loading: boolean;
  /** A connect / mfa / sync / disconnect call in flight. */
  busy: boolean;
  /** Backend needs an MFA code to finish connecting. */
  needsMfa: boolean;
  /** Summary of the last successful sync, for the result line. */
  lastSync: GarminSyncResult | null;
  /** Training metrics previewed from Garmin (before the athlete applies them). */
  metrics: GarminMetrics | null;
  error: string | null;
}

const INITIAL_GARMIN: GarminState = {
  status: null,
  loading: false,
  busy: false,
  needsMfa: false,
  lastSync: null,
  metrics: null,
  error: null,
};

interface HuaweiState {
  /** Last fetched connection status. `null` until first load. */
  status: HuaweiStatus | null;
  loading: boolean;
  /** A connect / sync / disconnect call in flight. */
  busy: boolean;
  lastSync: HuaweiSyncResult | null;
  /** Backend said the Huawei authorization is dead — show the reconnect prompt. */
  reconnect: boolean;
  error: string | null;
}

const INITIAL_HUAWEI: HuaweiState = {
  status: null,
  loading: false,
  busy: false,
  lastSync: null,
  reconnect: false,
  error: null,
};

interface CoachState {
  /** Roster of assignable athletes. Empty until `loadCoachAthletes` runs. */
  athletes: CoachAthlete[];
  loading: boolean;
  error: string | null;
}

const INITIAL_COACH: CoachState = { athletes: [], loading: false, error: null };

interface MessagesState {
  /** Conversation list, newest activity first. */
  threads: MessageThread[];
  /** Total unread across all threads — drives the tab badge. */
  unreadCount: number;
  loading: boolean;
  error: string | null;
}

const INITIAL_MESSAGES: MessagesState = {
  threads: [],
  unreadCount: 0,
  loading: false,
  error: null,
};

const LOCALE_KEY = 'endurancepace:locale';

interface AppState {
  hydrated: boolean;
  loading: boolean;
  error: string | null;

  /** Active UI language. Persisted; defaults to the device language. */
  locale: Locale;

  session: SessionState;

  athlete: Athlete | null;
  plans: TrainingPlan[];
  events: RaceEvent[];
  workouts: Workout[];
  garmin: GarminState;
  huawei: HuaweiState;
  coach: CoachState;
  messages: MessagesState;

  // locale
  initLocale: () => Promise<void>;
  setLocale: (locale: Locale) => Promise<void>;

  // auth
  initSession: () => Promise<void>;
  signIn: (email: string, password: string) => Promise<void>;
  signUp: (email: string, password: string, name?: string) => Promise<void>;
  signOut: () => Promise<void>;
  /** Permanently delete the account. Throws on a wrong password; signs out on success. */
  deleteAccount: (password: string) => Promise<void>;

  // lifecycle
  hydrate: () => Promise<void>;
  resetToSeed: () => Promise<void>;

  // athlete
  updateThresholds: (t: ThresholdValues) => Promise<void>;
  updateAthlete: (patch: Partial<Athlete>) => Promise<void>;

  // workouts
  createWorkout: (input: NewWorkout) => Promise<Workout>;
  updateWorkout: (id: ID, patch: Partial<Workout>) => Promise<void>;
  deleteWorkout: (id: ID) => Promise<void>;
  setWorkoutStatus: (id: ID, status: Workout['status']) => Promise<void>;
  scheduleFromTemplate: (templateId: ID, date: ISODate, planId?: ID | null) => Promise<Workout>;

  // plans
  createPlan: (input: NewPlan) => Promise<TrainingPlan>;
  updatePlan: (id: ID, patch: Partial<TrainingPlan>) => Promise<void>;
  deletePlan: (id: ID) => Promise<void>;

  // events
  createEvent: (input: NewEvent) => Promise<RaceEvent>;
  deleteEvent: (id: ID) => Promise<void>;

  // garmin
  loadGarminStatus: () => Promise<void>;
  garminConnect: (email: string, password: string) => Promise<void>;
  garminCompleteMfa: (code: string) => Promise<void>;
  garminDisconnect: () => Promise<void>;
  garminSync: (days?: number) => Promise<void>;
  garminFetchMetrics: () => Promise<void>;

  // huawei
  loadHuaweiStatus: () => Promise<void>;
  /** Returns Huawei's authorize URL to open, or `null` on error (see `huawei.error`). */
  huaweiConnect: (platform: 'native' | 'web') => Promise<string | null>;
  /** Activate the link from the callback's `claim`; `false` if it was rejected. */
  huaweiClaim: (claim: string) => Promise<boolean>;
  huaweiSync: (days?: number) => Promise<void>;
  huaweiDisconnect: () => Promise<void>;

  // coach
  loadCoachAthletes: () => Promise<void>;
  assignWorkoutTo: (athleteId: ID, input: NewWorkout) => Promise<Workout>;

  // messaging
  loadMessageThreads: () => Promise<void>;
  loadUnreadMessageCount: () => Promise<void>;
  sendMessage: (partnerId: ID, body: string) => Promise<Message>;
}

const upsert = <T extends { id: ID }>(list: T[], item: T): T[] => {
  const idx = list.findIndex((x) => x.id === item.id);
  if (idx < 0) return [...list, item];
  const next = list.slice();
  next[idx] = item;
  return next;
};

const EMPTY_DATA = {
  athlete: null,
  plans: [] as TrainingPlan[],
  events: [] as RaceEvent[],
  workouts: [] as Workout[],
  garmin: INITIAL_GARMIN,
  huawei: INITIAL_HUAWEI,
  coach: INITIAL_COACH,
  messages: INITIAL_MESSAGES,
  hydrated: false,
};

export const useAppStore = create<AppState>((set, get) => ({
  hydrated: false,
  loading: false,
  error: null,

  // Best guess before `initLocale` reads the saved preference.
  locale: deviceLocale(),

  session: { token: null, ready: false, error: null, busy: false },

  athlete: null,
  plans: [],
  events: [],
  workouts: [],
  garmin: INITIAL_GARMIN,
  huawei: INITIAL_HUAWEI,
  coach: INITIAL_COACH,
  messages: INITIAL_MESSAGES,

  initLocale: async () => {
    let locale: Locale = deviceLocale();
    try {
      const saved = await AsyncStorage.getItem(LOCALE_KEY);
      if (isSupported(saved)) locale = saved;
    } catch {
      // fall back to the device locale
    }
    applyLocale(locale);
    set({ locale });
  },

  setLocale: async (locale) => {
    applyLocale(locale);
    set({ locale });
    try {
      await AsyncStorage.setItem(LOCALE_KEY, locale);
    } catch {
      // a non-persisted switch still applies for this session
    }
  },

  initSession: async () => {
    setUnauthorizedHandler(() => {
      void get().signOut();
    });
    const token = USE_MOCK_API ? 'mock-session' : await loadToken();
    set({ session: { token, ready: true, error: null, busy: false } });
    if (token) await get().hydrate();
  },

  signIn: async (email, password) => {
    set((s) => ({ session: { ...s.session, busy: true, error: null } }));
    try {
      await auth.signIn(email, password);
      const token = USE_MOCK_API ? 'mock-session' : getTokenSync();
      set((s) => ({ session: { ...s.session, token, busy: false, error: null } }));
      await get().hydrate();
    } catch (e) {
      set((s) => ({
        session: {
          ...s.session,
          busy: false,
          error: e instanceof Error ? e.message : i18n.t('errors.signInFailed'),
        },
      }));
      throw e;
    }
  },

  signUp: async (email, password, name) => {
    set((s) => ({ session: { ...s.session, busy: true, error: null } }));
    try {
      await auth.signUp(email, password, name);
      const token = USE_MOCK_API ? 'mock-session' : getTokenSync();
      set((s) => ({ session: { ...s.session, token, busy: false, error: null } }));
      await get().hydrate();
    } catch (e) {
      set((s) => ({
        session: {
          ...s.session,
          busy: false,
          error: e instanceof Error ? e.message : i18n.t('errors.signUpFailed'),
        },
      }));
      throw e;
    }
  },

  deleteAccount: async (password) => {
    await auth.deleteAccount(password);
    await get().signOut();
  },

  signOut: async () => {
    await auth.signOut();
    set({
      ...EMPTY_DATA,
      session: { token: null, ready: true, error: null, busy: false },
      loading: false,
      error: null,
    });
  },

  hydrate: async () => {
    if (get().loading) return;
    set({ loading: true, error: null });
    try {
      const snap = await api.getSnapshot();
      set({
        athlete: snap.athlete,
        plans: snap.plans,
        events: snap.events,
        workouts: snap.workouts,
        hydrated: true,
        loading: false,
      });
    } catch (e) {
      set({ loading: false, error: e instanceof Error ? e.message : 'Failed to load' });
    }
  },

  resetToSeed: async () => {
    set({ loading: true, error: null });
    const snap = await api.resetToSeed();
    set({
      athlete: snap.athlete,
      plans: snap.plans,
      events: snap.events,
      workouts: snap.workouts,
      hydrated: true,
      loading: false,
    });
  },

  updateThresholds: async (t) => {
    const athlete = await api.updateThresholds(t);
    set({ athlete });
  },

  updateAthlete: async (patch) => {
    const athlete = await api.updateAthlete(patch);
    set({ athlete });
  },

  createWorkout: async (input) => {
    const w = await api.createWorkout(input);
    set((s) => ({ workouts: upsert(s.workouts, w) }));
    return w;
  },

  updateWorkout: async (id, patch) => {
    const w = await api.updateWorkout(id, patch);
    set((s) => ({ workouts: upsert(s.workouts, w) }));
  },

  deleteWorkout: async (id) => {
    await api.deleteWorkout(id);
    set((s) => ({ workouts: s.workouts.filter((w) => w.id !== id) }));
  },

  setWorkoutStatus: async (id, status) => {
    const patch: Partial<Workout> =
      status === 'completed'
        ? { status, completed: { date: new Date().toISOString() } }
        : { status };
    const w = await api.updateWorkout(id, patch);
    set((s) => ({ workouts: upsert(s.workouts, w) }));
  },

  scheduleFromTemplate: async (templateId, date, planId = null) => {
    const w = await api.scheduleFromTemplate(templateId, date, planId);
    set((s) => ({ workouts: upsert(s.workouts, w) }));
    return w;
  },

  createPlan: async (input) => {
    const p = await api.createPlan(input);
    set((s) => ({ plans: upsert(s.plans, p) }));
    return p;
  },

  updatePlan: async (id, patch) => {
    const p = await api.updatePlan(id, patch);
    set((s) => ({ plans: upsert(s.plans, p) }));
  },

  deletePlan: async (id) => {
    await api.deletePlan(id);
    const snap = await api.getSnapshot(); // workouts were detached server-side
    set({ plans: snap.plans, workouts: snap.workouts });
  },

  createEvent: async (input) => {
    const e = await api.createEvent(input);
    set((s) => ({ events: upsert(s.events, e) }));
    return e;
  },

  deleteEvent: async (id) => {
    await api.deleteEvent(id);
    const snap = await api.getSnapshot();
    set({ events: snap.events, plans: snap.plans });
  },

  // --- garmin ---

  loadGarminStatus: async () => {
    set((s) => ({ garmin: { ...s.garmin, loading: true, error: null } }));
    try {
      const status = await api.garminStatus();
      set((s) => ({
        garmin: {
          ...s.garmin,
          status,
          loading: false,
          needsMfa: status.state === 'mfa_pending',
        },
      }));
    } catch (e) {
      set((s) => ({ garmin: { ...s.garmin, loading: false, error: errText(e) } }));
    }
  },

  garminConnect: async (email, password) => {
    set((s) => ({ garmin: { ...s.garmin, busy: true, error: null } }));
    try {
      const res = await api.garminConnect(email, password);
      if (res.status === 'mfa_required') {
        set((s) => ({ garmin: { ...s.garmin, busy: false, needsMfa: true } }));
      } else {
        set((s) => ({ garmin: { ...s.garmin, busy: false, needsMfa: false } }));
        await get().loadGarminStatus();
      }
    } catch (e) {
      const bad =
        e instanceof ApiError && e.status === 400
          ? i18n.t('errors.badCredentials')
          : garminMessage(e).text;
      set((s) => ({ garmin: { ...s.garmin, busy: false, error: bad } }));
    }
  },

  garminCompleteMfa: async (code) => {
    set((s) => ({ garmin: { ...s.garmin, busy: true, error: null } }));
    try {
      await api.garminCompleteMfa(code);
      set((s) => ({ garmin: { ...s.garmin, busy: false, needsMfa: false } }));
      await get().loadGarminStatus();
    } catch (e) {
      const r = garminMessage(e);
      // A plain 400 here means the code itself was rejected — stay on the step.
      const wrongCode = r.mfa === null && e instanceof ApiError && e.status === 400;
      set((s) => ({
        garmin: {
          ...s.garmin,
          busy: false,
          needsMfa: r.mfa === 'require' ? true : r.mfa === 'clear' ? false : s.garmin.needsMfa,
          error: wrongCode ? "That code didn't work — double-check it and try again." : r.text,
        },
      }));
    }
  },

  garminDisconnect: async () => {
    set((s) => ({ garmin: { ...s.garmin, busy: true, error: null } }));
    try {
      await api.garminDisconnect();
      set({ garmin: { ...INITIAL_GARMIN } }); // wipe status, lastSync, needsMfa, error
      await get().loadGarminStatus();
    } catch (e) {
      set((s) => ({ garmin: { ...s.garmin, busy: false, error: errText(e) } }));
    }
  },

  garminFetchMetrics: async () => {
    set((s) => ({ garmin: { ...s.garmin, busy: true, error: null } }));
    try {
      const metrics = await api.garminFetchMetrics();
      set((s) => ({ garmin: { ...s.garmin, busy: false, metrics } }));
    } catch (e) {
      const r = garminMessage(e);
      set((s) => ({
        garmin: {
          ...s.garmin,
          busy: false,
          needsMfa: r.mfa === 'require' ? true : r.mfa === 'clear' ? false : s.garmin.needsMfa,
          error: r.text,
        },
      }));
    }
  },

  garminSync: async (days) => {
    set((s) => ({ garmin: { ...s.garmin, busy: true, error: null, lastSync: null } }));
    try {
      const result = await api.garminSync(days);
      set((s) => ({ garmin: { ...s.garmin, busy: false, lastSync: result } }));
      if (result.status === 'ok' && result.imported + result.updated + result.matched > 0) {
        await get().hydrate(); // pull the snapshot so the calendar shows the new/completed workouts
      }
      await get().loadGarminStatus();
    } catch (e) {
      // A dead Garmin session surfaces as a 409 asking to re-enter MFA.
      const r = garminMessage(e);
      set((s) => ({
        garmin: {
          ...s.garmin,
          busy: false,
          needsMfa: r.mfa === 'require' ? true : r.mfa === 'clear' ? false : s.garmin.needsMfa,
          error: r.text,
        },
      }));
    }
  },

  // --- huawei ---

  loadHuaweiStatus: async () => {
    set((s) => ({ huawei: { ...s.huawei, loading: true, error: null } }));
    try {
      const status = await api.huaweiStatus();
      set((s) => ({
        huawei: {
          ...s.huawei,
          status,
          loading: false,
          reconnect: status.status === 'expired' || status.status === 'error',
        },
      }));
    } catch (e) {
      set((s) => ({ huawei: { ...s.huawei, loading: false, error: huaweiMessage(e).text } }));
    }
  },

  huaweiConnect: async (platform) => {
    set((s) => ({ huawei: { ...s.huawei, busy: true, error: null } }));
    try {
      const { authorizeUrl } = await api.huaweiConnect(platform);
      set((s) => ({ huawei: { ...s.huawei, busy: false } }));
      return authorizeUrl;
    } catch (e) {
      set((s) => ({ huawei: { ...s.huawei, busy: false, error: huaweiMessage(e).text } }));
      return null;
    }
  },

  huaweiClaim: async (claim) => {
    set((s) => ({ huawei: { ...s.huawei, busy: true, error: null } }));
    try {
      await api.huaweiClaim(claim);
      return true;
    } catch {
      return false;
    } finally {
      set((s) => ({ huawei: { ...s.huawei, busy: false } }));
      await get().loadHuaweiStatus();
    }
  },

  huaweiSync: async (days) => {
    set((s) => ({ huawei: { ...s.huawei, busy: true, error: null, lastSync: null } }));
    try {
      const result = await api.huaweiSync(days);
      set((s) => ({ huawei: { ...s.huawei, busy: false, lastSync: result } }));
      if (result.status === 'ok' && result.imported + result.updated + result.matched > 0) {
        await get().hydrate(); // pull the snapshot so the calendar shows the new workouts
      }
      await get().loadHuaweiStatus();
    } catch (e) {
      const r = huaweiMessage(e);
      set((s) => ({
        huawei: {
          ...s.huawei,
          busy: false,
          error: r.text,
          reconnect: r.reconnect || s.huawei.reconnect,
        },
      }));
    }
  },

  huaweiDisconnect: async () => {
    set((s) => ({ huawei: { ...s.huawei, busy: true, error: null } }));
    try {
      await api.huaweiDisconnect();
      set({ huawei: { ...INITIAL_HUAWEI } });
      await get().loadHuaweiStatus();
    } catch (e) {
      set((s) => ({ huawei: { ...s.huawei, busy: false, error: huaweiMessage(e).text } }));
    }
  },

  // --- coach ---

  loadCoachAthletes: async () => {
    set((s) => ({ coach: { ...s.coach, loading: true, error: null } }));
    try {
      const athletes = await api.listCoachAthletes();
      set((s) => ({ coach: { ...s.coach, loading: false, athletes } }));
    } catch (e) {
      set((s) => ({ coach: { ...s.coach, loading: false, error: errText(e) } }));
    }
  },

  assignWorkoutTo: async (athleteId, input) => {
    // Assigned to another athlete, so nothing in the coach's own snapshot
    // changes — the screen re-fetches that athlete's data itself.
    return api.assignWorkout(athleteId, input);
  },

  // --- messaging ---

  loadMessageThreads: async () => {
    set((s) => ({ messages: { ...s.messages, loading: true, error: null } }));
    try {
      const threads = await api.listMessageThreads();
      const unreadCount = threads.reduce((n, t) => n + t.unreadCount, 0);
      set((s) => ({ messages: { ...s.messages, loading: false, threads, unreadCount } }));
    } catch (e) {
      set((s) => ({ messages: { ...s.messages, loading: false, error: errText(e) } }));
    }
  },

  loadUnreadMessageCount: async () => {
    try {
      const unreadCount = await api.unreadMessageCount();
      set((s) => ({ messages: { ...s.messages, unreadCount } }));
    } catch {
      // A transient failure here just leaves the badge stale — not worth surfacing.
    }
  },

  sendMessage: async (partnerId, body) => {
    const message = await api.sendMessage(partnerId, body);
    // Refresh the thread list so the preview / ordering stays current.
    void get().loadMessageThreads();
    return message;
  },
}));

// ---------------------------------------------------------------------------
// Selectors / derived hooks
// ---------------------------------------------------------------------------

// Selectors that derive a fresh array/object must go through `useShallow` —
// Zustand v5 compares snapshots with Object.is, so a new reference every call
// would re-render forever.

export const useAthlete = () => useAppStore((s) => s.athlete);

export function useWorkoutsInRange(startISO: ISODate, endISO: ISODate): Workout[] {
  return useAppStore(
    useShallow((s) =>
      s.workouts.filter(
        (w) => !w.isTemplate && w.date && w.date >= startISO && w.date <= endISO,
      ),
    ),
  );
}

export function useWorkoutsByDay(dateISO: ISODate): Workout[] {
  return useAppStore(
    useShallow((s) => s.workouts.filter((w) => !w.isTemplate && w.date === dateISO)),
  );
}

export function useWorkout(id: ID | undefined): Workout | undefined {
  return useAppStore((s) => s.workouts.find((w) => w.id === id));
}

export const useLibraryWorkouts = () =>
  useAppStore(useShallow((s) => s.workouts.filter((w) => w.isTemplate)));

export const usePlans = () => useAppStore((s) => s.plans);
export const useEvents = () => useAppStore((s) => s.events);

// `garmin` is only replaced wholesale by the actions above, so a plain
// reference select is snapshot-stable.
export const useGarmin = () => useAppStore((s) => s.garmin);
// Same for `huawei`.
export const useHuawei = () => useAppStore((s) => s.huawei);

export const useCoach = () => useAppStore((s) => s.coach);
export const useIsCoach = () => useAppStore((s) => s.athlete?.role === 'coach');

// `messages` is only replaced wholesale by the actions above — reference-stable.
export const useMessages = () => useAppStore((s) => s.messages);
export const useUnreadMessageCount = () => useAppStore((s) => s.messages.unreadCount);

export const useLocale = () => useAppStore((s) => s.locale);
