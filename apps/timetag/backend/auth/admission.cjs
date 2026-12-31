const { createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const { setImmediate } = require('node:timers/promises');
const { hashAdmissionToken, isAdmissionToken, MAX_BROWSER_ADMISSION_CANDIDATES } = require('./admission-store.cjs');

const ADMISSION_SCOPE_COOKIE = 'timetag_admission_proof';
const TICKET_LIFETIME_MS = 2_500;
const BROWSER_CANDIDATE_LIFETIME_SECONDS = 30 * 24 * 60 * 60;
const CANDIDATE_SUFFIX = /^[A-Za-z0-9_-]{32}$/;
const CANDIDATE_PROOF = /^(\d{1,16})\.(-|[a-f0-9]{64})\.([a-f0-9]{64})$/;
const INSTALLATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9:._-]{1,160}$/;
const FINGERPRINT = /^[a-f0-9]{64}$/;
const ACCOUNT_EXECUTION_ID = /^[A-Za-z0-9_-]{22}$/;
const PRESENCE_WINDOW_MS = 1_500;
const MAX_PARENT_SEGMENTS = 32;
const idle = { state: 'idle', ownerHash: null, expiresAt: null };
const complete = { status: 204, body: null };

class AdmissionUnavailableError extends Error {}
class InvalidAdmissionScopeError extends Error {}

function errorResult(status, error) { return { status, body: { error } }; }

function ownerState(state, ownerHash, expiresAt = null) {
  return { state, ownerHash, expiresAt };
}

function matchesOwner(row, token, state) {
  return row.state === state && isAdmissionToken(token) && row.ownerHash === hashAdmissionToken(token);
}

function matchesSelection(publication, selection) {
  const selected = publication.selected;
  return !publication.pending && selected?.id === selection.id && selected?.tokenHash === selection.tokenHash;
}

function matchesPushSelection(publication, selection) {
  const held = publication.push?.selection;
  return held && matchesSelection(publication, selection) && held.id === selection.id &&
    held.tokenHash === selection.tokenHash && held.accountId === selection.accountId;
}

function matchesSubscriptionWrite(authorized, write) {
  return authorized?.method === write.method && authorized.installationId === write.installationId && authorized.key === write.key;
}

function invalidPushPermit() { return errorResult(409, 'invalid-push-permit'); }
function pushHeld() { return errorResult(409, 'push-held'); }
function signInPending() { return errorResult(409, 'sign-in-pending'); }
function invalidRequest() { return errorResult(400, 'invalid-admission-request'); }

function admissionUnavailable() { throw new AdmissionUnavailableError(); }

function selectionId(publication) { return publication.selected?.id ?? null; }

function resetPublication(publication, { bootstrapDeparture = publication.bootstrapDeparture, ...fields } = {}) {
  return {
    ...(publication.departed && { departed: publication.departed }),
    ...(bootstrapDeparture && { bootstrapDeparture }),
    selected: publication.selected ?? null,
    pending: null,
    ...fields,
  };
}

