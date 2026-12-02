'use client';

import type {AnimatedSprite, Container, ImageSource, Texture} from 'pixi.js';
import type {AmbientGeometry, AmbientRect} from './ambient-anchors';
import {creatureAssets, type CreatureArtSpec, type CreatureClipSpec, type CreatureTheme} from './creature-assets';

type Pixi = typeof import('pixi.js');
type LoadedClip = {spec: CreatureClipSpec; bitmap: ImageBitmap; source: ImageSource; frames: readonly Texture[]};
type Facing = 'left' | 'right';
type Actor = {
    art: CreatureArtSpec;
    slot: number;
    node: Container;
    body: AnimatedSprite;
    zone: AmbientRect;
    scale: number;
    facing: Facing;
    sequence: readonly string[];
    sequenceIndex: number;
    action: string | null;
    actionElapsed: number;
    current: LoadedClip | null;
    next: LoadedClip | null;
    displayed: LoadedClip | null;
    transitioning: boolean;
    preload: Promise<LoadedClip | null> | null;
    preloadAction: string | null;
    abort: AbortController;
    disposed: boolean;
    failed: boolean;
    pendingFailure: boolean;
    pendingFacing: Facing | null;
    routeStart: number;
    routeEnd: number;
    originX: number;
};

const sequences: Readonly<Record<string, readonly string[]>> = {
    puzan: ['idle', 'takeoff', 'fly', 'land', 'idle', 'turn'],
    mokhovik: ['idle', 'takeoff', 'fly', 'land', 'idle', 'turn'],
    scorpion: ['idle', 'walk', 'turn', 'threat'],
    juggernaut: ['idle', 'charge', 'turn'],
    screamer: ['idle', 'fly', 'turn', 'dive'],
    familiar: ['idle', 'walk', 'turn'],
    fiend: ['idle', 'walk', 'turn', 'pounce'],
    moth: ['idle', 'takeoff', 'fly', 'turn', 'fly', 'land', 'idle'],
};

function clipDuration(clip: CreatureClipSpec) {
    return clip.frameCount / clip.fps;
}

function disposeClip(clip: LoadedClip | null) {
    if (!clip) return;
    clip.frames.forEach(frame => frame.destroy(false));
    clip.source.destroy();
    clip.bitmap.close();
}

async function loadClip(pixi: Pixi, spec: CreatureClipSpec, signal: AbortSignal): Promise<LoadedClip | null> {
    let bitmap: ImageBitmap | null = null, source: ImageSource | null = null;
    const frames: Texture[] = [];
    try {
        const response = await fetch(spec.url, {signal});
        if (!response.ok) return null;
        bitmap = await createImageBitmap(await response.blob());
        if (bitmap.width !== spec.cellSize * spec.columns || bitmap.height !== spec.cellSize * spec.rows || spec.frameCount > spec.columns * spec.rows) {
            bitmap.close(); return null;
        }
        source = new pixi.ImageSource({resource: bitmap});
        for (let index = 0; index < spec.frameCount; index += 1) {
            frames.push(new pixi.Texture({source, frame: new pixi.Rectangle(index % spec.columns * spec.cellSize, Math.floor(index / spec.columns) * spec.cellSize, spec.cellSize, spec.cellSize), label: `cattasks-creature-${index}`}));
        }
        return {spec, bitmap, source, frames};
    } catch {
        frames.forEach(frame => frame.destroy(false)); source?.destroy(); bitmap?.close();
        return null;
    }
}

function zoneFor(geometry: AmbientGeometry, index: number) {
    const zones = geometry.safeZones.filter(zone => zone.width >= 26 && zone.height >= 24);
    if (!zones.length) return null;
    // Use the currently largest free zones; a single available zone is split
    // into two distinct slots so the paired actors do not share a bay.
    if (zones.length > 1) return zones[index % 2];
    const zone = zones[0];
    const half = zone.width / 2;
    return index % 2 === 0
        ? {x: zone.x, y: zone.y, width: half, height: zone.height}
        : {x: zone.x + half, y: zone.y, width: zone.width - half, height: zone.height};
}

function boundedScale(art: CreatureArtSpec, zone: AmbientRect) {
    const [left, top, right, bottom] = art.bounds;
    const cellSize = Object.values(art.clips)[0]?.cellSize ?? 384;
    const width = Math.max(1, right - left) * cellSize, height = Math.max(1, bottom - top) * cellSize;
    return Math.max(.01, Math.min(.24, (zone.width - 4) / width, (zone.height - 4) / height));
}

