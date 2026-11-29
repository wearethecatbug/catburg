'use client';

import {useEffect, useRef, useState} from 'react';
import type {AnimatedSprite, Application, CanvasSource, Container, Graphics, ImageSource, Matrix, Sprite, Texture, Ticker} from 'pixi.js';
import type {CatTasksTheme} from '../../Browser TSX Components/taskDashboard/CatTasksTheme';
import {measureAmbientGeometry, protectedAmbientElements, type AmbientGeometry, type AmbientPoint, type AmbientRect} from './ambient-anchors';
import {createBroadButterflyRoute, createFallbackButterflyRoute, type ButterflyRoute} from './butterfly-route';

type Props = {theme: CatTasksTheme; motionEnabled: boolean};
type Pixi = typeof import('pixi.js');
type LightSpecies = 'butterfly' | 'bee';
type BeeArt = {bitmap: ImageBitmap; source: ImageSource; frames: {side: Texture; threeQuarter: Texture; front: Texture; wing: Texture; antenna: Texture; leg: Texture}};
type BeeView = {body: Sprite; bodyNext: Sprite; frontWing: Sprite; rearWing: Sprite; antenna: Sprite; farAntenna: Sprite; leg: Sprite; frames: BeeArt['frames']};
type ButterflyFrames = {dorsal: Texture; ventral: Texture; side: Texture; front: Texture};
type ButterflyArt = {bitmap: ImageBitmap; source: ImageSource; frames: ButterflyFrames; kind: 'copper' | 'violet'};
type ButterflyWing = {node: Container; dorsal: Sprite; ventral: Sprite; matrix: Matrix};
type ButterflyView = {body: Sprite; bodyNext: Sprite; frontWing: ButterflyWing; rearWing: ButterflyWing; kind: ButterflyArt['kind']};
type CatbeetleArt = {bitmap: ImageBitmap; source: ImageSource; wing: Texture};
type CatbeetleActionArt = {bitmap: ImageBitmap; source: ImageSource; frames: readonly Texture[]};
type CatbeetleView = {body: Sprite; frames: readonly Texture[]; nearWing: Sprite; farWing: Sprite; nearWingMatrix: Matrix; farWingMatrix: Matrix; scale: number};
type CatbeetleRoute = Readonly<{support: AmbientPoint; flightStart: AmbientPoint; tiredStart: AmbientPoint; approach: AmbientPoint; sleep: AmbientPoint}>;
type NurgleClip = {bitmap: ImageBitmap; source: ImageSource; frames: readonly Texture[]};
type NurgleArt = {puzan: {fly: NurgleClip; turn: NurgleClip}; mokhovik: {fly: NurgleClip; turn: NurgleClip}};
type NurgleView = {body: AnimatedSprite; fly: readonly Texture[]; turn: readonly Texture[]; facing: 'left' | 'right'; initialized: boolean; turning: boolean};
type FireflyArt = {source: CanvasSource; texture: Texture};
type FireflyView = {halo: Sprite; core: Graphics};
type DeityEffect = {accent: Container; secondary?: Container};
type BeeStop = Readonly<{point: AmbientPoint; landed: boolean; routeCeiling?: number}>;
type BeeTiming = Readonly<{hold: number; travel: number}>;
type BeeTransition = Readonly<{from: AmbientPoint; controlA: AmbientPoint; controlB: AmbientPoint; to: AmbientPoint; startedAt: number; duration: number; targetOffset: number; hidden: boolean; startDirection: number; endDirection: number; bodyTexture: Texture; bodyNextTexture: Texture; bodyAlpha: number; bodyNextAlpha: number; frontWing: readonly [number, number, number]; rearWing: readonly [number, number, number]}>;
type Motif = {node: Container; wings?: readonly [Graphics, Graphics]; bee?: BeeView; butterfly?: ButterflyView; butterflyRoute?: ButterflyRoute; butterflyBroadRoute?: boolean; butterflyVisibleSamples?: readonly AmbientPoint[]; catbeetle?: CatbeetleView; catbeetleRoute?: CatbeetleRoute; nurgle?: NurgleView; firefly?: FireflyView; deity?: DeityEffect; species?: LightSpecies; zone: AmbientRect; phase: number; halfWidth: number; halfHeight: number; originX: number; originY: number; pulsePeriod: number; beeStops?: readonly BeeStop[]; beeControls?: readonly (readonly [AmbientPoint, AmbientPoint])[]; beeTimings?: readonly BeeTiming[]; beeCycleDuration?: number; beeSway?: number; beePage?: AmbientGeometry['page']; beeVelocity?: AmbientPoint; beeEpoch?: number; beeTransition?: BeeTransition};
type DrawnMotif = Pick<Motif, 'node' | 'wings' | 'bee' | 'butterfly' | 'catbeetle' | 'nurgle' | 'firefly' | 'deity' | 'species' | 'halfWidth' | 'halfHeight'> & {preferredScale?: number};
const palette: Record<CatTasksTheme, readonly [number, number]> = {
    light: [0xffc35b, 0x8db7a2], dark: [0xf1d96f, 0x98ce72], khorne: [0xe66538, 0x922c24],
    nurgle: [0xb4d85e, 0x467a52], slaanesh: [0xeaa1dd, 0xc6c0ed], tzeentch: [0x76d8ff, 0xcd9bff],
};
const LIGHT_INSECT_MAX_ROTATION = .12;
const BEE_ATLAS = '/cattasks/ambient/bee-flight-atlas.webp';
const BEE_ATLAS_CROPS = {
    side: [24, 62, 211, 142], threeQuarter: [291, 61, 187, 144], front: [571, 55, 147, 155],
    wing: [37, 341, 192, 89], antenna: [343, 328, 100, 113], leg: [593, 324, 92, 114],
} as const;
const CATBEETLE_WING_ATLAS = '/cattasks/ambient/catbeetle-flight-v2-atlas.webp';
const CATBEETLE_ACTION_ATLAS = '/cattasks/ambient/catbeetle-actions-v3.webp';
const NURGLE_ATLASES = {
    puzan: {fly: '/cattasks/ambient/nurgle/puzan/fly.png', turn: '/cattasks/ambient/nurgle/puzan/turn.png'},
    mokhovik: {fly: '/cattasks/ambient/nurgle/mokhovik/fly.png', turn: '/cattasks/ambient/nurgle/mokhovik/turn.png'},
} as const;
const NURGLE_FRAME_SIZE = 256;
const NURGLE_FLY_SCALE = .3125;
// Bounds are measured from the union of every opaque fly/turn pixel, then
// expanded by two source pixels. Keeping the visual centre at the motif
// origin avoids budgeting the 90%-anchor's transparent upper frame.
const NURGLE_BOUNDS = {
    puzan: {halfWidth: 108, halfHeight: 104.5, childOffsetY: 100.9},
    mokhovik: {halfWidth: 114, halfHeight: 95, childOffsetY: 91.4},
} as const;
const BUTTERFLY_ATLASES = [
    {url: '/cattasks/ambient/butterfly-copper-atlas.webp', kind: 'copper' as const, frames: {dorsal: [45, 10, 185, 251, 3, 154], ventral: [302, 10, 185, 252, 3, 153], side: [39, 320, 180, 107, 97, 73], front: [332, 319, 102, 131, 51, 82]}},
    {url: '/cattasks/ambient/butterfly-violet-atlas.webp', kind: 'violet' as const, frames: {dorsal: [44, 7, 192, 258, 3, 134], ventral: [303, 7, 191, 258, 3, 134], side: [44, 333, 184, 94, 102, 64], front: [342, 325, 87, 132, 43, 81]}},
] as const;
const BEE_FALLBACK_HOVER_DURATION = 1.28;
const BEE_PERCH_HOLDS = [4.6, 5.2] as const;
const BEE_PREFERRED_SCALE = .15;
const BEE_WING_ROOT_Y = -15;
const BEE_ANTENNA_ART_ANGLE = Math.atan2(-108, 94);
const CATBEETLE_SCALE = .20;
const CATBEETLE_SLEEP_HEIGHT = 151;
const CATBEETLE_FLIGHT_RIGHT = [16, 17, 18, 19] as const;
const CATBEETLE_TURN_RIGHT_TO_LEFT = [32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43] as const;
const CATBEETLE_TURN_LEFT_TO_RIGHT = [43, 42, 41, 40, 39, 38, 37, 36, 35, 34, 33, 32] as const;
const CATBEETLE_TIRED = [20, 21, 22, 23] as const;
const CATBEETLE_SETTLE = [24, 25, 26, 27] as const;
const CATBEETLE_SLEEP = [0, 1, 2, 3, 2, 1] as const;
const CATBEETLE_WAKE = [4, 5, 6, 7] as const;
const CATBEETLE_IDLE = [7, 8, 9, 10, 11, 7] as const;
const CATBEETLE_OPEN = [12, 13] as const;
const CATBEETLE_LIFT = [13, 14, 15, 16] as const;
const clamp01 = (value: number) => Math.max(0, Math.min(1, value));
const smoothstep = (value: number) => value * value * (3 - 2 * value);

function butterflyRadius(atlas: typeof BUTTERFLY_ATLASES[number]) {
    const distances = Object.values(atlas.frames).flatMap(frame => {
        const [,, width, height, pivotX, pivotY] = frame;
        return [[0, 0], [width, 0], [0, height], [width, height]].map(([x, y]) => Math.hypot(x - pivotX, y - pivotY));
    });
    // The affine wing projection is contractive, so the largest original
    // corner-to-pivot radius remains the safe route-fitting envelope.
    return Math.ceil(Math.max(...distances));
}

function bankedExtents(halfWidth: number, halfHeight: number) {
    const cosine = Math.cos(LIGHT_INSECT_MAX_ROTATION), sine = Math.sin(LIGHT_INSECT_MAX_ROTATION);
    return {x: cosine * halfWidth + sine * halfHeight, y: sine * halfWidth + cosine * halfHeight};
}

function overlaps(left: AmbientRect, right: AmbientRect) {
    return left.x < right.x + right.width && left.x + left.width > right.x && left.y < right.y + right.height && left.y + left.height > right.y;
}
function beeBox(point: AmbientPoint, extent: {x: number; y: number}): AmbientRect {
    return {x: point.x - extent.x, y: point.y - extent.y, width: extent.x * 2, height: extent.y * 2};
}
function cubicPoint(start: AmbientPoint, controlA: AmbientPoint, controlB: AmbientPoint, end: AmbientPoint, progress: number): AmbientPoint {
    const inverse = 1 - progress;
    return {
        x: inverse ** 3 * start.x + 3 * inverse ** 2 * progress * controlA.x + 3 * inverse * progress ** 2 * controlB.x + progress ** 3 * end.x,
        y: inverse ** 3 * start.y + 3 * inverse ** 2 * progress * controlA.y + 3 * inverse * progress ** 2 * controlB.y + progress ** 3 * end.y,
    };
}
function cubicDerivative(start: AmbientPoint, controlA: AmbientPoint, controlB: AmbientPoint, end: AmbientPoint, progress: number): AmbientPoint {
    const inverse = 1 - progress;
    return {
        x: 3 * inverse ** 2 * (controlA.x - start.x) + 6 * inverse * progress * (controlB.x - controlA.x) + 3 * progress ** 2 * (end.x - controlB.x),
        y: 3 * inverse ** 2 * (controlA.y - start.y) + 6 * inverse * progress * (controlB.y - controlA.y) + 3 * progress ** 2 * (end.y - controlB.y),
    };
}
function safeHull(points: readonly AmbientPoint[], extent: {x: number; y: number}, geometry: AmbientGeometry) {
    const xs = points.map(point => point.x), ys = points.map(point => point.y);
    const hull = {x: Math.min(...xs) - extent.x, y: Math.min(...ys) - extent.y, width: Math.max(...xs) - Math.min(...xs) + extent.x * 2, height: Math.max(...ys) - Math.min(...ys) + extent.y * 2};
    const viewport = {x: 8, y: 8, width: geometry.width - 16, height: geometry.height - 16};
    return hull.x >= viewport.x && hull.y >= viewport.y && hull.x + hull.width <= viewport.x + viewport.width && hull.y + hull.height <= viewport.y + viewport.height
        && !geometry.protectedRects.some(rect => overlaps(hull, {x: rect.x - 12, y: rect.y - 12, width: rect.width + 24, height: rect.height + 24}));
}
function splitCubic(points: readonly AmbientPoint[]) {
    const midpoint = (left: AmbientPoint, right: AmbientPoint): AmbientPoint => ({x: (left.x + right.x) / 2, y: (left.y + right.y) / 2});
    const ab = midpoint(points[0], points[1]), bc = midpoint(points[1], points[2]), cd = midpoint(points[2], points[3]);
    const abc = midpoint(ab, bc), bcd = midpoint(bc, cd), center = midpoint(abc, bcd);
    return [[points[0], ab, abc, center], [center, bcd, cd, points[3]]] as const;
}
function safeCurve(points: readonly AmbientPoint[], extent: {x: number; y: number}, geometry: AmbientGeometry, depth = 0): boolean {
    if (!safeHull(points, extent, geometry)) {
        if (depth >= 5) return false;
        const [left, right] = splitCubic(points);
        return safeCurve(left, extent, geometry, depth + 1) && safeCurve(right, extent, geometry, depth + 1);
    }
    return true;
}

function disposeBeeArt(art: BeeArt | null) {
    if (!art) return;
    Object.values(art.frames).forEach(texture => texture.destroy(false));
    art.source.destroy(); art.bitmap.close();
}
function beeAtlasCropsFit(bitmap: ImageBitmap) {
    return Object.values(BEE_ATLAS_CROPS).every(([x, y, width, height]) => x >= 0 && y >= 0 && width > 0 && height > 0 && x + width <= bitmap.width && y + height <= bitmap.height);
}

async function loadBeeArt(pixi: Pixi, signal: AbortSignal): Promise<BeeArt | null> {
    let bitmap: ImageBitmap | null = null, source: ImageSource | null = null;
    const textures: Texture[] = [];
    try {
        const response = await fetch(BEE_ATLAS, {signal});
        if (!response.ok) return null;
        bitmap = await createImageBitmap(await response.blob());
        // Texture() accepts an out-of-bounds frame, so reject the decoded
        // atlas before creating or publishing any partial art.
        if (!beeAtlasCropsFit(bitmap)) { bitmap.close(); return null; }
        source = new pixi.ImageSource({resource: bitmap});
        const frame = (spec: readonly number[]) => {
            const texture = new pixi.Texture({source: source!, frame: new pixi.Rectangle(spec[0], spec[1], spec[2], spec[3])});
            textures.push(texture); return texture;
        };
        return {bitmap, source, frames: {
            side: frame(BEE_ATLAS_CROPS.side), threeQuarter: frame(BEE_ATLAS_CROPS.threeQuarter), front: frame(BEE_ATLAS_CROPS.front),
            wing: frame(BEE_ATLAS_CROPS.wing), antenna: frame(BEE_ATLAS_CROPS.antenna), leg: frame(BEE_ATLAS_CROPS.leg),
        }};
    } catch {
        textures.forEach(texture => texture.destroy(false));
        source?.destroy(); bitmap?.close();
        return null;
    }
}

