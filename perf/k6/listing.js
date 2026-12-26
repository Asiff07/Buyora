import { buildOptions, emitPhaseMarkers, doListRead, buildSummaryHandler } from './common.js';

export const options = buildOptions();

export default function () {
    emitPhaseMarkers();
    doListRead();
}

export const handleSummary = buildSummaryHandler('listing');