function createAdmission({ store, now = Date.now, authority }) {
  async function withScope(identity, decide, publication = false, effects = false) {
    if (!isAdmissionToken(identity.scope)) throw new AdmissionUnavailableError();
    try {
      const result = await store.withScope(identity, decide, { publication, effects });
      if (result !== null) return result;
    } catch {
      throw new AdmissionUnavailableError();
    }
    throw new AdmissionUnavailableError();
  }

  function grant(identity, kind, { usePublication = false, purpose, selection } = {}) {
    return withScope(identity, (row, publication, effect) => {
      const at = now();
      const released = authority && releasableParent(row, publication, effect, at);
      if ((row.state === 'armed' || row.state === 'started') && !released) return { result: pushHeld() };
      const expiredReservation = row.state === 'reserved' && row.expiresAt <= at;
      const executing = publication?.executing;
      const terminalOwner = row.state === 'signing-in' && executing?.terminal === true && executing.ownerHash === row.ownerHash;
      if (publication?.pending || (row.state !== 'idle' && !released && !expiredReservation && !terminalOwner)) {
        return { result: signInPending() };
      }
      if (selection && !matchesSelection(publication, selection)) return { result: invalidPushPermit() };
      const token = randomBytes(32).toString('base64url');
      const ownerHash = hashAdmissionToken(token);
      const next = kind === 'ticket' ? ownerState('reserved', ownerHash, at + TICKET_LIFETIME_MS) : ownerState('armed', ownerHash);
      const updatePublication = publication && (purpose || expiredReservation || terminalOwner);
      const updatedPublication = updatePublication
        ? resetPublication(publication, purpose ? { purpose, ...(authority && { reservedGeneration: selectionId(publication) }) } : {})
        : undefined;
      return {
        next,
        ...(released && { effect: closeParent(effect) }),
        publication: selection ? { ...(updatedPublication ?? publication), push: { selection } } : updatedPublication,
        result: { status: 200, body: { [kind]: token } },
      };
    }, usePublication, Boolean(authority));
  }

  function changePush(identity, permit, from, to, { usePublication = false, selection } = {}) {
    return withScope(identity, (row, publication) => {
      if (!matchesOwner(row, permit, from) ||
          (selection && !matchesPushSelection(publication, selection))) return { result: invalidPushPermit() };
      if (to === 'idle') {
        if (publication?.push) {
          const { push, ...rest } = publication;
          return { next: idle, publication: rest, result: complete };
        }
        return { next: idle, result: complete };
      }
      return { next: ownerState(to, row.ownerHash), result: complete };
    }, usePublication);
  }

  function authorizeWrite(identity, permit, selection, headers) {
    const method = headers.get('x-timetag-push-method');
    const installationId = headers.get('x-timetag-push-installation');
    const key = headers.get('idempotency-key');
    if ((method !== 'PUT' && method !== 'DELETE') || !INSTALLATION_ID.test(installationId ?? '') ||
        !IDEMPOTENCY_KEY.test(key ?? '')) return invalidPushPermit();
    const write = { method, installationId, key };
    return withScope(identity, (row, publication) => {
      if (!matchesOwner(row, permit, 'started') || !matchesPushSelection(publication, selection)) {
        return { result: invalidPushPermit() };
      }
      const existing = publication.push.write;
      if (existing) return { result: matchesSubscriptionWrite(existing, write) ? complete : invalidPushPermit() };
      return { publication: { ...publication, push: { selection, write } }, result: complete };
    }, true);
  }

  return {
    ...(authority && createEffectAdmission({ store, withScope, now, authority })),
    grantPublication(identity, purpose) { return grant(identity, 'ticket', { usePublication: true, purpose }); },
    withPublication(identity, decide) { return withScope(identity, decide, true, Boolean(authority)); },
    handleSubscriptionAction(action, identity, request, selection) {
      if (request.body !== null) return errorResult(400, 'invalid-admission-request');
      const permit = request.headers.get('x-timetag-push-permit');
      switch (action) {
        case '/admission/push/arm': return grant(identity, 'permit', { usePublication: true, selection });
        case '/admission/push/start': return changePush(identity, permit, 'armed', 'started', { usePublication: true, selection });
        case '/admission/push/cancel': return changePush(identity, permit, 'armed', 'idle', { usePublication: true });
        case '/admission/push/settle': return changePush(identity, permit, 'started', 'idle', { usePublication: true });
        case '/admission/push/authorize-write': return authorizeWrite(identity, permit, selection, request.headers);
        default: return null;
      }
    },
    subscriptionWriteGuard(identity, selection, permit) {
      return (connection, write) => {
        function authorize(scope) {
          if (!scope) return admissionUnavailable();
          const { row, account } = scope;
          if (!matchesOwner(row, permit, 'started') || !matchesPushSelection(account, selection) ||
              !matchesSubscriptionWrite(account.push.write, write)) return null;
          return { ownerHash: row.ownerHash, generation: selection.id };
        }
        try {
          if (!identity.authorityHash) throw new AdmissionUnavailableError();
          const scope = store.readSubscriptionScope(connection, identity);
          return typeof scope?.then === 'function' ? scope.then(authorize, admissionUnavailable) : authorize(scope);
        } catch {
          return admissionUnavailable();
        }
      };
    },
    handle(action, identity, request, { usePublication = false } = {}) {
      if (request.body !== null) return errorResult(400, 'invalid-admission-request');
      const permit = request.headers.get('x-timetag-push-permit');
      switch (action) {
        case '/admission/sign-in': return grant(identity, 'ticket');
        case '/admission/push/arm': return grant(identity, 'permit', { usePublication });
        case '/admission/push/start': return changePush(identity, permit, 'armed', 'started');
        case '/admission/push/settle': return changePush(identity, permit, 'started', 'idle');
        default: return null;
      }
    },
    beginLogin(identity, ticket) {
      return withScope(identity, (row) => {
        if (!matchesOwner(row, ticket, 'reserved') || row.expiresAt <= now()) {
          return { result: errorResult(409, 'invalid-admission-ticket') };
        }
        return { next: ownerState('signing-in', row.ownerHash), result: complete };
      });
    },
    async finishLogin(identity, ticket, willPublishCookie) {
      const result = await withScope(identity, (row) => {
        if (!matchesOwner(row, ticket, 'signing-in')) return { result: false };
        // Keep Push fenced after a successful login in this isolated proof.
        // Cookie readback completes publication in the runtime path.
        const next = willPublishCookie ? ownerState('awaiting-cookie', row.ownerHash) : idle;
        return { next, result: true };
      });
      if (!result) throw new AdmissionUnavailableError();
    },
  };
}

function pendingSegment(parent) {
  return parent?.segment && !parent.segment.terminal ? parent.segment : null;
}

function releasableParent(row, publication, effect, at) {
  const parent = effect?.parent;
  return parent && (row.state === 'armed' || row.state === 'started') && !pendingSegment(parent) &&
    (parent.expiresAt <= at || parent.selection && publication.departed === parent.selection.id);
}

function accountCanYield(row, publication, at) {
  return !publication.pending && (row.state === 'idle' || row.state === 'reserved' && row.expiresAt <= at ||
    row.state === 'signing-in' && publication.executing?.terminal && publication.executing.ownerHash === row.ownerHash);
}

function closeParent(effect) {
  const { parent, ...remaining } = effect;
  return remaining;
}

function observationMatches(kind, observation) {
  if (kind === 'local') return observation === undefined;
  if (!observation || typeof observation !== 'object' || Object.keys(observation).length !== 1) return false;
  switch (kind) {
    case 'subscribe': case 'unsubscribe':
      return observation.fingerprint === null ||
        typeof observation.fingerprint === 'string' && FINGERPRINT.test(observation.fingerprint);
    case 'permission':
      return ['default', 'granted', 'denied'].includes(observation.permission);
    case 'worker-register':
      return ['present', 'absent'].includes(observation.worker);
    default: return false;
  }
}