function isTurn(action: string | null) { return action === 'turn'; }
function isMoving(action: string) { return action === 'fly' || action === 'walk' || action === 'charge'; }

/**
 * Theme-local authored sprite playback. It deliberately substitutes no art:
 * a missing required sheet removes that actor. The owner canvas supplies the
 * sole ticker.
 */
export class CreatureMotion {
    private readonly actors: Actor[] = [];
    private missing: {art: CreatureArtSpec; slot: number}[] = [];
    private activeTheme: CreatureTheme | null = null;
    private geometry: AmbientGeometry | null = null;
    private paused = false;

    constructor(private readonly pixi: Pixi, private readonly layer: Container, private readonly renderWhenIdle: () => void) {}

    sync(theme: string, geometry: AmbientGeometry, enabled: boolean) {
        this.geometry = geometry;
        const creatureTheme = theme === 'nurgle' || theme === 'khorne' || theme === 'tzeentch' || theme === 'slaanesh' ? theme : null;
        if (!creatureTheme) { this.clear(); return; }
        if (this.activeTheme && this.activeTheme !== creatureTheme) this.clear();
        this.paused = !enabled;
        if (!enabled) {
            if (this.activeTheme === creatureTheme) this.actors.forEach(actor => this.place(actor));
            return;
        }
        if (this.activeTheme !== creatureTheme) {
            this.clear(); this.activeTheme = creatureTheme;
            creatureAssets[creatureTheme].forEach((art, slot) => {
                if (!this.addActor(art, slot)) this.missing.push({art, slot});
            });
        } else {
            this.actors.forEach(actor => { if (actor.pendingFailure) this.fail(actor); else this.place(actor); });
            const missing = this.missing;
            this.missing = [];
            missing.forEach(({art, slot}) => {
                if (!this.addActor(art, slot)) this.missing.push({art, slot});
            });
        }
    }

    update(dt: number) {
        for (const actor of this.actors) {
            if (actor.disposed || actor.failed || !actor.current || !actor.action) continue;
            if (!this.slotIsCurrent(actor)) { this.hide(actor); continue; }
            actor.actionElapsed += dt;
            const clip = actor.current.spec;
            const progress = this.actionProgress(actor);
            const reachedBoundary = progress >= 1 - Number.EPSILON;
            const advancing = !actor.transitioning && reachedBoundary;
            const frame = Math.min(clip.frameCount - 1, Math.floor(progress * clip.frameCount));
            actor.body.gotoAndStop(frame);
            this.move(actor, progress);
            if (advancing) this.advance(actor);
        }
    }

    destroy() { this.clear(); this.layer.destroy({children: true}); }

    private clear() {
        this.actors.splice(0).forEach(actor => {
            actor.disposed = true; actor.node.destroy({children: true});
            actor.abort.abort();
            disposeClip(actor.current);
            if (actor.next !== actor.current) disposeClip(actor.next);
            if (actor.displayed !== actor.current && actor.displayed !== actor.next) disposeClip(actor.displayed);
        });
        this.layer.removeChildren(); this.missing = []; this.activeTheme = null;
    }

    private addActor(art: CreatureArtSpec, slot: number) {
        const sequence = sequences[art.id];
        const zone = this.geometry && zoneFor(this.geometry, slot);
        if (!sequence || !zone || !art.clips[sequence[0]]) return false;
        const node = new this.pixi.Container();
        const body = new this.pixi.AnimatedSprite({textures: [this.pixi.Texture.EMPTY], autoUpdate: false, autoPlay: false});
        body.eventMode = 'none'; node.addChild(body); this.layer.addChild(node);
        node.visible = false;
        const actor: Actor = {art, slot, node, body, zone, scale: 1, facing: slot % 2 ? 'right' : 'left', sequence, sequenceIndex: 0, action: null, actionElapsed: 0, current: null, next: null, displayed: null, transitioning: false, preload: null, preloadAction: null, abort: new AbortController(), disposed: false, failed: false, pendingFailure: false, pendingFacing: null, routeStart: 0, routeEnd: 0, originX: 0};
        this.actors.push(actor); this.place(actor); this.setAction(actor, sequence[0]);
        return true;
    }

