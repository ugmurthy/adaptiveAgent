import { main } from './trace-session/cli.js';

// Keep library imports inert; the standalone executable always starts the CLI.
await main();