function sameSelection(parent, publication, selection) {
  return selection && matchesSelection(publication, selection) && parent.selection?.id === selection.id &&
    parent.selection.tokenHash === selection.tokenHash && parent.selection.accountId === selection.accountId;
}

function writeTuple(method, installationId, key, pending) {
  if ((method !== 'PUT' && method !== 'DELETE') || !INSTALLATION_ID.test(installationId ?? '') ||
      !IDEMPOTENCY_KEY.test(key ?? '') || (pending !== null && (pending !== '1' || method !== 'DELETE'))) return null;
  if (pending && (!key.startsWith('withdraw-') || !IDEMPOTENCY_KEY.test(key.slice(9)))) return null;
  return { method, installationId, key, pendingCreate: pending === '1' };
}

function sameWrite(authorized, write) {
  return matchesSubscriptionWrite(authorized, write) && authorized.pendingCreate === Boolean(write.pendingCreate);
}

function fields(value, accepted) {
  return value && Object.keys(value).every((key) => accepted.includes(key));
}

function createEffectAdmission({ store, withScope, now, authority }) {
  function deriveToken(label, ...parts) {
    return createHmac('sha256', Buffer.from(authority, 'base64url')).update([label, ...parts].join('\0')).digest('base64url');
  }

  function currentOwner(effect, permit) {
    return isAdmissionToken(permit) && effect.parent?.ownerHash === hashAdmissionToken(permit) ? effect.parent : null;
  }

  function heldState(parent) {
    const segment = pendingSegment(parent);
    if (!segment) return 'held';
    if (!segment.confirmed) return 'indeterminate';
    return now() - segment.pulseAt < PRESENCE_WINDOW_MS ? 'held' : 'unknown';
  }

  function expires() { return now() + TICKET_LIFETIME_MS; }

  function startParent(selection, purpose, extra = {}) {
    const permit = randomBytes(32).toString('base64url');
    const owner = randomBytes(16).toString('base64url');
    const parent = { owner, ownerHash: hashAdmissionToken(permit), selection, purpose, expiresAt: expires(), used: [], ...extra };
    return { permit, owner, parent };
  }

  function active(effect, row, publication) {
    return releasableParent(row, publication, effect, now()) ? closeParent(effect) : effect;
  }

  function newGrant(row, publication, effect, selection, headers) {
    const purpose = headers.get('x-timetag-push-purpose');
    if (!['enable', 'retry', 'maintenance'].includes(purpose)) return { result: invalidRequest() };
    if (!selection || !matchesSelection(publication, selection)) return { result: invalidPushPermit() };
    const current = active(effect, row, publication);
    if (current.parent) return { result: pushHeld() };
    if (current.quarantine && !(current.quarantine.reconciled === selection.id && purpose === 'enable')) return { result: pushHeld() };
    if (!effect.parent && !accountCanYield(row, publication, now())) return { result: signInPending() };
    const { permit, owner, parent } = startParent(selection, purpose);
    const previous = current.departure;
    const departed = previous && publication.departed === previous.generation;
    const fingerprint = headers.get('x-timetag-push-fingerprint');
    const installationId = headers.get('x-timetag-push-installation');
    if ((fingerprint !== null && !FINGERPRINT.test(fingerprint)) || (installationId !== null && !INSTALLATION_ID.test(installationId))) {
      return { result: invalidRequest() };
    }
    const disposition = departed ? previous.disposition ?? 'superseded' : undefined;
    const departure = departed && purpose === 'enable' && fingerprint === previous.fingerprint &&
      installationId === (previous.installationId ?? null) ? disposition : undefined;
    const updated = { ...current, parent };
    delete updated.withdrawal;
    if (departed) updated.departure = { ...previous, disposition };
    return {
      next: ownerState('armed', parent.ownerHash),
      effect: updated,
      result: { status: 200, body: { permit, owner, ...(departure && { departure }) } },
    };
  }

  function compensate(row, publication, effect, value) {
    if (!fields(value, ['action', 'fingerprint', 'installationId']) || !FINGERPRINT.test(value.fingerprint ?? '') ||
        (value.installationId !== undefined && !INSTALLATION_ID.test(value.installationId))) return { result: invalidRequest() };
    const current = active(effect, row, publication);
    const prior = current.departure;
    if (publication.selected || publication.pending || current.quarantine || current.parent ||
        (!effect.parent && !accountCanYield(row, publication, now())) || !prior || publication.departed !== prior.generation ||
        prior.disposition || prior.fingerprint !== value.fingerprint || prior.installationId !== value.installationId) {
      return { result: invalidPushPermit() };
    }
    const { permit, owner, parent } = startParent(null, 'compensate', { fingerprint: prior.fingerprint });
    return { next: ownerState('armed', parent.ownerHash), effect: { ...current, parent }, result: { status: 200, body: { permit, owner } } };
  }

  function beginEffect(row, publication, effect, parent, value, selection) {
    const { kind, segment, observation } = value;
    if (!fields(value, ['action', 'kind', 'segment', 'observation']) ||
        !observationMatches(kind, observation) || (kind === 'unsubscribe' && !observation.fingerprint)) return { result: invalidRequest() };
    if (parent.purpose === 'compensate') {
      if (kind !== 'unsubscribe' || parent.fingerprint !== observation.fingerprint ||
          publication.selected || publication.pending || effect.quarantine) return { result: invalidPushPermit() };
    } else if (!sameSelection(parent, publication, selection)) return { result: invalidPushPermit() };
    if (releasableParent(row, publication, effect, now())) return { result: invalidPushPermit() };
    const pending = pendingSegment(parent);
    if (pending?.id === segment && pending.kind === kind && JSON.stringify(pending.observation) === JSON.stringify(observation)) {
      return { result: { status: 200, body: { segment } } };
    }
    if (pending || parent.used.includes(segment) || parent.used.length >= MAX_PARENT_SEGMENTS ||
        parent.purpose === 'compensate' && parent.used.length !== 0) {
      return { result: invalidPushPermit() };
    }
    const afterPut = kind === 'local' && parent.write?.method === 'PUT' && parent.write.committed === true;
    const next = {
      ...parent, used: [...parent.used, segment],
      segment: { id: segment, kind, observation, ...(afterPut && { afterPut }) },
    };
    return {
      next: ownerState('started', parent.ownerHash),
      effect: { ...effect, parent: next },
      result: { status: 200, body: { segment } },
    };
  }

  function finishEffect(effect, parent, segment, outcome, observation, quarantined) {
    const terminal = { outcome, observation };
    const nextParent = { ...parent, segment: { ...segment, terminal }, expiresAt: expires() };
    const updated = quarantined
      ? { ...effect, quarantine: { ...effect.quarantine, parent: nextParent } }
      : { ...effect, parent: nextParent };
    if (!quarantined && parent.purpose === 'compensate' && observation?.fingerprint === null) {
      updated.departure = { ...effect.departure, disposition: 'compensated' };
    } else if (!quarantined && segment.kind === 'subscribe' && outcome === 'applied' &&
        segment.observation.fingerprint === null && FINGERPRINT.test(observation?.fingerprint ?? '')) {
      updated.departure = { owner: parent.owner, generation: parent.selection.id, fingerprint: observation.fingerprint };
    }
    return { effect: updated, result: complete };
  }

  function effectAction(row, publication, effect, permit, value, selection) {
    if (value?.action === 'compensate') return compensate(row, publication, effect, value);
    if (!INSTALLATION_ID.test(value?.segment ?? '')) return { result: invalidRequest() };
    const activeParent = currentOwner(effect, permit);
    const quarantined = !activeParent && isAdmissionToken(permit) && effect.quarantine?.parent.ownerHash === hashAdmissionToken(permit);
    const parent = activeParent ?? (quarantined ? effect.quarantine.parent : null);
    if (!parent) return { result: invalidPushPermit() };
    if (value.action === 'begin' && !quarantined) return beginEffect(row, publication, effect, parent, value, selection);
    const segment = parent.segment;
    if (value.action === 'cancel' && fields(value, ['action', 'segment']) && !quarantined &&
        (!segment || segment.terminal) && !parent.used.includes(value.segment) && parent.used.length < MAX_PARENT_SEGMENTS) {
      // This also orders a cancelled request that never reached the server
      // ahead of any late delivery of that exact nonce.
      return { effect: { ...effect, parent: { ...parent, used: [...parent.used, value.segment] } }, result: complete };
    }
    if (segment?.id !== value.segment) return { result: invalidPushPermit() };
    if (value.action === 'terminal' && fields(value, ['action', 'segment', 'outcome', 'observation']) &&
        ['applied', 'unchanged'].includes(value.outcome) && observationMatches(segment.kind, value.observation)) {
      if (segment.terminal) return { result: segment.terminal.outcome === value.outcome &&
        JSON.stringify(segment.terminal.observation) === JSON.stringify(value.observation) ? complete : invalidPushPermit() };
      return finishEffect(effect, parent, segment, value.outcome, value.observation, quarantined);
    }
    if (segment.terminal || quarantined) return { result: invalidPushPermit() };
    const updated = (change) => ({ ...effect, parent: { ...parent, segment: { ...segment, ...change } } });
    const ack = deriveToken('start', parent.ownerHash, segment.id);
    switch (value.action) {
      case 'started':
        if (segment.kind === 'local' || !fields(value, ['action', 'segment'])) return { result: invalidRequest() };
        return { effect: updated({ started: true }), result: { status: 200, body: { ack } } };
      case 'pulse':
        if (!segment.started || value.ack !== ack || !fields(value, ['action', 'segment', 'ack'])) return { result: invalidPushPermit() };
        return { effect: updated({ confirmed: true, pulseAt: now() }), result: complete };
      case 'cancel':
        if (segment.started || !fields(value, ['action', 'segment'])) return { result: invalidPushPermit() };
        return { effect: updated({ terminal: { outcome: 'cancelled' } }), result: complete };
      default: return { result: invalidRequest() };
    }
  }

  function status(row, publication, effect) {
    const { parent, quarantine } = active(effect, row, publication);
    const owner = quarantine?.parent ?? parent;
    const segment = owner?.segment;
    const state = quarantine ? quarantine.reconciled ? 'reconciled' : 'paused' : parent ? heldState(parent) : 'idle';
    return { result: { status: 200, body: {
      state, ...(owner && { owner: owner.owner }),
      ...(segment && { segment: segment.id, kind: segment.kind, terminal: Boolean(segment.terminal) }),
    } } };
  }

  function recovery(effect, value) {
    const { parent, quarantine } = effect;
    if (quarantine || parent?.owner !== value?.owner || parent?.segment?.id !== value?.segment) return { result: invalidPushPermit() };
    if (heldState(parent) !== 'unknown') return { result: pushHeld() };
    const remaining = closeParent(effect);
    delete remaining.withdrawal;
    return { next: idle, effect: { ...remaining, quarantine: { parent } }, result: complete };
  }

  function reconcile(publication, effect, value, selection) {
    const { quarantine } = effect;
    const old = quarantine?.parent;
    const result = old?.segment?.terminal;
    if (!selection || !matchesSelection(publication, selection) || old?.owner !== value?.owner ||
        old?.segment?.id !== value?.segment || !result ||
        !observationMatches(old.segment.kind, value.observation) ||
        JSON.stringify(result.observation) !== JSON.stringify(value.observation)) return { result: invalidPushPermit() };
    return { effect: { ...effect, quarantine: { ...quarantine, reconciled: selection.id } }, result: complete };
  }

  function remoteOnlyPermit(group) { return deriveToken('withdraw', group.ownerHash, group.key); }

  function withdraw(row, publication, effect, request, value, selection) {
    if (!fields(value, ['installationId', 'pendingCreate']) || typeof value.pendingCreate !== 'boolean') return { result: invalidRequest() };
    const write = writeTuple('DELETE', value.installationId, request.headers.get('idempotency-key'), value.pendingCreate ? '1' : null);
    if (!write) return { result: invalidRequest() };
    if (!selection || !matchesSelection(publication, selection) || effect.quarantine) return { result: invalidPushPermit() };
    const current = active(effect, row, publication);
    const group = current.withdrawal;
    const sameGroup = write.pendingCreate && group?.generation === selection.id && sameWrite(group, write);
    if (sameGroup && current.parent?.purpose === 'withdraw' && sameWrite(current.parent.write, write)) {
      return { result: { status: 200, body: { permit: remoteOnlyPermit(group), owner: current.parent.owner, role: 'remote-only' } } };
    }
    const put = current.parent?.write;
    if (current.parent && (pendingSegment(current.parent) || !sameSelection(current.parent, publication, selection) ||
        put?.method !== 'PUT' || put.installationId !== write.installationId ||
        (write.pendingCreate && write.key !== `withdraw-${put.key}`))) return { result: pushHeld() };
    if (!effect.parent && !accountCanYield(row, publication, now())) return { result: signInPending() };
    const { permit, owner, parent } = startParent(selection, 'withdraw', { write });
    // A fresh cleanup owner gets a new permit while the group's receipt and peer permit stay valid.
    const withdrawal = sameGroup ? {
      ...group,
      committed: group.committed ?? (group.owner === effect.parent?.owner
        ? effect.parent.write?.committed === true : group.terminal === true),
    } : { ...write, owner, ownerHash: parent.ownerHash, generation: selection.id, committed: false };
    return {
      next: ownerState('started', parent.ownerHash),
      effect: { ...current, parent, withdrawal },
      result: { status: 200, body: { permit, owner, role: 'owner' } },
    };
  }

  function authorizeWrite(row, publication, effect, permit, headers, selection) {
    const write = writeTuple(headers.get('x-timetag-push-method'), headers.get('x-timetag-push-installation'),
      headers.get('idempotency-key'), headers.get('x-timetag-pending-create'));
    if (!write) return { result: invalidRequest() };
    const parent = currentOwner(effect, permit);
    if (!parent || releasableParent(row, publication, effect, now()) || !sameSelection(parent, publication, selection) ||
        pendingSegment(parent) || parent.purpose === 'maintenance' && write.method === 'PUT') return { result: invalidPushPermit() };
    if (parent.write && sameWrite(parent.write, write)) return { result: complete };
    if (parent.purpose === 'withdraw' || (parent.write && !parent.write.terminal &&
        headers.get('x-timetag-push-retire-key') !== parent.write.key)) return { result: invalidPushPermit() };
    const updated = { ...effect, parent: { ...parent, write, expiresAt: expires() } };
    if (updated.departure?.owner === parent.owner) updated.departure = { ...updated.departure, installationId: write.installationId };
    return { next: ownerState('started', parent.ownerHash), effect: updated, result: complete };
  }

  return {
    handleEffectAction(action, identity, request, value, selection) {
      const permit = request.headers.get('x-timetag-push-permit');
      return withScope(identity, (row, publication, effect) => {
        switch (action) {
          case '/admission/push/arm': return newGrant(row, publication, effect, selection, request.headers);
          case '/admission/push/authorize-write': return authorizeWrite(row, publication, effect, permit, request.headers, selection);
          case '/admission/push/effect': return effectAction(row, publication, effect, permit, value, selection);
          case '/admission/push/status': return status(row, publication, effect);
          case '/admission/push/recover':
            return fields(value, ['owner', 'segment']) && typeof value.owner === 'string' && INSTALLATION_ID.test(value.segment ?? '')
              ? recovery(effect, value) : { result: invalidRequest() };
          case '/admission/push/reconcile':
            return fields(value, ['owner', 'segment', 'observation']) ? reconcile(publication, effect, value, selection) : { result: invalidRequest() };
          case '/admission/push/withdraw': return withdraw(row, publication, effect, request, value, selection);
          case '/admission/push/cancel': case '/admission/push/settle': {
            const parent = currentOwner(effect, permit);
            if (!parent) return { result: invalidPushPermit() };
            if (pendingSegment(parent)) return { result: pushHeld() };
            const remaining = closeParent(effect);
            if (remaining.quarantine?.reconciled === parent.selection?.id && parent.purpose === 'enable' &&
                parent.write?.method === 'PUT' && parent.write.committed && parent.segment?.afterPut &&
                parent.segment.terminal?.outcome === 'applied' && action === '/admission/push/settle') {
              delete remaining.quarantine;
            }
            return { next: idle, effect: remaining, result: complete };
          }
          default: return { result: errorResult(404, 'not-found') };
        }
      }, true, true);
    },
    effectWriteGuard(identity, selection, permit) {
      const withdrawalReceipt = {
        origin: identity.origin,
        scopeHash: hashAdmissionToken(identity.scope),
        accountId: selection.accountId,
      };
      return (connection, write) => {
        const authorize = (scope) => {
          if (!scope) return admissionUnavailable();
          const { row, account, effect, updateEffect } = scope;
          const group = effect.withdrawal;
          const sameGroup = group?.pendingCreate && group.generation === selection.id && sameWrite(group, write);
          const committed = sameGroup && (group.committed ?? group.terminal === true);
          if (sameGroup && !effect.quarantine && matchesSelection(account, selection) && remoteOnlyPermit(group) === permit) {
            return { ownerHash: group.ownerHash, generation: selection.id, withdrawalReceipt, receiptOnly: true, waitForReceipt: !committed };
          }
          const parent = currentOwner(effect, permit);
          if (!parent || row.state !== 'started' || !sameSelection(parent, account, selection) ||
              releasableParent(row, account, effect, now()) || !sameWrite(parent.write, write)) return null;
          const withdrawal = sameGroup && parent.purpose === 'withdraw';
          const completeWrite = (result) => {
            const nextWrite = { ...parent.write, terminal: true, committed: result.status >= 200 && result.status < 300 };
            const next = { ...effect, parent: { ...parent, expiresAt: expires(), write: nextWrite } };
            if (withdrawal) next.withdrawal = { ...group, committed: nextWrite.committed };
            return updateEffect(next);
          };
          return {
            ownerHash: withdrawal ? group.ownerHash : parent.ownerHash,
            generation: selection.id,
            // The current permit gates the request. The exact pending withdrawal can outlive it.
            ...(write.pendingCreate && { withdrawalReceipt }),
            receiptOnly: parent.write.terminal || (withdrawal && committed),
            completeWrite,
          };
        };
        try {
          const scope = store.readSubscriptionScope(connection, identity, { effects: true });
          return typeof scope?.then === 'function' ? scope.then(authorize, admissionUnavailable) : authorize(scope);
        } catch {
          return admissionUnavailable();
        }
      };
    },
  };
}

