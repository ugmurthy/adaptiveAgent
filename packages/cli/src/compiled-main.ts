import { main } from './adaptive-agent.js';

// Compiled Windows executables cannot rely on Bun's import.meta.main detection.
try {
  process.exitCode = await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
