if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(
    "Usage: pnpm exec tsx scripts/plugin-engine/catalog-check.ts\nChecks that the published plugin catalog can be read by the engine.",
  );
  process.exit(0);
}

// Imported after the help check, which then needs none of the engine.
const { catalogCheck } = await import("./runtime-check.ts");
await catalogCheck();