function publicationName(identity, slot) {
  return `timetag_session_${hashAdmissionToken(identity.origin).slice(0, 12)}_${slot}`;
}

function isProtectedAdmissionCookie(origin, name) {
  return name === ADMISSION_SCOPE_COOKIE || name.startsWith(`timetag_admission_${hashAdmissionToken(origin).slice(0, 12)}_`) ||
    name === publicationName({ origin }, 0) || name === publicationName({ origin }, 1);
}

function isPublicationToken(token) {
  return typeof token === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(token);
}

function publicationToken(identity, entry, cookies) {
  if (entry?.slot !== 0 && entry?.slot !== 1) return null;
  const token = cookies.get(publicationName(identity, entry.slot));
  return isPublicationToken(token) && hashAdmissionToken(token) === entry.tokenHash ? token : null;
}

function presentedCredentials(origin, cookies) {
  return [0, 1].map((slot) => {
    const token = cookies.get(publicationName({ origin }, slot));
    return isPublicationToken(token) ? hashAdmissionToken(token) : null;
  });
}

async function resolveSelectedBrowserIdentity(publicationStore, origin, cookies) {
  const credentials = presentedCredentials(origin, cookies);
  if (!credentials.some(Boolean)) return { origin, scope: null };
  try {
    const result = await publicationStore.readBrowserScope({ origin }, { candidates: [], credentials, hasCredential: true }, { accountOnly: true });
    return { origin, scope: result.invalid ? null : result.scope ?? null };
  } catch {
    throw new AdmissionUnavailableError();
  }
}

