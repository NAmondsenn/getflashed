// Runs the FSRS optimiser off the main thread, so the server keeps answering requests.
const { parentPort, workerData } = require('worker_threads');
const { optimize } = require('./fsrs-optimizer.js');

parentPort.postMessage(optimize(workerData.histories, workerData.options));