function disposeButterflyArt(art: readonly ButterflyArt[]) {
    for (const butterfly of art) {
        Object.values(butterfly.frames).forEach(texture => texture.destroy(false));
        butterfly.source.destroy(); butterfly.bitmap.close();
    }
}

function disposeCatbeetleArt(art: CatbeetleArt | null) {
    if (!art) return;
    art.wing.destroy(false);
    art.source.destroy(); art.bitmap.close();
}

function disposeCatbeetleActionArt(art: CatbeetleActionArt | null) {
    if (!art) return;
    art.frames.forEach(texture => texture.destroy(false));
    art.source.destroy(); art.bitmap.close();
}

function disposeNurgleClip(clip: NurgleClip | null) {
    if (!clip) return;
    clip.frames.forEach(texture => texture.destroy(false));
    clip.source.destroy(); clip.bitmap.close();
}

function disposeNurgleArt(art: NurgleArt | null) {
    if (!art) return;
    for (const variant of Object.values(art)) {
        disposeNurgleClip(variant.fly); disposeNurgleClip(variant.turn);
    }
}

async function loadNurgleClip(pixi: Pixi, url: string, rows: number, signal: AbortSignal): Promise<NurgleClip | null> {
    let bitmap: ImageBitmap | null = null, source: ImageSource | null = null;
    const frames: Texture[] = [];
    try {
        const response = await fetch(url, {signal});
        if (!response.ok) return null;
        bitmap = await createImageBitmap(await response.blob());
        if (bitmap.width !== NURGLE_FRAME_SIZE * 8 || bitmap.height !== NURGLE_FRAME_SIZE * rows) { bitmap.close(); return null; }
        source = new pixi.ImageSource({resource: bitmap});
        for (let index = 0; index < rows * 8; index += 1) {
            const x = index % 8 * NURGLE_FRAME_SIZE, y = Math.floor(index / 8) * NURGLE_FRAME_SIZE;
            frames.push(new pixi.Texture({source, frame: new pixi.Rectangle(x, y, NURGLE_FRAME_SIZE, NURGLE_FRAME_SIZE), label: `cattasks-nurgle-${url.split('/').slice(-2).join('-')}-${index}`}));
        }
        return {bitmap, source, frames};
    } catch {
        frames.forEach(texture => texture.destroy(false));
        source?.destroy(); bitmap?.close();
        return null;
    }
}

async function loadNurgleArt(pixi: Pixi, signal: AbortSignal): Promise<NurgleArt | null> {
    const clips = await Promise.all([
        loadNurgleClip(pixi, NURGLE_ATLASES.puzan.fly, 4, signal), loadNurgleClip(pixi, NURGLE_ATLASES.puzan.turn, 3, signal),
        loadNurgleClip(pixi, NURGLE_ATLASES.mokhovik.fly, 4, signal), loadNurgleClip(pixi, NURGLE_ATLASES.mokhovik.turn, 3, signal),
    ]);
    const [puzanFly, puzanTurn, mokhovikFly, mokhovikTurn] = clips;
    if (puzanFly && puzanTurn && mokhovikFly && mokhovikTurn) {
        return {puzan: {fly: puzanFly, turn: puzanTurn}, mokhovik: {fly: mokhovikFly, turn: mokhovikTurn}};
    }
    clips.forEach(disposeNurgleClip);
    return null;
}

/** A single owned texture gives Dark a continuous falloff instead of ring bands. */
function createFireflyArt(pixi: Pixi): FireflyArt | null {
    let source: CanvasSource | null = null;
    try {
        const canvas = document.createElement('canvas');
        canvas.width = 48; canvas.height = 48;
        const context = canvas.getContext('2d');
        if (!context) return null;
        const gradient = context.createRadialGradient(24, 24, 0, 24, 24, 24);
        gradient.addColorStop(0, 'rgb(255 247 211 / 1)');
        gradient.addColorStop(.07, 'rgb(255 232 139 / .98)');
        gradient.addColorStop(.14, 'rgb(240 202 94 / .88)');
        gradient.addColorStop(.25, 'rgb(226 185 73 / .48)');
        gradient.addColorStop(.38, 'rgb(226 185 73 / .19)');
        gradient.addColorStop(.52, 'rgb(226 185 73 / .065)');
        gradient.addColorStop(.68, 'rgb(226 185 73 / .012)');
        gradient.addColorStop(1, 'rgb(226 185 73 / 0)');
        context.fillStyle = gradient; context.fillRect(0, 0, 48, 48);
        source = new pixi.CanvasSource({resource: canvas, label: 'cattasks-dark-firefly-halo'});
        return {source, texture: new pixi.Texture({source, label: 'cattasks-dark-firefly-halo'})};
    } catch {
        // Decorative paint must not take down the existing ambient renderer.
        source?.destroy();
        return null;
    }
}

function disposeFireflyArt(art: FireflyArt | null) {
    if (!art) return;
    art.texture.destroy(false); art.source.destroy();
}

async function loadCatbeetleArt(pixi: Pixi, signal: AbortSignal): Promise<CatbeetleArt | null> {
    let bitmap: ImageBitmap | null = null, source: ImageSource | null = null;
    const textures: Texture[] = [];
    try {
        const response = await fetch(CATBEETLE_WING_ATLAS, {signal});
        if (!response.ok) return null;
        bitmap = await createImageBitmap(await response.blob());
        if (bitmap.width !== 768 || bitmap.height !== 976) { bitmap.close(); return null; }
        source = new pixi.ImageSource({resource: bitmap});
        const frame = (x: number, y: number, width: number, height: number) => {
            const texture = new pixi.Texture({source: source!, frame: new pixi.Rectangle(x, y, width, height)});
            textures.push(texture); return texture;
        };
        return {bitmap, source, wing: frame(528, 320, 223, 118)};
    } catch {
        textures.forEach(texture => texture.destroy(false));
        source?.destroy(); bitmap?.close();
        return null;
    }
}

async function loadCatbeetleActionArt(pixi: Pixi, signal: AbortSignal): Promise<CatbeetleActionArt | null> {
    let bitmap: ImageBitmap | null = null, source: ImageSource | null = null;
    const textures: Texture[] = [];
    try {
        const response = await fetch(CATBEETLE_ACTION_ATLAS, {signal});
        if (!response.ok) return null;
        bitmap = await createImageBitmap(await response.blob());
        if (bitmap.width !== 2048 || bitmap.height !== 1392) { bitmap.close(); return null; }
        source = new pixi.ImageSource({resource: bitmap});
        for (let index = 0; index < 44; index += 1) {
            const x = index % 8 * 256, y = Math.floor(index / 8) * 232;
            textures.push(new pixi.Texture({source, frame: new pixi.Rectangle(x, y, 256, 232), label: `cattasks-light-catbeetle-v3-${index}`}));
        }
        return {bitmap, source, frames: textures};
    } catch {
        textures.forEach(texture => texture.destroy(false));
        source?.destroy(); bitmap?.close();
        return null;
    }
}

async function loadButterflyArt(pixi: Pixi, atlas: typeof BUTTERFLY_ATLASES[number], signal: AbortSignal): Promise<ButterflyArt | null> {
    let bitmap: ImageBitmap | null = null, source: ImageSource | null = null;
    const textures: Texture[] = [];
    try {
        const response = await fetch(atlas.url, {signal});
        if (!response.ok) return null;
        bitmap = await createImageBitmap(await response.blob());
        if (bitmap.width < 512 || bitmap.height < 512) { bitmap.close(); return null; }
        const frame = (spec: readonly number[]) => {
            if (spec[0] < 0 || spec[1] < 0 || spec[2] <= 0 || spec[3] <= 0 || spec[0] + spec[2] > bitmap!.width || spec[1] + spec[3] > bitmap!.height) throw new Error('Butterfly frame lies outside its atlas');
            const texture = new pixi.Texture({source: source!, frame: new pixi.Rectangle(spec[0], spec[1], spec[2], spec[3])});
            textures.push(texture); return texture;
        };
        source = new pixi.ImageSource({resource: bitmap});
        return {bitmap, source, kind: atlas.kind, frames: {dorsal: frame(atlas.frames.dorsal), ventral: frame(atlas.frames.ventral), side: frame(atlas.frames.side), front: frame(atlas.frames.front)}};
    } catch {
        textures.forEach(texture => texture.destroy(false));
        source?.destroy(); bitmap?.close();
        return null;
    }
}

function bee(pixi: Pixi, art: BeeArt): DrawnMotif {
    const node = new pixi.Container();
    const rearWing = new pixi.Sprite({texture: art.frames.wing, anchor: {x: .035, y: .66}});
    const body = new pixi.Sprite({texture: art.frames.side, anchor: .5});
    const bodyNext = new pixi.Sprite({texture: art.frames.side, anchor: .5});
    const frontWing = new pixi.Sprite({texture: art.frames.wing, anchor: {x: .035, y: .66}});
    const farAntenna = new pixi.Sprite({texture: art.frames.antenna, anchor: {x: .06, y: .96}});
    const antenna = new pixi.Sprite({texture: art.frames.antenna, anchor: {x: .06, y: .96}});
    const leg = new pixi.Sprite({texture: art.frames.leg, anchor: {x: .65, y: .1}});
    rearWing.position.set(11, BEE_WING_ROOT_Y); rearWing.alpha = .42;
    body.position.set(0, 0);
    bodyNext.position.set(0, 0); bodyNext.alpha = 0;
    frontWing.position.set(11, BEE_WING_ROOT_Y); frontWing.alpha = .94;
    farAntenna.position.set(57, -21); farAntenna.alpha = .42;
    antenna.position.set(57, -21);
    leg.position.set(24, 30);
    // Wings stay below the body for the full cycle. The body therefore
    // occludes their roots during a turn instead of letting a foreshortened
    // wing read as a blade across the forehead; alpha/size retain the depth.
    node.addChild(rearWing, farAntenna, frontWing, body, bodyNext, antenna, leg);
    return {node, bee: {body, bodyNext, frontWing, rearWing, antenna, farAntenna, leg, frames: art.frames}, species: 'bee', halfWidth: 167, halfHeight: 160, preferredScale: BEE_PREFERRED_SCALE};
}

function butterfly(pixi: Pixi, art: ButterflyArt): DrawnMotif {
    const node = new pixi.Container();
    const atlas = BUTTERFLY_ATLASES.find(candidate => candidate.kind === art.kind)!;
    const anchor = (frame: readonly number[]) => ({x: frame[4] / frame[2], y: frame[5] / frame[3]});
    // Both wing sprites are independently rooted at the measured atlas pivot.
    // The far wing starts underneath the body; the near wing is raised only
    // while its projected plane actually comes toward the camera.
    const wing = () => {
        const node = new pixi.Container();
        const dorsal = new pixi.Sprite({texture: art.frames.dorsal, anchor: anchor(atlas.frames.dorsal)});
        const ventral = new pixi.Sprite({texture: art.frames.ventral, anchor: anchor(atlas.frames.ventral)});
        node.addChild(dorsal, ventral);
        return {node, dorsal, ventral, matrix: new pixi.Matrix()};
    };
    const rearWing = wing(), frontWing = wing();
    const body = new pixi.Sprite({texture: art.frames.side, anchor: anchor(atlas.frames.side)});
    const bodyNext = new pixi.Sprite({texture: art.frames.front, anchor: anchor(atlas.frames.front)});
    rearWing.ventral.visible = false; frontWing.ventral.visible = false; bodyNext.alpha = 0;
    // Both physical sides and their face layers stay behind the torso. The
    // thorax can then conceal their common root through every turn.
    node.sortableChildren = true;
    body.zIndex = 2; bodyNext.zIndex = 2;
    node.addChild(rearWing.node, frontWing.node, body, bodyNext);
    // A rotation preserves the largest corner-to-pivot radius. This measured
    // radial bound covers every crop and both hinged wings, unlike a guessed
    // body-sized rectangle.
    const radius = butterflyRadius(atlas);
    return {node, butterfly: {body, bodyNext, frontWing, rearWing, kind: art.kind}, species: 'butterfly', halfWidth: radius, halfHeight: radius, preferredScale: art.kind === 'copper' ? .16 : .13};
}

function catbeetle(pixi: Pixi, art: CatbeetleArt, actionArt: CatbeetleActionArt): DrawnMotif {
    const node = new pixi.Container();
    // One visible authored torso only: cels use a short held dwell rather than
    // a second overlaid body, so no double animal appears during action swaps.
    const body = new pixi.Sprite({texture: actionArt.frames[16], anchor: .5});
    // The detached wing crop is rooted at its painted base (4, 71), so both
    // hinged wings remain behind the shell instead of sweeping through its face.
    const farWing = new pixi.Sprite({texture: art.wing, anchor: {x: 4 / 223, y: 71 / 118}});
    const nearWing = new pixi.Sprite({texture: art.wing, anchor: {x: 4 / 223, y: 71 / 118}});
    farWing.alpha = .42;
    // The membranes originate behind the shell. Keeping both below every
    // torso cell lets the body conceal their common hinge during a turn;
    // translucency can then read as a wing rather than as a veil over the eye.
    node.addChild(farWing, nearWing, body);
    node.scale.set(CATBEETLE_SCALE);
    return {node, catbeetle: {body, frames: actionArt.frames, nearWing, farWing, nearWingMatrix: new pixi.Matrix(), farWingMatrix: new pixi.Matrix(), scale: CATBEETLE_SCALE}, halfWidth: 160, halfHeight: 135, preferredScale: CATBEETLE_SCALE};
}