function createBrowserAdmission({ store, publicationStore, authority, now = Date.now }) {
  if (!isAdmissionToken(authority)) throw new TypeError('Invalid browser admission authority');
  const authorityHash = hashAdmissionToken(authority);

  function candidatePrefix(origin) {
    return `timetag_admission_${hashAdmissionToken(origin).slice(0, 12)}_`;
  }

  function signature(origin, name, payload) {
    return createHmac('sha256', Buffer.from(authority, 'base64url'))
      .update(`timetag-browser-admission\0${origin}\0${name}\0${payload}`)
      .digest();
  }

  function scopeProof(origin, name, scopeHash) {
    return signature(origin, name, `scope\0${scopeHash}`);
  }

  function presentedCookies(origin, cookies, legacyCookie, { accountOnly = false } = {}) {
    const prefix = candidatePrefix(origin);
    const names = Array.from(cookies.keys()).filter((name) => name.startsWith(prefix));
    if (names.length > MAX_BROWSER_ADMISSION_CANDIDATES) throw new InvalidAdmissionScopeError();
    const candidates = [];
    for (const name of names) {
      const match = CANDIDATE_PROOF.exec(cookies.get(name) ?? '');
      if (!match || !CANDIDATE_SUFFIX.test(name.slice(prefix.length))) throw new InvalidAdmissionScopeError();
      const [, expiration, binding, proof] = match;
      const expiresAt = Number(expiration);
      if (!Number.isSafeInteger(expiresAt) ||
          !timingSafeEqual(signature(origin, name, `${expiration}.${binding}`), Buffer.from(proof, 'hex'))) {
        throw new InvalidAdmissionScopeError();
      }
      if (expiresAt <= now()) {
        if (accountOnly) continue;
        throw new InvalidAdmissionScopeError();
      }
      const matchesScope = binding === '-' ? null : (scopeHash) => Boolean(scopeHash &&
        timingSafeEqual(scopeProof(origin, name, scopeHash), Buffer.from(binding, 'hex')));
      candidates.push({ hash: hashAdmissionToken(name), expiresAt, matchesScope });
    }
    const sessionNames = [publicationName({ origin }, 0), publicationName({ origin }, 1)];
    const credentials = presentedCredentials(origin, cookies);
    const hasCredential = [...sessionNames, legacyCookie, ADMISSION_SCOPE_COOKIE].some((name) => cookies.has(name));
    return { candidates, credentials, hasCredential };
  }

  async function withStore(operation) {
    try {
      return await operation();
    } catch {
      throw new AdmissionUnavailableError();
    }
  }

  return {
    async authorityAvailable(origin) {
      try {
        await store.checkBrowserAuthority({ origin, authorityHash });
        return true;
      } catch {
        return false;
      }
    },
    async resolve(origin, cookies, legacyCookie, { admission = false } = {}) {
      const identity = { origin, authorityHash };
      const options = { accountOnly: !admission };
      if (admission) await withStore(() => store.checkBrowserAuthority(identity));
      const presented = presentedCookies(origin, cookies, legacyCookie, options);
      if (!presented.candidates.length && !presented.hasCredential) return { ...identity, scope: null };
      const resolution = await withStore(() => publicationStore.readBrowserScope(identity, presented, options));
      if (resolution.invalid) throw new InvalidAdmissionScopeError();
      return { ...identity, scope: resolution.scope ?? null };
    },
    async bootstrap(origin, cookies, legacyCookie) {
      const identity = { origin, authorityHash };
      await withStore(() => store.checkBrowserAuthority(identity));
      const presented = presentedCookies(origin, cookies, legacyCookie);
      if (presented.candidates.length) {
        const scope = randomBytes(32).toString('base64url');
        const confirmed = await withStore(() => store.confirmBrowserScope(identity, presented, scope, now));
        if (!confirmed) throw new InvalidAdmissionScopeError();
        return complete;
      }

      const resolution = presented.hasCredential
        ? await withStore(() => publicationStore.readBrowserScope(identity, presented, { bootstrapNow: now }))
        : {};
      if (resolution.invalid) throw new InvalidAdmissionScopeError();
      const name = candidatePrefix(origin) + randomBytes(24).toString('base64url');
      const expiresAt = now() + BROWSER_CANDIDATE_LIFETIME_SECONDS * 1000;
      const binding = resolution.scopeHash ? scopeProof(origin, name, resolution.scopeHash).toString('hex') : '-';
      const payload = `${expiresAt}.${binding}`;
      const value = `${payload}.${signature(origin, name, payload).toString('hex')}`;
      return { status: 202, body: null, candidate: { name, value, maxAge: BROWSER_CANDIDATE_LIFETIME_SECONDS } };
    },
  };
}

