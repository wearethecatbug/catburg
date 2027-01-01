import { MAX_ID_LENGTH, TASK_ORDER_PAGE_SIZE, type TaskOrderReply, type TaskOrderRequest } from '@/domain/sync-contract/index.cjs';

export interface TaskOrderScope { uid: string; generation: number }
export interface TaskOrderPreview {
  token: string;
  revision: number;
  accountIds: readonly string[];
  deviceIds: readonly string[];
}

type TaskOrderCaptureError = 'account-sync-blocked' | 'order-only';
type TaskOrderStorageRecovery = 'with-previous-order' | 'without-previous-order';

interface ActiveOrderView extends TaskOrderScope {
  revision: number | null;
  ids: readonly string[];
  canMove: boolean;
  legacyPreview?: TaskOrderPreview;
  captureError?: TaskOrderCaptureError;
  recoveredStorage?: TaskOrderStorageRecovery;
  storageIsolation?: TaskOrderStorageIsolation;
}

export type TaskOrderView = { kind: 'inactive' }
  | (ActiveOrderView & { kind: 'loading' | 'ready' | 'pending' | 'offline' | 'storage-error' | 'unavailable' })
  | (ActiveOrderView & { kind: 'choice'; revision: number; choice: TaskOrderPreview });

export interface TaskOrderMoveInput extends TaskOrderScope {
  revision: number | null;
  scopeIds: readonly string[];
  movedId: string;
  targetId: string;
  placement: 'before' | 'after';
}

export interface PreviousTaskOrderInput extends TaskOrderScope { token: string; revision: number }
export interface TaskOrderChoiceInput extends PreviousTaskOrderInput { choice: 'account' | 'device' }

interface AccountOrder {
  revision: number;
  initialized: boolean;
  ids: readonly string[];
}

interface MoveIntent {
  kind: 'move';
  id: string;
  scopeIds: readonly string[];
  movedId: string;
  targetId: string;
  placement: 'before' | 'after';
  first: boolean;
  independentIds?: readonly string[];
  requiresChoice?: true;
}

interface RestoreIntent { kind: 'restore'; id: string }
type OrderIntent = MoveIntent | RestoreIntent;

/**
 * Persist the operation ID, expected revision and full sequence together so a lost
 * acknowledgement can replay the same command, including restarting a multipart write.
 */
interface OrderAttempt {
  intentId: string;
  operationId: string;
  expectedRevision: number;
  idsInOrder: readonly string[];
  kind: 'move' | 'choice' | 'restore';
}

export interface TaskOrderDurableState {
  version: 1;
  uid: string;
  deviceId: string;
  legacyCandidate: readonly string[] | null;
  account?: AccountOrder;
  queue: readonly OrderIntent[];
  attempt?: OrderAttempt;
  unreadableOrder?: string;
}

export type TaskOrderStorageIsolation = 'foreign-order' | 'newer-order';
export type InitialTaskOrderCapture =
  | { state: TaskOrderDurableState; recovered?: TaskOrderStorageRecovery }
  | { isolation: TaskOrderStorageIsolation };

type TaskOrderUpdate = (current: TaskOrderDurableState | null) => TaskOrderDurableState;

export interface TaskOrderStorage {
  read(uid: string, deviceId: string): Promise<TaskOrderDurableState | null>;
  update(uid: string, deviceId: string, change: TaskOrderUpdate): Promise<TaskOrderDurableState>;
  captureInitial?(uid: string, deviceId: string, previousIds: readonly string[] | null,
    assertCurrent: () => void, change: TaskOrderUpdate): Promise<InitialTaskOrderCapture>;
}

const inactive: TaskOrderView = { kind: 'inactive' };
const error = (code: 'ACTOR_MISMATCH' | 'CONFLICT' | 'UNAVAILABLE' | 'INVALID_ENVELOPE') => Object.assign(new Error(code), { code });
const safeNumber = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const safeId = (value: unknown): value is string => typeof value === 'string' && value.length <= MAX_ID_LENGTH && value.trim().length > 0;
const safeIds = (value: unknown): value is string[] => Array.isArray(value) && value.every(safeId) && new Set(value).size === value.length;
const sameIds = (left: readonly string[], right: readonly string[]) => left.length === right.length && left.every((id, index) => id === right[index]);

function hasShape(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every((key) => keys.includes(key));
}