function haze(pixi: Pixi, primary: number, secondary: number): Graphics {
    return new pixi.Graphics()
        .ellipse(0, 0, 26, 9).fill({color: secondary, alpha: .025})
        .ellipse(-4, 0, 19, 7).fill({color: primary, alpha: .045})
        .ellipse(2, -1, 12, 5).fill({color: primary, alpha: .075})
        .ellipse(5, -1, 6, 3).fill({color: secondary, alpha: .1});
}
function insect(pixi: Pixi, species: LightSpecies): DrawnMotif {
    const node = new pixi.Container();
    const left = new pixi.Graphics(), right = new pixi.Graphics(), body = new pixi.Graphics();
    if (species === 'butterfly') {
        // Two lobes on each side keep the butterfly legible while its wings
        // beat: a single flat ellipse reads as a brush at compact sizes.
        left.ellipse(-7, -4, 7, 5).fill({color: 0xffc35b, alpha: .86}).ellipse(-7, 4, 6, 4).fill({color: 0xffe4ad, alpha: .82});
        right.ellipse(7, -4, 7, 5).fill({color: 0xffc35b, alpha: .86}).ellipse(7, 4, 6, 4).fill({color: 0xffe4ad, alpha: .82});
        body.roundRect(-2, -5, 4, 10, 2).fill({color: 0x5a4635}).circle(0, -7, 2).fill({color: 0x5a4635})
            .moveTo(-1, -8).lineTo(-4, -10).stroke({color: 0x5a4635, width: 1, alpha: .9})
            .moveTo(1, -8).lineTo(4, -10).stroke({color: 0x5a4635, width: 1, alpha: .9});
    } else if (species === 'bee') {
        // A separate head and banded abdomen prevent the old amber pill with
        // two dots from reading as a snout. The wings stay as independent
        // display objects so the existing fast wing beat still applies.
        left.ellipse(-2, -7, 7, 3).fill({color: 0xeaf4f5, alpha: .82}).stroke({color: 0x8db7a2, width: .7, alpha: .5});
        right.ellipse(5, -7, 7, 3).fill({color: 0xeaf4f5, alpha: .82}).stroke({color: 0x8db7a2, width: .7, alpha: .5});
        body.circle(-7, 0, 3).fill({color: 0x5a4635}).circle(-8, -1, .7).fill({color: 0x312820})
            .roundRect(-5, -4, 14, 8, 4).fill({color: 0xdc982c}).rect(-1, -4, 2, 8).fill({color: 0x5a4635}).rect(4, -4, 2, 8).fill({color: 0x5a4635})
            .circle(9, 0, 1.5).fill({color: 0xdc982c})
            .moveTo(-8, -2).lineTo(-10, -5).stroke({color: 0x5a4635, width: 1, alpha: .9})
            .moveTo(-6, -2).lineTo(-5, -5).stroke({color: 0x5a4635, width: 1, alpha: .9});
    }
    node.addChild(left, right, body);
    if (species === 'butterfly') return {node, wings: [left, right], species, halfWidth: 15, halfHeight: 11};
    return {node, wings: [left, right], species, halfWidth: 13, halfHeight: 11};
}
function nurgleFly(pixi: Pixi, art: NurgleArt, variant: keyof NurgleArt): DrawnMotif {
    const node = new pixi.Container();
    const clips = art[variant];
    const bounds = NURGLE_BOUNDS[variant];
    const facing: NurgleView['facing'] = variant === 'puzan' ? 'left' : 'right';
    // This instance remains on AmbientCanvas's one ticker: AnimatedSprite's
    // shared ticker is disabled and it is advanced from the owner tick.
    const body = new pixi.AnimatedSprite({textures: [...clips.fly.frames], autoUpdate: false, autoPlay: true, loop: true, animationSpeed: 32 / 60, anchor: {x: .5, y: .9}});
    body.scale.x = facing === 'left' ? 1 : -1;
    body.position.y = bounds.childOffsetY;
    body.eventMode = 'none';
    node.addChild(body);
    return {node, nurgle: {body, fly: clips.fly.frames, turn: clips.turn.frames, facing, initialized: false, turning: false}, halfWidth: bounds.halfWidth, halfHeight: bounds.halfHeight, preferredScale: NURGLE_FLY_SCALE};
}

function updateNurgle(entry: Motif, ticker: Ticker, direction: -1 | 0 | 1) {
    const view = entry.nurgle;
    if (!view) return false;
    if (!view.initialized && direction) {
        // Establish the initial facing from the actual route. A turn only
        // represents a later reversal, never a manufactured first movement.
        view.facing = direction > 0 ? 'right' : 'left'; view.body.scale.x = view.facing === 'left' ? 1 : -1; view.initialized = true;
    }
    if (!view.turning && direction) {
        const nextFacing: NurgleView['facing'] = direction > 0 ? 'right' : 'left';
        if (nextFacing !== view.facing) {
            // The supplied turn is drawn left→right. Reverse its frames when
            // returning right→left; it remains unmirrored while playing.
            view.turning = true; view.body.stop(); view.body.textures = nextFacing === 'right' ? [...view.turn] : [...view.turn].reverse();
            view.body.scale.x = 1; view.body.loop = false; view.body.animationSpeed = 24 / 60;
            view.body.onComplete = () => {
                view.facing = nextFacing; view.turning = false;
                view.body.textures = [...view.fly]; view.body.scale.x = nextFacing === 'left' ? 1 : -1;
                view.body.loop = true; view.body.animationSpeed = 32 / 60; view.body.gotoAndPlay(0);
            };
            view.body.gotoAndPlay(0);
        }
    }
    view.body.update(ticker);
    return view.turning;
}

function motif(pixi: Pixi, theme: CatTasksTheme, kind: number, beeArt: BeeArt | null, butterflyArt: readonly ButterflyArt[], nurgleArt: NurgleArt | null, fireflyArt: FireflyArt | null, wide: boolean): DrawnMotif {
    const [primary, secondary] = palette[theme];
    if (theme === 'light') {
        const species = kind % 3 === 0 ? 'butterfly' : 'bee';
        if (species === 'butterfly' && butterflyArt.length) return butterfly(pixi, butterflyArt[kind % butterflyArt.length]);
        return species === 'bee' && beeArt ? bee(pixi, beeArt) : insect(pixi, species);
    }
    const node = new pixi.Container();
    if (theme === 'dark' && fireflyArt) {
        const halo = new pixi.Sprite({texture: fireflyArt.texture, anchor: .5});
        const core = new pixi.Graphics().circle(0, 0, 2.45).fill({color: primary, alpha: .96}).circle(0, 0, 1.05).fill({color: 0xfff4cf, alpha: .98});
        node.addChild(halo, core);
        return {node, firefly: {halo, core}, halfWidth: 24, halfHeight: 24};
    }
    const graphic = new pixi.Graphics();
    if (theme === 'dark') graphic.circle(0, 0, 14).fill({color: secondary, alpha: .025}).circle(0, 0, 9).fill({color: primary, alpha: .07}).circle(0, 0, 4).fill({color: primary, alpha: .92});
    else if (theme === 'nurgle' && kind === 2) {
        const moss = haze(pixi, primary, secondary);
        moss.ellipse(-15, 3, 6, 2).fill({color: secondary, alpha: .14}).ellipse(15, -2, 8, 2).fill({color: primary, alpha: .11})
            .ellipse(-4, -4, 7, 1.5).fill({color: primary, alpha: .09});
        node.addChild(moss);
        return {node, deity: {accent: moss}, halfWidth: 28, halfHeight: 11};
    } else if (theme === 'nurgle') {
        if (nurgleArt && kind < 2) return nurgleFly(pixi, nurgleArt, kind === 0 ? 'puzan' : 'mokhovik');
        // Never substitute the retired procedural fly while authored art is
        // loading or unavailable. The retained haze is still safe decoration.
        return {node, halfWidth: 0, halfHeight: 0};
    } else if (theme === 'khorne') {
        // Sparse tapered sparks rise through the existing CSS-anchored heat;
        // the halo stays local to the particle, never changing header paint.
        graphic.poly([0, -12, 2.2, 3, 0, 8, -2.2, 3]).fill({color: primary, alpha: .92}).circle(0, 1, 7).fill({color: secondary, alpha: .055});
        const ember = new pixi.Graphics();
        ember.circle(-4, 7, 1.2).fill({color: 0xf4b06c, alpha: .7}).circle(4, 10, .8).fill({color: primary, alpha: .55});
        node.addChild(graphic, ember);
        return {node, deity: {accent: graphic, secondary: ember}, halfWidth: 12, halfHeight: 15};
    } else if (theme === 'slaanesh') {
        const length = wide ? 1.3 : 1;
        const ribbon = new pixi.Graphics();
        ribbon.moveTo(-16 * length, 1).bezierCurveTo(-8 * length, -7, 2 * length, 8, 16 * length, -2).stroke({color: primary, width: 1.8, alpha: .68});
        ribbon.moveTo(-14 * length, 4).bezierCurveTo(-5 * length, -2, 4 * length, 10, 14 * length, 2).stroke({color: secondary, width: 1.15, alpha: .6});
        const dust = new pixi.Graphics();
        dust.circle(-12, -5, .85).fill({color: 0xe9e8ed, alpha: .72}).circle(10, 5, .65).fill({color: 0xf4f1f6, alpha: .56});
        node.addChild(ribbon, dust);
        return {node, deity: {accent: ribbon, secondary: dust}, halfWidth: wide ? 23 : 19, halfHeight: 13};
    } else {
        // Unequal curved glints give Tzeentch two independent cyan/violet
        // traces rather than a symmetric diamond badge.
        const cyanGlint = new pixi.Graphics();
        const length = wide ? 1.3 : 1;
        cyanGlint.moveTo(-12 * length, 4).bezierCurveTo(-5 * length, -8, 3 * length, -8, 8 * length, -1).stroke({color: primary, width: 2.2, alpha: .9});
        const violetGlint = new pixi.Graphics();
        violetGlint.moveTo(-3 * length, 10).bezierCurveTo(5 * length, 7, 9 * length, 2, 13 * length, -7).stroke({color: secondary, width: 1.65, alpha: .84});
        node.addChild(cyanGlint, violetGlint);
        return {node, deity: {accent: cyanGlint, secondary: violetGlint}, halfWidth: wide ? 20 : 16, halfHeight: wide ? 16 : 14};
    }
    node.addChild(graphic);
    return {node, halfWidth: 14, halfHeight: 14};
}
function clampNode(entry: Motif, x: number, y: number, angle = entry.node.rotation) {
    const cosine = Math.abs(Math.cos(angle)), sine = Math.abs(Math.sin(angle));
    const extentX = cosine * entry.halfWidth + sine * entry.halfHeight;
    const extentY = sine * entry.halfWidth + cosine * entry.halfHeight;
    const left = entry.zone.x + extentX, right = entry.zone.x + entry.zone.width - extentX;
    const top = entry.zone.y + extentY, bottom = entry.zone.y + entry.zone.height - extentY;
    entry.node.x = left <= right ? Math.max(left, Math.min(right, x)) : entry.zone.x + entry.zone.width / 2;
    entry.node.y = top <= bottom ? Math.max(top, Math.min(bottom, y)) : entry.zone.y + entry.zone.height / 2;
}
function beeStops(entry: Motif, geometry: AmbientGeometry): readonly BeeStop[] {
    const extent = bankedExtents(entry.halfWidth, entry.halfHeight);
    const top = entry.zone.y + extent.y, bottom = entry.zone.y + entry.zone.height - extent.y;
    const verticalSpan = Math.max(0, bottom - top);
    const left = {x: entry.zone.x + extent.x, y: top + verticalSpan * .72};
    const right = {x: entry.zone.x + entry.zone.width - extent.x, y: top + verticalSpan * .62};
    const middle = {x: (left.x + right.x) / 2, y: top + verticalSpan * .28};
    const fallback = [{point: left, landed: false}, {point: middle, landed: false}, {point: right, landed: false}];
    const names = geometry.page === 'all-tasks' ? ['sprout', 'yarn'] : ['study', 'nook'];
    const named = names.map(name => geometry.landings.find(landing => landing.name === name)).filter((landing): landing is NonNullable<typeof landing> => Boolean(landing));
    const sproutLoop = (point: AmbientPoint) => {
        const perch = {point: {x: point.x, y: point.y - 10}, landed: true};
        const loop = {point: {x: perch.point.x + 60, y: perch.point.y - 24}, landed: false};
        return safeBeeSway([perch, loop], extent, geometry) === undefined ? [] : [perch, loop];
    };
    if (geometry.page === 'all-tasks' && named.length === 1 && named[0].name === 'sprout') {
        return sproutLoop(named[0].point);
    }
    if (geometry.page === 'all-tasks' && named.length === 0) {
        const center = {x: entry.zone.x + entry.zone.width / 2, y: entry.zone.y + entry.zone.height / 2};
        const circle = [{point: {x: center.x, y: center.y - 11}, landed: false}, {point: {x: center.x + 54, y: center.y}, landed: false}, {point: {x: center.x, y: center.y + 11}, landed: false}, {point: {x: center.x - 54, y: center.y}, landed: false}];
        return safeBeeSway(circle, extent, geometry) === undefined ? [] : circle;
    }
    if (geometry.page === 'all-tasks' && named.length !== 2) return [];
    if (named.length !== 2) return fallback;
    // The painted leg alpha reaches roughly 10px below the centered body at
    // the selected scale, so the support stays in contact during a true rest.
    const landingPoints = named.map(landing => ({point: {x: landing.point.x, y: landing.point.y - 10}, landed: true}));
    const taskNumber = geometry.protectedRects.find(rect => rect.width <= 120 && rect.height <= 30 && rect.y > 48);
    const ceiling = Math.max(extent.y + 8, taskNumber ? taskNumber.y - 63 : Math.min(landingPoints[0].point.y, landingPoints[1].point.y) - 52);
    // The former middle corridor was treated as a third stop, so easing made
    // the bee visibly hang above the title. A direct pair retains the same
    // measured ceiling, and each candidate still proves both whole curves safe.
    for (const routeCeiling of [ceiling, ceiling - 12, ceiling - 24].filter(value => value >= extent.y + 8)) {
        const landings = landingPoints.map(landing => ({...landing, routeCeiling}));
        const valid = landings.every(stop => !geometry.protectedRects.some(rect => overlaps(beeBox(stop.point, extent), {x: rect.x - 12, y: rect.y - 12, width: rect.width + 24, height: rect.height + 24}))) && safeBeeSway(landings, extent, geometry) !== undefined;
        if (valid) return landings;
    }
    return fallback;
}
function topBeeCorridor(geometry: AmbientGeometry): AmbientRect | undefined {
    const top = 8;
    const lowerEdges = geometry.protectedRects.filter(rect => rect.y > 70).map(rect => rect.y - 12);
    const bottom = Math.min(geometry.height - 8, ...lowerEdges);
    if (bottom - top < 26) return undefined;
    let intervals = [{left: 8, right: geometry.width - 8}];
    for (const rect of geometry.protectedRects) {
        const expanded = {left: Math.max(8, rect.x - 12), right: Math.min(geometry.width - 8, rect.x + rect.width + 12), top: rect.y - 12, bottom: rect.y + rect.height + 12};
        if (expanded.bottom <= top || expanded.top >= bottom) continue;
        intervals = intervals.flatMap(interval => expanded.right <= interval.left || expanded.left >= interval.right
            ? [interval]
            : [{left: interval.left, right: Math.max(interval.left, expanded.left)}, {left: Math.min(interval.right, expanded.right), right: interval.right}])
            .filter(interval => interval.right - interval.left >= 32);
    }
    const best = intervals.sort((left, right) => right.right - right.left - (left.right - left.left))[0];
    return best ? {x: best.left, y: top, width: best.right - best.left, height: bottom - top} : undefined;
}
function beeTiming(stops: readonly BeeStop[], index: number) {
    const current = stops[index], next = stops[(index + 1) % stops.length], [controlA, controlB] = beeControls(stops, index);
    const distance = (left: AmbientPoint, right: AmbientPoint) => Math.hypot(right.x - left.x, right.y - left.y);
    const pathLength = distance(current.point, controlA) + distance(controlA, controlB) + distance(controlB, next.point);
    const hold = current.landed ? BEE_PERCH_HOLDS[index % BEE_PERCH_HOLDS.length] : BEE_FALLBACK_HOVER_DURATION + (index % 3) * .18;
    return {hold, travel: Math.min(9.4, 1.9 + pathLength / 150)};
}
function beeControls(stops: readonly BeeStop[], index: number) {
    const current = stops[index], next = stops[(index + 1) % stops.length];
    const deltaX = next.point.x - current.point.x;
    if (current.landed && next.landed) {
        // The return is deliberately a little higher, making a readable pair
        // of distinct safe arcs without introducing a third airborne station.
        const ceiling = (current.routeCeiling ?? next.routeCeiling ?? Math.min(current.point.y, next.point.y) - 62) - (index % 2 ? 12 : 0);
        const first = index % 2 ? .18 : .11, second = index % 2 ? .82 : .89;
        return [{x: current.point.x + deltaX * first, y: ceiling}, {x: current.point.x + deltaX * second, y: ceiling}] as const;
    }
    const controlY = index % 2 ? Math.min(current.point.y, next.point.y) : Math.max(current.point.y, next.point.y);
    return [{x: current.point.x + deltaX * .1, y: controlY}, {x: current.point.x + deltaX * .9, y: controlY}] as const;
}
function validBeeRoute(stops: readonly BeeStop[], extent: {x: number; y: number}, geometry: AmbientGeometry, sway = 3) {
    const swayingExtent = {x: extent.x, y: extent.y + sway};
    return stops.every((stop, index) => {
        const next = stops[(index + 1) % stops.length], [controlA, controlB] = beeControls(stops, index);
        return safeCurve([stop.point, controlA, controlB, next.point], swayingExtent, geometry);
    });
}
function safeBeeSway(stops: readonly BeeStop[], extent: {x: number; y: number}, geometry: AmbientGeometry) {
    return [3, 1, 0].find(sway => validBeeRoute(stops, extent, geometry, sway));
}
function sameBeeRoute(left: Motif, right: Motif) {
    if (left.beePage !== right.beePage || !left.beeStops || !right.beeStops || left.beeStops.length !== right.beeStops.length) return false;
    return left.beeStops.every((stop, index) => {
        const other = right.beeStops![index];
        return stop.landed === other.landed && stop.routeCeiling === other.routeCeiling && Math.hypot(stop.point.x - other.point.x, stop.point.y - other.point.y) <= 1;
    });
}
function bridgeBeeRoute(entry: Motif, elapsed: number, geometry: AmbientGeometry, cat?: Motif, catRoute?: CatbeetleRoute | null) {
    const stops = entry.beeStops;
    if (!stops?.length) return false;
    const from = {x: entry.node.x, y: entry.node.y};
    const velocity = entry.beeVelocity ?? {x: 0, y: 0};
    const speed = Math.hypot(velocity.x, velocity.y);
    const extent = bankedExtents(entry.halfWidth, entry.halfHeight);
    const bee = entry.bee!;
    const indices = stops.map((_, index) => index).sort((left, right) => {
        const forward = (index: number) => speed > 2 && (stops[index].point.x - from.x) * velocity.x + (stops[index].point.y - from.y) * velocity.y > 0;
        if (forward(left) !== forward(right)) return forward(left) ? -1 : 1;
        return Math.hypot(stops[left].point.x - from.x, stops[left].point.y - from.y) - Math.hypot(stops[right].point.x - from.x, stops[right].point.y - from.y);
    });
    const apply = (targetIndex: number, hidden: boolean) => {
        const target = stops[targetIndex].point;
        const distance = Math.hypot(target.x - from.x, target.y - from.y);
        const behind = speed > 2 && (target.x - from.x) * velocity.x + (target.y - from.y) * velocity.y < 0;
        const duration = hidden ? .3 : Math.max(.35, distance / 160, behind ? Math.min(1.2, 126 / speed) : 0);
        const controlA = {x: from.x + velocity.x * duration / 3, y: from.y + velocity.y * duration / 3};
        const controlB = target;
        const targetOffset = (entry.beeTimings ?? []).slice(0, targetIndex).reduce((total, timing) => total + timing.hold + timing.travel, 0);
        const startDirection = Math.sign(velocity.x) || Math.sign(bee.body.scale.x) || 1;
        // The first destination frame rests at this stop, so face the route
        // segment that arrives here rather than the temporary bridge chord.
        const previous = stops[(targetIndex + stops.length - 1) % stops.length].point;
        const endDirection = Math.sign(target.x - previous.x) || Math.sign(target.x - from.x) || startDirection;
        const transition: BeeTransition = {from, controlA, controlB, to: target, startedAt: elapsed, duration, targetOffset, hidden, startDirection, endDirection,
            bodyTexture: bee.body.texture, bodyNextTexture: bee.bodyNext.texture, bodyAlpha: bee.body.alpha, bodyNextAlpha: bee.bodyNext.alpha,
            frontWing: [bee.frontWing.scale.x, bee.frontWing.scale.y, bee.frontWing.rotation], rearWing: [bee.rearWing.scale.x, bee.rearWing.scale.y, bee.rearWing.rotation]};
        const catClear = !cat || !catRoute || beeTransitionClearOfCatbeetle(catRoute, cat, entry, transition);
        if ((!hidden && !safeCurve([from, controlA, controlB, target], extent, geometry)) || !catClear) return false;
        entry.beeTransition = transition;
        return true;
    };
    for (const index of indices) if (apply(index, false)) return true;
    const midpoint = geometry.width / 2;
    for (const index of indices) {
        const target = stops[index].point;
        const sameSide = (from.x - midpoint) * (target.x - midpoint) >= 0;
        if (sameSide && Math.abs(target.x - from.x) <= geometry.width * .26 && apply(index, true)) return true;
    }
    return false;
}