function awaitingPublication(row, pending, id) {
  return row.state === 'awaiting-cookie' && pending && pending.id === id && row.ownerHash === pending.ownerHash;
}

function matchesExecution(executing, receipt) {
  return executing?.ownerHash === receipt.ownerHash && executing.executionId === receipt.executionId;
}

async function recoverAbandonedAccountExecution({ store, origin, scopeHash, ownerHash, executionId, withStoppedAccountExecutors }) {
  if (typeof withStoppedAccountExecutors !== 'function' || typeof store?.withAccountExecution !== 'function' ||
      typeof origin !== 'string' || !URL.canParse(origin) || new URL(origin).origin !== origin ||
      typeof scopeHash !== 'string' || !FINGERPRINT.test(scopeHash) ||
      typeof ownerHash !== 'string' || !FINGERPRINT.test(ownerHash) ||
      typeof executionId !== 'string' || !ACCOUNT_EXECUTION_ID.test(executionId)) return false;

  let holdActive = true;
  let recovery;
  async function markTerminal() {
    // Let a guard that returns without awaiting recovery close before any write starts.
    await setImmediate();
    if (!holdActive) return false;
    return store.withAccountExecution({ origin, scopeHash }, (row, publication) => {
      const { pending, executing } = publication;
      if (!holdActive || row.state !== 'signing-in' || row.ownerHash !== ownerHash || pending != null ||
          !matchesExecution(executing, { ownerHash, executionId }) || executing.terminal) return null;
      return { ...publication, executing: { ...executing, terminal: true } };
    });
  }

  let recovered;
  try {
    await withStoppedAccountExecutors({ origin, store }, () => {
      if (!holdActive) return false;
      recovery ??= markTerminal();
      return recovery;
    });
  } finally {
    holdActive = false;
    recovered = await recovery;
  }
  return recovered === true;
}

