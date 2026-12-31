'use strict';
const { execFileSync } = require('child_process');
const path = require('path');

/**
 * Sign the macOS bundle after packaging.
 *
 * Without this, the app reports as **damaged** on any Mac that downloads it —
 * not the usual "unidentified developer" warning, but a hard refusal with only
 * a "Move to Bin" button.
 *
 * The cause is that `mac.identity: null` tells electron-builder to skip signing
 * altogether. The Electron binary inside still carries its own ad-hoc
 * signature, so the finished bundle ends up claiming to be signed while its
 * seal describes different contents:
 *
 *     Identifier = Electron
 *     code has no resources but signature indicates they must be present
 *
 * Gatekeeper reads that as tampering. Signing the assembled bundle here — with
 * the real bundle identifier — produces a consistent seal, so the app is merely
 * unsigned-by-an-unknown-developer, which users can get past.
 *
 * arm64 Macs additionally refuse to execute any binary with no signature at
 * all, so this is not optional on Apple Silicon.
 *
 * ── Two signing modes ───────────────────────────────────────────────────────
 *
 *   STABLE   When MAC_SIGN_IDENTITY names a code-signing identity (our free,
 *            self-signed certificate — see docs/SIGNING.md), the bundle is
 *            signed with it. macOS keys Screen Recording and keychain grants on
 *            the signature's *designated requirement*, which for a certificate
 *            is "<bundle id> and certificate root = H\"…\"" — identical on every
 *            build. So the permission survives updates instead of resetting.
 *
 *   AD-HOC   With no identity, `--sign -` derives the signature from the binary
 *            itself, so it changes every build. The app still installs, but
 *            macOS treats each version as a new app and drops its permissions.
 *
 * Neither mode is notarisation; a Developer ID would make the app open without
 * ceremony and is the paid alternative documented in docs/SIGNING.md.
 */
exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;

  const appName = `${context.packager.appInfo.productFilename}.app`;
  const appPath = path.join(context.appOutDir, appName);
  const bundleId = context.packager.appInfo.id;

  // A stable identity if one is supplied, otherwise an ad-hoc signature.
  const identity = (process.env.MAC_SIGN_IDENTITY || '').trim();
  const keychain = (process.env.MAC_SIGN_KEYCHAIN || '').trim();
  const mode = identity ? `identity "${identity}"` : 'ad-hoc';

  console.log(`  • signing  ${appName} as ${bundleId}  (${mode})`);

  const args = ['--force', '--deep', '--sign', identity || '-', '--identifier', bundleId];
  if (identity && keychain) args.push('--keychain', keychain);
  args.push(appPath);
  execFileSync('codesign', args, { stdio: 'inherit' });

  // Fail the build rather than ship something that will be called damaged.
  execFileSync('codesign', ['--verify', '--strict', '--deep', appPath], { stdio: 'inherit' });

  // Log the designated requirement: identical across builds is what keeps a
  // granted permission from resetting on the next update.
  const dr = execFileSync('codesign', ['-d', '-r-', appPath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const line = (dr.match(/designated =>.*/) || [''])[0].trim();
  console.log(`  • signature verified — ${line || 'signed'}`);
};