function catbeetleRoute(entry: Motif, geometry: AmbientGeometry): CatbeetleRoute | null {
    const support = geometry.landings.find(landing => landing.name === 'shelf')?.point;
    if (!support || !entry.catbeetle) return null;
    const sleep = {x: support.x, y: support.y - CATBEETLE_SLEEP_HEIGHT * entry.catbeetle.scale / 2};
    // Keep the catbeetle's dedicated right-bay route clear of the bee's
    // measured upper-right sweep; the conservative hull starts to its right.
    const flightStart = {x: support.x - 2, y: support.y - 38};
    const tiredStart = flightStart;
    const approach = {x: support.x - 6, y: support.y - 44};
    // The body and hinged wing pair are bounded before a parent bank; use the
    // same .12-radian envelope already accepted for light actors, which is
    // wider than this route's actual ±.08 bank.
    const extent = bankedExtents(entry.halfWidth, entry.halfHeight);
    const flightHull = [{x: flightStart.x - 14, y: flightStart.y - 4}, {x: flightStart.x + 14, y: flightStart.y + 18}];
    const tired = [tiredStart, {x: support.x + 12, y: tiredStart.y + 15}, {x: support.x + 7, y: approach.y - 12}, approach] as const;
    const descent = [approach, {x: support.x - 4, y: approach.y + 16}, {x: sleep.x, y: sleep.y - 10}, sleep] as const;
    const takeoff = [sleep, {x: sleep.x - 12, y: sleep.y - 19}, {x: flightStart.x - 4, y: flightStart.y + 14}, flightStart] as const;
    return safeHull(flightHull, extent, geometry) && safeCurve(tired, extent, geometry) && safeCurve(descent, extent, geometry) && safeCurve(takeoff, extent, geometry)
        ? {support, flightStart, tiredStart, approach, sleep}
        : null;
}

function catbeetleFlightPoint(route: CatbeetleRoute, progress: number): AmbientPoint {
    const angle = progress * Math.PI * 2;
    // A single shallow oval reads as a deliberate circuit.  The former second
    // vertical harmonic made the little route look like an abrupt particle
    // loop just as its hand-drawn yaw cells were changing.
    return {x: route.flightStart.x + Math.sin(angle) * 14, y: route.flightStart.y + (1 - Math.cos(angle)) * 7};
}

function catbeetleFlightProgress(progress: number) {
    // A short, symmetric acceleration ramp lets the circuit meet its stopped
    // take-off/fatigue neighbours with a zero tangent without concentrating
    // most of the oval into the middle of the flight.
    const ramp = .12, inverse = 1 - progress;
    if (progress < ramp) return progress * progress / (2 * ramp * (1 - ramp));
    if (progress > 1 - ramp) return 1 - inverse * inverse / (2 * ramp * (1 - ramp));
    return (progress - ramp / 2) / (1 - ramp);
}

function actorRouteSamples(entry: Motif): readonly AmbientPoint[] {
    if (entry.beeStops && entry.beeControls) return entry.beeStops.flatMap((stop, index) => Array.from({length: 25}, (_, sample) => cubicPoint(stop.point, ...entry.beeControls![index], entry.beeStops![(index + 1) % entry.beeStops!.length].point, sample / 24)));
    if (entry.butterflyVisibleSamples) return entry.butterflyVisibleSamples;
    // Preserve the constrained fallback's established 14-second collision
    // horizon; it now calls the same route function as the renderer.
    if (entry.butterflyRoute) return Array.from({length: 80}, (_, sample) => entry.butterflyRoute!.pointAt(sample / 80 * 14));
    return [];
}

