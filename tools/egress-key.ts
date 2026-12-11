// Makes the egress token's key pair: the seed for the backend,
// which signs every hosted call's token, and the public key for the egress proxy, which only checks them. Printed once,
// kept nowhere: set each as a secret where it runs, and never give the proxy the seed.
//
//   npm run egress-key

import { randomBytes } from "node:crypto";
import { egressKeysFromSeed } from "../src/hosting/egress.ts";

const seed = randomBytes(32);
const { publicKeyHex } = egressKeysFromSeed(seed);
console.log("# The backend (a secret, never anywhere else):");
console.log(`PURR_BACKEND_EGRESS_KEY=${seed.toString("hex")}`);
console.log("# The egress proxy (public):");
console.log(`PURR_PROXY_EGRESS_PUBLIC_KEY=${publicKeyHex}`);
