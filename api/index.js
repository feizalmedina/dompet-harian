import { initDb } from '../db.js';
import { createApp } from '../app.js';

let ready = false;
const app = createApp();

export default async function handler(req, res) {
  if (!ready) {
    await initDb();
    ready = true;
  }
  return app(req, res);
}