function validMove(value: unknown): value is MoveIntent {
  return hasShape(value, ['kind', 'id', 'scopeIds', 'movedId', 'targetId', 'placement', 'first', 'independentIds', 'requiresChoice'])
    && value.kind === 'move' && safeId(value.id) && safeIds(value.scopeIds) && value.scopeIds.length >= 2 && value.scopeIds.length <= 10
    && safeId(value.movedId) && safeId(value.targetId) && value.movedId !== value.targetId
    && value.scopeIds.includes(value.movedId) && value.scopeIds.includes(value.targetId)
    && (value.placement === 'before' || value.placement === 'after') && typeof value.first === 'boolean'
    && (value.independentIds === undefined || (safeIds(value.independentIds) && sameIds(value.independentIds, surviving(value.scopeIds, new Set(value.independentIds)))))
    && (value.requiresChoice === undefined || value.requiresChoice === true);
}

export function validateTaskOrderState(value: unknown, uid: string, deviceId: string): value is TaskOrderDurableState {
  if (!hasShape(value, ['version', 'uid', 'deviceId', 'legacyCandidate', 'account', 'queue', 'attempt', 'unreadableOrder'])
    || value.version !== 1 || !safeId(uid) || !safeId(deviceId) || value.uid !== uid || value.deviceId !== deviceId
    || (value.legacyCandidate !== null && !safeIds(value.legacyCandidate)) || !Array.isArray(value.queue)
    || (value.unreadableOrder !== undefined && typeof value.unreadableOrder !== 'string')) return false;
  const queueIds = new Set<string>();
  for (const item of value.queue) {
    if (!validMove(item) && (!hasShape(item, ['kind', 'id']) || item.kind !== 'restore' || !safeId(item.id) || value.legacyCandidate === null)) return false;
    if (!safeId(item.id) || queueIds.has(item.id)) return false;
    queueIds.add(item.id);
  }
  const { account, attempt } = value;
  if (account !== undefined && (!hasShape(account, ['revision', 'initialized', 'ids']) || !safeNumber(account.revision)
    || typeof account.initialized !== 'boolean' || !safeIds(account.ids))) return false;
  return attempt === undefined || (hasShape(attempt, ['intentId', 'operationId', 'expectedRevision', 'idsInOrder', 'kind'])
    && safeId(attempt.intentId) && value.queue[0]?.id === attempt.intentId && safeId(attempt.operationId)
    && safeNumber(attempt.expectedRevision) && safeIds(attempt.idsInOrder) && attempt.idsInOrder.length > 0
    && (attempt.kind === 'move' || attempt.kind === 'choice' || attempt.kind === 'restore'));
}

/** Fill only the positions currently occupied by these IDs. */
function permute(ids: readonly string[], selected: readonly string[]): string[] {
  const live = new Set(ids);
  const ordered = selected.filter((id) => live.has(id));
  const slots = new Set(ordered);
  let index = 0;
  return ids.map((id) => slots.has(id) ? ordered[index++] : id);
}

function moveScope(intent: MoveIntent): string[] {
  const ids = intent.scopeIds.filter((id) => id !== intent.movedId);
  const index = ids.indexOf(intent.targetId) + (intent.placement === 'after' ? 1 : 0);
  ids.splice(index, 0, intent.movedId);
  return ids;
}

function surviving(ids: readonly string[], present: ReadonlySet<string>): string[] {
  return ids.filter((id) => present.has(id));
}

function alternatives(account: AccountOrder, deviceOrder: readonly string[], token: string): TaskOrderPreview | undefined {
  const local = new Set(deviceOrder);
  const accountSubset = surviving(account.ids, local);
  const deviceSubset = surviving(deviceOrder, new Set(accountSubset));
  if (sameIds(accountSubset, deviceSubset)) return undefined;
  return { revision: account.revision, token, accountIds: account.ids, deviceIds: permute(account.ids, deviceSubset) };
}

interface MoveConflict { kind: 'choice'; preview: TaskOrderPreview; ids: readonly string[] }
type MoveResolution = { kind: 'done' } | { kind: 'write'; ids: readonly string[] } | MoveConflict;

