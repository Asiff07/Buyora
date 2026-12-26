import { buildOptions, emitPhaseMarkers, doDetailRead, buildSummaryHandler } from './common.js';

export const options = buildOptions();

export default function () {
    emitPhaseMarkers();
    doDetailRead();
}

export const handleSummary = buildSummaryHandler('detail');
