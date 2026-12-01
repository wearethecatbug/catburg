export type CreatureTheme = 'nurgle' | 'khorne' | 'tzeentch' | 'slaanesh';

export type CreatureClipSpec = {
    url: string;
    cellSize: number;
    columns: number;
    rows: number;
    frameCount: number;
    fps: number;
    loop: boolean;
    anchor: readonly [number, number];
    rootDistance: number;
    rootPositions?: readonly number[];
};

export type CreatureArtSpec = {
    id: string;
    bounds: readonly [number, number, number, number];
    clips: Readonly<Record<string, CreatureClipSpec>>;
};

export const creatureAssets: Readonly<Record<CreatureTheme, readonly CreatureArtSpec[]>> = {
    nurgle: [
        {id: "puzan", bounds: [0.0859375,0.10546875,0.8671875,0.91015625], clips: {
            idle: {url: "/cattasks/ambient/nurgle/puzan/idle.png", cellSize: 256, columns: 8, rows: 4, frameCount: 32, fps: 16, loop: true, anchor: [0.5,0.9], rootDistance: 0},
            takeoff: {url: "/cattasks/ambient/nurgle/puzan/takeoff.png", cellSize: 256, columns: 8, rows: 4, frameCount: 32, fps: 24, loop: false, anchor: [0.5,0.9], rootDistance: 0},
            fly: {url: "/cattasks/ambient/nurgle/puzan/fly.png", cellSize: 256, columns: 8, rows: 4, frameCount: 32, fps: 32, loop: true, anchor: [0.5,0.9], rootDistance: 0},
            land: {url: "/cattasks/ambient/nurgle/puzan/land.png", cellSize: 256, columns: 8, rows: 4, frameCount: 32, fps: 24, loop: false, anchor: [0.5,0.9], rootDistance: 0},
            turn: {url: "/cattasks/ambient/nurgle/puzan/turn.png?revision=20261201", cellSize: 256, columns: 8, rows: 3, frameCount: 24, fps: 24, loop: false, anchor: [0.5,0.9], rootDistance: 0},
        }},
        {id: "mokhovik", bounds: [0.06640625,0.1796875,0.9453125,0.91015625], clips: {
            idle: {url: "/cattasks/ambient/nurgle/mokhovik/idle.png", cellSize: 256, columns: 8, rows: 4, frameCount: 32, fps: 16, loop: true, anchor: [0.5,0.9], rootDistance: 0},
            takeoff: {url: "/cattasks/ambient/nurgle/mokhovik/takeoff.png", cellSize: 256, columns: 8, rows: 4, frameCount: 32, fps: 24, loop: false, anchor: [0.5,0.9], rootDistance: 0},
            fly: {url: "/cattasks/ambient/nurgle/mokhovik/fly.png", cellSize: 256, columns: 8, rows: 4, frameCount: 32, fps: 32, loop: true, anchor: [0.5,0.9], rootDistance: 0},
            land: {url: "/cattasks/ambient/nurgle/mokhovik/land.png", cellSize: 256, columns: 8, rows: 4, frameCount: 32, fps: 24, loop: false, anchor: [0.5,0.9], rootDistance: 0},
            turn: {url: "/cattasks/ambient/nurgle/mokhovik/turn.png?revision=20261201", cellSize: 256, columns: 8, rows: 3, frameCount: 24, fps: 24, loop: false, anchor: [0.5,0.9], rootDistance: 0},
        }},
    ],
    khorne: [
        {id: "scorpion", bounds: [0.0703125,0.23958333333333334,0.9296875,0.9270833333333334], clips: {
            idle: {url: "/cattasks/ambient/khorne/scorpion/idle.png", cellSize: 384, columns: 8, rows: 4, frameCount: 32, fps: 16, loop: true, anchor: [0.5,0.8984375], rootDistance: 0},
            walk: {url: "/cattasks/ambient/khorne/scorpion/walk.png", cellSize: 384, columns: 8, rows: 4, frameCount: 32, fps: 24, loop: true, anchor: [0.5,0.8984375], rootDistance: 0.09},
            turn: {url: "/cattasks/ambient/khorne/scorpion/turn.png", cellSize: 384, columns: 8, rows: 3, frameCount: 24, fps: 24, loop: false, anchor: [0.5,0.8984375], rootDistance: 0},
            threat: {url: "/cattasks/ambient/khorne/scorpion/threat.png", cellSize: 384, columns: 8, rows: 4, frameCount: 32, fps: 24, loop: false, anchor: [0.5,0.8984375], rootDistance: 0},
        }},
        {id: "juggernaut", bounds: [0.028645833333333332,0.2942708333333333,0.9244791666666666,0.8984375], clips: {
            idle: {url: "/cattasks/ambient/khorne/juggernaut/idle.png", cellSize: 384, columns: 8, rows: 4, frameCount: 32, fps: 16, loop: true, anchor: [0.5,0.8984375], rootDistance: 0},
            charge: {url: "/cattasks/ambient/khorne/juggernaut/charge.png", cellSize: 384, columns: 8, rows: 4, frameCount: 32, fps: 24, loop: false, anchor: [0.5,0.8984375], rootDistance: 0.1953125, rootPositions: [0,0,0,0,0,0,0.00021666568762377912,0.0023995877854299436,0.006745446416888973,0.013024873975038745,0.02100850285291711,0.030466965443561977,0.041170894140011176,0.05289092133530261,0.06539767942247414,0.07846180079456365,0.091853917844609,0.10534466296564804,0.11870466855071872,0.13170456699285882,0.14411499068510625,0.15570657202049887,0.16624994339207463,0.17551573719287128,0.1832745858159268,0.18929712165427895,0.1933539771009657,0.19521578454902488,0.1953125,0.1953125,0.1953125,0.1953125,0.1953125]},
            turn: {url: "/cattasks/ambient/khorne/juggernaut/turn.png", cellSize: 384, columns: 8, rows: 3, frameCount: 24, fps: 24, loop: false, anchor: [0.5,0.8984375], rootDistance: 0},
        }},
    ],
    tzeentch: [
        {id: "screamer", bounds: [0.0234375,0.18229166666666666,0.9661458333333334,0.8932291666666666], clips: {
            idle: {url: "/cattasks/ambient/tzeentch/screamer/idle.png", cellSize: 384, columns: 8, rows: 4, frameCount: 32, fps: 16, loop: true, anchor: [0.5,0.8984375], rootDistance: 0},
            fly: {url: "/cattasks/ambient/tzeentch/screamer/fly.png", cellSize: 384, columns: 8, rows: 4, frameCount: 32, fps: 24, loop: true, anchor: [0.5,0.8984375], rootDistance: 0.140625},
            turn: {url: "/cattasks/ambient/tzeentch/screamer/turn.png", cellSize: 384, columns: 8, rows: 3, frameCount: 24, fps: 24, loop: false, anchor: [0.5,0.8984375], rootDistance: 0},
            dive: {url: "/cattasks/ambient/tzeentch/screamer/dive.png", cellSize: 384, columns: 8, rows: 4, frameCount: 32, fps: 24, loop: false, anchor: [0.5,0.8984375], rootDistance: 0},
        }},
        {id: "familiar", bounds: [0.171875,0.09635416666666667,0.8385416666666666,0.8984375], clips: {
            idle: {url: "/cattasks/ambient/tzeentch/familiar/idle.png", cellSize: 384, columns: 8, rows: 4, frameCount: 32, fps: 16, loop: true, anchor: [0.5,0.8984375], rootDistance: 0},
            walk: {url: "/cattasks/ambient/tzeentch/familiar/walk.png", cellSize: 384, columns: 8, rows: 4, frameCount: 32, fps: 24, loop: true, anchor: [0.5,0.8984375], rootDistance: 0.087890625},
            turn: {url: "/cattasks/ambient/tzeentch/familiar/turn.png", cellSize: 384, columns: 8, rows: 3, frameCount: 24, fps: 24, loop: false, anchor: [0.5,0.8984375], rootDistance: 0},
        }},
    ],
    slaanesh: [
        {id: "fiend", bounds: [0.028645833333333332,0.19791666666666666,0.9322916666666666,0.9244791666666666], clips: {
            idle: {url: "/cattasks/ambient/slaanesh/fiend/idle.png", cellSize: 384, columns: 8, rows: 4, frameCount: 32, fps: 16, loop: true, anchor: [0.5,0.8984375], rootDistance: 0},
            walk: {url: "/cattasks/ambient/slaanesh/fiend/walk.png", cellSize: 384, columns: 8, rows: 4, frameCount: 32, fps: 24, loop: true, anchor: [0.5,0.8984375], rootDistance: 0.05001905487804879},
            turn: {url: "/cattasks/ambient/slaanesh/fiend/turn.png", cellSize: 384, columns: 8, rows: 3, frameCount: 24, fps: 24, loop: false, anchor: [0.5,0.8984375], rootDistance: 0},
            pounce: {url: "/cattasks/ambient/slaanesh/fiend/pounce.png", cellSize: 384, columns: 8, rows: 4, frameCount: 32, fps: 24, loop: false, anchor: [0.5,0.8984375], rootDistance: 0},
        }},
        {id: "moth", bounds: [0.033854166666666664,0.052083333333333336,0.953125,0.90625], clips: {
            idle: {url: "/cattasks/ambient/slaanesh/moth/idle.png", cellSize: 384, columns: 8, rows: 4, frameCount: 32, fps: 16, loop: true, anchor: [0.5,0.8984375], rootDistance: 0},
            takeoff: {url: "/cattasks/ambient/slaanesh/moth/takeoff.png", cellSize: 384, columns: 8, rows: 4, frameCount: 32, fps: 24, loop: false, anchor: [0.5,0.8984375], rootDistance: 0},
            fly: {url: "/cattasks/ambient/slaanesh/moth/fly.png", cellSize: 384, columns: 8, rows: 4, frameCount: 32, fps: 24, loop: true, anchor: [0.5,0.8984375], rootDistance: 0.125},
            turn: {url: "/cattasks/ambient/slaanesh/moth/turn.png", cellSize: 384, columns: 8, rows: 3, frameCount: 24, fps: 24, loop: false, anchor: [0.5,0.8984375], rootDistance: 0},
            land: {url: "/cattasks/ambient/slaanesh/moth/land.png", cellSize: 384, columns: 8, rows: 4, frameCount: 32, fps: 24, loop: false, anchor: [0.5,0.8984375], rootDistance: 0},
        }},
    ],
};
