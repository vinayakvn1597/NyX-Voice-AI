import "./env.js";
import { startServer } from "./server.js";

const port = Number(process.env.PORT ?? 8787);
const { port: actual } = await startServer({ port });
console.log(`\n🛰️  Harness server → http://localhost:${actual}\n   (listening on 127.0.0.1 only; Ctrl+C to stop)\n`);
