/**
 * Where new versions are published. Every copy of Flint looks here.
 *   release/latest.json          what the newest version is, signed
 *   web-1.2.3/flint-web.zip      that version
 */
export const RELEASES = 'https://raw.githubusercontent.com/teimuri/flint-notes';
export const LATEST = 'release/latest.json';
export const packageOf = (version: string): string => `web-${version}/flint-web.zip`;
/** Releases also bring the whole Mac and Android apps, `web-1.2.3/Flint-mac.zip` and `web-1.2.3/Flint.apk`. An app takes them only if the part around its interface has changed since. */
export const isReleaseFile = (path: string): boolean => path === LATEST || /^web-\d{1,4}\.\d{1,4}\.\d{1,4}\/flint-web\.zip$/.test(path);

/** The public half of release-key.pem. Flint installs nothing that was not signed with the other half, wherever it came from. */
export const RELEASE_KEY = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEIojuS1scDxXweH9HeIvHbDknc2sRLo32PbvbFyRXpmlswmwFNJVKXMVdWEbsUfxxZxb4oy4lh2F9UA8gNg8VRQ==';

/**
 * What the Mac and Android apps can do. They are built with this number, and the interface checks it before it uses something newer.
 * 1: updates its own interface. 2: keeps the vault key, to stay unlocked. 3: replaces itself with a newer app.
 */
export const SHELL = 3;
/** The oldest app this interface still works in. Every release carries it: older apps keep the interface they have, and ask to be installed again. */
export const NEEDS_SHELL = 1;
