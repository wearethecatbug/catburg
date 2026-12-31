const ACCOUNT = '/api/account';
const ADMISSION = ACCOUNT + '/admission';
const PUSH = ADMISSION + '/push';
const SIGN_IN_ADMISSION_MS = 2_500;
const PUSH_REQUEST_MS = 1_000;
const PULSE_MS = 500;
const SETTLEMENT_RETRY_MS = 500;
const MAX_SETTLEMENT_RETRY_MS = 5_000;

export const ACCOUNT_CURRENT_URL = ACCOUNT + '/current';
export const SESSION_CONTRACT_HEADER = { 'X-TimeTag-Session-Contract': '1' };
export type AdmissionMode = 'required' | 'disabled';
export type RegistrationMode = 'local' | 'managed';

export interface AccountAdmission {
  mode: AdmissionMode | null;
  registration: RegistrationMode | null;
}

export function readAccountAdmission(response: Response): AccountAdmission {
  const mode = response.headers.get('x-timetag-push-admission');
  const registration = response.headers.get('x-timetag-registration-mode');
  return {
    mode: mode === 'required' || (response.ok && mode === 'disabled') ? mode : null,
    registration: registration === 'local' || registration === 'managed' ? registration : null,
  };
}

export function readSessionGeneration(response: Response): string | null {
  const value = response.headers.get('x-timetag-session-generation');
  return value !== null && /^[a-f0-9]{64}$/.test(value) ? value : null;
}