function catbeetleClearOfActors(route: CatbeetleRoute, entry: Motif, actors: readonly Motif[]) {
    const catExtent = bankedExtents(entry.halfWidth, entry.halfHeight);
    const catSamples = Array.from({length: 96}, (_, sample) => catbeetleState(route, sample / 96 * 26).point);
    return actors.every(actor => {
        const samples = actorRouteSamples(actor);
        if (!samples.length) return true;
        const banked = actor.bee ? bankedExtents(actor.halfWidth, actor.halfHeight) : {x: actor.halfWidth, y: actor.halfHeight};
        const actorExtent = actor.bee ? {x: banked.x, y: banked.y + (actor.beeSway ?? 0)} : banked;
        return catSamples.every(cat => samples.every(other => Math.abs(cat.x - other.x) > catExtent.x + actorExtent.x + 8 || Math.abs(cat.y - other.y) > catExtent.y + actorExtent.y + 8));
    });
}
function beeTransitionClearOfCatbeetle(route: CatbeetleRoute, cat: Motif, bee: Motif, transition = bee.beeTransition) {
    if (!transition) return true;
    const catExtent = bankedExtents(cat.halfWidth, cat.halfHeight);
    const beeExtent = bankedExtents(bee.halfWidth, bee.halfHeight);
    // A same-side blocked re-entry paints no interpolant. Only its eventual
    // visible perch must clear the Catbeetle; the normal route is checked by
    // the caller through catbeetleClearOfActors.
    const bridge = transition.hidden ? [transition.to] : Array.from({length: 24}, (_, index) => cubicPoint(transition.from, transition.controlA, transition.controlB, transition.to, index / 23));
    const catSamples = Array.from({length: 96}, (_, index) => catbeetleState(route, index / 96 * 26).point);
    return bridge.every(point => catSamples.every(other => Math.abs(point.x - other.x) > beeExtent.x + catExtent.x + 8 || Math.abs(point.y - other.y) > beeExtent.y + catExtent.y + 8));
}
function populate(pixi: Pixi, scene: Container, geometry: AmbientGeometry, theme: CatTasksTheme, beeArt: BeeArt | null, butterflyArt: readonly ButterflyArt[], nurgleArt: NurgleArt | null, catbeetleArt: CatbeetleArt | null, catbeetleActionArt: CatbeetleActionArt | null, fireflyArt: FireflyArt | null, capybaraCompact: boolean, previous: readonly Motif[], elapsed: number): Motif[] {
    // Dirty rebuilds own every motif and its GraphicsContext.
    const retainedBee = theme === 'light' ? previous.find(entry => entry.bee && entry.node.parent === scene) : undefined;
    if (retainedBee) scene.removeChild(retainedBee.node);
    let retainedBeeConsumed = false;
    const disposeRetainedBee = () => {
        if (!retainedBee || retainedBeeConsumed) return;
        retainedBeeConsumed = true;
        retainedBee.node.destroy({children: true});
    };
    scene.removeChildren().forEach(child => child.destroy({children: true, context: true}));
    // A single measured, disjoint mask belongs only to butterfly paint. The
    // other ambient actors retain their established safe-zone routes. This
    // lets a broad butterfly stay on one continuous clock while it passes
    // underneath a transparent-looking work panel and re-emerges in a bay.
    let butterflyLayer: Container | null = null;
    const maskedButterflyLayer = () => {
        if (butterflyLayer) return butterflyLayer;
        butterflyLayer = new pixi.Container();
        const mask = new pixi.Graphics();
        for (const zone of geometry.visibleRects) mask.rect(zone.x, zone.y, zone.width, zone.height).fill({color: 0xffffff});
        butterflyLayer.mask = mask;
        scene.addChild(butterflyLayer, mask);
        return butterflyLayer;
    };
    const narrow = geometry.width < 600;
    const count = theme === 'dark' ? (narrow ? 5 : 9) : theme === 'khorne' ? (narrow ? 5 : 10) : theme === 'nurgle' ? 3 : theme === 'light' ? (narrow ? 2 : 4) : narrow ? 2 : 4;
    const zones = geometry.safeZones.filter(zone => zone.width >= 12 && zone.height >= 12);
    if (!zones.length) { disposeRetainedBee(); return []; }
    const fittingBeeZones = theme === 'light' && beeArt
        ? zones.filter(zone => zone.width >= 32 && zone.height >= 26)
        : [];
    // Keep the quiet decorative flight over the header rather than competing
    // with the shelf and the task work area. A compact layout may not have two
    // upper pockets, so it still degrades to a safe normal-zone choice.
    const butterflyZones = theme === 'light' && butterflyArt.length
        ? zones.filter(zone => zone.y + zone.height <= geometry.height * .48 && zone.width >= 42 && zone.height >= 48)
        : [];
    const joinedTopCorridor = theme === 'light' && (beeArt || butterflyArt.length) ? topBeeCorridor(geometry) : undefined;
    const beeZone = (narrow ? joinedTopCorridor : undefined) ?? fittingBeeZones.find(zone => zone.y + zone.height <= geometry.height * .52) ?? fittingBeeZones[0] ?? joinedTopCorridor;
    const entries = Array.from({length: Math.min(count, zones.length * 2)}, (_, index) => {
        if (theme === 'light' && capybaraCompact && index === 3) return [];
        // Preserve the source index for phase, zones, and compact behavior;
        // every third Light slot is intentionally empty.
        if (theme === 'light' && index % 3 === 2) return [];
        const isBeeSlot = theme === 'light' && index % 3 === 1;
        const isButterflySlot = theme === 'light' && index % 3 === 0 && butterflyArt.length > 0;
        // While the atlas is pending or fails, keep the legacy static bee.
        // A loaded atlas without a complete safe route is intentionally omitted.
        if (isBeeSlot && beeArt && !beeZone) { disposeRetainedBee(); return []; }
        const isSpriteBee = theme === 'light' && index % 3 === 1 && Boolean(beeZone);
        const fallbackButterflyZone = capybaraCompact ? joinedTopCorridor : butterflyZones[Math.floor(index / 3) % butterflyZones.length];
        // The retained node is already scaled for its former zone. Reuse its
        // display objects/clock, but restore the authored unscaled envelope
        // before calculating this geometry's new scale.
        const reuseRetainedBee = Boolean(isSpriteBee && retainedBee?.bee);
        if (reuseRetainedBee) retainedBeeConsumed = true;
        const drawn = reuseRetainedBee
            ? {...retainedBee!, halfWidth: 167, halfHeight: 160, preferredScale: BEE_PREFERRED_SCALE}
            : motif(pixi, theme, index, isSpriteBee ? beeArt : null, butterflyArt, nurgleArt, fireflyArt, !narrow);
        const broadButterflyZone = {x: 8, y: 8, width: geometry.width - 16, height: geometry.height - 16};
        const broadRoute = isButterflySlot && !capybaraCompact
            ? createBroadButterflyRoute(geometry, {x: drawn.halfWidth * (drawn.preferredScale ?? 1), y: drawn.halfHeight * (drawn.preferredScale ?? 1)}, Math.floor(index / 3))
            : null;
        const zone = isSpriteBee ? beeZone! : broadRoute ? broadButterflyZone : isButterflySlot && fallbackButterflyZone ? fallbackButterflyZone : zones[index % zones.length];
        // Light insects gently rotate while flying. Reserve their largest
        // rotated footprint before scaling so a narrow safe zone never
        // centers an otherwise exactly-fitted motif over its protected edge.
        const rotatingLightInsect = drawn.species === 'bee';
        const safeExtent = rotatingLightInsect ? bankedExtents(drawn.halfWidth, drawn.halfHeight) : {x: drawn.halfWidth, y: drawn.halfHeight};
        const scale = Math.min(drawn.preferredScale ?? 1, zone.width / (safeExtent.x * 2), zone.height / (safeExtent.y * 2));
        drawn.node.scale.set(scale);
        const entry: Motif = {...drawn, zone, phase: index * 1.37, halfWidth: drawn.halfWidth * scale, halfHeight: drawn.halfHeight * scale, originX: 0, originY: 0, pulsePeriod: 4 + index % 4};
        const availableX = Math.max(0, zone.width - entry.halfWidth * 2), availableY = Math.max(0, zone.height - entry.halfHeight * 2);
        const initialX = entry.bee ? zone.x + zone.width / 2 : zone.x + entry.halfWidth + availableX * ((index * .61803398875) % 1);
        const initialY = entry.bee ? zone.y + entry.halfHeight + availableY * .5 : zone.y + entry.halfHeight + availableY * ((index * .38196601125) % 1);
        if (!(entry.bee && retainedBee)) clampNode(entry, initialX, initialY);
        entry.originX = entry.node.x; entry.originY = entry.node.y;
        if (entry.butterfly) {
            entry.butterflyRoute = broadRoute ?? createFallbackButterflyRoute({x: entry.originX, y: entry.originY}, entry.zone, entry.butterfly.kind, entry.phase);
            entry.butterflyBroadRoute = Boolean(broadRoute);
            // Catbeetle clearance is meaningful only where both actors can be
            // seen. A route's masked under-panel passage is not a collision.
            if (broadRoute) entry.butterflyVisibleSamples = Array.from({length: 96}, (_, sample) => entry.butterflyRoute!.pointAt(sample / 96 * entry.butterflyRoute!.cycleDuration))
                .filter(point => geometry.visibleRects.some(zone => point.x + entry.halfWidth > zone.x && point.x - entry.halfWidth < zone.x + zone.width && point.y + entry.halfHeight > zone.y && point.y - entry.halfHeight < zone.y + zone.height));
        }
        if (entry.bee) {
            entry.beeStops = beeStops(entry, geometry);
            if (!entry.beeStops.length) { entry.node.destroy({children: true}); return []; }
            entry.beeControls = entry.beeStops.map((_, index) => beeControls(entry.beeStops!, index));
            entry.beeSway = safeBeeSway(entry.beeStops, bankedExtents(entry.halfWidth, entry.halfHeight), geometry);
            if (entry.beeSway === undefined) { entry.node.destroy({children: true}); return []; }
            entry.beeTimings = entry.beeStops.map((_, index) => beeTiming(entry.beeStops!, index));
            entry.beeCycleDuration = entry.beeTimings.reduce((total, timing) => total + timing.hold + timing.travel, 0);
            entry.beePage = geometry.page;
        }
        (entry.butterflyBroadRoute ? maskedButterflyLayer() : scene).addChild(entry.node);
        return [entry];
    }).flat();
    // Every retained node is either reused by the bee entry or released here.
    // This covers a non-empty layout that omits the sprite before it reaches a
    // bee-zone branch (for example a compact/light count reduction).
    disposeRetainedBee();
    const finalizeBeeHandoff = (candidates: Motif[], cat?: Motif, catRoute?: CatbeetleRoute | null) => {
        if (!retainedBee) return candidates;
        return candidates.filter(entry => {
            if (!entry.bee) return true;
            const transition = entry.beeTransition;
            const transitionSafe = !transition || transition.hidden || safeCurve([transition.from, transition.controlA, transition.controlB, transition.to], bankedExtents(entry.halfWidth, entry.halfHeight), geometry);
            const retainedClear = !cat || !catRoute || beeTransitionClearOfCatbeetle(catRoute, cat, entry, transition);
            const bridged = sameBeeRoute(retainedBee, entry) && transitionSafe && retainedClear || bridgeBeeRoute(entry, elapsed, geometry, cat, catRoute);
            const clear = bridged && (!cat || !catRoute || beeTransitionClearOfCatbeetle(catRoute, cat, entry));
            if (!clear) { entry.node.parent?.removeChild(entry.node); entry.node.destroy({children: true}); }
            return clear;
        });
    };
    if (theme !== 'light' || !catbeetleArt || !catbeetleActionArt || capybaraCompact) return finalizeBeeHandoff(entries);
    const drawn = catbeetle(pixi, catbeetleArt, catbeetleActionArt);
    const catEntry: Motif = {...drawn, zone: {x: 8, y: 8, width: geometry.width - 16, height: geometry.height - 16}, phase: 0, halfWidth: drawn.halfWidth * CATBEETLE_SCALE, halfHeight: drawn.halfHeight * CATBEETLE_SCALE, originX: 0, originY: 0, pulsePeriod: 0};
    const route = catbeetleRoute(catEntry, geometry);
    // Catalogue owns the shelf actor first. A newly introduced yarn contact
    // may not evict a proven Catbeetle cycle; reject that bee candidate instead.
    const retainedEntries = geometry.page === 'all-tasks' && route
        ? entries.filter(entry => {
            let clear = !entry.bee || catbeetleClearOfActors(route, catEntry, [entry]);
            if (!clear && entry.bee) {
                const sprout = geometry.landings.find(landing => landing.name === 'sprout')?.point;
                if (sprout) {
                    const perch = {point: {x: sprout.x, y: sprout.y - 10}, landed: true};
                    const loop = {point: {x: perch.point.x + 60, y: perch.point.y - 24}, landed: false};
                    const extent = bankedExtents(entry.halfWidth, entry.halfHeight);
                    const sway = safeBeeSway([perch, loop], extent, geometry);
                    if (sway !== undefined) {
                        entry.beeStops = [perch, loop];
                        entry.beeControls = entry.beeStops.map((_, index) => beeControls(entry.beeStops!, index));
                        entry.beeTimings = entry.beeStops.map((_, index) => beeTiming(entry.beeStops!, index));
                        entry.beeCycleDuration = entry.beeTimings.reduce((total, timing) => total + timing.hold + timing.travel, 0);
                        entry.beeSway = sway;
                        if (!sameBeeRoute(retainedBee ?? entry, entry)) entry.beeTransition = undefined;
                        clear = catbeetleClearOfActors(route, catEntry, [entry]);
                    }
                }
            }
            if (!clear) { entry.node.parent?.removeChild(entry.node); entry.node.destroy({children: true}); }
            return clear;
        })
        : entries;
    // Preserve Task's legacy eligibility rule, but once that Catbeetle will
    // actually paint, reserve it during an incoming All-tasks bridge too.
    const taskCatEligible = geometry.page === 'task' && Boolean(route && catbeetleClearOfActors(route, catEntry, entries));
    const reserveCat = route && (geometry.page === 'all-tasks' || taskCatEligible) ? catEntry : undefined;
    const finalizedEntries = finalizeBeeHandoff(retainedEntries, reserveCat, reserveCat ? route : undefined);
    if (!route || (geometry.page === 'task' && !taskCatEligible)) {
        // This provisional Container never entered the stage. Destroy only
        // its display objects; atlas textures remain owned by CatbeetleArt.
        drawn.node.destroy({children: true});
        return finalizedEntries;
    }
    catEntry.catbeetleRoute = route;
    updateCatbeetle(catEntry, 0);
    scene.addChild(catEntry.node);
    return [...finalizedEntries, catEntry];
}

function catbeetleState(route: CatbeetleRoute, elapsed: number) {
    const time = ((elapsed % 26) + 26) % 26;
    let point: AmbientPoint, tiredness = 0, sleeping = false, waking = false;
    if (time < 9.5) {
        // The eased parameter has a zero tangent at the joins: the last
        // take-off pose and first fatigue pose can settle instead of snapping
        // into a new direction at a route seam.
        point = catbeetleFlightPoint(route, catbeetleFlightProgress(time / 9.5));
    } else if (time < 13.5) {
        const progress = smoothstep((time - 9.5) / 4);
        point = cubicPoint(route.tiredStart, {x: route.support.x + 12, y: route.tiredStart.y + 15}, {x: route.support.x + 7, y: route.approach.y - 12}, route.approach, progress);
        tiredness = progress;
    } else if (time < 16) {
        const progress = smoothstep((time - 13.5) / 2.5);
        point = cubicPoint(route.approach, {x: route.support.x - 4, y: route.approach.y + 16}, {x: route.sleep.x, y: route.sleep.y - 10}, route.sleep, progress);
        tiredness = 1;
    } else if (time < 22) {
        point = route.sleep; sleeping = true;
    } else if (time < 23.5) {
        point = route.sleep; waking = true;
    } else {
        const progress = smoothstep((time - 23.5) / 2.5);
        point = cubicPoint(route.sleep, {x: route.sleep.x - 12, y: route.sleep.y - 19}, {x: route.flightStart.x - 4, y: route.flightStart.y + 14}, route.flightStart, progress);
    }
    return {time, point, tiredness, sleeping, waking};
}

function catbeetleWingPhase(time: number) {
    // Integrate, rather than multiply time by a branch-specific rate.  The
    // phase and its rate remain continuous through fatigue, wake, take-off,
    // and the next loop.  Twenty-three complete beats keep the cycle seam
    // invisible while leaving the flight less frantic than the previous 10.5.
    const flightRate = 8, tiredRate = 4, wakeRate = (23 * Math.PI * 2 - 14 * flightRate - 4 * tiredRate) / 2;
    const integratedSmoothstep = (progress: number) => progress ** 3 - progress ** 4 / 2;
    const easeRate = (start: number, end: number, duration: number, progress: number) => start * progress + (end - start) * duration * integratedSmoothstep(progress / duration);
    const fatigueEnd = flightRate * 9.5 + easeRate(flightRate, tiredRate, 6.5, 6.5);
    const wakeEnd = fatigueEnd + easeRate(tiredRate, wakeRate, 1.5, 1.5);
    if (time < 9.5) return time * flightRate;
    if (time < 16) return flightRate * 9.5 + easeRate(flightRate, tiredRate, 6.5, time - 9.5);
    if (time < 22) return fatigueEnd;
    if (time < 23.5) return fatigueEnd + easeRate(tiredRate, wakeRate, 1.5, time - 22);
    return wakeEnd + easeRate(wakeRate, flightRate, 2.5, time - 23.5);
}

function projectCatbeetleWing(wing: Sprite, matrix: Matrix, side: -1 | 1, signedYaw: number, beat: number, energy: number, nearAlpha: number, farAlpha: number, opening = 1) {
    const profile = clamp01(Math.abs(signedYaw));
    const heading = signedYaw < 0 ? -1 : 1;
    // U points from the painted hinge to the wing tip; V is the short wing
    // chord. The two vectors share the body yaw rather than independently
    // mirroring screen sprites. At a frontal pose U opens beside the thorax;
    // at profile it sweeps behind the shell. Its vertical component stays
    // nonzero across the handoff, so the wing never collapses into a flat,
    // flipped transparent strip.
    const frontSpan = .39, profileSpan = .44;
    // Keep the projected tip rising even at the beat's upper extreme. That
    // avoids the former zero-U/zero-V instant that made a membrane look like
    // a flat transparent film half way through a turn.
    const flap = beat * (.065 + energy * .035);
    const openingSpan = .12 + .88 * opening;
    const a = ((1 - profile) * side * frontSpan - profile * heading * profileSpan) * openingSpan;
    const b = (-(.12 + profile * .14) + flap) * openingSpan;
    const spanLength = Math.hypot(a, b);
    const chordScale = ((.68 - profile * .08 + beat * .018 * energy) * openingSpan) / spanLength;
    // The chord is perpendicular to U with an identity-specific handedness.
    // Its determinant is therefore `side * spanLength * chord`, never a
    // zero-crossing reflection while the catbeetle turns through front view.
    const c = -side * b * chordScale;
    const d = side * a * chordScale;
    // The measured source pivot is (4, 71). These roots stay within ±18px of
    // the centered shell and converge behind it in profile, keeping the full
    // translucent pair attached without a tip crossing the face.
    const rootX = (1 - profile) * side * 16 - profile * heading * 15;
    const rootY = -10 + side * 2 + profile * 2;
    const depth = side * heading * profile;
    wing.setFromMatrix(matrix.set(a, b, c, d, rootX, rootY));
    // Identity never swaps: yaw merely adjusts each physical wing's visible
    // depth. The equal frontal value makes the crossover continuous.
    wing.alpha = farAlpha + (nearAlpha - farAlpha) * (1 + depth) / 2;
}

