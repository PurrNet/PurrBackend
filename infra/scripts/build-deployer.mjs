// Bundles the deployer (infra/deployer) into infra/build/deployer with the hosted runtime host in hosted/.
//   node scripts/build-deployer.mjs [hostedRuntimeDir]
// hostedRuntimeDir defaults to PurrServices' PurrNet.Functions.LambdaHost publish output. Everything the deployer
// runs is pinned by infra/package-lock.json and bundled here: nothing is fetched where it runs.

import { build } from "esbuild";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const infra = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(infra, "build", "deployer");
const hosted = resolve(
  process.argv[2] ??
    join(infra, "..", "..", "PurrServices", "dotnet", "PurrNet.Functions.LambdaHost", "bin", "Release", "net10.0", "linux-arm64", "publish")
);
if (!existsSync(join(hosted, "PurrNet.Functions.LambdaHost.dll"))) {
  console.error(`No hosted runtime at ${hosted}: publish PurrServices' dotnet/PurrNet.Functions.LambdaHost first (infra/README.md)`);
  process.exit(1);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
await build({
  entryPoints: [join(infra, "deployer", "index.ts")],
  outfile: join(out, "index.mjs"),
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  minify: false,
  sourcemap: false,
  legalComments: "external",
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});
cpSync(hosted, join(out, "hosted"), { recursive: true, filter: (src) => !/\.pdb$/.test(src) });
console.log(`deployer built at ${out}`);