function createPublication({ store, now = Date.now, runtime = false }) {
  async function recordTerminalOwner(identity, receipt) {
    try {
      await store.withScope(identity, (publication) => {
        const { pending, executing } = publication;
        if (pending || !matchesExecution(executing, receipt) || executing.terminal) return { result: false };
        return {
          publication: { ...publication, executing: { ...executing, terminal: true } },
          result: true,
        };
      });
    } catch {
      // Without a durable terminal marker, keep the admission fence.
    }
  }

  return {
    async handle(action, identity, request, admission, cookies) {
      if (!isAdmissionToken(identity.scope)) throw new AdmissionUnavailableError();
      if (request.body !== null) return errorResult(400, 'invalid-admission-request');
      switch (action) {
        case '/admission/sign-in': return admission.grantPublication(identity, 'login');
        case '/admission/register': return admission.grantPublication(identity, 'register');
        case '/admission/publication/status':
          return admission.withPublication(identity, (row, { pending }) => ({
            result: { status: 200, body: { publication: awaitingPublication(row, pending, pending?.id) ? pending.id : null } },
          }));
        case '/admission/publication/retire':
          return admission.withPublication(identity, (row, publication) => {
            const { pending } = publication;
            if (!awaitingPublication(row, pending, request.headers.get('x-timetag-publication'))) {
              return { result: errorResult(409, 'invalid-publication') };
            }
            if (publicationToken(identity, pending, cookies)) return { result: errorResult(409, 'publication-present') };
            return {
              next: idle,
              publication: resetPublication(publication),
              result: complete,
            };
          });
        default: return null;
      }
    },
    async begin(identity, admission, ticket, purpose) {
      let receipt;
      try {
        return await admission.withPublication(identity, (row, publication) => {
          if (!matchesOwner(row, ticket, 'reserved') || row.expiresAt <= now() || publication.purpose !== purpose || publication.pending ||
              (runtime && publication.reservedGeneration !== selectionId(publication))) {
            return { result: errorResult(409, 'invalid-admission-ticket') };
          }
          // A duplicate delivery has the same ticket. Only this execution
          // can settle if its commit succeeded without an acknowledgement.
          receipt = { ownerHash: row.ownerHash, executionId: randomBytes(16).toString('base64url') };
          return {
            next: ownerState('signing-in', row.ownerHash),
            publication: resetPublication(publication, { executing: receipt }),
            result: { ...complete, receipt },
          };
        });
      } catch (error) {
        if (receipt) await recordTerminalOwner(identity, receipt);
        throw error;
      }
    },
    async finish(identity, admission, receipt, token) {
      const { ownerHash } = receipt;
      try {
        const result = await admission.withPublication(identity, (row, publication) => {
          const { selected = null, pending, executing } = publication;
          if (row.state !== 'signing-in' || row.ownerHash !== ownerHash ||
              pending || !matchesExecution(executing, receipt) || executing.terminal) {
            return { result: { success: false } };
          }
          if (!isPublicationToken(token)) {
            return {
              next: idle,
              publication: resetPublication(publication, { selected }),
              result: { success: true },
            };
          }
          // Late replies may reach a reused slot. Only the recorded hash can
          // select a credential or authenticate the existing selection.
          const slot = selected?.slot === 0 ? 1 : 0;
          const id = randomBytes(16).toString('base64url');
          const issued = { id, slot, tokenHash: hashAdmissionToken(token), ownerHash };
          return {
            next: ownerState('awaiting-cookie', ownerHash),
            publication: resetPublication(publication, { selected, pending: issued }),
            result: { success: true, name: publicationName(identity, slot) },
          };
        });
        if (!result.success) throw new AdmissionUnavailableError();
        return result.name;
      } catch (error) {
        // The handler cannot emit a cookie after finish fails. If publication
        // already committed, the pending record retains its readback fence.
        await recordTerminalOwner(identity, receipt);
        throw error;
      }
    },
    async sessions(identity, cookies) {
      const publication = isAdmissionToken(identity.scope) ? await store.read(identity) : null;
      const { selected, pending } = publication ?? {};
      const selectedToken = publicationToken(identity, selected, cookies);
      return {
        selected: selectedToken,
        selectedId: selected?.id,
        selectedMissing: (selected?.slot === 0 || selected?.slot === 1) && selectedToken === null,
        pending: publicationToken(identity, pending, cookies),
        pendingId: pending?.id,
      };
    },
    settleReadback(identity, admission, id, token, current) {
      return admission.withPublication(identity, (row, publication) => {
        const { pending, selected } = publication;
        if (!awaitingPublication(row, pending, id) || hashAdmissionToken(token) !== pending.tokenHash) return { result: false };
        return {
          next: idle,
          publication: resetPublication(publication, {
            selected: current ? { id, slot: pending.slot, tokenHash: pending.tokenHash } : selected,
            ...(current && { bootstrapDeparture: null }),
            pending: null,
          }),
          result: true,
        };
      });
    },
    clearSelected(identity, id, token, cookieMaxAge) {
      return store.withScope(identity, (publication) => {
        const { selected } = publication;
        if (!selected || selected.id !== id || hashAdmissionToken(token) !== selected.tokenHash) return { result: false };
        const bootstrapDeparture = runtime && Number.isSafeInteger(cookieMaxAge) && cookieMaxAge > 0
          ? { slot: selected.slot, tokenHash: selected.tokenHash, expiresAt: now() + cookieMaxAge * 1000 }
          : undefined;
        return {
          publication: { ...publication, selected: null, ...(runtime && { departed: id, bootstrapDeparture }) },
          result: true,
        };
      });
    },
  };
}

module.exports = {
  ADMISSION_SCOPE_COOKIE, AdmissionUnavailableError, InvalidAdmissionScopeError,
  createAdmission, createBrowserAdmission, createPublication, isProtectedAdmissionCookie,
  recoverAbandonedAccountExecution, resolveSelectedBrowserIdentity,
};
