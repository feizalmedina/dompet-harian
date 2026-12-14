import { initDb } from './db.js';
import { createApp } from './app.js';

const port = process.env.PORT || 3000;
await initDb();
createApp().listen(port, () => console.log(`DompetHarian berjalan di http://localhost:${port}`));
