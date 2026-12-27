import {
    buildOptions,
    loginAdmin,
    emitPhaseMarkers,
    doListRead,
    doDetailRead,
    doAdminUpdate,
    buildSummaryHandler,
} from './common.js';

const WRITE_RATIO = 0.001; // 0.1% writes (normal)

export const options = buildOptions();

export function setup() {
    return loginAdmin();
}

export default function (data) {
    emitPhaseMarkers();
    const r = Math.random();
    if (r < WRITE_RATIO) {
        doAdminUpdate(data.token, 1); // Check RAU list on every write (rare)
    } else if (r < WRITE_RATIO + (1 - WRITE_RATIO) * 0.5) {
        doListRead();
    } else {
        doDetailRead();
    }
}

export const handleSummary = buildSummaryHandler('mixed-0.1');