async function readObject(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const value: unknown = await response.json();
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function post(path: string, { headers, body, signal }: { headers?: HeadersInit; body?: object; signal?: AbortSignal } = {}) {
  const requestHeaders = new Headers(headers);
  if (body !== undefined) requestHeaders.set('content-type', 'application/json');
  return fetch(path, {
    method: 'POST', headers: requestHeaders, signal, cache: 'no-store', credentials: 'same-origin', redirect: 'error',
    body: body === undefined ? undefined : JSON.stringify(body),
    keepalive: path === PUSH + '/effect' || path === PUSH + '/settle' || path === PUSH + '/cancel',
  });
}

export class SignInAdmissionTimeout extends Error {
  constructor(readonly publication = false, readonly pushHeld = false) {
    super('Account admission is unavailable.');
  }
}

export class PublicationReadbackNeeded extends Error {}

export interface CredentialDispatch {
  response: Response;
  admission: AdmissionMode | null;
  registration: RegistrationMode | null;
}

export async function dispatchProfileCredentials(
  controller: AbortController,
  action: 'login' | 'register',
  admission: AccountAdmission,
  recoverPublication: boolean,
  request: (signal: AbortSignal, ticket: string | null) => Promise<Response>,
): Promise<CredentialDispatch> {
  const { signal } = controller;
  const deadline = performance.now() + SIGN_IN_ADMISSION_MS;
  let pushHeld = false;
  const preparation = new AbortController();
  const stopPreparation = () => preparation.abort(signal.reason);
  if (signal.aborted) stopPreparation();
  else signal.addEventListener('abort', stopPreparation, { once: true });
  const pageHide = () => controller.abort();
  window.addEventListener('pagehide', pageHide);
  const timer = window.setTimeout(() => preparation.abort(new SignInAdmissionTimeout(false, pushHeld)), SIGN_IN_ADMISSION_MS);
  const ensureLive = () => {
    if (preparation.signal.aborted) throw preparation.signal.reason;
    if (performance.now() >= deadline) throw new SignInAdmissionTimeout(false, pushHeld);
  };
  let onAbort: () => void = () => undefined;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(preparation.signal.reason);
    if (preparation.signal.aborted) onAbort();
    else preparation.signal.addEventListener('abort', onAbort, { once: true });
  });
  const prepare = async (): Promise<{ context: AccountAdmission; ticket: string | null }> => {
    if (action === 'register' && admission.registration === 'local') return { context: admission, ticket: null };
    // Recheck the actual target before dispatch. Intercepted or older Current
    // responses do not grant a legacy credential bypass.
    let response = await post(ADMISSION + '/bootstrap', { signal: preparation.signal });
    if (response.status === 202 && readAccountAdmission(response).mode === 'required') {
      ensureLive();
      response = await post(ADMISSION + '/bootstrap', { signal: preparation.signal });
    }
    const context = readAccountAdmission(response);
    if (response.status !== 204 || context.mode === null) throw new SignInAdmissionTimeout();
    if (action === 'register' && context.registration === null) throw new SignInAdmissionTimeout();
    if (context.mode === 'disabled' || (action === 'register' && context.registration === 'local')) {
      return { context, ticket: null };
    }

    if (recoverPublication) {
      ensureLive();
      const current = await fetch(ACCOUNT_CURRENT_URL, {
        headers: SESSION_CONTRACT_HEADER, cache: 'no-store', credentials: 'same-origin', redirect: 'error',
        signal: preparation.signal,
      });
      if (!current.ok) throw new SignInAdmissionTimeout(true);
      if (readSessionGeneration(current) !== null) throw new PublicationReadbackNeeded();
      ensureLive();
      const status = await post(ADMISSION + '/publication/status', { signal: preparation.signal });
      const state = status.ok ? await readObject(status) : null;
      if (!state || (state.publication !== null && typeof state.publication !== 'string')) throw new SignInAdmissionTimeout(true);
      if (typeof state.publication === 'string') {
        ensureLive();
        const retired = await post(ADMISSION + '/publication/retire', {
          headers: { 'x-timetag-publication': state.publication }, signal: preparation.signal,
        });
        if (retired.status === 409 && (await readObject(retired))?.error === 'publication-present') throw new PublicationReadbackNeeded();
        if (retired.status !== 204) throw new SignInAdmissionTimeout(true);
      }
    }

    const purpose = action === 'login' ? 'sign-in' : 'register';
    while (true) {
      ensureLive();
      const reply = await post(ADMISSION + '/' + purpose, { signal: preparation.signal });
      const result = await readObject(reply);
      if (reply.status === 200 && typeof result?.ticket === 'string' && result.ticket) return { context, ticket: result.ticket };
      if (reply.status !== 409 || result?.error !== 'push-held') {
        throw new SignInAdmissionTimeout(reply.status === 409 && result?.error === 'sign-in-pending');
      }
      pushHeld = true;
      await new Promise<void>((resolve) => window.setTimeout(resolve, 125));
    }
  };

  try {
    let ready;
    try {
      ready = await Promise.race([prepare(), cancelled]);
      ensureLive();
    } catch (error) {
      if (signal.aborted || error instanceof SignInAdmissionTimeout || error instanceof PublicationReadbackNeeded) throw error;
      throw new SignInAdmissionTimeout();
    } finally {
      window.clearTimeout(timer);
      preparation.signal.removeEventListener('abort', onAbort);
      signal.removeEventListener('abort', stopPreparation);
    }
    if (signal.aborted) throw signal.reason;
    if (performance.now() >= deadline) throw new SignInAdmissionTimeout();
    const response = await request(signal, ready.ticket);
    return { response, admission: ready.context.mode, registration: ready.context.registration };
  } finally {
    window.removeEventListener('pagehide', pageHide);
  }
}

export type NativeEffectKind = 'permission' | 'worker-register' | 'subscribe' | 'unsubscribe';
export type EffectObservation =
  | { fingerprint: string | null }
  | { permission: NotificationPermission }
  | { worker: 'present' | 'absent' };

export interface PushEffectReference {
  owner: string;
  segment: string;
}

export type PushStatus =
  | { state: 'idle' | 'held' | 'indeterminate' | 'reconciled' }
  | { state: 'unknown'; effect: PushEffectReference }
  | { state: 'paused'; effect: PushEffectReference | null; kind: NativeEffectKind | null; terminal: boolean };