function resolveMove(intent: MoveIntent, account: AccountOrder): MoveResolution {
  const scope = new Set(intent.scopeIds);
  const peer = surviving(account.ids, scope);
  const liveScope = new Set(peer);
  const before = surviving(intent.scopeIds, liveScope);
  const desired = surviving(moveScope(intent), liveScope);
  const beforeIndex = before.indexOf(intent.movedId);
  const desiredIndex = desired.indexOf(intent.movedId);
  const peerIndex = peer.indexOf(intent.movedId);
  const others = peer.filter((id) => id !== intent.movedId);
  const devicePrecedes = (id: string) => desired.indexOf(id) < desiredIndex;
  const crossed = new Set(others.filter((id) => (before.indexOf(id) < beforeIndex) !== devicePrecedes(id)));
  const token = `${intent.id}:${account.revision}`;
  if (intent.first && account.initialized) {
    const independentIds = new Set(intent.independentIds ?? intent.scopeIds);
    const commonBefore = surviving(before, independentIds);
    const commonDevice = surviving(desired, independentIds);
    // Default placement of a newly confirmed task cannot establish historical
    // disagreement, but the gesture may still explicitly cross that task.
    if (!sameIds(commonBefore, commonDevice) && (intent.requiresChoice || !sameIds(surviving(peer, independentIds), commonDevice))) {
      const ids = desired.filter((id) => independentIds.has(id) || crossed.has(id));
      const preview = alternatives(account, ids, token);
      return preview ? { kind: 'choice', preview, ids } : { kind: 'done' };
    }
  }
  if (intent.requiresChoice) {
    const preview = alternatives(account, desired, token);
    return preview ? { kind: 'choice', preview, ids: desired } : { kind: 'done' };
  }
  const peerPrecedes = (id: string) => peer.indexOf(id) < peerIndex;
  const stillNeedsMove = others.some((id) => crossed.has(id) && peerPrecedes(id) !== devicePrecedes(id));
  if (!stillNeedsMove) return { kind: 'done' };

  // For every pair in scope, keep peer changes and add the relative changes
  // the gesture made. Other IDs retain their slots and do not enter the merge.
  const precede = new Set(others.filter((id) => crossed.has(id) ? devicePrecedes(id) : peerPrecedes(id)));
  if (others.some((id, index) => precede.has(id) !== (index < precede.size))) {
    return { kind: 'choice', preview: alternatives(account, desired, token)!, ids: desired };
  }
  const merged = [...others.slice(0, precede.size), intent.movedId, ...others.slice(precede.size)];
  return sameIds(merged, peer) ? { kind: 'done' } : { kind: 'write', ids: merged };
}

interface OrderSession {
  scope: TaskOrderScope;
  deviceId: string;
  initialCandidate: readonly string[] | null;
  data: TaskOrderDurableState | null;
  visibleIds: readonly string[];
  unconfirmedIds: ReadonlySet<string>;
  completeMembership: boolean;
  capability: 'pending' | 'supported' | 'unsupported';
  pause?: 'storage-error' | 'unavailable';
  storageIsolation?: TaskOrderStorageIsolation;
  recoveredStorage?: TaskOrderStorageRecovery;
  read?: { order: AccountOrder; nextOffset: number };
  part?: { operationId: string; next: number };
  serial: Promise<unknown>;
}

interface AccountOrderOptions {
  storage?: TaskOrderStorage;
  operationId: () => string;
  changed: () => void;
  requestSync: () => void;
}

