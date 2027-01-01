import manifest from '../../package.json';

// The bundler embeds these values; source execution still uses the manifest.
export const BUILD_INFO = {
  version: manifest.version,
  commit: process.env.ADAPTIVE_AGENT_BUILD_COMMIT,
  target: process.env.ADAPTIVE_AGENT_BUILD_TARGET,
  buildTimestamp: process.env.ADAPTIVE_AGENT_BUILD_TIMESTAMP,
  repository: 'https://github.com/ugmurthy/adaptiveAgent',
} as const;
