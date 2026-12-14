import { initDb } from '../db.js';
import { createApp } from '../app.js';

let initPromise = null;
const app = createApp();

export default async function handler(req, res) {
  try {
    if (!initPromise) {
      initPromise = initDb().catch((err) => {
        initPromise = null;
        throw err;
      });
    }
    await initPromise;
    return app(req, res);
  } catch (err) {
    console.error('Startup error:', err);
    res.status(500).json({ error: err.message });
  }
}