export function createAccountOrder(options: AccountOrderOptions) {
  const { storage } = options;
  let session: OrderSession | null = null;
  let view: TaskOrderView = inactive;
  let online = true;
  const unsaved = new Map<string, MoveIntent[]>();
  const key = (active: OrderSession) => JSON.stringify([active.scope.uid, active.deviceId]);

  function current(scope: TaskOrderScope): OrderSession {
    if (!session || session.scope.uid !== scope.uid || session.scope.generation !== scope.generation) throw error('ACTOR_MISMATCH');
    return session;
  }

  const blocksInitialPull = () => Boolean(session?.initialCandidate?.length && !session.data && !session.storageIsolation);

  function project(active: OrderSession, data = active.data): readonly string[] {
    const live = new Set(active.visibleIds);
    const base = data?.account ? surviving(data.account.ids, live) : [];
    const shared = new Set(base);
    // UI consumers preserve the local entity's insertion/Undo position until
    // the server confirms membership and supplies the corresponding slot.
    let ids = base.length ? permute(active.visibleIds, base) : active.visibleIds;
    for (const intent of [...(data?.queue ?? []), ...(unsaved.get(key(active)) ?? [])]) {
      if (intent.kind === 'move') ids = permute(ids, moveScope(intent));
    }
    return base.length && data?.account
      ? ids.filter((id) => shared.has(id) || data.queue.some((intent) => intent.kind === 'move' && intent.scopeIds.includes(id)))
      : ids;
  }

  function legacy(active: OrderSession): TaskOrderPreview | undefined {
    const { account, legacyCandidate, queue } = active.data ?? {};
    if (!account || !legacyCandidate || queue?.length || !active.completeMembership || active.read) return undefined;
    return alternatives(account, legacyCandidate, `previous:${account.revision}`);
  }

  function conflict(active: OrderSession, data = active.data): MoveConflict | undefined {
    const head = data?.queue[0];
    if (!data?.account || data.attempt || head?.kind !== 'move') return undefined;
    const result = resolveMove(head, data.account);
    return result.kind === 'choice' ? result : undefined;
  }

  function publish(): void {
    const active = session;
    let next: TaskOrderView = inactive;
    if (active) {
      const state = active.data;
      const choice = active.completeMembership && !active.read ? conflict(active)?.preview : undefined;
      const legacyPreview = legacy(active);
      let captureError: TaskOrderCaptureError | undefined;
      if (active.pause === 'storage-error' && !state) captureError = blocksInitialPull() ? 'account-sync-blocked' : 'order-only';
      const common = {
        ...active.scope, ids: project(active), revision: state?.account?.revision ?? null, legacyPreview,
        captureError,
        recoveredStorage: active.recoveredStorage,
        storageIsolation: active.pause === 'unavailable' ? active.storageIsolation : undefined,
      };
      const canMove = Boolean(state && active.visibleIds.length > 1 && !active.pause && !choice && !active.read && active.capability !== 'unsupported'
        && (active.completeMembership || !state.account));
      if (active.pause) next = { ...common, kind: active.pause, canMove: false };
      else if (active.capability === 'unsupported') next = { ...common, kind: 'unavailable', canMove: false };
      else if (choice) next = { ...common, ids: choice.accountIds, kind: 'choice', revision: choice.revision, choice, canMove: false };
      else if (!online) next = { ...common, kind: 'offline', canMove };
      else if (state?.queue.length) next = { ...common, kind: 'pending', canMove };
      else next = { ...common, kind: state?.account && active.completeMembership && !active.read ? 'ready' : 'loading', canMove };
    }
    if (JSON.stringify(view) === JSON.stringify(next)) return;
    view = next;
    options.changed();
  }

  async function save(active: OrderSession, update: (state: TaskOrderDurableState) => TaskOrderDurableState, initial = false): Promise<boolean> {
    if (!storage) throw error('UNAVAILABLE');
    const job = active.serial.then(async () => {
      const assertCurrent = () => { if (current(active.scope) !== active) throw error('ACTOR_MISMATCH'); };
      assertCurrent();
      let working = false;
      try {
        const change: TaskOrderUpdate = (stored) => {
          assertCurrent();
          working = true;
          const currentState: TaskOrderDurableState = stored ?? {
            version: 1, uid: active.scope.uid, deviceId: active.deviceId, queue: [], legacyCandidate: active.initialCandidate,
          };
          const result = update(currentState);
          working = false;
          return result;
        };
        const result = initial && storage.captureInitial
          ? await storage.captureInitial(active.scope.uid, active.deviceId, active.initialCandidate, assertCurrent, change)
          : { state: await storage.update(active.scope.uid, active.deviceId, change) };
        if ('isolation' in result) {
          if (session === active) {
            active.storageIsolation = result.isolation;
            active.pause = 'unavailable';
            publish();
          }
          return false;
        }
        if (session === active) {
          active.data = result.state;
          if (result.recovered) active.recoveredStorage = result.recovered;
          delete active.storageIsolation;
          publish();
        }
        return true;
      } catch (cause) {
        if (session === active && !working) {
          active.pause = 'storage-error';
          publish();
        }
        throw cause;
      }
    });
    active.serial = job.catch(() => undefined);
    return job;
  }

  async function capture(active: OrderSession): Promise<void> {
    const retained = unsaved.get(key(active)) ?? [];
    const captured = await save(active, (state) => {
      if (!retained.length) return state;
      const known = new Set(state.queue.map(({ id }) => id));
      return { ...state, queue: [...state.queue, ...retained.filter(({ id }) => !known.has(id))] };
    }, !active.data);
    if (!captured) return;
    if (unsaved.get(key(active)) === retained) unsaved.delete(key(active));
    if (session === active) {
      if (active.pause === 'storage-error') delete active.pause;
      publish();
    }
  }

  function beginAttempt(intent: OrderIntent, revision: number, idsInOrder: readonly string[], kind: OrderAttempt['kind']): OrderAttempt {
    return { intentId: intent.id, operationId: options.operationId(), expectedRevision: revision, idsInOrder, kind };
  }

  function waitingForTask(active: OrderSession, head: MoveIntent, account: AccountOrder): boolean {
    const known = new Set(account.ids);
    return head.scopeIds.some((id) => !known.has(id) && active.visibleIds.includes(id));
  }

  function canExamineHead(active: OrderSession): boolean {
    const { account, queue } = active.data ?? {};
    const head = queue?.[0];
    if (!active.completeMembership || !account || head?.kind !== 'move' || waitingForTask(active, head, account)) return false;
    return resolveMove(head, account).kind !== 'choice';
  }

  return {
    reset() { session = null; publish(); },
    async open(scope: TaskOrderScope, deviceId: string, previousIds: readonly string[] | null) {
      if (!storage) return;
      const legacyCandidate = safeIds(previousIds) && previousIds.length > 0 ? previousIds : null;
      const active: OrderSession = {
        scope: { uid: scope.uid, generation: scope.generation }, deviceId, initialCandidate: legacyCandidate, data: null, visibleIds: legacyCandidate ?? [], unconfirmedIds: new Set(),
        completeMembership: false, capability: 'pending', serial: Promise.resolve(),
      };
      session = active;
      publish();
      try { await capture(active); } catch { /* Preserve the old cache until this operation can be retried. */ }
    },
    blocksInitialPull,
    setOnline(next: boolean) { online = next; publish(); },
    setMembership(ids: readonly string[], complete: boolean, unconfirmed: readonly string[]) {
      if (!session) return;
      session.unconfirmedIds = new Set(unconfirmed);
      if (session.completeMembership === complete && sameIds(session.visibleIds, ids)) return;
      session.visibleIds = ids;
      session.completeMembership = complete;
      publish();
    },
    getTaskOrder: (): TaskOrderView => view,
    async refreshStorage(scope: TaskOrderScope) {
      const active = session;
      if (!storage || !active || active !== current(scope) || !active.data || active.pause === 'storage-error') return;
      const serial = active.serial;
      try {
        await serial;
        const latest = await storage.read(active.scope.uid, active.deviceId);
        if (session !== active || serial !== active.serial || !latest) return;
        active.data = latest;
        publish();
      } catch {
        if (session !== active || serial !== active.serial) return;
        active.pause = 'storage-error';
        publish();
      }
    },
    shouldProbe: () => Boolean(session?.data),
    canProbeWhileHeld: () => Boolean(session?.data && !session.pause && session.capability !== 'unsupported'),
    hasWork: () => Boolean(session && session.capability === 'supported' && !session.pause
      && (session.read || (session.completeMembership && session.data?.attempt) || canExamineHead(session))),
    async prepare(scope: TaskOrderScope): Promise<TaskOrderRequest | undefined> {
      const active = session;
      if (!active || active !== current(scope) || active.capability !== 'supported' || active.pause) return undefined;
      if (active.read && !active.part) return { version: 1, read: { revision: active.read.order.revision, offset: active.read.nextOffset } };
      if (!active.completeMembership) return undefined;
      const before = active.data;
      if (!before?.attempt && canExamineHead(active)) {
        try {
          await save(active, (state) => {
            const head = state.queue[0];
            if (state.attempt || !state.account || head?.kind !== 'move' || waitingForTask(active, head, state.account)) return state;
            const resolution = resolveMove(head, state.account);
            if (resolution.kind === 'choice') return state;
            if (resolution.kind === 'done') return { ...state, queue: state.queue.slice(1) };
            return { ...state, attempt: beginAttempt(head, state.account.revision, resolution.ids, 'move') };
          });
        } catch { return undefined; }
      }
      if (session !== active) return undefined;
      const attempt = active.data?.attempt;
      if (!attempt) return undefined;
      const { operationId, expectedRevision, idsInOrder } = attempt;
      if (idsInOrder.length <= TASK_ORDER_PAGE_SIZE) return { version: 1, write: { operationId, expectedRevision, idsInOrder: [...idsInOrder] } };
      const part = active.part?.operationId === operationId ? active.part.next : 0;
      const start = part * TASK_ORDER_PAGE_SIZE;
      return { version: 1, write: { operationId, expectedRevision, idsInOrder: idsInOrder.slice(start, start + TASK_ORDER_PAGE_SIZE), part, parts: Math.ceil(idsInOrder.length / TASK_ORDER_PAGE_SIZE) } };
    },
    async accept(scope: TaskOrderScope, request: TaskOrderRequest | undefined, reply: TaskOrderReply | undefined) {
      const active = session;
      if (!active || active !== current(scope) || !active.data) return;
      if (!reply) {
        active.capability = 'unsupported';
        delete active.read;
        delete active.part;
        publish();
        return;
      }
      try {
        const outgoing = request?.write;
        const receipt = reply.write;
        if (Boolean(outgoing) !== Boolean(receipt) || (outgoing && receipt?.operationId !== outgoing.operationId)) throw error('INVALID_ENVELOPE');
        if (receipt?.kind === 'staged' && (outgoing?.part !== receipt.part || outgoing.parts === undefined || receipt.part >= outgoing.parts - 1)) throw error('INVALID_ENVELOPE');
        if (receipt?.kind === 'ack' && outgoing && (receipt.acceptedRevision !== outgoing.expectedRevision + 1
          || (outgoing.part !== undefined && outgoing.part !== outgoing.parts - 1))) throw error('INVALID_ENVELOPE');
        active.capability = 'supported';
        if (receipt?.kind === 'staged') {
          delete active.read;
          active.part = { operationId: receipt.operationId, next: receipt.part + 1 };
          publish();
          return;
        }
        const { page } = reply;
        const prior = active.read;
        const append = Boolean(request?.read?.offset && prior && page.revision === prior.order.revision);
        if (append && (!prior || !page.ids.length || request?.read?.offset !== prior.nextOffset || page.initialized !== prior.order.initialized
          || (page.nextOffset !== null && page.nextOffset !== prior.nextOffset + TASK_ORDER_PAGE_SIZE))) throw error('INVALID_ENVELOPE');
        if (!append && page.nextOffset !== null && page.nextOffset !== TASK_ORDER_PAGE_SIZE) throw error('INVALID_ENVELOPE');
        const cached = !append && active.data.account?.revision === page.revision ? active.data.account : undefined;
        if (cached && (cached.initialized !== page.initialized || !sameIds(cached.ids.slice(0, TASK_ORDER_PAGE_SIZE), page.ids)
          || (cached.ids.length > TASK_ORDER_PAGE_SIZE) !== (page.nextOffset !== null))) throw error('INVALID_ENVELOPE');
        const nextOffset = cached ? null : page.nextOffset;
        const ids = cached?.ids ?? (append && prior ? [...prior.order.ids, ...page.ids] : page.ids);
        if (!safeIds(ids)) throw error('INVALID_ENVELOPE');
        const order: AccountOrder = { revision: page.revision, initialized: page.initialized, ids };
        active.read = nextOffset === null ? undefined : { order, nextOffset };
        delete active.part;
        if (receipt || nextOffset === null) {
          await save(active, (state) => {
            if (nextOffset === null && state.account?.revision === order.revision
              && (state.account.initialized !== order.initialized || !sameIds(state.account.ids, order.ids))) throw error('INVALID_ENVELOPE');
            const accepted = nextOffset === null && (state.account?.revision ?? -1) <= order.revision
              && state.account?.revision !== order.revision ? order : state.account;
            if (!receipt || state.attempt?.operationId !== receipt.operationId) {
              return accepted === state.account ? state : { ...state, account: accepted };
            }
            const head = state.queue[0];
            const tail = state.queue.slice(1);
            if (receipt.kind === 'ack') {
              return { ...state, account: accepted, attempt: undefined,
                queue: tail.map((intent) => intent.kind === 'move' && intent.first ? { ...intent, first: false } : intent),
                legacyCandidate: head.kind === 'restore' ? null : state.legacyCandidate };
            }
            const queue = head.kind === 'restore' ? tail : state.attempt.kind === 'choice' ? [{ ...head, requiresChoice: true as const }, ...tail] : state.queue;
            return { ...state, account: accepted, queue, attempt: undefined };
          });
        }
        publish();
      } catch {
        if (session === active && !active.pause) active.pause = 'unavailable';
        if (session === active) {
          delete active.read;
          delete active.part;
          publish();
        }
      }
    },
    transportFailed(scope: TaskOrderScope) {
      if (!session || session !== current(scope)) return;
      session.pause = 'unavailable';
      delete session.read;
      delete session.part;
      publish();
    },
    async moveTaskOrder(input: TaskOrderMoveInput) {
      const active = current(input);
      if (view.kind === 'inactive' || !view.canMove || view.revision !== input.revision) throw error('CONFLICT');
      const first = !active.data?.account?.initialized;
      const establishedIds = active.data?.account ? new Set(active.data.account.ids) : null;
      const independentIds = first ? input.scopeIds.filter((id) => establishedIds?.has(id) ?? !active.unconfirmedIds.has(id)) : undefined;
      const intent: MoveIntent = {
        kind: 'move', id: options.operationId(), scopeIds: [...input.scopeIds], movedId: input.movedId,
        targetId: input.targetId, placement: input.placement, first, independentIds,
      };
      if (!validMove(intent)) throw error('INVALID_ENVELOPE');
      if (sameIds(intent.scopeIds, moveScope(intent))) return;
      try {
        await save(active, (state) => {
          const selected = new Set(intent.scopeIds);
          // Compare against the same visible membership used to open the move.
          const ids = permute(active.visibleIds, project(active, state));
          if ((state.account?.revision ?? null) !== input.revision || conflict(active, state)
            || !sameIds(surviving(ids, selected), intent.scopeIds)) throw error('CONFLICT');
          return { ...state, queue: [...state.queue, intent] };
        });
      } catch (cause) {
        if (active.pause === 'storage-error' || (session !== active && (cause as { code?: string }).code === 'ACTOR_MISMATCH')) {
          unsaved.set(key(active), [...(unsaved.get(key(active)) ?? []), intent]);
          if (session && key(session) === key(active)) session.pause = 'storage-error';
          publish();
        }
        throw cause;
      }
      if (session === active) options.requestSync();
    },
    async chooseTaskOrder(input: TaskOrderChoiceInput) {
      const active = current(input);
      if (input.choice !== 'account' && input.choice !== 'device') throw error('INVALID_ENVELOPE');
      await save(active, (state) => {
        const choice = conflict(active, state);
        if (!choice || choice.preview.token !== input.token || choice.preview.revision !== input.revision
          || !active.completeMembership || active.read || active.pause) throw error('CONFLICT');
        const head = state.queue[0];
        if (head.kind !== 'move') throw error('CONFLICT');
        if (input.choice === 'account') return { ...state, queue: state.queue.slice(1) };
        return { ...state, attempt: beginAttempt(head, choice.preview.revision, choice.ids, 'choice') };
      });
      if (session === active) options.requestSync();
    },
    async restorePreviousTaskOrder(input: PreviousTaskOrderInput) {
      const active = current(input);
      await save(active, (state) => {
        const account = state.account;
        const candidate = state.legacyCandidate;
        if (!active.completeMembership || active.read || active.pause || !account || !candidate || state.queue.length || account.revision !== input.revision
          || input.token !== `previous:${account.revision}`) throw error('CONFLICT');
        const preview = alternatives(account, candidate, input.token);
        if (!preview) throw error('CONFLICT');
        const intent: RestoreIntent = { kind: 'restore', id: options.operationId() };
        const selected = surviving(preview.deviceIds, new Set(candidate));
        return { ...state, queue: [intent], attempt: beginAttempt(intent, account.revision, selected, 'restore') };
      });
      if (session === active) options.requestSync();
    },
    async retryTaskOrder(scope: TaskOrderScope) {
      const active = current(scope);
      if (!active.data || active.pause === 'storage-error') await capture(active);
      if (session !== active) return;
      if (active.storageIsolation) {
        options.requestSync();
        return;
      }
      if (active.capability === 'unsupported' || active.pause === 'unavailable') active.capability = 'pending';
      delete active.pause;
      delete active.part;
      publish();
      options.requestSync();
    },
  };
}
