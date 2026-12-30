/** Takes the place of Flint's kdf.ts, which starts a separate script. A plugin is one file, so it runs here and takes about a second. */
import { type Argon2Request, derive } from '../../src/lib/kdf.worker';

export const argon2 = (request: Argon2Request): Promise<Uint8Array> => derive(request);
