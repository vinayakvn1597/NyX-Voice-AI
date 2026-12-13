import "./env.js";
const { listGemmaModels } = await import("./providers/openrouter.js");
try {
  const models = await listGemmaModels();
  console.log(models.length ? models.join("\n") : "No Gemma models visible to this key.");
} catch (e: any) {
  console.error(`❌ ${e.message}`);
  process.exit(1);
}