function nativeKind(value: unknown): NativeEffectKind | null {
  if (value === 'permission' || value === 'worker-register' || value === 'subscribe' || value === 'unsubscribe') return value;
  return null;
}

function effectReference(value: Record<string, unknown>): PushEffectReference | null {
  return typeof value.owner === 'string' && value.owner && typeof value.segment === 'string' && value.segment
    ? { owner: value.owner, segment: value.segment } : null;
}

export async function readPushStatus(signal?: AbortSignal): Promise<PushStatus | null> {
  const response = await boundedPushPost('/status', { signal }, 200);
  const value = response?.status === 200 ? response.data : null;
  if (!value) return null;
  const { state } = value;
  if (state === 'idle' || state === 'held' || state === 'indeterminate' || state === 'reconciled') return { state };
  const effect = effectReference(value);
  if (state === 'unknown' && effect) return { state, effect };
  if (state === 'paused') return { state, effect, kind: nativeKind(value.kind), terminal: value.terminal === true };
  return null;
}

export function samePushEffect(left: PushEffectReference | null, right: PushEffectReference | null): boolean {
  return left !== null && right !== null && left.owner === right.owner && left.segment === right.segment;
}

export async function quarantinePush(effect: PushEffectReference, signal?: AbortSignal): Promise<boolean> {
  const response = await post(PUSH + '/recover', { body: effect, signal });
  return response.status === 204;
}

export async function reconcilePush(effect: PushEffectReference, observation: EffectObservation, generation: string, signal?: AbortSignal) {
  const response = await post(PUSH + '/reconcile', { body: { ...effect, observation }, headers: generationHeader(generation), signal });
  return response.status === 204;
}

type PushPurpose = 'enable' | 'retry' | 'maintenance';
interface InstallationEvidence { installationId: string; fingerprint: string }
interface PushGrant {
  permit: string;
  role: 'owner' | 'remote-only';
  departure: 'compensated' | 'superseded' | null;
}
export interface SubscriptionMutation {
  method: 'PUT' | 'DELETE';
  installationId: string;
  key: string;
  pendingCreate?: boolean;
}

function generationHeader(generation: string) {
  return { 'x-timetag-session-generation': generation };
}

interface PushRequest { headers?: HeadersInit; body?: object; signal?: AbortSignal }