function setCatbeetleAction(cat: CatbeetleView, frames: readonly number[], progress: number, loop = false) {
    const position = loop ? ((progress % 1 + 1) % 1) * frames.length : clamp01(progress) * frames.length;
    // Each cel is held for its authored dwell. The body is never crossfaded,
    // mirrored, or transformed into a second torso.
    cat.body.texture = cat.frames[frames[Math.min(frames.length - 1, Math.floor(position))]];
}

function updateCatbeetle(entry: Motif, elapsed: number) {
    const cat = entry.catbeetle, route = entry.catbeetleRoute;
    if (!cat || !route) return false;
    const state = catbeetleState(route, elapsed), {time, point, tiredness, sleeping} = state;
    const ahead = catbeetleState(route, elapsed + .06), behind = catbeetleState(route, elapsed - .06);
    const vy = (ahead.point.y - behind.point.y) / .12;
    const phase = catbeetleWingPhase(time), wingBeat = Math.sin(phase);
    let wingYaw = 1, wingEnergy = 1, nearAlpha = .9, farAlpha = .38, wingOpening = 1;
    if (time < 9.5) {
        const routeProgress = catbeetleFlightProgress(time / 9.5);
        if (routeProgress < .17 || routeProgress >= .83) {
            setCatbeetleAction(cat, CATBEETLE_FLIGHT_RIGHT, time * .75, true);
        } else if (routeProgress < .33) {
            const turn = (routeProgress - .17) / .16;
            setCatbeetleAction(cat, CATBEETLE_TURN_RIGHT_TO_LEFT, turn); wingYaw = 1 - turn * 2;
        } else if (routeProgress < .67) {
            setCatbeetleAction(cat, CATBEETLE_TURN_RIGHT_TO_LEFT, 1); wingYaw = -1;
        } else if (routeProgress < .83) {
            const turn = (routeProgress - .67) / .16;
            setCatbeetleAction(cat, CATBEETLE_TURN_LEFT_TO_RIGHT, turn); wingYaw = -1 + turn * 2;
        }
        entry.node.rotation = Math.max(-.08, Math.min(.08, vy * .45));
    } else if (time < 13.5) {
        setCatbeetleAction(cat, CATBEETLE_TIRED, (time - 9.5) / 4);
        wingEnergy = 1 - tiredness * .45; nearAlpha = .9 - tiredness * .08; farAlpha = .38 - tiredness * .04;
        entry.node.rotation = -.025 + Math.sin(time * 2.1) * .018;
    } else if (time < 16) {
        const settling = smoothstep((time - 13.5) / 2.5);
        setCatbeetleAction(cat, CATBEETLE_SETTLE, (time - 13.5) / 2.5);
        wingYaw = 1; wingEnergy = .25 * (1 - settling); nearAlpha = .25 * (1 - settling); farAlpha = .1 * (1 - settling); entry.node.rotation = 0;
    } else if (sleeping) {
        // A short authored breath remains visible while the planted sole holds
        // the shelf contact; wings are intentionally folded behind the shell.
        setCatbeetleAction(cat, CATBEETLE_SLEEP, (time - 16) / 1.8, true);
        wingYaw = 1; wingEnergy = 0; nearAlpha = 0; farAlpha = 0; entry.node.rotation = 0;
    } else if (time < 22.5) {
        setCatbeetleAction(cat, CATBEETLE_WAKE, (time - 22) / .5);
        wingYaw = 1; wingEnergy = 0; nearAlpha = 0; farAlpha = 0; entry.node.rotation = 0;
    } else if (time < 23) {
        setCatbeetleAction(cat, CATBEETLE_IDLE, (time - 22.5) / .6, true);
        wingYaw = 1; wingEnergy = 0; nearAlpha = 0; farAlpha = 0; entry.node.rotation = 0;
    } else if (time < 23.5) {
        const open = smoothstep((time - 23) / .5);
        setCatbeetleAction(cat, CATBEETLE_OPEN, (time - 23) / .5);
        wingYaw = 1; wingEnergy = open; wingOpening = open; nearAlpha = .58 * open; farAlpha = .25 * open; entry.node.rotation = 0;
    } else {
        const lift = (time - 23.5) / .7;
        setCatbeetleAction(cat, lift < 1 ? CATBEETLE_LIFT : CATBEETLE_FLIGHT_RIGHT, lift < 1 ? lift : (time - 24.2) * .75, lift >= 1);
        const rise = smoothstep(clamp01(lift)); wingEnergy = 1; nearAlpha = .58 + (.9 - .58) * rise; farAlpha = .25 + (.38 - .25) * rise;
        entry.node.rotation = Math.max(-.08, Math.min(.08, vy * .45));
    }
    projectCatbeetleWing(cat.nearWing, cat.nearWingMatrix, 1, wingYaw, wingBeat, wingEnergy, nearAlpha, farAlpha, wingOpening);
    projectCatbeetleWing(cat.farWing, cat.farWingMatrix, -1, wingYaw, wingBeat, wingEnergy, nearAlpha, farAlpha, wingOpening);
    entry.node.position.set(point.x, point.y);
    return true;
}

function updateButterfly(entry: Motif, elapsed: number) {
    const butterfly = entry.butterfly;
    const route = entry.butterflyRoute;
    if (!butterfly || !route) return false;
    // The copper butterfly makes a broad, unhurried glide. The smaller violet
    // one works through shorter, less regular arcs, so they never read as a
    // duplicated particle emitter.
    const cadence = butterfly.kind === 'copper' ? .42 : .7;
    const point = route.pointAt(elapsed), sampleSeconds = .035, ahead = route.pointAt(elapsed + sampleSeconds);
    // Route deltas are sampled in seconds; normalize them before comparing
    // against a px/s yaw floor so a normal glide can reach a real profile.
    const vx = (ahead.x - point.x) / sampleSeconds, vy = (ahead.y - point.y) / sampleSeconds;
    // A zero horizontal component reads as a front-facing hover. As the
    // route moves sideways the profile comes forward, without rotating the
    // whole animal through 180 degrees.
    const yaw = Math.atan2(vx, Math.max(8, Math.abs(vy) * 1.5));
    const frontness = 1 - Math.abs(Math.sin(yaw));
    const flapRate = butterfly.kind === 'copper' ? 7.4 : 9.1;
    // A butterfly's left and right sides beat together. Each atlas crop
    // already contains an overlapped fore/hind pair, so a phase offset here
    // would make it read as disconnected wings rather than one butterfly.
    const flap = .18 + ((Math.sin(elapsed * flapRate + entry.phase) + 1) * .5) * .80;
    const bodyFront = Math.pow(frontness, 1.25);
    butterfly.body.alpha = 1 - bodyFront;
    butterfly.bodyNext.alpha = bodyFront;
    // Only the disconnected profile changes handedness. The frontal body is
    // never mirrored, so its face remains stable while a leftward flight
    // changes into the matching profile.
    butterfly.body.scale.x = vx < 0 ? -1 : 1;
    butterfly.bodyNext.scale.x = 1;
    // Project the two physical wing planes from the same body yaw and hinge
    // angle. Atlas U points outward from the thorax and V points toward the
    // tail. This avoids rotating mirrored screen sprites through each other.
    const elevation = .62, span = Math.cos(flap);
    const projectWing = (wing: ButterflyWing, side: number) => {
        const a = side * Math.cos(yaw) * span;
        const b = side * Math.sin(yaw) * Math.sin(elevation) * span - Math.cos(elevation) * Math.sin(flap);
        const c = -Math.sin(yaw), d = Math.sin(elevation) * Math.cos(yaw);
        const matrix = wing.matrix.set(a, b, c, d, 0, 0);
        // Exactly one authored face is visible at a time. The determinant
        // supplies its physical handedness; at its zero-area edge-on crossing
        // the selected face changes while neither painted wing is faded.
        const ventral = side * (a * d - b * c) < 0;
        // The nearer physical side still changes with yaw; only its stacking
        // order changes, never the authored pigment opacity.
        const depth = -side * Math.sin(yaw);
        wing.node.zIndex = depth >= 0 ? 1 : 0;
        wing.dorsal.visible = !ventral; wing.ventral.visible = ventral;
        (ventral ? wing.ventral : wing.dorsal).setFromMatrix(matrix);
    };
    projectWing(butterfly.rearWing, -1);
    projectWing(butterfly.frontWing, 1);
    const bank = Math.max(-LIGHT_INSECT_MAX_ROTATION, Math.min(LIGHT_INSECT_MAX_ROTATION, vy * .0025 + Math.sin(elapsed * cadence * 1.7 + entry.phase) * .035));
    entry.node.rotation = bank;
    // The measured circular radius already contains every banked wing corner.
    clampNode(entry, point.x, point.y, 0);
    return true;
}

