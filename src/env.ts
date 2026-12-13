// Side-effect module: import it FIRST in any entry point so .env is loaded.
import fs from "node:fs";
if (fs.existsSync(".env")) process.loadEnvFile(".env"); // Node 22 built-in; keys stay out of code
