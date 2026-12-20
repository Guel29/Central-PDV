import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DevelopmentCentral } from './src/central.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Handle both running from root (`tsx server.ts`) and compiled (`node dist/server.js`)
const rootDir = path.basename(__dirname) === 'dist' ? path.dirname(__dirname) : __dirname;
const publicDir = path.join(rootDir, 'public');
const port = Number(process.env.PORT) || 3000;

const central = new DevelopmentCentral(port, publicDir);

central.start().then(() => {
  console.log(`SmartCentral listening on http://0.0.0.0:${port}`);
  console.log(`Simulated Operator Lab available at http://0.0.0.0:${port}/dev/operator`);
});

process.on('SIGINT', () => {
  central.stop();
  process.exit(0);
});

process.on('SIGTERM', () => {
  central.stop();
  process.exit(0);
});
