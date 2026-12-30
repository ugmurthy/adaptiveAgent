import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { packageDirectories, releaseAssetNames, releaseTag, repository, root, run, sha256, version } from './release-common.js';

const tag = releaseTag();
const dist = resolve(process.env.ADAPTIVE_AGENT_RELEASE_WORK_DIR ?? resolve(root, 'dist'));
const name = `release-bundle-${tag}.tar.gz`;
const archive = resolve(process.env.ADAPTIVE_AGENT_BUNDLE_ARCHIVE ?? resolve(dist, name));
const expected = new Set([
  'release/', 'npm-tarballs/', 'npm-tarballs/release-manifest.json',
  ...releaseAssetNames(tag).map((file) => `release/${file}`),
  ...packageDirectories.map((directory) => `npm-tarballs/adaptive-agent-${directory}-${version}.tgz`),
]);

function checkArchive(): void {
  const entries = run(['tar', '-tzf', archive], { capture: true }).split('\n');
  if (entries.length !== expected.size || new Set(entries).size !== entries.length || entries.some((entry) => !expected.has(entry))) throw new Error('Bundle contains missing, duplicate, or unexpected paths.');
  const types = run(['tar', '-tvzf', archive], { capture: true }).split('\n');
  if (types.some((entry) => !['-', 'd'].includes(entry[0]!))) throw new Error('Bundle must contain only regular files and directories, never links.');
}

try {
  mkdirSync(dist, { recursive: true });
  const action = process.argv[2];
  if (!['--stage', '--import'].includes(action ?? '')) throw new Error('Usage: bun scripts/release-bundle.ts <--stage|--import>');
  const pages = JSON.parse(run(['gh', 'api', `repos/${repository}/releases?per_page=100`, '--paginate', '--slurp'], { capture: true })) as { tag_name: string; draft: boolean; assets: { name: string; digest?: string | null }[] }[][];
  const release = pages.flat().find((item) => item.tag_name === tag);

  if (action === '--import') {
    const digest = process.env.ADAPTIVE_AGENT_BUNDLE_SHA256;
    if (!digest || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('Supply the exact local bundle SHA-256 as ADAPTIVE_AGENT_BUNDLE_SHA256.');
    const asset = release?.assets.find((asset) => asset.name === name);
    if (!asset) throw new Error('The selected release has no retained local bundle.');
    if (asset.digest != null && !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) throw new Error('GitHub supplied an unsupported or malformed bundle digest. Refusing to continue.');
    if (asset.digest && asset.digest !== `sha256:${digest}`) throw new Error('Uploaded bundle digest differs from the dispatched digest. Nothing extracted or published.');
    if (existsSync(archive) && sha256(readFileSync(archive)) !== digest) throw new Error('Local bundle differs from the dispatched digest. Nothing extracted or published.');
    if (!existsSync(archive)) {
      if (archive !== resolve(dist, name)) throw new Error('The supplied local bundle path does not exist.');
      run(['gh', 'release', 'download', tag, '--repo', repository, '--pattern', name, '--dir', dist]);
    } else if (!asset.digest) {
      const temp = mkdtempSync(resolve(dist, 'verify-remote-'));
      try {
        run(['gh', 'release', 'download', tag, '--repo', repository, '--pattern', name, '--dir', temp]);
        if (sha256(readFileSync(resolve(temp, name))) !== digest) throw new Error('Uploaded bundle digest differs from the dispatched digest. Nothing extracted or published.');
      } finally { rmSync(temp, { recursive: true, force: true }); }
    } else {
      console.log('GitHub recorded SHA-256 matches the local bundle; no download needed.');
    }
    if (sha256(readFileSync(archive)) !== digest) throw new Error('Uploaded bundle digest differs from the dispatched digest. Nothing extracted or published.');
    checkArchive();
    // Validate names and file types before extraction, including on recovery.
    rmSync(resolve(dist, 'release'), { recursive: true, force: true });
    rmSync(resolve(dist, 'npm-tarballs'), { recursive: true, force: true });
    run(['tar', '-xzf', archive, '-C', dist, '--no-same-owner']);
    run(['bun', resolve(import.meta.dir, 'publish-npm-packages.ts'), '--validate-macos']);
    console.log(`Imported exact local bundle for ${tag}.`);
  } else {
    run(['bun', resolve(import.meta.dir, 'publish-npm-packages.ts'), '--validate-macos']);
    if (!existsSync(archive)) run(['tar', '-czf', archive, '-C', dist, 'release', 'npm-tarballs'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
    checkArchive();
    const retained = run(['tar', '-xOf', archive, 'npm-tarballs/release-manifest.json'], { capture: true });
    if (retained !== readFileSync(resolve(dist, 'npm-tarballs/release-manifest.json'), 'utf8').trim()) throw new Error('Existing bundle differs from local manifest. Restore the retained files; never rebuild a partially published release.');
    const digest = sha256(readFileSync(archive));
    const scratch = resolve(root, '.amp/in/orb-backup');
    mkdirSync(scratch, { recursive: true });
    const temp = mkdtempSync(resolve(scratch, 'release-bundle-'));
    try {
      // Validate the bytes inside an existing archive too, before any npm write.
      run(['tar', '-xzf', archive, '-C', temp, '--no-same-owner']);
      run(['bun', resolve(import.meta.dir, 'publish-npm-packages.ts'), '--validate-macos'], { env: {
        ...process.env,
        ADAPTIVE_AGENT_RELEASE_DIR: resolve(temp, 'release'),
        ADAPTIVE_AGENT_BUNDLE_DIR: resolve(temp, 'npm-tarballs'),
      } });
      if (!release) run(['gh', 'release', 'create', tag, '--repo', repository, '--verify-tag', '--draft', '--generate-notes']);
      const asset = release?.assets.find((asset) => asset.name === name);
      if (asset) {
        let remoteDigest = asset.digest;
        if (remoteDigest === undefined || remoteDigest === null) {
          console.log('GitHub has no recorded bundle digest; downloading a temporary copy to verify it.');
          run(['gh', 'release', 'download', tag, '--repo', repository, '--pattern', name, '--dir', temp]);
          remoteDigest = `sha256:${sha256(readFileSync(resolve(temp, name)))}`;
        } else if (!/^sha256:[a-f0-9]{64}$/.test(remoteDigest)) {
          throw new Error('GitHub supplied an unsupported or malformed bundle digest. Refusing to continue.');
        }
        if (remoteDigest !== `sha256:${digest}`) throw new Error('GitHub already retains a different bundle for this version. Refusing to overwrite it.');
        if (asset.digest) console.log('GitHub recorded SHA-256 matches the local bundle; no download needed.');
      } else {
        if (release && !release.draft) throw new Error('Cannot add a new bundle to an already public release.');
        // No --clobber: a concurrent or ambiguous upload must be verified on retry.
        run(['gh', 'release', 'upload', tag, archive, '--repo', repository]);
      }
    } finally { rmSync(temp, { recursive: true, force: true }); }
    console.log(`Retained ${name}; SHA-256 ${digest}.`);
  }
} catch (error) { console.error(`release: ${(error as Error).message}`); process.exit(1); }