    private place(actor: Actor) {
        const zone = this.geometry && zoneFor(this.geometry, actor.slot);
        if (!zone) { this.hide(actor); return; }
        if (actor.failed) { this.hide(actor); return; }
        // Mutation/scroll dirty passes often measure the identical bay. Keep
        // the action clock and its in-bay position rather than teleporting a
        // running creature back to its route edge.
        if (actor.routeEnd > actor.routeStart && actor.zone.x === zone.x && actor.zone.y === zone.y && actor.zone.width === zone.width && actor.zone.height === zone.height) { this.present(actor); return; }
        const previousX = actor.node.x;
        const preservePosition = Boolean(actor.current && actor.routeEnd > actor.routeStart);
        actor.zone = zone; actor.scale = boundedScale(actor.art, zone); actor.node.scale.set(actor.scale); actor.node.visible = false;
        const idle = actor.art.clips.idle ?? Object.values(actor.art.clips)[0];
        const [left, top, right, bottom] = actor.art.bounds;
        const cell = idle.cellSize * actor.scale;
        const horizontal = Math.max((idle.anchor[0] - left) * cell, (right - idle.anchor[0]) * cell);
        const visual = {left: horizontal, right: horizontal, top: (idle.anchor[1] - top) * cell, bottom: (bottom - idle.anchor[1]) * cell};
        actor.routeStart = zone.x + visual.left + 2; actor.routeEnd = zone.x + zone.width - visual.right - 2;
        const y = Math.max(zone.y + visual.top + 2, Math.min(zone.y + zone.height - visual.bottom - 2, zone.y + zone.height / 2));
        const progress = this.actionProgress(actor), signed = actor.facing === 'left' ? -this.authoredDistance(actor, progress) : this.authoredDistance(actor, progress);
        const x = preservePosition ? Math.max(actor.routeStart, Math.min(actor.routeEnd, previousX)) : actor.facing === 'left' ? actor.routeEnd : actor.routeStart;
        actor.node.position.set(x, y); actor.originX = preservePosition ? x - signed : x;
        this.present(actor);
    }

    private slotIsCurrent(actor: Actor) {
        const zone = this.geometry && zoneFor(this.geometry, actor.slot);
        return Boolean(zone && actor.zone.x === zone.x && actor.zone.y === zone.y && actor.zone.width === zone.width && actor.zone.height === zone.height);
    }

    private hide(actor: Actor) {
        actor.node.visible = false;
    }

    private fail(actor: Actor) {
        if (actor.failed) return;
        actor.failed = true;
        actor.pendingFailure = false;
        // Detach first so Pixi cannot retain a destroyed frame during the
        // failing tick, then release both bounded decoded references.
        this.hide(actor); actor.body.textures = [this.pixi.Texture.EMPTY]; actor.abort.abort();
        const current = actor.current, next = actor.next, displayed = actor.displayed;
        actor.current = null; actor.next = null; actor.displayed = null; actor.preload = null; actor.preloadAction = null;
        disposeClip(current);
        if (next !== current) disposeClip(next);
        if (displayed !== current && displayed !== next) disposeClip(displayed);
    }

    private present(actor: Actor, notify = false) {
        if (!actor.current || !actor.action || !this.slotIsCurrent(actor)) { this.hide(actor); return; }
        if (this.paused) {
            actor.node.visible = Boolean(actor.displayed);
            return;
        }
        const clip = actor.current.spec;
        const progress = this.actionProgress(actor);
        actor.body.anchor.set(clip.anchor[0], clip.anchor[1]);
        actor.body.textures = isTurn(actor.action) && actor.facing === 'left' ? [...actor.current.frames].reverse() : [...actor.current.frames];
        actor.body.loop = clip.loop;
        actor.body.gotoAndStop(Math.min(clip.frameCount - 1, Math.floor(progress * clip.frameCount)));
        this.applyFacing(actor); actor.node.visible = true;
        const displayed = actor.displayed;
        actor.displayed = actor.current;
        if (displayed && displayed !== actor.current && displayed !== actor.next) disposeClip(displayed);
        if (notify && displayed !== actor.current) this.renderWhenIdle();
    }