async function boundedPushPost(path: string, options: PushRequest = {}, readStatus?: 200 | 409) {
  if (options.signal?.aborted) return null;
  const controller = new AbortController();
  const stop = () => controller.abort();
  options.signal?.addEventListener('abort', stop, { once: true });
  const timer = window.setTimeout(() => controller.abort(), PUSH_REQUEST_MS);
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<null>((resolve) => {
    onAbort = () => resolve(null);
    controller.signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const request = post(PUSH + path, { ...options, signal: controller.signal }).then(async (response) => ({
      status: response.status, data: response.status === readStatus ? await readObject(response) : null,
    })).catch(() => null);
    return await Promise.race([request, aborted]);
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
    controller.signal.removeEventListener('abort', onAbort);
    options.signal?.removeEventListener('abort', stop);
  }
}

async function grantPush(path: string, generation: string | null, headers?: HeadersInit, body?: object) {
  const requestHeaders = new Headers(headers);
  if (generation) requestHeaders.set('x-timetag-session-generation', generation);
  const response = await boundedPushPost(path, { headers: requestHeaders, body }, 200);
  const value = response?.data;
  if (typeof value?.permit !== 'string' || !value.permit || typeof value.owner !== 'string') return null;
  if (path === '/withdraw' && value.role !== 'owner' && value.role !== 'remote-only') return null;
  const grant: PushGrant = {
    permit: value.permit,
    role: value.role === 'remote-only' ? 'remote-only' : 'owner',
    departure: value.departure === 'compensated' || value.departure === 'superseded' ? value.departure : null,
  };
  return new ProfilePushPermit(grant, generation, path === '/withdraw');
}

export function armPush(generation: string, purpose: PushPurpose, departure?: InstallationEvidence) {
  const headers: Record<string, string> = { 'x-timetag-push-purpose': purpose };
  if (departure) {
    headers['x-timetag-push-fingerprint'] = departure.fingerprint;
    headers['x-timetag-push-installation'] = departure.installationId;
  }
  return grantPush('/arm', generation, headers);
}

export function withdrawPush(generation: string, installationId: string, key: string, pendingCreate: boolean) {
  return grantPush('/withdraw', generation, { 'Idempotency-Key': key }, { installationId, pendingCreate });
}

export function compensatePush({ fingerprint, installationId }: { fingerprint: string; installationId?: string }) {
  return grantPush('/effect', null, undefined, { action: 'compensate', fingerprint, installationId });
}

export class PushEffectUnavailable extends Error {}

type EffectOutcome = 'applied' | 'unchanged';
type NativeOutcome = { outcome: EffectOutcome; observation: EffectObservation };
type SegmentSettlement =
  | { action: 'cancel'; segment: string }
  | { action: 'terminal'; segment: string; outcome: EffectOutcome; observation?: EffectObservation };

interface NativeSettlementObservation {
  segment: string;
  observe: () => NativeOutcome | Promise<NativeOutcome>;
}

interface ParentClose {
  path: '/settle' | '/cancel';
  state: 'pending' | 'held' | 'closed' | 'retired';
}

export class ProfilePushPermit {
  readonly role: PushGrant['role'];
  readonly departure: PushGrant['departure'];
  readonly #permitHeaders: Record<string, string>;
  readonly #headers: Record<string, string>;
  #began = false;
  #remoteKey: string | null = null;
  #segmentActive = false;
  #settlementOnly = false;
  #settlement: SegmentSettlement | null = null;
  #settlementObservation: NativeSettlementObservation | null = null;
  #parentClose: ParentClose | null = null;
  #settling: Promise<void> | null = null;
  #retryTimer: number | undefined;
  #retryDelay = SETTLEMENT_RETRY_MS;

  constructor(grant: PushGrant, generation: string | null, began: boolean) {
    this.role = grant.role;
    this.departure = grant.departure;
    this.#permitHeaders = { 'x-timetag-push-permit': grant.permit };
    this.#headers = { ...this.#permitHeaders, ...(generation ? generationHeader(generation) : {}) };
    this.#began = began;
  }

  mutationHeaders() { return this.#headers; }

  async authorizeWrite(mutation: SubscriptionMutation): Promise<boolean> {
    if (this.#settlementOnly || this.#settlement || this.#parentClose) return false;
    const response = await boundedPushPost('/authorize-write', { headers: {
      ...this.#headers, 'x-timetag-push-method': mutation.method, 'x-timetag-push-installation': mutation.installationId,
      'Idempotency-Key': mutation.key,
      ...(mutation.pendingCreate ? { 'X-TimeTag-Pending-Create': '1' } : {}),
      ...(this.#remoteKey && this.#remoteKey !== mutation.key ? { 'x-timetag-push-retire-key': this.#remoteKey } : {}),
    } });
    if (response?.status !== 204) return false;
    this.#began = true;
    this.#remoteKey = mutation.key;
    return true;
  }

  async #begin(kind: NativeEffectKind | 'local', guard: () => boolean, observation?: EffectObservation) {
    if (!guard()) throw new PushEffectUnavailable();
    const segment = crypto.randomUUID();
    const response = await boundedPushPost('/effect', {
      headers: this.#headers, body: { action: 'begin', kind, segment, ...(observation ? { observation } : {}) },
    }, 200);
    if (response?.data?.segment !== segment) {
      // This caller never invoked the segment, even if its grant reply was lost.
      if (!response || response.status === 200 || response.status === 408 || response.status >= 500) {
        await this.#recordSettlement({ action: 'cancel', segment });
      }
      throw new PushEffectUnavailable();
    }
    const cancelled = this.#cancelIfUnavailable(segment, guard);
    if (cancelled) await cancelled;
    this.#began = true;
    return segment;
  }

  #cancelIfUnavailable(segment: string, guard: () => boolean): Promise<never> | null {
    try {
      if (!this.#parentClose && guard()) return null;
      throw new PushEffectUnavailable();
    } catch (error) {
      // The guard runs before invocation. Throws from the action itself do not prove it never ran.
      return this.#recordSettlement({ action: 'cancel', segment }).then(() => { throw error; });
    }
  }

  async #withSegment<T>(
    kind: NativeEffectKind | 'local', guard: () => boolean, run: (segment: string) => Promise<T>, observation?: EffectObservation,
  ): Promise<T> {
    if (this.role !== 'owner' || this.#segmentActive || this.#settlementOnly || this.#parentClose) throw new PushEffectUnavailable();
    this.#segmentActive = true;
    try {
      const segment = await this.#begin(kind, guard, observation);
      const cancelled = this.#cancelIfUnavailable(segment, guard);
      if (cancelled) await cancelled;
      return await run(segment);
    } finally {
      this.#segmentActive = false;
    }
  }

  #effect(body: object, readStatus?: 200 | 409) {
    return boundedPushPost('/effect', { headers: this.#permitHeaders, body }, readStatus);
  }

  async #recordSettlement(settlement: SegmentSettlement): Promise<boolean> {
    this.#settlement = settlement;
    await this.#runSettlement(() => this.#sendSettlement());
    if (!this.#settlement) return true;
    // A later acknowledgement can release the fence, but cannot resume this interrupted caller.
    this.#settlementOnly = true;
    return false;
  }

  async #sendSettlement() {
    const observation = this.#settlementObservation;
    if (observation) {
      const terminal = await observation.observe();
      this.#settlement = { action: 'terminal', segment: observation.segment, ...terminal };
      this.#settlementObservation = null;
    }
    const settlement = this.#settlement;
    if (!settlement) return;
    const response = await this.#effect(settlement, 409);
    if (response?.status === 204 || (this.#parentClose?.state === 'retired' && response?.data?.error === 'invalid-push-permit')) {
      this.#settlement = null;
      if (this.#parentClose?.state === 'held') this.#parentClose.state = 'pending';
    }
  }

  async #closeParent() {
    const closing = this.#parentClose;
    if (!closing || closing.state === 'closed' || closing.state === 'retired') return;
    const response = await boundedPushPost(closing.path, { headers: this.#permitHeaders }, 409);
    if (response?.status === 204) {
      // Exact parent closure also confirms a cancellation whose reply was lost and whose replay returns 409.
      closing.state = 'closed';
      this.#settlement = null;
      this.#settlementObservation = null;
    } else if (response?.data?.error === 'invalid-push-permit') {
      closing.state = 'retired';
      // Only a started segment can be quarantined. Its old permit may still report a known terminal result there.
      if (this.#settlement?.action === 'cancel') this.#settlement = null;
    } else if (response?.data?.error === 'push-held') {
      closing.state = 'held';
    }
  }

  #runSettlement(run: () => Promise<void>) {
    if (this.#settling) return this.#settling;
    window.clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#settling = run().catch(() => undefined).finally(() => {
      this.#settling = null;
      this.#scheduleSettlement();
    });
    return this.#settling;
  }

  #scheduleSettlement() {
    if (!this.#settlementObservation && !this.#settlement && this.#parentClose?.state !== 'pending') return;
    if (this.#settling || this.#retryTimer !== undefined) return;
    // Keep one request at a time for this permit, including recovery when no browser online event fires.
    this.#retryTimer = window.setTimeout(() => {
      this.#retryDelay = Math.min(this.#retryDelay * 2, MAX_SETTLEMENT_RETRY_MS);
      void this.#runSettlement(async () => {
        await this.#sendSettlement();
        await this.#closeParent();
      });
    }, this.#retryDelay);
  }

  async local(guard: () => boolean, apply: () => boolean, commit: 'bookkeeping' | 'consent' = 'bookkeeping'): Promise<boolean> {
    try {
      return await this.#withSegment('local', guard, async (segment) => {
        const changed = apply();
        const terminal = await this.#recordSettlement({ action: 'terminal', segment, outcome: commit === 'consent' && !changed ? 'unchanged' : 'applied' });
        return terminal && changed;
      });
    } catch (error) {
      if (error instanceof PushEffectUnavailable) return false;
      throw error;
    }
  }

  async native<T>(
    kind: NativeEffectKind, guard: () => boolean, invoke: () => Promise<T>,
    result: (value: T) => NativeOutcome | Promise<NativeOutcome>,
    before?: EffectObservation,
    observeFailure?: () => Promise<EffectObservation>,
  ): Promise<T> {
    return this.#withSegment(kind, guard, (segment) => this.#invokeNative(segment, invoke, result, before, observeFailure), before);
  }

  async #invokeNative<T>(
    segment: string, invoke: () => Promise<T>, result: (value: T) => NativeOutcome | Promise<NativeOutcome>,
    before?: EffectObservation, observeFailure?: () => Promise<EffectObservation>,
  ): Promise<T> {
    let promise: Promise<T>;
    try {
      promise = invoke();
    } catch (error) {
      promise = Promise.reject(error);
    }
    let pending = true;
    const finish = promise.then(
      (value) => { pending = false; return { success: true as const, value }; },
      (error: unknown) => { pending = false; return { success: false as const, error }; },
    );
    let pulseTimer = 0;
    const start = this.#effect({ action: 'started', segment }, 200).then((response) => {
      const ack = response?.data?.ack;
      if (typeof ack !== 'string' || !ack) return;
      const pulse = async () => {
        if (!pending) return;
        await this.#effect({ action: 'pulse', segment, ack });
        if (pending) pulseTimer = window.setTimeout(() => void pulse(), PULSE_MS);
      };
      void pulse();
    });
    try {
      const settled = await finish;
      if (!settled.success) {
        if (before && observeFailure) {
          const observed = await observeFailure().catch(() => null);
          if (observed && JSON.stringify(observed) === JSON.stringify(before)) {
            await start;
            await this.#recordSettlement({ action: 'terminal', segment, outcome: 'unchanged', observation: observed });
          }
        }
        throw settled.error;
      }
      let terminal: NativeOutcome;
      try {
        terminal = await result(settled.value);
      } catch {
        await start;
        // The native result is known. Only its observation may be retried for this segment.
        this.#settlementOnly = true;
        this.#settlementObservation = { segment, observe: () => result(settled.value) };
        this.#scheduleSettlement();
        throw new PushEffectUnavailable();
      }
      await start;
      const acknowledged = await this.#recordSettlement({ action: 'terminal', segment, ...terminal });
      if (!acknowledged) throw new PushEffectUnavailable();
      return settled.value;
    } finally {
      pending = false;
      window.clearTimeout(pulseTimer);
    }
  }

  async close(disposition: 'complete' | 'cancel' = 'complete'): Promise<boolean> {
    if (this.role === 'remote-only') return true;
    if (!this.#parentClose) {
      const path = this.#began && disposition === 'complete' ? '/settle' : '/cancel';
      this.#parentClose = { path, state: 'pending' };
      // The caller's fallback close must not change the original disposition while its reply is uncertain.
      if (!this.#settling) await this.#runSettlement(() => this.#closeParent());
    }
    return this.#parentClose.state === 'closed';
  }
}