function updateBee(entry: Motif, elapsed: number) {
    const bee = entry.bee;
    if (!bee) return false;
    const stops = entry.beeStops, controls = entry.beeControls, timings = entry.beeTimings;
    if (!stops?.length || !controls?.length || !timings?.length || !entry.beeCycleDuration || entry.beeSway === undefined) return false;
    const cycleDuration = entry.beeCycleDuration;
    // During a handoff, draw the destination's actual target stop now. The
    // completion frame and the epoch installed below therefore share one pose.
    const targetOffset = entry.beeTransition?.targetOffset;
    let local = targetOffset ?? (elapsed - (entry.beeEpoch ?? 0) + entry.phase) % cycleDuration, segment = 0;
    while (segment < stops.length - 1) {
        const legTiming = timings[segment];
        const duration = legTiming.hold + legTiming.travel;
        if (local < duration) break;
        local -= duration; segment += 1;
    }
    const segmentTime = local, timing = timings[segment];
    const current = stops[segment], next = stops[(segment + 1) % stops.length];
    const previous = stops[(segment + stops.length - 1) % stops.length];
    const landing = current.landed && segmentTime < timing.hold;
    const moving = segmentTime >= timing.hold;
    const progress = moving ? smoothstep((segmentTime - timing.hold) / timing.travel) : 0;
    const [startControl, endControl] = controls[segment];
    const point = moving ? cubicPoint(current.point, startControl, endControl, next.point, progress) : current.point;
    const routeVelocity = moving
        ? (() => { const rate = (segmentTime - timing.hold) / timing.travel; const easingRate = 6 * rate * (1 - rate) / timing.travel; const derivative = cubicDerivative(current.point, startControl, endControl, next.point, progress); return {x: derivative.x * easingRate, y: derivative.y * easingRate}; })()
        : {x: 0, y: 0};
    const swayWave = moving ? Math.sin(progress * Math.PI) * Math.sin(elapsed * 3.4 + entry.phase) : 0;
    const sway = swayWave * entry.beeSway;
    const x = point.x, y = point.y + sway;
    const incoming = Math.sign(current.point.x - previous.point.x), outgoing = Math.sign(next.point.x - current.point.x);
    const yawDuration = Math.min(.32, timing.hold);
    const yawStart = timing.hold - yawDuration;
    // A bee keeps the incoming heading while resting, then commits to one
    // short, readable yaw immediately before takeoff instead of rotating
    // through the whole perch dwell.
    const turn = !moving && incoming !== outgoing && segmentTime >= yawStart
        ? smoothstep((segmentTime - yawStart) / yawDuration)
        : 0;
    const travelPose = moving ? Math.sin(progress * Math.PI) : 0;
    // Settle over the last part of an arrival and unfold during takeoff so
    // the quiet perched pose does not snap into the faster flight cycle.
    // A reversing perch yaw opens the wings to .28 before takeoff. Begin the
    // moving blend at that same weight, so launch stays visually continuous.
    const takeoffRest = current.landed && incoming !== outgoing ? .28 : 1;
    const departureRest = moving && current.landed ? takeoffRest * (1 - smoothstep(clamp01(progress / .18))) : 0;
    const arrivalRest = moving && next.landed ? smoothstep(clamp01((progress - .82) / .18)) : 0;
    const restMix = landing ? 1 - turn * .72 : Math.max(departureRest, arrivalRest);
    const heading = moving ? outgoing : incoming + (outgoing - incoming) * turn;
    const direction = moving ? outgoing : turn ? (turn < .5 ? incoming : outgoing) : incoming;
    const bank = moving ? outgoing * (.025 + Math.sin(progress * Math.PI) * .045) + swayWave * .032 : heading * (.035 - turn * .025);
    const turnProgress = turn;
    if (!turn) { bee.body.texture = bee.frames.side; bee.body.alpha = 1; bee.bodyNext.alpha = 0; }
    const flightBeat = Math.sin(elapsed * 28 + entry.phase);
    const settledBeat = Math.sin(elapsed * 2.4 + entry.phase);
    const flightWingScale = .62 + (flightBeat + 1) * .24;
    const settledWingScale = .48 + (settledBeat + 1) * .025;
    const wingScale = flightWingScale + (settledWingScale - flightWingScale) * restMix;
    // Keep the physical pair intact as the bee yaws. A positive sprite scale
    // and rotation around its left-hand atlas root keeps the wing visible at
    // front view; changing x scale would collapse it and then swap sides.
    const frontness = turn ? Math.sin(turnProgress * Math.PI) : 0;
    const wingCenter = -Math.PI / 2 - .85 * heading;
    const wingFan = .12 + .75 * frontness;
    // At front view, spread the roots beyond the face instead of stacking the
    // two full-width sprites over it. The profiles still share one thorax
    // attachment, so their backwards/upwards silhouette is unchanged.
    const rearRootX = 11 * heading - 32 * frontness;
    const frontRootX = 11 * heading + 32 * frontness;
    const wingRootY = BEE_WING_ROOT_Y + frontness * 5;
    bee.rearWing.position.set(rearRootX, wingRootY);
    bee.frontWing.position.set(frontRootX, wingRootY);
    // A yawed wing is visibly shorter before it becomes near-vertical. Keep
    // a positive projection, but reduce it smoothly so three-quarter poses
    // remain a fan behind the head rather than a tall foreground blade.
    const wingForeshorten = 1 - .38 * Math.pow(frontness, 1.4);
    const rearFlightScale = (.54 + (1 - flightBeat) * .14) * (1 - .15 * frontness);
    const rearSettledScale = (.54 + (1 - settledBeat) * .025) * (1 - .15 * frontness);
    bee.rearWing.scale.set(.5 * (1 - .34 * Math.pow(frontness, 1.4)), rearFlightScale + (rearSettledScale - rearFlightScale) * restMix);
    bee.frontWing.scale.set(.58 * wingForeshorten, wingScale * (1 - .24 * frontness));
    const wingBeat = flightBeat * .08 + (settledBeat * .018 - flightBeat * .08) * restMix;
    bee.rearWing.rotation = wingCenter - wingFan - wingBeat;
    bee.frontWing.rotation = wingCenter + wingFan + wingBeat;
    // The atlas antenna points up-right from its base. Aim that intrinsic
    // vector forward for a profile and fan the pair apart for the front view.
    const antennaForward = -Math.PI / 2 + .92 * heading;
    const flightAntennaWave = Math.sin(elapsed * 7 + entry.phase) * .06;
    const settledAntennaWave = Math.sin(elapsed * 2.6 + entry.phase) * .022;
    const antennaWave = flightAntennaWave + (settledAntennaWave - flightAntennaWave) * restMix;
    const antennaY = -21 - frontness * 7;
    bee.farAntenna.position.set(57 * heading - 10 * frontness, antennaY);
    bee.antenna.position.set(57 * heading + 10 * frontness, antennaY);
    const farFlightScale = Math.sin(elapsed * 5 + entry.phase + .7) * .05;
    const farSettledScale = Math.sin(elapsed * 2.3 + entry.phase + .7) * .018;
    const nearFlightScale = Math.sin(elapsed * 5 + entry.phase) * .05;
    const nearSettledScale = Math.sin(elapsed * 2.3 + entry.phase) * .018;
    bee.farAntenna.scale.set(.45, .43 * (1 + farFlightScale + (farSettledScale - farFlightScale) * restMix));
    bee.antenna.scale.set(.48, .46 * (1 + nearFlightScale + (nearSettledScale - nearFlightScale) * restMix));
    bee.farAntenna.rotation = antennaForward - .55 * frontness - BEE_ANTENNA_ART_ANGLE - antennaWave;
    bee.antenna.rotation = antennaForward + .55 * frontness - BEE_ANTENNA_ART_ANGLE + antennaWave;
    bee.body.scale.set(direction, 1); bee.bodyNext.scale.set(direction, 1);
    // Travel tucks legs through one smooth envelope, so no boolean pose
    // snaps are visible at hover/travel/turn boundaries.
    bee.leg.scale.set(direction * .52, .55 * (.98 - travelPose * .2));
    const flightLegWave = Math.sin(elapsed * 5 + entry.phase) * .05;
    const settledLegWave = Math.sin(elapsed * 2.5 + entry.phase) * .018;
    bee.leg.rotation = direction * (.04 - travelPose * .16) + flightLegWave + (settledLegWave - flightLegWave) * restMix;
    if (turn) {
        const nearFront = 1 - Math.abs(turnProgress - .5) * 2;
        const frames = [bee.frames.side, bee.frames.threeQuarter, bee.frames.front, bee.frames.threeQuarter, bee.frames.side];
        const pose = Math.min(3.999, turnProgress * 4), poseIndex = Math.floor(pose), blend = pose - poseIndex;
        bee.body.texture = frames[poseIndex]; bee.bodyNext.texture = frames[poseIndex + 1];
        const poseDirection = (index: number) => index <= 1 ? incoming : index === 2 ? 1 : outgoing;
        bee.body.scale.x = poseDirection(poseIndex); bee.bodyNext.scale.x = poseDirection(poseIndex + 1);
        bee.body.alpha = 1 - blend; bee.bodyNext.alpha = blend;
        bee.leg.position.set(24 - nearFront * 13, 30 - nearFront * 6);
    } else {
        bee.leg.position.set(24, 30);
    }
    entry.node.rotation = bank;
    entry.node.position.set(x, y);
    entry.beeVelocity = routeVelocity;
    const transition = entry.beeTransition;
    if (transition) {
        const progress = Math.max(0, Math.min(1, (elapsed - transition.startedAt) / transition.duration));
        if (progress < 1) {
            const bridged = cubicPoint(transition.from, transition.controlA, transition.controlB, transition.to, progress);
            const derivative = cubicDerivative(transition.from, transition.controlA, transition.controlB, transition.to, progress);
            entry.node.position.set(bridged.x, bridged.y);
            if (Math.abs(derivative.x) + Math.abs(derivative.y) > .01) {
                entry.node.rotation = Math.max(-LIGHT_INSECT_MAX_ROTATION, Math.min(LIGHT_INSECT_MAX_ROTATION, derivative.y * .0025));
            }
            // Preserve the outgoing atlas pose at the handoff, then blend its
            // existing flap into the destination's settling pose instead of
            // replacing body/wing cells on the first bridge frame.
            bee.body.texture = transition.bodyTexture; bee.bodyNext.texture = transition.bodyNextTexture;
            bee.body.alpha = transition.bodyAlpha * (1 - progress) + bee.body.alpha * progress;
            bee.bodyNext.alpha = transition.bodyNextAlpha * (1 - progress) + bee.bodyNext.alpha * progress;
            if (transition.startDirection !== transition.endDirection) {
                const yaw = smoothstep(progress), frames = [bee.frames.side, bee.frames.threeQuarter, bee.frames.front, bee.frames.threeQuarter, bee.frames.side];
                const pose = Math.min(3.999, yaw * 4), poseIndex = Math.floor(pose), blend = pose - poseIndex;
                bee.body.texture = frames[poseIndex]; bee.bodyNext.texture = frames[poseIndex + 1];
                const direction = (index: number) => index <= 1 ? transition.startDirection : index === 2 ? 1 : transition.endDirection;
                bee.body.scale.x = direction(poseIndex); bee.bodyNext.scale.x = direction(poseIndex + 1);
                bee.body.alpha = 1 - blend; bee.bodyNext.alpha = blend;
            } else {
                bee.body.scale.x = transition.startDirection; bee.bodyNext.scale.x = transition.startDirection;
            }
            bee.frontWing.scale.set(transition.frontWing[0] * (1 - progress) + bee.frontWing.scale.x * progress, transition.frontWing[1] * (1 - progress) + bee.frontWing.scale.y * progress);
            bee.rearWing.scale.set(transition.rearWing[0] * (1 - progress) + bee.rearWing.scale.x * progress, transition.rearWing[1] * (1 - progress) + bee.rearWing.scale.y * progress);
            bee.frontWing.rotation = transition.frontWing[2] * (1 - progress) + bee.frontWing.rotation * progress;
            bee.rearWing.rotation = transition.rearWing[2] * (1 - progress) + bee.rearWing.rotation * progress;
            entry.node.visible = !transition.hidden;
            entry.node.alpha = 1;
            entry.beeVelocity = {x: derivative.x / transition.duration, y: derivative.y / transition.duration};
        } else {
            entry.beeTransition = undefined;
            entry.beeEpoch = elapsed + entry.phase - transition.targetOffset;
            entry.node.position.set(transition.to.x, transition.to.y);
            entry.node.visible = true;
            entry.node.alpha = 1;
        }
    }
    return true;
}