    private request(actor: Actor, action: string) {
        const spec = actor.art.clips[action];
        if (!spec) return Promise.resolve(null);
        if (actor.current?.spec === spec) return Promise.resolve(actor.current);
        if (actor.next?.spec === spec) return Promise.resolve(actor.next);
        if (actor.preloadAction === action && actor.preload) return actor.preload;
        return loadClip(this.pixi, spec, actor.abort.signal);
    }

    private setAction(actor: Actor, action: string) {
        if (actor.disposed || actor.transitioning) return;
        actor.transitioning = true;
        void this.request(actor, action).then(clip => {
            if (actor.disposed) { disposeClip(clip); return null; }
            if (!clip) {
                if (this.paused) actor.pendingFailure = true;
                else this.fail(actor);
                return null;
            }
            if (action === 'turn' && actor.pendingFacing) { actor.facing = actor.pendingFacing; actor.pendingFacing = null; }
            actor.current = clip; actor.action = action; actor.actionElapsed = 0;
            if (actor.next === clip) actor.next = null;
            actor.originX = actor.node.x; this.present(actor, true);
            if (this.paused || !this.slotIsCurrent(actor)) return clip;
            const nextAction = actor.sequence[(actor.sequenceIndex + 1) % actor.sequence.length];
            const preload = this.request(actor, nextAction);
            actor.preload = preload; actor.preloadAction = nextAction;
            void preload.then(next => {
                if (!next || actor.disposed || actor.failed || actor.current?.spec === next.spec) { if (next && next !== actor.current) disposeClip(next); return; }
                disposeClip(actor.next); actor.next = next;
            }).finally(() => {
                if (actor.preload === preload) { actor.preload = null; actor.preloadAction = null; }
            });
            return clip;
        }).finally(() => { actor.transitioning = false; });
    }

    private advance(actor: Actor) {
        if (actor.transitioning) return;
        actor.sequenceIndex = (actor.sequenceIndex + 1) % actor.sequence.length;
        const nextAction = actor.sequence[actor.sequenceIndex];
        if (isTurn(nextAction)) actor.pendingFacing = actor.facing === 'left' ? 'right' : 'left';
        this.setAction(actor, nextAction);
    }

    private applyFacing(actor: Actor) {
        // Turn art is always played in authored orientation (reversed frames
        // return right→left); only non-turn poses may mirror for direction.
        actor.body.scale.x = isTurn(actor.action) ? 1 : actor.facing === 'right' ? -1 : 1;
    }

    private move(actor: Actor, progress: number) {
        if (!actor.action || !actor.current || !isMoving(actor.action)) return;
        const distance = this.authoredDistance(actor, progress);
        const signed = actor.facing === 'left' ? -distance : distance;
        actor.node.x = Math.max(actor.routeStart, Math.min(actor.routeEnd, actor.originX + signed));
        this.applyFacing(actor);
    }

    private actionProgress(actor: Actor) {
        if (!actor.current) return 0;
        const clip = actor.current.spec, duration = clipDuration(clip);
        const reachedBoundary = !clip.loop && actor.actionElapsed >= duration || clip.loop && actor.actionElapsed >= Math.min(2, duration);
        return reachedBoundary ? 1 - Number.EPSILON : clip.loop ? (actor.actionElapsed % duration) / duration : Math.min(1, actor.actionElapsed / duration);
    }

    private authoredDistance(actor: Actor, progress: number) {
        if (!actor.action || !actor.current || !isMoving(actor.action)) return 0;
        const clip = actor.current.spec;
        let distance = 0;
        if (actor.action === 'charge' && clip.rootPositions?.length) {
            const step = Math.min(clip.rootPositions.length - 1, progress * (clip.rootPositions.length - 1));
            const lo = Math.floor(step), hi = Math.min(clip.rootPositions.length - 1, lo + 1), mix = step - lo;
            const first = clip.rootPositions[0];
            const position = clip.rootPositions[lo] + (clip.rootPositions[hi] - clip.rootPositions[lo]) * mix;
            distance = Math.max(0, position - first) * clip.cellSize * actor.scale;
        } else if (clip.rootDistance > 0) distance = progress * clip.rootDistance * clip.cellSize * actor.scale;
        else if (actor.action === 'fly') distance = progress * Math.min((actor.routeEnd - actor.routeStart) * .45, clip.cellSize * actor.scale * .22);
        return distance;
    }
}
