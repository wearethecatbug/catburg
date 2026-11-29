import type {AmbientGeometry, AmbientPoint, AmbientRect} from './ambient-anchors';

export type ButterflyRoute = Readonly<{cycleDuration: number; pointAt: (elapsed: number) => AmbientPoint}>;

const smoothstep = (value: number) => value * value * (3 - 2 * value);
const clamp = (value: number, minimum: number, maximum: number) => Math.max(minimum, Math.min(maximum, value));
const cubic = (start: AmbientPoint, controlA: AmbientPoint, controlB: AmbientPoint, end: AmbientPoint, progress: number): AmbientPoint => {
    const inverse = 1 - progress;
    return {
        x: inverse ** 3 * start.x + 3 * inverse ** 2 * progress * controlA.x + 3 * inverse * progress ** 2 * controlB.x + progress ** 3 * end.x,
        y: inverse ** 3 * start.y + 3 * inverse ** 2 * progress * controlA.y + 3 * inverse * progress ** 2 * controlB.y + progress ** 3 * end.y,
    };
};

function sideBay(geometry: AmbientGeometry, side: 'left' | 'right', extent: {x: number; y: number}): AmbientRect | undefined {
    const boundary = side === 'left' ? geometry.width * .31 : geometry.width * .69;
    return geometry.safeZones
        .filter(zone => zone.width >= extent.x * 2 + 84 && zone.height >= extent.y * 2 + 112
            && zone.y + zone.height >= geometry.height * .56
            && (side === 'left' ? zone.x + zone.width <= boundary : zone.x >= boundary))
        .sort((left, right) => right.width * right.height - left.width * left.height)[0];
}

/**
 * Returns a single continuous, deliberately slow route through measured side
 * bays. The middle legs are intentionally allowed underneath protected work:
 * AmbientCanvas clips this butterfly-only layer with the same measured
 * disjoint safe rectangles, so it disappears behind a panel and re-emerges
 * from the opposite bay instead of being replaced by a separate actor.
 */
export function createBroadButterflyRoute(geometry: AmbientGeometry, extent: {x: number; y: number}, variant: number): ButterflyRoute | null {
    if (geometry.width < 1800 || geometry.height < 720) return null;
    const leftBay = sideBay(geometry, 'left', extent), rightBay = sideBay(geometry, 'right', extent);
    if (!leftBay || !rightBay) return null;
    // Keep the visible turns below the active header and the Catbeetle's
    // shelf circuit. The connecting legs consequently pass under work rather
    // than competing with controls at the top of either workspace.
    // Their bay turns are deliberately on separate altitudes. Starting the
    // violet on the far side also prevents the two atlas actors from forming
    // a recurring pair at the same visible edge.
    const lower = geometry.height * (variant % 2 ? .73 : .51);
    // Keep the right-bay circles at least a painted-wing clearance apart even
    // at the shorter wide viewport: violet stays lower instead of converging
    // with copper after both vertical loop radii are accounted for.
    const radius = (bay: AmbientRect) => ({x: Math.min(72, bay.width * .2), y: Math.min(42, bay.height * .12)});
    const leftRadius = radius(leftBay), rightRadius = radius(rightBay);
    const center = (bay: AmbientRect, size: {x: number; y: number}, lower: number): AmbientPoint | null => {
        const minimumY = bay.y + extent.y + size.y + 30;
        const maximumY = bay.y + bay.height - extent.y - size.y - 30;
        // A constrained bay cannot safely contain a complete turn. Returning
        // null lets AmbientCanvas keep the actor on its measured fallback route.
        if (minimumY > maximumY) return null;
        return {
            x: clamp(bay.x + bay.width / 2, bay.x + extent.x + 28, bay.x + bay.width - extent.x - 28),
            y: clamp(lower, minimumY, maximumY),
        };
    };
    const left = center(leftBay, leftRadius, lower), right = center(rightBay, rightRadius, lower + (variant % 2 ? 8 : 42));
    if (!left || !right) return null;
    const loopDuration = variant % 2 ? 6.4 : 5.8, crossingDuration = variant % 2 ? 10.8 : 9.6;
    const hoverDuration = variant % 2 ? .82 : .70;
    const loop = (origin: AmbientPoint, size: {x: number; y: number}, elapsed: number, reverse: boolean): AmbientPoint => {
        // A finite hold creates a readable hover at the top of every bay
        // circle. Wings keep flapping from AmbientCanvas's independent clock.
        if (elapsed <= hoverDuration) return {x: origin.x, y: origin.y - size.y};
        const progress = (elapsed - hoverDuration) / (loopDuration - hoverDuration);
        const angle = -Math.PI / 2 + (reverse ? -1 : 1) * Math.PI * 2 * smoothstep(progress);
        return {x: origin.x + Math.cos(angle) * size.x, y: origin.y + Math.sin(angle) * size.y};
    };
    const leftTop = loop(left, leftRadius, 0, variant % 2 === 1);
    const rightTop = loop(right, rightRadius, 0, variant % 2 === 0);
    const crossingY = Math.max(left.y, right.y) + (variant % 2 ? 54 : 34);
    const forward = (progress: number) => cubic(leftTop, {x: left.x + leftRadius.x + 80, y: crossingY}, {x: right.x - rightRadius.x - 100, y: crossingY - 26}, rightTop, smoothstep(progress));
    const returnTrip = (progress: number) => cubic(rightTop, {x: right.x - rightRadius.x - 84, y: crossingY + 44}, {x: left.x + leftRadius.x + 92, y: crossingY + 68}, leftTop, smoothstep(progress));
    const cycleDuration = loopDuration * 2 + crossingDuration * 2;
    return {
        cycleDuration,
        pointAt: elapsed => {
            let time = ((elapsed + (variant % 2 ? loopDuration + crossingDuration : 0)) % cycleDuration + cycleDuration) % cycleDuration;
            if (time < loopDuration) return loop(left, leftRadius, time, variant % 2 === 1);
            time -= loopDuration;
            if (time < crossingDuration) return forward(time / crossingDuration);
            time -= crossingDuration;
            if (time < loopDuration) return loop(right, rightRadius, time, variant % 2 === 0);
            return returnTrip((time - loopDuration) / crossingDuration);
        },
    };
}

/** The constrained-route equivalent keeps the renderer and collision sampler on one clock. */
export function createFallbackButterflyRoute(origin: AmbientPoint, zone: AmbientRect, kind: 'copper' | 'violet', phase: number): ButterflyRoute {
    const cadence = kind === 'copper' ? .42 : .7;
    return {
        cycleDuration: Math.PI * 2 / cadence,
        pointAt: elapsed => kind === 'copper'
            ? {x: origin.x + Math.sin(elapsed * cadence + phase) * Math.max(4, zone.width * .24), y: origin.y + Math.cos(elapsed * cadence * .73 + phase) * Math.max(3, zone.height * .10) + Math.sin(elapsed * cadence * 2.1 + phase) * 3}
            : {x: origin.x + Math.sin(elapsed * cadence * 1.27 + phase) * Math.max(3, zone.width * .14), y: origin.y + Math.sin(elapsed * cadence * 2.1 + phase) * Math.max(2, zone.height * .075) + Math.cos(elapsed * cadence * .61 + phase) * 4},
    };
}