/** A dashboard-owned canvas with one private ticker callback and no pet ownership. */
export default function AmbientCanvas({theme, motionEnabled}: Props) {
    const host = useRef<HTMLDivElement>(null);
    const latest = useRef({theme, motionEnabled});
    const pixiRef = useRef<Pixi | null>(null);
    const appRef = useRef<Application | null>(null);
    const sceneRef = useRef<Container | null>(null);
    const tickRef = useRef<((ticker: {deltaMS: number}) => void) | null>(null);
    const geometry = useRef<AmbientGeometry | null>(null);
    const motifs = useRef<Motif[]>([]);
    const beeArtRef = useRef<BeeArt | null>(null);
    const butterflyArtRef = useRef<ButterflyArt[]>([]);
    const nurgleArtRef = useRef<NurgleArt | null>(null);
    const catbeetleArtRef = useRef<CatbeetleArt | null>(null);
    const catbeetleActionArtRef = useRef<CatbeetleActionArt | null>(null);
    const fireflyArtRef = useRef<FireflyArt | null>(null);
    const startLightArtRef = useRef<(() => void) | null>(null);
    const startNurgleArtRef = useRef<(() => void) | null>(null);
    const activeElapsed = useRef(0);
    const [ready, setReady] = useState(false);
    const [beeArtVersion, setBeeArtVersion] = useState(0);
    const [butterflyArtVersion, setButterflyArtVersion] = useState(0);
    const [nurgleArtVersion, setNurgleArtVersion] = useState(0);
    const [catbeetleArtVersion, setCatbeetleArtVersion] = useState(0);
    const [boundTheme, setBoundTheme] = useState<CatTasksTheme>();
    const [running, setRunning] = useState(false);
    latest.current = {theme, motionEnabled};

    useEffect(() => {
        const target = host.current, root = target?.parentElement;
        if (!target || !root) return;
        let disposed = false;
        const assetAbort = new AbortController();
        let ownedBeeArt: BeeArt | null = null;
        let ownedButterflyArt: ButterflyArt[] = [];
        let ownedNurgleArt: NurgleArt | null = null;
        let ownedCatbeetleArt: CatbeetleArt | null = null;
        let ownedCatbeetleActionArt: CatbeetleActionArt | null = null;
        let ownedFireflyArt: FireflyArt | null = null;
        let startLightArt: (() => void) | null = null;
        let startNurgleArt: (() => void) | null = null;
        void import('pixi.js').then(async pixi => {
            if (disposed || !target.isConnected) return;
            const app = new pixi.Application();
            try {
                await app.init({resizeTo: target, backgroundAlpha: 0, antialias: true, autoStart: false, preference: 'webgl'});
                if (disposed || !target.isConnected) { app.destroy(true); return; }
                app.ticker.remove(app.render, app);
                app.canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none';
                target.appendChild(app.canvas); app.ticker.start();
                const scene = new pixi.Container(); app.stage.addChild(scene);
                ownedFireflyArt = createFireflyArt(pixi); fireflyArtRef.current = ownedFireflyArt;
                pixiRef.current = pixi; appRef.current = app; sceneRef.current = scene; setReady(true);
                let lightArtStarted = false;
                startLightArt = () => {
                    if (lightArtStarted || disposed || !target.isConnected || appRef.current !== app) return;
                    lightArtStarted = true;
                    void (async () => {
                        const art = await loadBeeArt(pixi, assetAbort.signal);
                        if (!art || disposed || !target.isConnected || appRef.current !== app) { disposeBeeArt(art); return; }
                        ownedBeeArt = art; beeArtRef.current = art;
                        if (latest.current.theme === 'light') setBeeArtVersion(version => version + 1);
                    })();
                    void (async () => {
                    const results = await Promise.all(BUTTERFLY_ATLASES.map(atlas => loadButterflyArt(pixi, atlas, assetAbort.signal)));
                    const art = results.filter((item): item is ButterflyArt => Boolean(item));
                    if (disposed || !target.isConnected || appRef.current !== app) { disposeButterflyArt(art); return; }
                    // One malformed or failed decorative file never discards a
                    // valid sibling; the scene can still compose that species.
                    ownedButterflyArt = art; butterflyArtRef.current = art;
                    if (latest.current.theme === 'light') setButterflyArtVersion(version => version + 1);
                    })();
                    void (async () => {
                    const art = await loadCatbeetleArt(pixi, assetAbort.signal);
                    if (!art || disposed || !target.isConnected || appRef.current !== app) { disposeCatbeetleArt(art); return; }
                    ownedCatbeetleArt = art; catbeetleArtRef.current = art;
                    if (latest.current.theme === 'light') setCatbeetleArtVersion(version => version + 1);
                    })();
                    void (async () => {
                    const art = await loadCatbeetleActionArt(pixi, assetAbort.signal);
                    if (!art || disposed || !target.isConnected || appRef.current !== app) { disposeCatbeetleActionArt(art); return; }
                    ownedCatbeetleActionArt = art; catbeetleActionArtRef.current = art;
                    if (latest.current.theme === 'light') setCatbeetleArtVersion(version => version + 1);
                    })();
                };
                startLightArtRef.current = startLightArt;
                if (latest.current.theme === 'light') startLightArt();
                let nurgleArtStarted = false;
                startNurgleArt = () => {
                    if (nurgleArtStarted || disposed || !target.isConnected || appRef.current !== app || latest.current.theme !== 'nurgle' || !latest.current.motionEnabled) return;
                    nurgleArtStarted = true;
                    void (async () => {
                        const art = await loadNurgleArt(pixi, assetAbort.signal);
                        if (!art || disposed || !target.isConnected || appRef.current !== app) { disposeNurgleArt(art); return; }
                        ownedNurgleArt = art; nurgleArtRef.current = art;
                        if (latest.current.theme === 'nurgle') setNurgleArtVersion(version => version + 1);
                    })();
                };
                startNurgleArtRef.current = startNurgleArt;
                startNurgleArt();
            } catch {
                // A rejected renderer may not have created the Application
                // renderer at all; only dispose the locally constructed stage.
                if (app.renderer) app.destroy(true);
                else (app.stage as Container | undefined)?.destroy({children: true});
                if (!disposed) setRunning(false);
            }
        }).catch(() => {
            if (disposed) return;
            root.style.setProperty('--cattasks-ambient-pulse', '0');
            root.style.setProperty('--cattasks-ambient-pulse-a', '0');
            root.style.setProperty('--cattasks-ambient-pulse-b', '0');
            root.dataset.cattasksAmbientState = 'paused';
            setRunning(false);
        });
        return () => {
            disposed = true; assetAbort.abort(); setReady(false);
            if (startLightArtRef.current === startLightArt) startLightArtRef.current = null;
            if (startNurgleArtRef.current === startNurgleArt) startNurgleArtRef.current = null;
            const app = appRef.current; if (app && tickRef.current) app.ticker.remove(tickRef.current);
            tickRef.current = null; motifs.current = []; activeElapsed.current = 0; sceneRef.current?.destroy({children: true, context: true}); sceneRef.current = null; appRef.current = null; pixiRef.current = null;
            if (beeArtRef.current === ownedBeeArt) beeArtRef.current = null;
            if (butterflyArtRef.current === ownedButterflyArt) butterflyArtRef.current = [];
            if (nurgleArtRef.current === ownedNurgleArt) nurgleArtRef.current = null;
            if (catbeetleArtRef.current === ownedCatbeetleArt) catbeetleArtRef.current = null;
            if (catbeetleActionArtRef.current === ownedCatbeetleActionArt) catbeetleActionArtRef.current = null;
            if (fireflyArtRef.current === ownedFireflyArt) fireflyArtRef.current = null;
            disposeBeeArt(ownedBeeArt); ownedBeeArt = null;
            disposeButterflyArt(ownedButterflyArt); ownedButterflyArt = [];
            disposeNurgleArt(ownedNurgleArt); ownedNurgleArt = null;
            disposeCatbeetleArt(ownedCatbeetleArt); ownedCatbeetleArt = null;
            disposeCatbeetleActionArt(ownedCatbeetleActionArt); ownedCatbeetleActionArt = null;
            disposeFireflyArt(ownedFireflyArt); ownedFireflyArt = null;
            target.replaceChildren(); app?.destroy(true);
            root.style.setProperty('--cattasks-ambient-pulse', '0'); root.style.setProperty('--cattasks-ambient-pulse-a', '0'); root.style.setProperty('--cattasks-ambient-pulse-b', '0'); delete root.dataset.cattasksAmbientState;
        };
    }, []);

    useEffect(() => {
        if (ready && theme === 'light') startLightArtRef.current?.();
    }, [ready, theme]);

    useEffect(() => {
        if (ready && theme === 'nurgle' && motionEnabled) startNurgleArtRef.current?.();
    }, [ready, theme, motionEnabled]);

    useEffect(() => {
        const target = host.current, root = target?.parentElement, app = appRef.current, scene = sceneRef.current, pixi = pixiRef.current;
        if (!ready || !target || !root || !app || !scene || !pixi) return;
        let frame = 0, disposed = false;
        const observed = new Set<Element>();
        const syncProtectedObservers = (current: readonly Element[]) => {
            for (const element of observed) if (!current.includes(element)) { observer.unobserve(element); observed.delete(element); }
            for (const element of current) if (!observed.has(element)) { observer.observe(element); observed.add(element); }
        };
        const rebuild = () => {
            frame = 0;
            if (disposed || !target.isConnected || appRef.current !== app || sceneRef.current !== scene || pixiRef.current !== pixi) return;
            const elements = protectedAmbientElements(root);
            syncProtectedObservers(elements);
            geometry.current = measureAmbientGeometry(root, app.canvas, app.screen.width, app.screen.height, elements);
            if (disposed || !geometry.current) return;
            const capybaraCompact = root.querySelector('[data-cattasks-header="capybara"]')?.getAttribute('data-capybara-compact') === 'true';
            motifs.current = populate(pixi, scene, geometry.current, latest.current.theme, beeArtRef.current, butterflyArtRef.current, nurgleArtRef.current, catbeetleArtRef.current, catbeetleActionArtRef.current, fireflyArtRef.current, capybaraCompact, motifs.current, activeElapsed.current);
            for (const entry of motifs.current) { if (entry.bee) updateBee(entry, activeElapsed.current); else if (entry.butterfly) updateButterfly(entry, activeElapsed.current); else if (entry.catbeetle) updateCatbeetle(entry, activeElapsed.current); }
            setBoundTheme(latest.current.theme); app.render();
        };
        const dirty = () => { if (!disposed && !frame) frame = requestAnimationFrame(rebuild); };
        const observer = new ResizeObserver(dirty);
        const changesLayout = (record: MutationRecord) => {
            const target = record.target.nodeType === Node.ELEMENT_NODE ? record.target as Element : record.target.parentElement;
            return !target?.closest('.monaco-editor');
        };
        const mutations = new MutationObserver(records => {
            // Monaco text/decorations mutate for every keystroke but its outer
            // rectangle is already watched by ResizeObserver. Do not rebuild
            // a decorative scene for changes that remain wholly inside it.
            if (records.some(changesLayout)) dirty();
        });
        observer.observe(root);
        const fonts = document.fonts;
        const afterFonts = () => dirty();
        void fonts.ready.then(afterFonts).catch(() => undefined);
        fonts.addEventListener('loadingdone', afterFonts);
        mutations.observe(root, {subtree: true, childList: true, attributes: true, attributeFilter: ['hidden', 'aria-expanded', 'data-cattasks-theme', 'data-cattasks-page']});
        window.addEventListener('resize', dirty); window.addEventListener('scroll', dirty, {capture: true, passive: true}); dirty();
        return () => { disposed = true; if (frame) cancelAnimationFrame(frame); fonts.removeEventListener('loadingdone', afterFonts); observer.disconnect(); mutations.disconnect(); window.removeEventListener('resize', dirty); window.removeEventListener('scroll', dirty, true); };
    }, [ready, theme, beeArtVersion, butterflyArtVersion, nurgleArtVersion, catbeetleArtVersion]);

    useEffect(() => {
        const app = appRef.current, root = host.current?.parentElement;
        if (!ready || !app || !root) return;
        const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
        const calm = () => {
            root.style.setProperty('--cattasks-ambient-pulse', '0'); root.style.setProperty('--cattasks-ambient-pulse-a', '0'); root.style.setProperty('--cattasks-ambient-pulse-b', '0');
            for (const entry of motifs.current) {
                entry.node.alpha = 1;
                if (entry.firefly) {
                    entry.firefly.halo.alpha = .72; entry.firefly.halo.scale.set(1);
                    entry.firefly.core.alpha = .98; entry.firefly.core.scale.set(1);
                }
                if (entry.deity) {
                    entry.deity.accent.alpha = 1; entry.deity.accent.position.set(0, 0); entry.deity.accent.scale.set(1);
                    if (entry.deity.secondary) { entry.deity.secondary.alpha = 1; entry.deity.secondary.position.set(0, 0); entry.deity.secondary.scale.set(1); }
                }
                if (entry.bee) continue;
                entry.node.rotation = 0; entry.wings?.forEach(wing => { wing.scale.y = 1; });
            }
        };
        const pause = () => { if (tickRef.current) app.ticker.remove(tickRef.current); tickRef.current = null; calm(); root.dataset.cattasksAmbientState = 'paused'; setRunning(false); app.render(); };
        const sync = () => {
            if (!latest.current.motionEnabled || reduced.matches || document.hidden) return pause();
            if (tickRef.current) return;
            const tick = (ticker: {deltaMS: number}) => {
                const dt = Math.min(50, Math.max(0, ticker.deltaMS)) / 1000;
                const elapsed = activeElapsed.current += dt;
                const activeTheme = latest.current.theme;
                for (const entry of motifs.current) {
                    if (activeTheme === 'light' && updateBee(entry, elapsed)) continue;
                    if (activeTheme === 'light' && updateButterfly(entry, elapsed)) continue;
                    if (activeTheme === 'light' && updateCatbeetle(entry, elapsed)) continue;
                    const speed = activeTheme === 'light' ? 8 : activeTheme === 'nurgle' ? 3 : activeTheme === 'khorne' ? 9 : 6;
                    let nextX = entry.node.x + Math.sin(elapsed + entry.phase) * speed * dt;
                    let nextY = entry.node.y + Math.cos(elapsed * .8 + entry.phase) * speed * dt;
                    const rotation = activeTheme === 'khorne' || activeTheme === 'slaanesh' || activeTheme === 'tzeentch' ? 0 : Math.sin(elapsed * 1.2 + entry.phase) * LIGHT_INSECT_MAX_ROTATION;
                    if (entry.species === 'butterfly') {
                        nextX = entry.originX + Math.sin(elapsed * .78 + entry.phase) * Math.max(3, entry.zone.width * .17);
                        nextY = entry.originY + Math.cos(elapsed * .63 + entry.phase) * Math.max(2, entry.zone.height * .08) + Math.sin(elapsed * 1.56 + entry.phase) * 2;
                    } else if (entry.species === 'bee') {
                        const cadence = 1.2, local = (elapsed + entry.phase) % cadence, hop = Math.floor((elapsed + entry.phase) / cadence);
                        const point = (index: number) => ({x: entry.originX + Math.sin(index * 1.71 + entry.phase) * Math.max(3, entry.zone.width * .15), y: entry.originY + Math.cos(index * 1.19 + entry.phase) * Math.max(2, entry.zone.height * .07)});
                        const current = point(hop), next = point(hop + 1), move = local > .75 ? smoothstep((local - .75) / .45) : 0;
                        nextX = current.x + (next.x - current.x) * move;
                        nextY = current.y + (next.y - current.y) * move;
                    }
                    if (activeTheme === 'khorne') {
                        // Sparks always rise. A too-short protected bay stays
                        // calm rather than repeatedly clipping or teleporting.
                        const upper = entry.zone.y + entry.halfHeight;
                        const lower = entry.zone.y + entry.zone.height - entry.halfHeight;
                        const travel = lower - upper;
                        if (travel > 6) nextY = entry.node.y - speed * .55 * dt;
                        else nextY = entry.zone.y + entry.zone.height / 2;
                    }
                    const previousX = entry.node.x, previousY = entry.node.y;
                    const fixedNurgleRotation = entry.nurgle ? 0 : rotation;
                    entry.node.rotation = fixedNurgleRotation; clampNode(entry, nextX, nextY, fixedNurgleRotation);
                    const nurgleTurning = activeTheme === 'nurgle' && entry.nurgle
                        ? updateNurgle(entry, ticker as Ticker, Math.sign(entry.node.x - previousX) as -1 | 0 | 1)
                        : false;
                    // A drawn turn is an in-place action. Freezing the route
                    // for its second keeps its registered anchor exact.
                    if (nurgleTurning) entry.node.position.set(previousX, previousY);
                    if (entry.wings) {
                        const rate = entry.species === 'butterfly' ? 7 : 18;
                        const beat = entry.species === 'butterfly'
                            ? .82 + (Math.sin(elapsed * rate + entry.phase) + 1) * .1
                            : .56 + (Math.sin(elapsed * rate + entry.phase) + 1) * .21;
                        entry.wings[0].scale.y = beat;
                        entry.wings[1].scale.y = entry.species === 'butterfly' ? beat : 1.34 - beat;
                    }
                    if (activeTheme === 'dark') {
                        const firefly = entry.firefly;
                        if (firefly) {
                            const pulse = Math.sin((elapsed / entry.pulsePeriod) * Math.PI * 2 + entry.phase);
                            firefly.halo.alpha = .44 + (pulse + 1) * .2;
                            firefly.halo.scale.set(.91 + (pulse + 1) * .045);
                            firefly.core.alpha = .75 + (Math.sin((elapsed / entry.pulsePeriod) * Math.PI * 2 + entry.phase + .62) + 1) * .115;
                            firefly.core.scale.set(.94 + (pulse + 1) * .035);
                        } else entry.node.alpha = .54 + (Math.sin((elapsed / entry.pulsePeriod) * Math.PI * 2 + entry.phase) + 1) * .23;
                    } else if (entry.deity) {
                        const local = elapsed + entry.phase;
                        if (activeTheme === 'nurgle') {
                            entry.deity.accent.alpha = .82 + (Math.sin(local * .7) + 1) * .08;
                            entry.deity.accent.position.y = Math.sin(local * .55) * 1.1;
                        } else if (activeTheme === 'khorne') {
                            const upper = entry.zone.y + entry.halfHeight;
                            const lower = entry.zone.y + entry.zone.height - entry.halfHeight;
                            const travel = lower - upper;
                            if (travel <= 6) {
                                entry.deity.accent.alpha = .28; entry.deity.accent.scale.set(.82, .82);
                                if (entry.deity.secondary) entry.deity.secondary.alpha = .2;
                            } else if (entry.node.y <= upper + .01) {
                                // Keep the wrap frame transparent, then begin
                                // the next spark at the lower edge on the next tick.
                                entry.node.y = lower; entry.deity.accent.alpha = 0; entry.deity.accent.scale.set(1);
                                if (entry.deity.secondary) entry.deity.secondary.alpha = 0;
                            } else {
                                const climbed = Math.max(0, Math.min(1, (lower - entry.node.y) / travel));
                                entry.deity.accent.alpha = .78 * (1 - climbed);
                                entry.deity.accent.scale.set(1 - climbed * .34, 1 - climbed * .52);
                                if (entry.deity.secondary) {
                                    entry.deity.secondary.alpha = .52 * (1 - climbed);
                                    entry.deity.secondary.position.set(0, Math.sin(local * 3.1) * .7);
                                }
                            }
                        } else if (activeTheme === 'tzeentch') {
                            entry.deity.accent.alpha = .68 + (Math.sin(local * 1.35) + 1) * .13;
                            entry.deity.accent.scale.set(.92 + (Math.sin(local * .9) + 1) * .05);
                            if (entry.deity.secondary) {
                                entry.deity.secondary.alpha = .58 + (Math.sin(local * 1.73 + 1.9) + 1) * .15;
                                entry.deity.secondary.position.set(Math.sin(local * .74 + .8) * 1.1, Math.cos(local * 1.06 + .5) * 1.2);
                            }
                        } else if (activeTheme === 'slaanesh') {
                            entry.deity.accent.alpha = .62 + (Math.sin(local * .48) + 1) * .13;
                            entry.deity.accent.scale.y = .92 + Math.sin(local * .62) * .07;
                            entry.deity.secondary?.position.set(Math.sin(local * .7) * 1.5, Math.cos(local * .5) * 1.1);
                        }
                    }
                }
                root.style.setProperty('--cattasks-ambient-pulse', (.05 + (Math.sin(elapsed * .92) + 1) * .045).toFixed(3));
                root.style.setProperty('--cattasks-ambient-pulse-a', (.035 + (Math.sin(elapsed * .92) + 1) * .035).toFixed(3));
                root.style.setProperty('--cattasks-ambient-pulse-b', (.035 + (Math.sin(elapsed * .92 + 2.1) + 1) * .035).toFixed(3));
                app.render();
            };
            tickRef.current = tick; app.ticker.add(tick); root.dataset.cattasksAmbientState = 'running'; setRunning(true);
        };
        reduced.addEventListener('change', sync); document.addEventListener('visibilitychange', sync); sync();
        return () => { reduced.removeEventListener('change', sync); document.removeEventListener('visibilitychange', sync); if (tickRef.current) app.ticker.remove(tickRef.current); tickRef.current = null; };
    }, [ready, motionEnabled, theme]);

    return <div ref={host} data-cattasks-ambient="" data-ambient-state={running ? 'running' : 'paused'} data-ambient-theme={boundTheme} aria-hidden="true" style={{position: 'fixed', zIndex: 1, inset: 0, pointerEvents: 'none', overflow: 'hidden'}}/>;
}
