import mongoose from 'mongoose';

const rawUri = process.env.MONGODB_URI || 'mongodb://mongo-perf:27017';
try {
    await mongoose.connect(`${rawUri}/e-commerce`, { serverSelectionTimeoutMS: 5000 });
    const status = await mongoose.connection.db.admin().command({ serverStatus: 1 }, { maxTimeMS: 5000 });
    const c = status.opcounters || {};
    console.log(JSON.stringify({
        insert: Number(c.insert || 0),
        query: Number(c.query || 0),
        update: Number(c.update || 0),
        delete: Number(c.delete || 0),
        getmore: Number(c.getmore || 0),
        command: Number(c.command || 0),
    }));
} finally {
    await mongoose.disconnect().catch(() => {});
}
