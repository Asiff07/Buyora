import mongoose from 'mongoose';
import productModel from '../models/productModel.js';

await mongoose.connect('mongodb://mongo-perf:27017/e-commerce', { serverSelectionTimeoutMS: 5000 });
const db = mongoose.connection.db;
const collName = productModel.collection.collectionName;

// Capture the exact command Mongoose 8's countDocuments() sends via commandStarted monitor
const captured = [];
const client = mongoose.connection.getClient();
// Reconnect with monitorCommands: true
await mongoose.disconnect();

const m = await mongoose.createConnection('mongodb://mongo-perf:27017/e-commerce', { monitorCommands: true }).asPromise();
const mdb = m.db;
const mclient = m.getClient();
mclient.on('commandStarted', (ev) => {
  if (ev.commandName === 'aggregate' || ev.commandName === 'count' || ev.commandName === 'find') {
    captured.push({ name: ev.commandName, command: ev.command });
  }
});
const model = m.model('product', productModel.schema);
const c1 = await model.countDocuments();
const c2 = await model.estimatedDocumentCount();
console.log('COUNT_RESULTS:', { countDocuments: c1, estimatedDocumentCount: c2 });
console.log('CAPTURED_COMMANDS:', JSON.stringify(captured, null, 2));

const aggCmd = captured.find((x) => x.name === 'aggregate');
if (aggCmd) {
  const explained = await mdb.command({
    explain: {
      aggregate: aggCmd.command.aggregate,
      pipeline: aggCmd.command.pipeline,
      cursor: {},
    },
    verbosity: 'executionStats',
  });
  console.log('AGGREGATE_EXPLAIN:', JSON.stringify(explained, null, 2));
}

const estCmd = captured.find((x) => x.name === 'count');
if (estCmd) {
  const explainedEst = await mdb.command({
    explain: { count: estCmd.command.count, query: estCmd.command.query || {} },
    verbosity: 'executionStats',
  });
  console.log('ESTIMATED_COUNT_EXPLAIN:', JSON.stringify(explainedEst, null, 2));
}
await m.close();
