import {
    buildOptions,
    loginAdmin,
    emitPhaseMarkers,
    doListRead,
    doDetailRead,
    doAdminUpdate,
    buildSummaryHandler,
} from './common.js';

const WRITE_RATIO = 0.05; // 5% writes (stress)

export const options = buildOptions();

export function setup() {
    return loginAdmin();
}

export default function (data) {
    emitPhaseMarkers();
    const r = Math.random();
    if (r < WRITE_RATIO) {
        doAdminUpdate(data.token, 20); // Sample RAU list on ~1 in 20 writes; detail on every write
    } else if (r < WRITE_RATIO + (1 - WRITE_RATIO) * 0.5) {
        doListRead();
    } else {
        doDetailRead();
    }
}

export const handleSummary = buildSummaryHandler('mixed-5');
